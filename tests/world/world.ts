/**
 * Deterministic adversarial world model. Asynchrony is represented as
 * data in `network`. Promises, sockets, timers, and background tasks
 * would make a failing trace unreproducible.
 */

import type {
  CheckpointId,
  ClientId,
  Epoch,
  FieldAddress,
  Hlc,
  MessageId,
  RowAddress,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  SessionId,
  StringKeyed,
  TimerId,
  WriterId,
} from "../../packages/weftdb/src/core/protocol/index.ts";
import { hlcEq, hlcLt } from "../../packages/weftdb/src/core/protocol/index.ts";
import { bumpRevision, fieldKeyOf, inboxHeldIntents, rowKeyOf } from "../../packages/weftdb/src/core/client/index.ts";
import type {
  ClientCheckpoint,
  ClientEffect,
  ClientEvent,
  ClientProtocol,
  ClientState,
  LocalMutationIntent,
} from "../../packages/weftdb/src/core/client/index.ts";
import type {
  AuthContext,
  RelayBackup,
  RelayEffect,
  RelayEvent,
  RelayProtocol,
  RelayState,
  WriterState,
} from "../../packages/weftdb/src/core/relay/index.ts";
import type { ClientEnvelope, RelayEnvelope } from "../../packages/weftdb/src/core/protocol/index.ts";

type NetworkMessage =
  | {
      readonly id: MessageId;
      readonly direction: "client_to_relay";
      readonly clientId: ClientId;
      readonly envelope: ClientEnvelope;
    }
  | {
      readonly id: MessageId;
      readonly direction: "relay_to_client";
      readonly clientId: ClientId;
      readonly envelope: RelayEnvelope;
    };

interface SimulatedTimer {
  readonly timerId: TimerId;
  readonly clientId: ClientId;
  readonly dueAtMs: number;
}

export interface WorldState {
  readonly nowMs: number;
  readonly clients: StringKeyed<ClientState>;
  readonly authByClient: StringKeyed<AuthContext>;
  readonly relay: RelayState;
  readonly network: readonly NetworkMessage[];
  readonly timers: readonly SimulatedTimer[];
  readonly clientCheckpoints: StringKeyed<ClientCheckpoint>;
  readonly relayBackups: StringKeyed<RelayBackup>;
  /**
   * §6.1/§6.2. A device's own clock offset from `nowMs`, the world's shared
   * notion of wall time. `skew_client_clock` moves it; every event this
   * module builds FOR that client (authoring, delivery, timers, restart) uses
   * `clientNowMs` instead of `nowMs` directly, so an emitted HLC can land
   * ahead of or behind the relay's own clock without moving the relay's.
   */
  readonly clientClockSkewMs: StringKeyed<number>;
  /**
   * §6.6. A relay HOST's own clock offset from `nowMs`: one machine, not one
   * per scope. `regress_relay_clock` moves it negative. Every relay-inbound
   * event this module builds (`receive_authenticated`, `gc`) uses
   * `relayNowMs` instead of `nowMs`, so the relay core's own monotone
   * `withRelayTime` guard is what is under test: `safeRelayTimeMs` must stay
   * non-decreasing (`hist_safe_time_monotone`) no matter what an inbound
   * event claims the time is.
   */
  readonly relayClockSkewMs: number;
}

/** §6.1/§6.2. The wall time `clientId`'s own device reads right now. */
export function clientNowMs(world: WorldState, clientId: ClientId): number {
  const skew = world.clientClockSkewMs[String(clientId)] ?? 0;
  return world.nowMs + skew;
}

/** §6.6. The wall time the relay host itself reads right now. */
export function relayNowMs(world: WorldState): number {
  return Math.max(0, world.nowMs + world.relayClockSkewMs);
}

/**
 * Application view of a local mutation: which row and value the user intends.
 * Protocol-derived fields are decided by `ClientProtocol.step`, so §8.22
 * exact-base ancestry and §8.25 suffix repair apply to ordinary user intent.
 *
 * `null` means the state affords no mutation; the command is then a no-op.
 */
export interface WorldLocalMutationModel<LocalMutation> {
  intent(client: ClientState, mutation: LocalMutation, nowMs: number): LocalMutationIntent | null;
}

export type WorldCommand<LocalMutation = never> =
  | {
      readonly kind: "local_mutation";
      readonly clientId: ClientId;
      readonly mutation: LocalMutation;
    }
  | {
      readonly kind: "client_event";
      readonly clientId: ClientId;
      readonly event: ClientEvent;
    }
  | {
      readonly kind: "deliver";
      readonly messageId: MessageId;
    }
  | {
      readonly kind: "duplicate";
      readonly messageId: MessageId;
      readonly duplicateId: MessageId;
    }
  | {
      readonly kind: "drop";
      readonly messageId: MessageId;
    }
  | {
      readonly kind: "advance_time";
      readonly byMs: number;
    }
  | {
      readonly kind: "fire_timer";
      readonly clientId: ClientId;
      readonly timerId: TimerId;
    }
  | {
      readonly kind: "gc";
      readonly scopeId: ScopeId;
    }
  | {
      readonly kind: "restart_client";
      readonly clientId: ClientId;
    }
  | {
      readonly kind: "checkpoint_client";
      readonly clientId: ClientId;
      readonly checkpointId: CheckpointId;
    }
  | {
      readonly kind: "rollback_client";
      readonly clientId: ClientId;
      readonly checkpointId: CheckpointId;
    }
  | {
      readonly kind: "clone_client";
      readonly sourceClientId: ClientId;
      readonly newClientId: ClientId;
    }
  | {
      readonly kind: "checkpoint_relay";
      readonly backupId: CheckpointId;
    }
  | {
      readonly kind: "restore_relay";
      readonly backupId: CheckpointId;
      /** Restore must mint these fresh epochs before later network input (§5.16). */
      readonly newEpochByScope: Readonly<Record<string, Epoch>>;
    }
  | {
      readonly kind: "schema_rollback";
      readonly scopeId: ScopeId;
      readonly schemaVersion: SchemaVersion;
      readonly schemaHash: SchemaHash;
    }
  | {
      /**
       * One device's application is upgraded to a different §7.3 wire identity.
       * Without this, every client shares the scope's starting schema, every
       * handshake accepts it, and §7.5/§7.6 refusals plus §7.7 rollback pinning
       * are unreachable except from a hand-built scope.
       */
      readonly kind: "upgrade_client_schema";
      readonly clientId: ClientId;
      readonly schemaVersion: SchemaVersion;
      readonly schemaHash: SchemaHash;
    }
  | {
      /**
       * §6.1/§6.2. Moves ONE device's own clock away from `nowMs`, the
       * world's shared wall time, without moving `nowMs` itself. Positive
       * `deltaMs` is a fast/ahead clock; negative is slow/behind. Cumulative:
       * repeated skews add, so a trace can walk a clock arbitrarily far.
       */
      readonly kind: "skew_client_clock";
      readonly clientId: ClientId;
      readonly deltaMs: number;
    }
  | {
      /**
       * §6.6. Moves the relay HOST's own clock behind `nowMs`: environmental
       * (NTP correction, a stalled clock), never the ordinary passage of time
       * `advance_time` models. Unlike `restore_relay`'s direct state surgery,
       * this stays inside `relayCore.step`: every relay-inbound event after
       * this command carries the skewed `nowMs`, and `withRelayTime`'s own
       * monotone guard is what decides `safeRelayTimeMs` never moves
       * backward. `hist_safe_time_monotone` is the theorem that checks it.
       */
      readonly kind: "regress_relay_clock";
      readonly byMs: number;
    }
  | {
      /**
       * §7.1. Places a fully-formed envelope on the wire toward the relay
       * without any `ClientProtocol.step` producing it. Every other
       * `client_to_relay` message in this model is built by a real client
       * core, so a field a well-formed client would never misdeclare (a
       * foreign row uid, a stale HLC, a wrong slot identity) has had no way
       * onto the wire until this. `clientId` is bookkeeping only, for the
       * relay's `AuthContext` lookup: the envelope's own claims are what a
       * conforming client would never make.
       */
      readonly kind: "inject_envelope";
      readonly clientId: ClientId;
      readonly envelope: ClientEnvelope;
    };

interface WorldTransition {
  readonly state: WorldState;
  /** Human-readable breadcrumbs useful when shrinking/replaying failures. */
  readonly traceNotes: readonly string[];
  /** §2.8 / §2.11. `clientCore.step`'s own effects, set only when a client was stepped. */
  readonly clientEffects?: readonly ClientEffect[];
}

export interface WorldInvariantFailure {
  readonly name: string;
  readonly detail: string;
}

export interface WorldInvariant {
  readonly name: string;
  check(world: WorldState): WorldInvariantFailure | null;
}

export interface WorldModel<LocalMutation = never> {
  readonly clientCore: ClientProtocol;
  readonly relayCore: RelayProtocol;
  readonly localMutationModel: WorldLocalMutationModel<LocalMutation>;

  step(world: WorldState, command: WorldCommand<LocalMutation>): WorldTransition;

  checkInvariants(world: WorldState, invariants: readonly WorldInvariant[]): readonly WorldInvariantFailure[];
}

/**
 * Optional command generator used by fast-check. Depends only on the
 * current world state.
 */
export interface WorldCommandGenerator<LocalMutation, RandomSource = unknown> {
  next(world: WorldState, random: RandomSource): WorldCommand<LocalMutation>;
}

// ===========================================================================
// Addressing conventions
// ===========================================================================

/**
 * Cross-participant comparisons use the ADDRESS inside each record.
 * `core/` does not publish a key convention, so map keys cannot be
 * compared across participants.
 *
 * Overlay values have no address, so overlay claims use the client's shadow
 * map keys. §2.12 colocates `_weft_relay_*` and domain columns in one row, so
 * matching keys is a storage-layout property. This module re-exports the
 * client core's `rowKeyOf`/`fieldKeyOf` so the two cannot drift.
 *
 * Relay-side comparisons always use the record's own address.
 */
export function rowKey(address: RowAddress): string {
  return rowKeyOf(address);
}

export function fieldKey(address: FieldAddress): string {
  return fieldKeyOf(address);
}

/**
 * Looks up a writer by `scopeId`/`writerId` fields, not by reconstructing the
 * `scopeId + writerId` map key. A bare `writerId` cannot supply that key.
 */
export function findWriter(relay: RelayState, scopeId: ScopeId, writerId: WriterId): WriterState | null {
  for (const key of Object.keys(relay.writers).sort()) {
    const w = relay.writers[key];
    if (w.scopeId === scopeId && w.writerId === writerId) return w;
  }
  return null;
}

/**
 * §2.8. Strict tuple order `(wall_ms, logical_counter, writer_id)`.
 * Delegated to `core/protocol/hlc` so §8.9's relay `hlc_reuse` rejection and
 * client tie resolution stay the same comparison; a second copy here could
 * drift with `inv_hlc_order_total` still passing.
 */
export function compareHlc(a: Hlc, b: Hlc): number {
  if (hlcLt(a, b)) return -1;
  if (hlcLt(b, a)) return 1;
  return 0;
}

export function hlcEqual(a: Hlc, b: Hlc): boolean {
  return hlcEq(a, b);
}

// ===========================================================================
// World model
// ===========================================================================

export interface WorldModelOptions<LocalMutation> {
  readonly clientCore: ClientProtocol;
  readonly relayCore: RelayProtocol;
  readonly localMutationModel: WorldLocalMutationModel<LocalMutation>;
}

interface Mutable<T> {
  [key: string]: T;
}

function withEntry<T>(map: StringKeyed<T>, key: string, value: T): StringKeyed<T> {
  const next: Mutable<T> = { ...map };
  next[key] = value;
  return next;
}

function hasEntry<T>(map: StringKeyed<T>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key);
}

/**
 * Message ids are a pure function of `(world, command)` so a failing run is a
 * replayable command list. Derived from the producing cause and disambiguated
 * against in-flight messages: never a hidden counter or random source.
 */
function freshMessageId(inFlight: readonly NetworkMessage[], base: string): MessageId {
  const taken = new Set(inFlight.map((m) => String(m.id)));
  if (!taken.has(base)) return base as MessageId;
  let n = 1;
  while (taken.has(`${base}~${n}`)) n += 1;
  return `${base}~${n}` as MessageId;
}

interface EffectFold {
  readonly network: readonly NetworkMessage[];
  readonly timers: readonly SimulatedTimer[];
  readonly notes: readonly string[];
}

function applyClientEffects(
  fold: EffectFold,
  clientId: ClientId,
  nowMs: number,
  effects: readonly ClientEffect[],
  origin: string,
): EffectFold {
  let network = fold.network;
  let timers = fold.timers;
  const notes: string[] = [...fold.notes];

  effects.forEach((effect, index) => {
    switch (effect.kind) {
      case "send": {
        const id = freshMessageId(network, `${origin}/s${index}`);
        network = [
          ...network,
          {
            id,
            direction: "client_to_relay",
            clientId,
            envelope: effect.envelope,
          },
        ];
        notes.push(`  effect send ${String(id)} ${describeClientEnvelope(effect.envelope)}`);
        break;
      }
      case "schedule_timer": {
        // A re-scheduled timer replaces the old one: `TimerId` is one pending wake.
        const dueAtMs = nowMs + effect.delayMs;
        timers = [
          ...timers.filter((t) => !(t.clientId === clientId && t.timerId === effect.timerId)),
          { timerId: effect.timerId, clientId, dueAtMs },
        ];
        notes.push(`  effect schedule_timer ${String(effect.timerId)} due=${dueAtMs}`);
        break;
      }
      case "cancel_timer": {
        timers = timers.filter((t) => !(t.clientId === clientId && t.timerId === effect.timerId));
        notes.push(`  effect cancel_timer ${String(effect.timerId)}`);
        break;
      }
      case "notify_local_observers": {
        notes.push("  effect notify_local_observers");
        break;
      }
    }
  });

  return { network, timers, notes };
}

function applyRelayEffects(fold: EffectFold, effects: readonly RelayEffect[], origin: string): EffectFold {
  let network = fold.network;
  const notes: string[] = [...fold.notes];

  effects.forEach((effect, index) => {
    const id = freshMessageId(network, `${origin}/r${index}`);
    network = [
      ...network,
      {
        id,
        direction: "relay_to_client",
        clientId: effect.clientId,
        envelope: effect.envelope,
      },
    ];
    notes.push(`  effect send ${String(id)} -> ${String(effect.clientId)} ${describeRelayEnvelope(effect.envelope)}`);
  });

  return { network, timers: fold.timers, notes };
}

function describeClientEnvelope(envelope: ClientEnvelope): string {
  if (envelope.kind === "handshake_envelope") {
    return `handshake req=${String(envelope.requestId)}`;
  }
  return `${envelope.body.kind} req=${String(envelope.requestId)} session=${String(envelope.sessionId)}`;
}

function describeRelayEnvelope(envelope: RelayEnvelope): string {
  if (envelope.kind === "handshake_envelope") {
    return `handshake(${envelope.body.disposition}) req=${String(envelope.requestId)}`;
  }
  if (envelope.kind === "advance_envelope") return `advance scope=${String(envelope.scopeId)}`;
  return `${envelope.body.kind} req=${String(envelope.requestId)}`;
}

/** One line naming what the application asked for, with no protocol detail. */
function describeIntent(intent: LocalMutationIntent): string {
  const ops = intent.ops.map((op) => {
    switch (op.kind) {
      case "create":
        return `create ${String(op.table)}`;
      case "set":
        return `set ${String(op.field)}(${op.mode})`;
      default:
        return op.kind;
    }
  });
  return `intent[${ops.join(", ")}]`;
}

function describeClientEvent(event: ClientEvent): string {
  switch (event.kind) {
    case "receive":
      return `receive ${describeRelayEnvelope(event.envelope)}`;
    case "request_timeout":
      return `request_timeout req=${String(event.requestId)}`;
    case "timer_fired":
      return `timer_fired ${String(event.timerId)}`;
    case "local_mutation":
      return `local_mutation ${describeIntent(event.intent)}`;
    default:
      return event.kind;
  }
}

export function createWorldModel<LocalMutation>(options: WorldModelOptions<LocalMutation>): WorldModel<LocalMutation> {
  const { clientCore, relayCore, localMutationModel } = options;

  /**
   * Steps the client core and folds effects back into the world. Every wake
   * path: `client_event`, delivery, timer, restart: routes effects here.
   */
  function stepClient(
    world: WorldState,
    clientId: ClientId,
    client: ClientState,
    event: ClientEvent,
    origin: string,
    notes: readonly string[],
  ): WorldTransition {
    const transition = clientCore.step(client, event);
    const fold = applyClientEffects(
      { network: world.network, timers: world.timers, notes: [...notes] },
      clientId,
      world.nowMs,
      transition.effects,
      origin,
    );
    return {
      state: {
        ...world,
        clients: withEntry(world.clients, String(clientId), transition.state),
        network: fold.network,
        timers: fold.timers,
      },
      traceNotes: [...fold.notes, `  client ${String(clientId)} durableChanged=${transition.durableChanged}`],
      clientEffects: transition.effects,
    };
  }

  function noop(world: WorldState, ...notes: readonly string[]): WorldTransition {
    return { state: world, traceNotes: [...notes] };
  }

  /**
   * Steps the relay core and folds effects into `network` (defaults to
   * `world.network`; `deliver` passes the list with the delivered copy removed).
   * Every relay path: delivered request, `gc`, schema rollback: builds its
   * trace here.
   */
  function stepRelay(
    world: WorldState,
    event: RelayEvent,
    origin: string,
    headline: string,
    network: readonly NetworkMessage[] = world.network,
  ): WorldTransition {
    const transition = relayCore.step(world.relay, event);
    const fold = applyRelayEffects({ network, timers: world.timers, notes: [] }, transition.effects, origin);
    return {
      state: {
        ...world,
        relay: transition.state,
        network: fold.network,
        timers: fold.timers,
      },
      traceNotes: [headline, ...fold.notes, `  relay changedRelayState=${transition.changedRelayState}`],
    };
  }

  function step(world: WorldState, command: WorldCommand<LocalMutation>): WorldTransition {
    switch (command.kind) {
      // ---------------------------------------------------------------
      case "local_mutation": {
        const key = String(command.clientId);
        if (!hasEntry(world.clients, key)) {
          return noop(world, `local_mutation: no client ${key} (no-op)`);
        }
        const before = world.clients[key];
        const authorNowMs = clientNowMs(world, command.clientId);
        const intent = localMutationModel.intent(before, command.mutation, authorNowMs);
        if (intent === null) {
          return noop(world, `local_mutation ${key}: no target in this state (no-op)`);
        }
        // §7.13. Application supplies intent; the core commits domain
        // change and protocol transaction together via `step`, so §8 invariants cover it.
        // §6.1/§6.2: this device's own clock, which may be skewed from `nowMs`.
        return stepClient(
          world,
          command.clientId,
          before,
          { kind: "local_mutation", intent, nowMs: authorNowMs },
          `lm:${key}:${String(before.durable.revision)}`,
          [`local_mutation ${key} rev ${String(before.durable.revision)} intent ${describeIntent(intent)}`],
        );
      }

      // ---------------------------------------------------------------
      case "client_event": {
        const key = String(command.clientId);
        if (!hasEntry(world.clients, key)) {
          return noop(world, `client_event: no client ${key} (no-op)`);
        }
        const client = world.clients[key];
        const note =
          command.event.nowMs === world.nowMs
            ? ""
            : ` (event nowMs=${command.event.nowMs} differs from world nowMs=${world.nowMs}; §6.1 skew is modelled, not normalized away)`;
        return stepClient(
          world,
          command.clientId,
          client,
          command.event,
          `ce:${key}:${command.event.kind}:${world.nowMs}`,
          [`client_event ${key} ${describeClientEvent(command.event)}${note}`],
        );
      }

      // ---------------------------------------------------------------
      case "deliver": {
        const id = String(command.messageId);
        const message = world.network.find((m) => String(m.id) === id);
        if (message === undefined) {
          return noop(world, `deliver ${id}: not in flight (no-op)`);
        }
        // Arrival consumes the copy. "Delivered twice" is `duplicate` then
        // `deliver` twice, never an accident of this command.
        const remaining = world.network.filter((m) => String(m.id) !== id);

        if (message.direction === "client_to_relay") {
          const authKey = String(message.clientId);
          if (!hasEntry(world.authByClient, authKey)) {
            return noop(
              { ...world, network: remaining },
              `deliver ${id}: no AuthContext for ${authKey}; relay refuses (§3.10 authentication_required), message consumed`,
            );
          }
          return stepRelay(
            world,
            {
              kind: "receive_authenticated",
              clientId: message.clientId,
              auth: world.authByClient[authKey],
              envelope: message.envelope,
              // §6.6: the relay host's own clock, which `regress_relay_clock`
              // may have skewed behind `nowMs`. `withRelayTime`'s monotone
              // guard is what decides whether this actually moves anything.
              nowMs: relayNowMs(world),
              // §5.1: fresh session id a handshake would be answered with.
              // Identity is a world input, never generated inside the core.
              sessionId: `session:${id}` as SessionId,
            },
            `dl:${id}`,
            `deliver ${id} -> relay from ${authKey}: ${describeClientEnvelope(message.envelope)}`,
            remaining,
          );
        }

        const clientKey = String(message.clientId);
        if (!hasEntry(world.clients, clientKey)) {
          return noop({ ...world, network: remaining }, `deliver ${id}: no client ${clientKey}; message consumed`);
        }
        return stepClient(
          { ...world, network: remaining },
          message.clientId,
          world.clients[clientKey],
          {
            kind: "receive",
            envelope: message.envelope,
            // §6.1/§6.2: this device's own clock, which may be skewed from `nowMs`.
            nowMs: clientNowMs(world, message.clientId),
          },
          `dl:${id}`,
          [`deliver ${id} -> client ${clientKey}: ${describeRelayEnvelope(message.envelope)}`],
        );
      }

      // ---------------------------------------------------------------
      case "duplicate": {
        const id = String(command.messageId);
        const newId = String(command.duplicateId);
        const message = world.network.find((m) => String(m.id) === id);
        if (message === undefined) {
          return noop(world, `duplicate ${id}: not in flight (no-op)`);
        }
        if (world.network.some((m) => String(m.id) === newId)) {
          return noop(world, `duplicate ${id}: duplicateId ${newId} already in flight (no-op)`);
        }
        // The copy has the same bytes and is independently deliverable,
        // droppable, and reorderable. That is the whole of §1.4's duplication model.
        const copy: NetworkMessage = { ...message, id: command.duplicateId };
        return {
          state: { ...world, network: [...world.network, copy] },
          traceNotes: [`duplicate ${id} as ${newId}`],
        };
      }

      // ---------------------------------------------------------------
      case "drop": {
        const id = String(command.messageId);
        if (!world.network.some((m) => String(m.id) === id)) {
          return noop(world, `drop ${id}: not in flight (no-op)`);
        }
        return {
          state: {
            ...world,
            network: world.network.filter((m) => String(m.id) !== id),
          },
          traceNotes: [`drop ${id} (permanent loss)`],
        };
      }

      // ---------------------------------------------------------------
      case "advance_time": {
        if (command.byMs < 0) {
          return noop(world, `advance_time ${command.byMs}: time never runs backwards (no-op)`);
        }
        // Time advancing does not fire timers. A due timer becomes eligible;
        // `fire_timer` delivers it, so late firing is representable.
        return {
          state: { ...world, nowMs: world.nowMs + command.byMs },
          traceNotes: [`advance_time +${command.byMs} -> ${world.nowMs + command.byMs}`],
        };
      }

      // ---------------------------------------------------------------
      case "fire_timer": {
        const key = String(command.clientId);
        const timer = world.timers.find((t) => t.clientId === command.clientId && t.timerId === command.timerId);
        if (timer === undefined) {
          return noop(world, `fire_timer ${key}/${String(command.timerId)}: not scheduled (no-op)`);
        }
        if (timer.dueAtMs > world.nowMs) {
          return noop(world, `fire_timer ${key}/${String(command.timerId)}: not due until ${timer.dueAtMs} (no-op)`);
        }
        if (!hasEntry(world.clients, key)) {
          return noop(
            {
              ...world,
              timers: world.timers.filter((t) => t !== timer),
            },
            `fire_timer ${key}: no client (timer discarded)`,
          );
        }
        return stepClient(
          { ...world, timers: world.timers.filter((t) => t !== timer) },
          command.clientId,
          world.clients[key],
          {
            kind: "timer_fired",
            timerId: command.timerId,
            // §6.1/§6.2: this device's own clock, which may be skewed from `nowMs`.
            nowMs: clientNowMs(world, command.clientId),
          },
          `ft:${key}:${String(command.timerId)}:${world.nowMs}`,
          [`fire_timer ${key}/${String(command.timerId)} (due ${timer.dueAtMs}, now ${world.nowMs})`],
        );
      }

      // ---------------------------------------------------------------
      case "gc":
        return stepRelay(
          world,
          // §6.6: the relay host's own clock; see `receive_authenticated` above.
          { kind: "gc", scopeId: command.scopeId, nowMs: relayNowMs(world) },
          `gc:${String(command.scopeId)}:${world.nowMs}`,
          `gc ${String(command.scopeId)} at ${world.nowMs}`,
        );

      // ---------------------------------------------------------------
      case "restart_client": {
        const key = String(command.clientId);
        if (!hasEntry(world.clients, key)) {
          return noop(world, `restart_client ${key}: no client (no-op)`);
        }
        // §1.4 / §2.12. Restart loses ephemeral state and scheduled wakes,
        // keeps durable state. In-flight responses for the pre-restart session
        // are retained so §8.11 carrier admission can reject them.
        const durable = world.clients[key].durable;
        const hydrated = clientCore.hydrate(durable);
        return stepClient(
          {
            ...world,
            clients: withEntry(world.clients, key, hydrated),
            timers: world.timers.filter((t) => String(t.clientId) !== key),
          },
          command.clientId,
          hydrated,
          // §6.1/§6.2: this device's own clock, which may be skewed from `nowMs`.
          { kind: "restart", nowMs: clientNowMs(world, command.clientId) },
          `rs:${key}:${world.nowMs}`,
          [
            `restart_client ${key}: rehydrated from durable rev ${String(durable.revision)}; ephemeral state and timers lost; in-flight responses retained (§8.11)`,
          ],
        );
      }

      // ---------------------------------------------------------------
      case "checkpoint_client": {
        const key = String(command.clientId);
        if (!hasEntry(world.clients, key)) {
          return noop(world, `checkpoint_client ${key}: no client (no-op)`);
        }
        const checkpoint: ClientCheckpoint = {
          id: command.checkpointId,
          state: world.clients[key],
        };
        return {
          state: {
            ...world,
            clientCheckpoints: withEntry(world.clientCheckpoints, String(command.checkpointId), checkpoint),
          },
          traceNotes: [
            `checkpoint_client ${key} as ${String(command.checkpointId)} (durable rev ${String(checkpoint.state.durable.revision)})`,
          ],
        };
      }

      // ---------------------------------------------------------------
      case "rollback_client": {
        const key = String(command.clientId);
        const ckey = String(command.checkpointId);
        if (!hasEntry(world.clientCheckpoints, ckey)) {
          return noop(world, `rollback_client: no checkpoint ${ckey} (no-op)`);
        }
        if (!hasEntry(world.clients, key)) {
          return noop(world, `rollback_client ${key}: no client (no-op)`);
        }
        const checkpoint = world.clientCheckpoints[ckey];
        if (String(checkpoint.state.durable.clientId) !== key) {
          // Restoring A's database into B is cloning; that has its own command.
          return noop(
            world,
            `rollback_client ${key}: checkpoint ${ckey} belongs to ${String(checkpoint.state.durable.clientId)}; use clone_client (no-op)`,
          );
        }
        // §1.4 / §2.5. Restore restores durable state only; ephemeral
        // state is rehydrated as after a restart. This creates §8.34: the
        // restored client can appear never to have sent an attempt that a
        // later version of the same database really did send.
        const hydrated = clientCore.hydrate(inboxHeldIntents(checkpoint.state.durable));
        const fromRev = world.clients[key].durable.revision;
        return stepClient(
          {
            ...world,
            clients: withEntry(world.clients, key, hydrated),
            timers: world.timers.filter((t) => String(t.clientId) !== key),
          },
          command.clientId,
          hydrated,
          // §6.1/§6.2: this device's own clock, which may be skewed from `nowMs`.
          { kind: "restart", nowMs: clientNowMs(world, command.clientId) },
          `rb:${key}:${ckey}`,
          [
            `rollback_client ${key} to ${ckey}: durable rev ${String(fromRev)} -> ${String(checkpoint.state.durable.revision)}; transmission history is NOT restored evidence (§2.5, §8.34)`,
          ],
        );
      }

      // ---------------------------------------------------------------
      case "clone_client": {
        const src = String(command.sourceClientId);
        const dst = String(command.newClientId);
        if (!hasEntry(world.clients, src)) {
          return noop(world, `clone_client: no source ${src} (no-op)`);
        }
        if (hasEntry(world.clients, dst)) {
          return noop(world, `clone_client: ${dst} already exists (no-op)`);
        }
        // §1.4 / §2.1. A clone is a byte copy of protocol identity: same
        // writer id, epoch, fence, sequence, and installation id. Held
        // intent is not on the wire; after clone it is leftover material
        // and is inboxed rather than flushed as known-current.
        // Catching the clone is §2.2 fencing and §3.8 slot identity, which
        // only works if the protocol copy is exact. Only the world's
        // transport identity differs; no protocol decision may read
        // `durable.clientId` (§2.1).
        const source = world.clients[src];
        const hydrated = clientCore.hydrate(inboxHeldIntents(source.durable));
        const auth = hasEntry(world.authByClient, src)
          ? withEntry(world.authByClient, dst, world.authByClient[src])
          : world.authByClient;
        return {
          state: {
            ...world,
            clients: withEntry(world.clients, dst, hydrated),
            authByClient: auth,
          },
          traceNotes: [
            `clone_client ${src} -> ${dst}: exact durable copy, shared writerId=${String(source.durable.writerId)} fence=${String(source.durable.writerFence)} nextDeviceTxnSeq=${String(source.durable.nextDeviceTxnSeq)} (§1.4, §2.1)`,
          ],
        };
      }

      // ---------------------------------------------------------------
      case "checkpoint_relay": {
        const backup: RelayBackup = {
          id: command.backupId,
          state: world.relay,
        };
        return {
          state: {
            ...world,
            relayBackups: withEntry(world.relayBackups, String(command.backupId), backup),
          },
          traceNotes: [
            `checkpoint_relay ${String(command.backupId)} (${Object.values(world.relay.scopes).reduce((n, s) => n + Object.keys(s.rows).length, 0)} rows, ${Object.keys(world.relay.receipts).length} receipts)`,
          ],
        };
      }

      // ---------------------------------------------------------------
      case "restore_relay": {
        const bkey = String(command.backupId);
        if (!hasEntry(world.relayBackups, bkey)) {
          return noop(world, `restore_relay: no backup ${bkey} (no-op)`);
        }
        const restored = world.relayBackups[bkey].state;
        const scopes: Mutable<(typeof restored.scopes)[string]> = {};
        const minted: string[] = [];
        const unminted: string[] = [];
        for (const scopeKey of Object.keys(restored.scopes)) {
          const scope = restored.scopes[scopeKey];
          const fresh = command.newEpochByScope[scopeKey];
          if (fresh === undefined) {
            // Not auto-minted. §5.16 makes minting the restore operator's
            // obligation, so a restore that skips it is a representable
            // adversarial input.
            scopes[scopeKey] = scope;
            unminted.push(scopeKey);
          } else {
            scopes[scopeKey] = { ...scope, epoch: fresh };
            minted.push(`${scopeKey}:${String(scope.epoch)}->${String(fresh)}`);
          }
        }
        return {
          state: {
            ...world,
            relay: { ...restored, scopes },
          },
          traceNotes: [
            `restore_relay ${bkey}; epochs minted [${minted.join(", ")}]${unminted.length > 0 ? `; NOT minted for [${unminted.join(", ")}] (§5.16 violated by this command)` : ""}; in-flight pre-restore messages retained (§8.20)`,
          ],
        };
      }

      // ---------------------------------------------------------------
      case "schema_rollback":
        return stepRelay(
          world,
          {
            kind: "operator_schema_rollback",
            scopeId: command.scopeId,
            schemaVersion: command.schemaVersion,
            schemaHash: command.schemaHash,
            nowMs: world.nowMs,
          },
          `sr:${String(command.scopeId)}:${String(command.schemaVersion)}`,
          `schema_rollback ${String(command.scopeId)} -> v${String(command.schemaVersion)}/${String(command.schemaHash)} (§7.7 pins the selection)`,
        );

      // ---------------------------------------------------------------
      case "upgrade_client_schema": {
        const key = String(command.clientId);
        if (!hasEntry(world.clients, key)) {
          return noop(world, `upgrade_client_schema ${key}: no client (no-op)`);
        }
        const before = world.clients[key];
        const { schemaVersion, schemaHash } = before.durable;
        if (schemaVersion === command.schemaVersion && schemaHash === command.schemaHash) {
          return noop(world, `upgrade_client_schema ${key}: already on this build (no-op)`);
        }
        // Only the wire identity moves. Generation is untouched: §7.5 grants
        // that, and this build has not been told one for its new identity.
        // That is the state §2.12 holds authoring in.
        const upgraded: ClientState = {
          ...before,
          durable: {
            ...before.durable,
            revision: bumpRevision(before.durable.revision),
            schemaVersion: command.schemaVersion,
            schemaHash: command.schemaHash,
          },
        };
        return {
          state: { ...world, clients: withEntry(world.clients, key, upgraded) },
          traceNotes: [
            `upgrade_client_schema ${key}: v${String(schemaVersion)}/${String(schemaHash)} -> v${String(command.schemaVersion)}/${String(command.schemaHash)}; generation untouched (§7.5 grants it, this build has not been told one)`,
          ],
        };
      }

      // ---------------------------------------------------------------
      case "skew_client_clock": {
        const key = String(command.clientId);
        if (!hasEntry(world.clients, key)) {
          return noop(world, `skew_client_clock ${key}: no client (no-op)`);
        }
        const before = world.clientClockSkewMs[key] ?? 0;
        const after = before + command.deltaMs;
        return {
          state: { ...world, clientClockSkewMs: withEntry(world.clientClockSkewMs, key, after) },
          traceNotes: [
            `skew_client_clock ${key}: ${before}ms -> ${after}ms away from nowMs=${world.nowMs} (§6.1/§6.2 this device's own clock, not the relay's)`,
          ],
        };
      }

      // ---------------------------------------------------------------
      case "regress_relay_clock": {
        const before = world.relayClockSkewMs;
        const after = before - command.byMs;
        return {
          state: { ...world, relayClockSkewMs: after },
          traceNotes: [
            `regress_relay_clock: ${before}ms -> ${after}ms away from nowMs=${world.nowMs}; relayCore.step's own withRelayTime guard decides whether safeRelayTimeMs moves at all (§6.6)`,
          ],
        };
      }

      // ---------------------------------------------------------------
      case "inject_envelope": {
        const id = freshMessageId(world.network, `adv:${String(command.clientId)}`);
        return {
          state: {
            ...world,
            network: [
              ...world.network,
              { id, direction: "client_to_relay", clientId: command.clientId, envelope: command.envelope },
            ],
          },
          traceNotes: [
            `inject_envelope ${String(command.clientId)}: ${describeClientEnvelope(command.envelope)} (§7.1 adversarial: no client core produced this)`,
          ],
        };
      }
    }
  }

  return {
    clientCore,
    relayCore,
    localMutationModel,
    step,
    checkInvariants(world: WorldState, invariants: readonly WorldInvariant[]): readonly WorldInvariantFailure[] {
      const failures: WorldInvariantFailure[] = [];
      for (const invariant of invariants) {
        const failure = invariant.check(world);
        if (failure !== null) failures.push(failure);
      }
      return failures;
    },
  };
}

/** Renders a command as the one line a shrunk counterexample should show. */
export function formatCommand<LocalMutation>(command: WorldCommand<LocalMutation>): string {
  switch (command.kind) {
    case "local_mutation":
      return `local_mutation(${String(command.clientId)}, ${JSON.stringify(command.mutation)})`;
    case "client_event":
      return `client_event(${String(command.clientId)}, ${describeClientEvent(command.event)})`;
    case "deliver":
      return `deliver(${String(command.messageId)})`;
    case "duplicate":
      return `duplicate(${String(command.messageId)} -> ${String(command.duplicateId)})`;
    case "drop":
      return `drop(${String(command.messageId)})`;
    case "advance_time":
      return `advance_time(${command.byMs})`;
    case "fire_timer":
      return `fire_timer(${String(command.clientId)}, ${String(command.timerId)})`;
    case "gc":
      return `gc(${String(command.scopeId)})`;
    case "restart_client":
      return `restart_client(${String(command.clientId)})`;
    case "checkpoint_client":
      return `checkpoint_client(${String(command.clientId)}, ${String(command.checkpointId)})`;
    case "rollback_client":
      return `rollback_client(${String(command.clientId)}, ${String(command.checkpointId)})`;
    case "clone_client":
      return `clone_client(${String(command.sourceClientId)} -> ${String(command.newClientId)})`;
    case "checkpoint_relay":
      return `checkpoint_relay(${String(command.backupId)})`;
    case "restore_relay":
      return `restore_relay(${String(command.backupId)}, epochs=${JSON.stringify(command.newEpochByScope)})`;
    case "schema_rollback":
      return `schema_rollback(${String(command.scopeId)}, v${String(command.schemaVersion)})`;
    case "upgrade_client_schema":
      return `upgrade_client_schema(${String(command.clientId)}, v${String(command.schemaVersion)})`;
    case "skew_client_clock":
      return `skew_client_clock(${String(command.clientId)}, ${command.deltaMs}ms)`;
    case "regress_relay_clock":
      return `regress_relay_clock(-${command.byMs}ms)`;
    case "inject_envelope":
      return `inject_envelope(${String(command.clientId)}, ${describeClientEnvelope(command.envelope)})`;
  }
}
