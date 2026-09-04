import type { PushRequest, PushResponse, WriterId } from "../protocol/index.ts";

import { abortStaged, evalAttempt, reject } from "./attempt.ts";
import { applyAckWatermark, commitAttempt, outcomeTerminal, stagedOutcome } from "./commit.ts";
import { receiptKey, writerKey } from "./keys.ts";
import type { RelayConfig, RelayState, ScopeState, WriterAuthority } from "./types.ts";

//
// §3.2 The serialized relay push path.
//
// Everything below runs inside one serialized write transaction (§3.1), so
// "re-read and revalidate after write serialization" holds by construction:
// there is no pre-lock read.

export function authOf(state: RelayState, scope: ScopeState, writerId: WriterId): WriterAuthority {
  const writer = state.writers[writerKey(scope.scopeId, writerId)] ?? null;
  return {
    known: writer !== null,
    writer,
    epoch: scope.epoch,
    schemaGeneration: scope.schemaGeneration,
  };
}

export interface PushOutcome {
  readonly state: RelayState;
  readonly response: PushResponse;
}

const pushError = (
  state: RelayState,
  disposition: Extract<PushResponse, { kind: "push_protocol_error" }>["disposition"],
  detail: string | null = null,
): PushOutcome => ({
  state,
  response: { kind: "push_protocol_error", disposition, detail },
});

/**
 * Authority is read from the state being committed to, which is "re-read after
 * serialization".
 */
export function relayPush(
  state: RelayState,
  scope: ScopeState,
  req: PushRequest,
  config: RelayConfig,
  nowMs: number,
): PushOutcome {
  return relayPushWith(state, scope, authOf(state, scope, req.attempt.writerId), true, req, config, nowMs);
}

export function relayPushWith(
  state0: RelayState,
  scope0: ScopeState,
  auth: WriterAuthority,
  recheckReceipts: boolean,
  req: PushRequest,
  config: RelayConfig,
  nowMs: number,
): PushOutcome {
  const body = req.attempt;
  const scopeId = scope0.scopeId;
  const writerId = body.writerId;
  const wk = writerKey(scopeId, writerId);
  const rk = receiptKey(scopeId, writerId, body.deviceTxnSeq, body.attemptNo);

  if (!auth.known || auth.writer === null) {
    return pushError(state0, "unknown_writer");
  }
  const authorityWriter = auth.writer;

  // ---- §3.2 / §3.11 acknowledgement carried by this request ----
  // Protocol-control state on the write path: validate current writer
  // authority and commit BEFORE the receipt window is evaluated, because §3.11
  // applies the window "after applying any valid acknowledgement carried by
  // the current fenced session". §2.2: a stale-fence request may retrieve a
  // receipt but must not create any new state transition.
  const committingWriterPreAck = state0.writers[wk] ?? authorityWriter;
  const ackValid =
    req.receiptAckSeq > 0 &&
    req.receiptAckSeq > committingWriterPreAck.acknowledgedReceiptSeq &&
    req.receiptAckSeq <= committingWriterPreAck.processedTxnSeq &&
    req.writerFence === committingWriterPreAck.fence &&
    committingWriterPreAck.status !== "retired" &&
    committingWriterPreAck.epoch === auth.epoch;
  const state = ackValid ? applyAckWatermark(state0, scopeId, writerId, req.receiptAckSeq) : state0;
  const committingWriterPostAck = state.writers[wk] ?? authorityWriter;

  // ---- §3.8 attempt receipt lookup, repeated under serialization ----
  // §2.2: an older-fence request may retrieve an existing receipt but must
  // not create any new state transition, so lookup precedes the fence check.
  //
  // Lookup reads the pre-acknowledgement state so a request that both
  // retries an attempt and acknowledges through it still gets its own
  // receipt back. The ack is committed either way: §3.2 lets the fast path
  // answer immediately only when it is NOT advancing control state, and
  // `state` already includes that advancement.
  const stored = recheckReceipts ? state0.receipts[rk] : undefined;
  if (stored !== undefined) {
    // §3.3 duplicate-request linearization: return the stored receipt
    // without re-executing.
    if (stored.attemptHash === req.attemptHash) {
      return { state, response: { kind: "push_receipt", receipt: stored } };
    }
    // §3.8: one (writer, device_txn_seq, attempt_no) binds to only one hash.
    return {
      state,
      response: {
        kind: "attempt_identity_conflict",
        writerId,
        deviceTxnSeq: body.deviceTxnSeq,
        attemptNo: body.attemptNo,
        storedTxnId: stored.txnId,
        storedAttemptHash: stored.attemptHash,
      },
    };
  }

  // Guard order is fixed and model-verified; each refusal is a non-outcome
  // error: no receipt, slot untouched (§3.10).
  if (authorityWriter.status === "retired") return pushError(state, "writer_retired"); // §3.7
  if (authorityWriter.epoch !== auth.epoch || body.authoredEpoch !== auth.epoch) {
    return pushError(state, "epoch_changed"); // §3.5
  }
  if (req.writerFence !== authorityWriter.fence) {
    return pushError(state, "stale_writer_fence"); // §2.2, §3.4
  }
  if (body.authoredSchemaGeneration !== auth.schemaGeneration) {
    return pushError(state, "schema_generation_changed"); // §3.5, §7.6
  }
  if (body.deviceTxnSeq <= authorityWriter.processedTxnSeq) {
    return pushError(state, "slot_already_terminal"); // §3.9 TERMINAL is absorbing
  }
  if (body.deviceTxnSeq > authorityWriter.processedTxnSeq + 1) {
    return pushError(state, "missing_predecessor"); // §2.3
  }

  // ---- §3.8 writer-slot logical identity and attempt progression ----
  // Serialized slot state is the whole rule. A bound slot accepts only its
  // own logical transaction and that slot's next attempt number. A stale
  // attempt at an already-evaluated number never reaches here (the exact
  // attempt key above returns the stored receipt or an identity conflict);
  // an attempt that skips ahead fails the successor test.
  const bound = authorityWriter.openSlot;
  if (bound !== null) {
    if (body.txnId !== bound.txnId) return pushError(state, "slot_identity_conflict");
    if (body.attemptNo !== bound.attemptNo + 1) {
      return pushError(state, "invalid_attempt_progression");
    }
  } else if (
    // ---- §3.11 terminal receipt window, only when opening a slot ----
    // An already-open retryable slot may still terminalize; otherwise a
    // full window could deadlock it.
    //
    // Window is measured against the post-acknowledgement writer record,
    // per §3.11 "after applying any valid acknowledgement carried by the
    // current fenced session". Measured on the post-acknowledgement writer,
    // not the pre-acknowledgement snapshot.
    committingWriterPostAck.processedTxnSeq - committingWriterPostAck.acknowledgedReceiptSeq >=
    config.limits.maxUnackedTerminalSlotsPerWriter
  ) {
    return pushError(state, "receipt_window_full");
  }

  // Evaluation reads the committing state. §2.6's creator-row watermark is
  // state, so the authority snapshot cannot supply it.
  const st0 =
    body.kind === "abort"
      ? abortStaged(scope0, committingWriterPostAck.maxCreatedRowSeq, body.reason)
      : evalAttempt(
          state,
          scope0,
          body.ops,
          writerId,
          committingWriterPostAck.maxCreatedRowSeq,
          config,
          body.protocolVersion,
        );

  // §3.11 structural ceiling. The slot already holds `rcap` retryable
  // receipts, so this evaluation is the last permitted: a would-be-retryable
  // result becomes terminal instead. It applies no domain mutation, as the
  // retryable outcome it replaces would not have. A commit still commits;
  // an ordinary terminal rejection or abort still stands.
  const atCeiling = (bound?.retryableCount ?? 0) >= config.limits.maxRetryableReceiptsPerSlot;
  const st =
    atCeiling && !outcomeTerminal(stagedOutcome(st0)) ? reject(st0, "protocol_retry_cap_exceeded", null, null) : st0;

  const next = commitAttempt(
    state,
    scope0,
    committingWriterPostAck,
    {
      writerId,
      deviceTxnSeq: body.deviceTxnSeq,
      txnId: body.txnId,
      attemptNo: body.attemptNo,
      attemptHash: req.attemptHash,
    },
    st,
    nowMs,
  );
  return {
    state: next,
    response: { kind: "push_receipt", receipt: next.receipts[rk] },
  };
}
