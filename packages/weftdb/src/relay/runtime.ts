/** Production glue around the deterministic relay protocol core. */

import type {
  AuthContext,
  RelayEffect,
  RelayEvent,
  RelayProtocol,
  RelayState,
  RelayTransition,
} from "../core/relay/index.ts";
import { scopeKey } from "../core/relay/index.ts";
import type {
  ClientEnvelope,
  ClientId,
  RelayEnvelope,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  SessionId,
} from "../core/protocol/index.ts";
import type { LinearizableStore } from "./persistence/index.ts";

export interface Authenticator<Credential = unknown> {
  authenticate(credential: Credential): Promise<AuthContext>;
}

/**
 * §5.1: the core must not generate identity. A reused `session_id` can admit
 * a superseded carrier as current.
 */
export interface SessionIdMinter {
  mint(): SessionId;
}

export interface RelayRuntimeDependencies<Credential = unknown> {
  readonly core: RelayProtocol;
  readonly store: LinearizableStore;
  readonly authenticator: Authenticator<Credential>;
  readonly sessions: SessionIdMinter;
  nowMs(): number;
  /**
   * §5.22, after commit, when the scope's `server_seq` advanced. `clientId` is
   * the request that moved it, so a transport can attribute the advance rather
   * than hold shared state across interleaved connections. Which connections
   * to tell is the transport's question; a request/response transport supplies
   * nothing here.
   */
  onAdvance?(scopeId: ScopeId, clientId: ClientId): void;
}

export interface AuthenticatedInboundEnvelope<Credential = unknown> {
  readonly clientId: ClientId;
  readonly credential: Credential;
  readonly envelope: ClientEnvelope;
}

export interface RelayResponseSink {
  send(clientId: ClientId, envelope: RelayEnvelope): Promise<void>;
}

/**
 * Whether the request must run inside `writeSerialized` (§3.1).
 * Treating a write as a read evaluates authority outside the serialized
 * transaction (§8.1); treating a read as a write only costs concurrency.
 * Handshake is a write because §3.6 acquires a writer fence.
 */
function mayChangeState(envelope: ClientEnvelope): boolean {
  if (envelope.kind === "handshake_envelope") return true;
  switch (envelope.body.kind) {
    case "pull":
    case "snapshot":
    case "txn_status":
      return false;
    default:
      return true;
  }
}

function asWrite(t: RelayTransition): { readonly nextState: RelayState; readonly result: readonly RelayEffect[] } {
  return { nextState: t.state, result: t.effects };
}

/** No connection caused a sweep, so every connection on the scope hears it. */
const NO_MOVER = "" as ClientId;

/**
 * Best-effort scope for diagnostics. `decodeClientEnvelope` only checks
 * `kind`/`requestId`, so this must not throw: it runs before `handle` and
 * outside any `try`/`catch`.
 */
export function envelopeScope(envelope: ClientEnvelope): ScopeId | undefined {
  return envelope.kind === "handshake_envelope" ? envelope.body?.scopeId : envelope.scopeId;
}

/**
 * §5.22 is owed only when `server_seq` moved, the same condition that
 * allocates one (§4.1). A handshake, a terminal rejection, and an attempt whose
 * every candidate lost all leave it where it was.
 */
function advancedScope(
  before: Readonly<RelayState>,
  after: Readonly<RelayState>,
  scopeId: ScopeId | undefined,
): ScopeId | null {
  if (scopeId === undefined) return null;
  const key = scopeKey(scopeId);
  const was = before.scopes[key]?.relaySeq;
  const now = after.scopes[key]?.relaySeq;
  if (now === undefined) return null;
  return was === undefined || Number(now) > Number(was) ? scopeId : null;
}

export class RelayRuntime<Credential = unknown> {
  readonly deps: RelayRuntimeDependencies<Credential>;

  constructor(deps: RelayRuntimeDependencies<Credential>) {
    this.deps = deps;
  }

  /**
   * Authenticates outside the store transaction so credential checks do not
   * serialize other clients. Effects are sent only after commit: a receipt
   * delivered before persist would make a §3.3 retry look like a first attempt.
   */
  async handle(inbound: AuthenticatedInboundEnvelope<Credential>, responses: RelayResponseSink): Promise<void> {
    const auth = await this.deps.authenticator.authenticate(inbound.credential);
    const nowMs = this.deps.nowMs();
    const sessionId = this.deps.sessions.mint();

    const run = (state: Readonly<RelayState>) =>
      this.deps.core.step(state, {
        kind: "receive_authenticated",
        clientId: inbound.clientId,
        auth,
        envelope: inbound.envelope,
        nowMs,
        sessionId,
      });

    let effects: readonly RelayEffect[];
    let advanced: ScopeId | null = null;
    if (mayChangeState(inbound.envelope)) {
      effects = await this.deps.store.writeSerialized((state) => {
        const transition = run(state);
        // Compared inside the serialized transaction (§3.1).
        advanced = advancedScope(state, transition.state, envelopeScope(inbound.envelope));
        return asWrite(transition);
      });
    } else {
      effects = await this.deps.store.readSnapshot((state) => run(state).effects);
    }

    await this.dispatch(effects, responses);
    // After dispatch, or a client would pull against a cursor its own response
    // was about to move.
    if (advanced !== null) this.deps.onAdvance?.(advanced, inbound.clientId);
  }

  /**
   * §6.8 GC: a state-changing transition on the same write boundary.
   * The runtime only decides when to offer a sweep; the core declines while
   * `gcClockStatus` is paused (§6.6).
   */
  async gc(scopeId: ScopeId): Promise<void> {
    // §4.2: a sweep that purges allocates a sequence, so it owes §5.22 the
    // same as a committed attempt. Nothing pushed it, so there is no mover.
    let advanced: ScopeId | null = null;
    await this.deps.store.writeSerialized((state) => {
      const transition = this.deps.core.step(state, { kind: "gc", scopeId, nowMs: this.deps.nowMs() });
      advanced = advancedScope(state, transition.state, scopeId);
      return asWrite(transition);
    });
    if (advanced !== null) this.deps.onAdvance?.(advanced, NO_MOVER);
  }

  /**
   * §7.7 schema rollback: authority-changing, so it uses the same serialized
   * boundary as other writes (§7.5). The core requires an already-registered
   * (version, hash) pair and pins the selection.
   */
  async rollbackSchema(scopeId: ScopeId, schemaVersion: SchemaVersion, schemaHash: SchemaHash): Promise<void> {
    await this.writeStep((nowMs) => ({
      kind: "operator_schema_rollback",
      scopeId,
      schemaVersion,
      schemaHash,
      nowMs,
    }));
  }

  /** Runs a state-changing admin transition and discards its effects. */
  private async writeStep(makeEvent: (nowMs: number) => RelayEvent): Promise<void> {
    const nowMs = this.deps.nowMs();
    await this.deps.store.writeSerialized((state) => asWrite(this.deps.core.step(state, makeEvent(nowMs))));
  }

  /**
   * Delivery failure does not roll back committed state. A missed response is
   * retried and §3.3 returns the stored receipt instead of re-executing.
   */
  private async dispatch(effects: readonly RelayEffect[], responses: RelayResponseSink): Promise<void> {
    for (const effect of effects) {
      await responses.send(effect.clientId, effect.envelope);
    }
  }
}
