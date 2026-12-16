/**
 * Relay pure protocol semantics. Time, identity, and the two primitives the
 * relay cannot compute (canonical value digests, row-uid decoding) arrive as
 * parameters supplied by the caller.
 */

import type {
  ClientId,
  Epoch,
  RelayEnvelope,
  RelaySeq,
  ScopeId,
  SessionRelayBody,
  TombstoneSeq,
} from "../protocol/index.ts";

import { relayGc } from "./gc.ts";
import { relayHandshake } from "./handshake.ts";
import { scopeKey } from "./keys.ts";
import { relayPull } from "./pull.ts";
import { relayPush } from "./push.ts";
import { relayRetireWriter } from "./retirement.ts";
import { relaySnapshot } from "./snapshot.ts";
import { relayTxnStatus } from "./status.ts";
import type {
  RelayConfig,
  RelayEffect,
  RelayEvent,
  RelayLimits,
  RelayProtocol,
  RelayState,
  RelayTransition,
  ScopeState,
} from "./types.ts";

const unchanged = (state: RelayState): RelayTransition => ({
  state,
  effects: [],
  changedRelayState: false,
});

// §6.6 `safe_server_time_ms` is a monotone relay clock; it never moves
// backward, so an implausible backward jump cannot make a tombstone eligible
// early. Advanced from the event's `nowMs` at the head of any scope transition.

/** Empty scope as the first handshake finds it. */
function newScope(scopeId: ScopeId, epoch: Epoch, nowMs: number): ScopeState {
  return {
    scopeId,
    epoch,
    relaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    safeRelayTimeMs: nowMs,
    gcClockStatus: "ok",
    fields: {},
    rows: {},
  };
}

function withRelayTime(scope: ScopeState, nowMs: number, limits: RelayLimits): ScopeState {
  if (nowMs <= scope.safeRelayTimeMs) return scope;
  if (nowMs - scope.safeRelayTimeMs > limits.maxRelayClockJumpMs) {
    return scope.gcClockStatus === "paused_clock_anomaly" ? scope : { ...scope, gcClockStatus: "paused_clock_anomaly" };
  }
  return { ...scope, safeRelayTimeMs: nowMs, gcClockStatus: "ok" };
}

export function createRelayProtocol(config: RelayConfig): RelayProtocol {
  const send = (clientId: ClientId, envelope: RelayEnvelope): RelayEffect => ({
    kind: "send",
    clientId,
    envelope,
  });

  return {
    step(state: RelayState, event: RelayEvent): RelayTransition {
      switch (event.kind) {
        case "gc": {
          const scope0 = state.scopes[scopeKey(event.scopeId)];
          if (scope0 === undefined) return unchanged(state);
          const scope = withRelayTime(scope0, event.nowMs, config.limits);
          // Preserve identity when the clock did not advance, so a tick that
          // purges nothing reports `changedRelayState: false`. Rebuilding
          // unconditionally makes `next !== state` on every tick and would
          // put a production adapter into a write transaction while idle.
          const withTime: RelayState =
            scope === scope0 ? state : { ...state, scopes: { ...state.scopes, [scopeKey(event.scopeId)]: scope } };
          const next = relayGc(withTime, scope, config.limits.tombstoneTtlMs);
          return { state: next, effects: [], changedRelayState: next !== state };
        }

        case "receive_authenticated": {
          const envelope = event.envelope;
          const scopeId = envelope.kind === "handshake_envelope" ? envelope.body.scopeId : envelope.scopeId;

          // Transport-layer authorization, ahead of every protocol read: the
          // relay must not disclose or mutate a scope the subject does not
          // hold.
          if (!event.auth.authorizedScopes.has(scopeId)) {
            const detail = `${event.auth.subject} is not authorized for scope ${scopeId}`;
            return {
              state,
              effects: [
                send(
                  event.clientId,
                  envelope.kind === "handshake_envelope"
                    ? {
                        kind: "handshake_envelope",
                        requestId: envelope.requestId,
                        body: { kind: "handshake_refused", disposition: "scope_forbidden", detail },
                      }
                    : {
                        kind: "session_envelope",
                        scopeId,
                        sessionId: envelope.sessionId,
                        requestId: envelope.requestId,
                        body: {
                          kind: "push_protocol_error",
                          disposition: "scope_forbidden",
                          detail,
                        } satisfies SessionRelayBody,
                      },
                ),
              ],
              changedRelayState: false,
            };
          }

          // §5.1 Only a handshake creates a scope.
          const existing = state.scopes[scopeKey(scopeId)];
          const scope0 =
            existing ??
            (envelope.kind === "handshake_envelope"
              ? newScope(scopeId, config.mintEpoch(scopeId), event.nowMs)
              : undefined);
          if (scope0 === undefined) return unchanged(state);
          const scope = withRelayTime(scope0, event.nowMs, config.limits);
          // Identity preservation is only for a scope already in state; a
          // scope created just above is not in it yet, and `scope === scope0`
          // is true whenever the clock did not also advance.
          const timed: RelayState =
            scope === scope0 && existing !== undefined
              ? state
              : { ...state, scopes: { ...state.scopes, [scopeKey(scopeId)]: scope } };

          if (envelope.kind === "handshake_envelope") {
            const { state: next, response } = relayHandshake(timed, scope, envelope.body, event.sessionId, event.nowMs);
            return {
              state: next,
              effects: [
                send(event.clientId, {
                  kind: "handshake_envelope",
                  requestId: envelope.requestId,
                  body: response,
                }),
              ],
              changedRelayState: next !== state,
            };
          }

          const reply = (body: SessionRelayBody): RelayEnvelope => ({
            kind: "session_envelope",
            scopeId,
            sessionId: envelope.sessionId,
            requestId: envelope.requestId,
            body,
          });

          // Every session request reduces to "state after handling, and the
          // response to send". A read returns `timed` unchanged; a write
          // returns whatever it mutated to.
          const respond = (next: RelayState, response: SessionRelayBody): RelayTransition => ({
            state: next,
            effects: [send(event.clientId, reply(response))],
            changedRelayState: next !== state,
          });

          switch (envelope.body.kind) {
            case "push": {
              const { state: next, response } = relayPush(timed, scope, envelope.body, config, event.nowMs);
              return respond(next, response);
            }
            case "pull":
              return respond(timed, relayPull(timed, scope, envelope.body));
            case "snapshot":
              return respond(timed, relaySnapshot(timed, scope));
            case "txn_status":
              return respond(timed, relayTxnStatus(timed, scope, envelope.body));
            case "retire_writer": {
              const { state: next, response } = relayRetireWriter(timed, scope, envelope.body, event.nowMs);
              return respond(next, response);
            }
          }
        }
      }
    },
  };
}
