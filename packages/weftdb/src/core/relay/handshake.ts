import type { DeviceTxnSeq, HandshakeRequest, HandshakeResponse, WriterId } from "../protocol/index.ts";

import { applyAckWatermark } from "./commit.ts";
import { scopeKey, writerKey } from "./keys.ts";
import { applySchemaVerdict, schemaHandshake } from "./schema.ts";
import { asCreatorRowSeq, asDeviceTxnSeq, asWriterFence } from "./sequences.ts";
import type { RelayState, ScopeState, WriterState } from "./types.ts";

// §3.6 Handshake / writer-fence acquisition.

/**
 * §3.11 acknowledgement carried by a handshake.
 *
 * §3.1 lists `acknowledged_receipt_seq` among the state that serializes
 * through the relay write path, and §3.6 runs this handshake inside it. §3.11
 * names no carrier; it requires only
 * `acknowledged <= receipt_ack_seq <= processed_txn_seq` for the writer the
 * request names. Without this, a client that finalizes its work and stops
 * mutating never delivers its last watermark, because §3.2's fused form rides
 * on a push.
 *
 * `retired` is admitted: §3.11 has the old writer's terminal receipts still
 * being acknowledged during rotation. The epoch check is §5.17: an old-epoch
 * receipt is retained history, and a client the handshake is about to answer
 * `writer_state_diverged` does not decide its fate. The request carries no
 * fence, so acquisition stands in for one: a rolled-back clone that is not
 * taking authority cannot drop receipts a healthy copy has yet to finalize.
 * The schema verdict does not gate it, as in §3.7.
 *
 * `retiredWriter` is the rotation carrier, and it is admitted only for a
 * writer the relay has already retired. §2.12 forbids the client transmitting
 * that writer's records, so the handshake is all it has; and a client that has
 * moved off a writer holds no authority over one the relay still counts
 * active, so acquisition cannot stand in for a fence on that claim.
 */
function handshakeAck(state: RelayState, scope: ScopeState, req: HandshakeRequest): RelayState {
  const current = req.writer ?? null;
  const withCurrent =
    current === null
      ? state
      : applyHandshakeClaim(state, scope, current.writerId, current.receiptAckSeq, req.acquireWriterFence);
  // Absent reads as no claim, as an absent `acquireWriterFence` reads as not
  // acquiring. The body is untrusted input and a client may predate the field.
  const claim = req.retiredWriter ?? null;
  if (claim === null) return withCurrent;
  // §3.11 rotation. The client is no longer this writer, so acquisition cannot
  // stand in for a fence here; §3.7 has already retired it, and a writer the
  // relay still counts active is a claim this connection holds no authority
  // to make.
  const retired = state.writers[writerKey(scope.scopeId, claim.writerId)];
  if (retired === undefined || retired.status !== "retired") return withCurrent;
  return applyHandshakeClaim(withCurrent, scope, claim.writerId, claim.receiptAckSeq, req.acquireWriterFence);
}

function applyHandshakeClaim(
  state: RelayState,
  scope: ScopeState,
  writerId: WriterId,
  receiptAckSeq: DeviceTxnSeq,
  acquiring: boolean,
): RelayState {
  const writer = state.writers[writerKey(scope.scopeId, writerId)];
  if (writer === undefined || writer.epoch !== scope.epoch) return state;
  if (!acquiring && writer.status !== "retired") return state;
  if (receiptAckSeq <= 0 || receiptAckSeq <= writer.acknowledgedReceiptSeq || receiptAckSeq > writer.processedTxnSeq) {
    return state;
  }
  return applyAckWatermark(state, scope.scopeId, writerId, receiptAckSeq);
}

/**
 * §3.6 authority change runs inside the serialized relay write path: re-read
 * the scope, validate epoch/schema, re-read the writer, increment
 * `writer.fence`, commit, return the new fence. A competing mutation
 * serializes either before or after that authority change.
 *
 * Each `HandshakeResponse.disposition` below is derived from a rule cited
 * inline. Fence acquisition is driven by those rules.
 */
export function relayHandshake(
  state0: RelayState,
  scope0: ScopeState,
  req: HandshakeRequest,
  sessionId: HandshakeResponse["sessionId"],
  nowMs: number,
): { readonly state: RelayState; readonly response: HandshakeResponse } {
  const verdict = schemaHandshake(scope0, req.schemaVersion, req.schemaHash);
  const scope = applySchemaVerdict(scope0, verdict, req.schemaVersion, req.schemaHash);

  // The fence advance below reads the acknowledged record, so one writer
  // record carries both writes.
  const state = handshakeAck(state0, scope, req);
  const wk = req.writer === null ? null : writerKey(scope.scopeId, req.writer.writerId);
  const existing = wk === null ? undefined : state.writers[wk];

  // §3.7 a retired writer may not acquire another mutation fence; §3.18 an
  // old writer is automatically invalid in a new epoch. Neither may be
  // fenced, so the fence is left where it is and the client is told to
  // migrate writers.
  const writerBlocked = existing !== undefined && (existing.status === "retired" || existing.epoch !== scope.epoch);

  let writers = state.writers;
  let responseWriter: HandshakeResponse["writer"] = null;

  // §3.6: a handshake advances the fence only when it asks to. The schema
  // verdict has no say, because that coupling would lock a refused build out of
  // §3.13's scan and §3.7's retirement, which is what such a build needs.
  // `writerBlocked` still applies: §3.7 / §3.18 forbid fencing a retired
  // or wrong-epoch writer regardless.
  const acquiring = req.acquireWriterFence && !writerBlocked;

  if (req.writer !== null && wk !== null) {
    if (existing === undefined) {
      // §2.1 a writer belongs to exactly one epoch; its txn sequence begins
      // at 1. The client proposes the identity; the relay establishes the
      // record and issues fence 1 (§3.6 step 4).
      //
      // §3.6: only for an acquiring handshake. A record created at fence 0
      // would be a fence no client should hold, and `relayPush`'s equality
      // check would still accept it.
      if (!acquiring) {
        // Nothing established: report no writer rather than one the relay
        // has not created.
        responseWriter = null;
      } else {
        const created: WriterState = {
          scopeId: scope.scopeId,
          writerId: req.writer.writerId,
          installationId: req.installationId,
          epoch: scope.epoch,
          processedTxnSeq: asDeviceTxnSeq(0),
          acknowledgedReceiptSeq: asDeviceTxnSeq(0),
          maxCreatedRowSeq: asCreatorRowSeq(0),
          fence: asWriterFence(1),
          status: "active",
          lastSeenRelayMs: nowMs,
          openSlot: null,
        };
        writers = { ...writers, [wk]: created };
        responseWriter = handshakeWriterView(created, true);
      }
    } else if (!acquiring) {
      // Writer exists, client did not ask for authority: report current
      // state, advance nothing, revoke nothing (§2.2).
      responseWriter = handshakeWriterView(existing, false);
    } else {
      const fenced: WriterState = {
        ...existing,
        fence: asWriterFence(existing.fence + 1),
        lastSeenRelayMs: nowMs,
      };
      writers = { ...writers, [wk]: fenced };
      responseWriter = handshakeWriterView(fenced, true);
    }
  }

  // Priority order only (see the function note).
  const disposition: HandshakeResponse["disposition"] = (() => {
    // §7.6 a client whose schema identity the relay refuses may not proceed.
    if (!verdict.ok) return "schema_mismatch";
    // §3.5 / §5.16 across an epoch replacement nothing is comparable.
    if (req.cursorEpoch !== null && req.cursorEpoch !== scope.epoch) return "epoch_changed";
    // §3.7 / §3.18 recovery must restart from a new writer.
    if (writerBlocked) return "writer_state_diverged";
    // §5.7 the cursor has missed a hard purge; only a snapshot repairs it.
    if (req.lastRelaySeq !== null && req.lastRelaySeq < scope.tombstoneFloorSeq) {
      return "resync_required";
    }
    return "normal";
  })();

  return {
    state: {
      ...state,
      scopes: { ...state.scopes, [scopeKey(scope.scopeId)]: scope },
      writers,
    },
    response: {
      kind: "handshake",
      disposition,
      // §7.5. `disposition` says the client may not proceed; this says why,
      // so the application can distinguish "upgrade this build" from "an
      // operator has pinned a rollback" (§7.7) instead of queueing writes
      // in silence.
      schemaRefusal: verdict.ok ? null : verdict.error,
      sessionId,
      epoch: scope.epoch,
      schemaVersion: scope.schemaVersion,
      schemaHash: scope.schemaHash,
      schemaGeneration: scope.schemaGeneration,
      relaySeq: scope.relaySeq,
      tombstoneFloorSeq: scope.tombstoneFloorSeq,
      writer: responseWriter,
    },
  };
}

function handshakeWriterView(w: WriterState, fenceAcquired: boolean): HandshakeResponse["writer"] {
  return {
    writerId: w.writerId,
    writerFence: w.fence,
    fenceAcquired,
    processedTxnSeq: w.processedTxnSeq,
    acknowledgedReceiptSeq: w.acknowledgedReceiptSeq,
    maxCreatedRowSeq: w.maxCreatedRowSeq,
    status: w.status,
  };
}
