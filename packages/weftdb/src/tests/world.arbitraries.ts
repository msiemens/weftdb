/**
 * fast-check driving for the world model.
 *
 * `fc.commands` builds arbitraries up front and skips a command whose
 * `check(model)` fails. State-dependent validity: `deliver` naming an
 * in-flight message, `rollback_client` a real checkpoint, `fire_timer` a due
 * timer: would then burn most of the search budget on no-ops.
 *
 * `WorldCommandGenerator` chooses from currently enabled commands, so each
 * draw is valid by construction. fast-check shrinks the structureless `Draw`
 * integers; the command is re-derived from whatever state the shortened prefix
 * reached, so a shrunk draw list remains a valid, reproducible sequence.
 */

import fc from "fast-check";

import type { CheckpointId, ClientId, Epoch, MessageId, RequestId, SchemaVersion } from "../core/protocol/index.ts";
import type { ClientEvent } from "../core/client/index.ts";
import { formatCommand, type WorldCommand, type WorldCommandGenerator, type WorldState } from "./world.ts";
import {
  ALL_FIELDS,
  CLONE_CLIENT_IDS,
  EXACT_FIELDS,
  SCOPE_ID,
  UPGRADE_SCHEMA_HASH,
  UPGRADE_SCHEMA_VERSION,
  type DemoMutation,
} from "./world.fixtures.ts";

/**
 * One structureless unit of randomness. Four small integers so fast-check can
 * shrink each toward zero, and zero is a well-defined boring command in every
 * branch below.
 */
export interface Draw {
  readonly pick: number;
  readonly a: number;
  readonly b: number;
  readonly c: number;
}

export const drawArbitrary: fc.Arbitrary<Draw> = fc.record({
  pick: fc.integer({ min: 0, max: 999 }),
  a: fc.integer({ min: 0, max: 63 }),
  b: fc.integer({ min: 0, max: 63 }),
  c: fc.integer({ min: 0, max: 63 }),
});

/**
 * `size: "max"` is required. fast-check sizes collections from a global
 * `baseSize` (default `"small"`), not from `maxLength`, so
 * `fc.array(x, { maxLength: 40 })` averages about 4 elements and never exceeds
 * 10. The witness sweep needs traces long enough to reach the states the
 * invariants talk about; short traces would report those states as unreached.
 */
export function drawsArbitrary(maxLength: number): fc.Arbitrary<readonly Draw[]> {
  return fc.array(drawArbitrary, { minLength: 1, maxLength, size: "max" });
}

const VALUES: readonly string[] = ["", "NULL", "alpha", "beta", "gamma"];

interface Choice<LocalMutation> {
  readonly weight: number;
  readonly build: () => WorldCommand<LocalMutation>;
}

function pickFrom<T>(items: readonly T[], n: number): T {
  return items[n % items.length];
}

function clientKeys(world: WorldState): readonly string[] {
  return Object.keys(world.clients).sort();
}

/**
 * §5.16. A restore must mint a fresh epoch. The new epoch extends the
 * currently selected one, which is always the most recently minted, so an
 * extension has never been used: no counter in `WorldState`.
 *
 * The world applies exactly the epochs the command supplies, so a restore
 * that omits one is still representable. This generator always supplies one:
 * a restore without a fresh epoch violates §5.16 in the command rather than
 * in the protocol, and would fail §8.19 for a reason that is not a defect.
 */
function freshEpochs(world: WorldState, salt: number): Record<string, Epoch> {
  const out: Record<string, Epoch> = {};
  for (const key of Object.keys(world.relay.scopes).sort()) {
    const current = String(world.relay.scopes[key].epoch);
    out[key] = `${current}/${salt}` as Epoch;
  }
  return out;
}

function duplicateIdFor(world: WorldState, messageId: MessageId): MessageId {
  const prefix = `dup:${String(messageId)}:`;
  let n = 0;
  while (world.network.some((m) => String(m.id) === `${prefix}${n}`)) n += 1;
  return `${prefix}${n}` as MessageId;
}

/**
 * Biased toward contention. §4.9 `merge_required` and §4.7 `stamp_too_low` :
 * the receipts that make §6.4 suffix repair and §3.20 abort reachable: need
 * two writers editing the same field of the same row, at least one without
 * having pulled the other's write. An even spread authors almost only
 * conflict-free traffic.
 *
 * The bias is in the generator only. Un-contended shapes stay reachable
 * through the `draw.b % 4 === 0` branch.
 */
function mutationFrom(draw: Draw): DemoMutation {
  const contended = draw.b % 4 !== 0;
  const targetIndex = contended ? 0 : draw.b;
  // The diff3-declared field: an exact-base edit produces `merge_required`;
  // an LWW set just wins or loses on stamp order.
  const field = contended ? EXACT_FIELDS[0] : pickFrom(ALL_FIELDS, draw.b);
  const value = pickFrom(VALUES, draw.c);
  switch (draw.a % 8) {
    case 0:
      return { kind: "create_row", field: pickFrom(ALL_FIELDS, draw.b), value };
    case 1:
    case 2:
    case 3:
    case 4:
      return { kind: "exact_edit", targetIndex, field, value };
    case 5:
      return { kind: "set_field", targetIndex, field, value };
    case 6:
      return { kind: "delete_row", targetIndex };
    default:
      return { kind: "restore_row", targetIndex };
  }
}

function clientEventFrom(world: WorldState, clientId: ClientId, draw: Draw): ClientEvent {
  const nowMs = world.nowMs;
  // §5.1 admits a response per protocol phase, so several carriers may be
  // open; the draw picks which one to time out.
  const open = Object.values(world.clients[String(clientId)].ephemeral.carriers).filter((c) => c !== undefined);
  const carrier = open.length === 0 ? null : open[draw.c % open.length];
  switch (draw.b % 5) {
    case 0:
      return { kind: "wake_sync", nowMs };
    case 1:
      return { kind: "transport_offline", nowMs };
    case 2:
      return { kind: "transport_online", nowMs };
    case 3:
      return { kind: "durable_local_state_changed", nowMs };
    default:
      // §5.2: closing a carrier does not cancel a request. Timeout of the
      // request the client is waiting on, or of an unknown id, are both
      // reachable because `activeCarrier` is often null.
      return {
        kind: "request_timeout",
        requestId: carrier === null ? (`req:phantom:${draw.c}` as RequestId) : carrier.requestId,
        nowMs,
      };
  }
}

/**
 * Enabled-command table. Every entry is valid in the state it is offered in.
 * Delivery is weighted far above disruptions: §3.17 writer migration is five
 * responses that must all be admitted under one session, and a
 * `restart_client` or `rollback_client` anywhere in it drops the session.
 * Disruptions stay reachable (and the §8.11/§8.19/§8.34 negatives still fire);
 * the ratio is where the search budget goes, not what is checked.
 */
export function enabledCommands(world: WorldState, draw: Draw): readonly Choice<DemoMutation>[] {
  const out: Choice<DemoMutation>[] = [];
  const clients = clientKeys(world);
  if (clients.length === 0) return out;

  const clientId = pickFrom(clients, draw.a) as ClientId;

  out.push({
    weight: 22,
    build: () => ({
      kind: "local_mutation",
      clientId,
      mutation: mutationFrom(draw),
    }),
  });

  out.push({
    weight: 14,
    build: () => ({
      kind: "client_event",
      clientId,
      event: clientEventFrom(world, clientId, draw),
    }),
  });

  if (world.network.length > 0) {
    const message = pickFrom(world.network, draw.b);
    // Reordering is free: `deliver` may name any in-flight message, not the
    // oldest, so late arrival needs no separate command.
    out.push({ weight: 62, build: () => ({ kind: "deliver", messageId: message.id }) });
    out.push({ weight: 3, build: () => ({ kind: "drop", messageId: message.id }) });
    out.push({
      weight: 3,
      build: () => ({
        kind: "duplicate",
        messageId: message.id,
        duplicateId: duplicateIdFor(world, message.id),
      }),
    });
  }

  out.push({ weight: 8, build: () => ({ kind: "advance_time", byMs: 1 + draw.c * 250 }) });

  const dueTimers = world.timers.filter((t) => t.dueAtMs <= world.nowMs);
  if (dueTimers.length > 0) {
    const timer = pickFrom(dueTimers, draw.b);
    out.push({
      weight: 14,
      build: () => ({
        kind: "fire_timer",
        clientId: timer.clientId,
        timerId: timer.timerId,
      }),
    });
  }

  out.push({ weight: 3, build: () => ({ kind: "gc", scopeId: SCOPE_ID }) });

  // §3.13's fenced scan begins on a restart with unresolved intent, and §3.17
  // migration follows it: so restart cannot be removed, only thinned. It is
  // also the command most likely to abort the procedure it started.
  out.push({ weight: 3, build: () => ({ kind: "restart_client", clientId }) });

  const checkpointId = `ck${draw.c % 3}` as CheckpointId;
  out.push({
    weight: 2,
    build: () => ({ kind: "checkpoint_client", clientId, checkpointId }),
  });

  // Only offer a rollback for a checkpoint that exists and belongs to this
  // client; restoring another client's database is `clone_client`.
  const ownCheckpoints = Object.keys(world.clientCheckpoints)
    .sort()
    .filter((k) => String(world.clientCheckpoints[k].state.durable.clientId) === String(clientId));
  if (ownCheckpoints.length > 0) {
    const chosen = pickFrom(ownCheckpoints, draw.c) as CheckpointId;
    out.push({
      weight: 3,
      build: () => ({ kind: "rollback_client", clientId, checkpointId: chosen }),
    });
  }

  const freeCloneIds = CLONE_CLIENT_IDS.filter(
    (id) => !Object.prototype.hasOwnProperty.call(world.clients, String(id)),
  );
  if (freeCloneIds.length > 0) {
    const newClientId = pickFrom(freeCloneIds, draw.c);
    out.push({
      weight: 4,
      build: () => ({
        kind: "clone_client",
        sourceClientId: clientId,
        newClientId,
      }),
    });
  }

  const backupId = `bk${draw.c % 2}`;
  out.push({ weight: 5, build: () => ({ kind: "checkpoint_relay", backupId }) });

  const backups = Object.keys(world.relayBackups).sort();
  if (backups.length > 0) {
    const chosen = pickFrom(backups, draw.c);
    out.push({
      weight: 4,
      build: () => ({
        kind: "restore_relay",
        backupId: chosen,
        newEpochByScope: freshEpochs(world, draw.b),
      }),
    });
  }

  const scope = Object.prototype.hasOwnProperty.call(world.relay.scopes, String(SCOPE_ID))
    ? world.relay.scopes[String(SCOPE_ID)]
    : null;
  if (scope !== null) {
    const registered = Object.keys(scope.schemaRegistry).sort();
    if (registered.length > 0) {
      const versionKey = pickFrom(registered, draw.c);
      out.push({
        weight: 4,
        build: () => ({
          kind: "schema_rollback",
          scopeId: SCOPE_ID,
          schemaVersion: Number(versionKey) as SchemaVersion,
          // §7.5: the registry is what a rollback target must agree with.
          // The current selection can lag a rollback that is already
          // registered.
          schemaHash: scope.schemaRegistry[versionKey].hash,
        }),
      });
    }
  }

  // §7.3: one device's application is upgraded to the other build. Weighted
  // low: once it fires, the rest of the trace sits in §7.5 refusal states and
  // crowds out ordinary sync coverage.
  const upgradable = Object.keys(world.clients)
    .sort()
    .filter((key) => world.clients[key].durable.schemaVersion !== UPGRADE_SCHEMA_VERSION);
  if (upgradable.length > 0) {
    const clientKey = pickFrom(upgradable, draw.c);
    out.push({
      weight: 1,
      build: () => ({
        kind: "upgrade_client_schema",
        clientId: clientKey as ClientId,
        schemaVersion: UPGRADE_SCHEMA_VERSION,
        schemaHash: UPGRADE_SCHEMA_HASH,
      }),
    });
  }

  return out;
}

export const worldCommandGenerator: WorldCommandGenerator<DemoMutation, Draw> = {
  next(world: WorldState, random: Draw): WorldCommand<DemoMutation> {
    const choices = enabledCommands(world, random);
    if (choices.length === 0) {
      // Only reachable in a world with no clients, which the fixtures never
      // build. `advance_time(0)` is the identity command.
      return { kind: "advance_time", byMs: 0 };
    }
    const total = choices.reduce((sum, c) => sum + c.weight, 0);
    let n = random.pick % total;
    for (const choice of choices) {
      if (n < choice.weight) return choice.build();
      n -= choice.weight;
    }
    return choices[choices.length - 1].build();
  },
};

export { formatCommand };
