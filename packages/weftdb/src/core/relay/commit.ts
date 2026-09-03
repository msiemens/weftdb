import { without } from "../shared/index.ts";

import type {
  AttemptHash,
  AttemptNo,
  AttemptOutcome,
  AttemptReceipt,
  DeviceTxnSeq,
  ScopeId,
  TxnId,
  WriterId,
} from "../protocol/index.ts";

import { registerChanged, type StagedState } from "./attempt.ts";
import { indexAdd, receiptKey, receiptPrefix, scopeKey, writerKey } from "./keys.ts";
import { asDeviceTxnSeq, asRelaySeq } from "./sequences.ts";
import type { OpenSlotBinding, RelayState, ScopeState, WriterState } from "./types.ts";

// §3.8 / §3.10 / §4.1 Commit the evaluated attempt.

export function stagedOutcome(st: StagedState): AttemptOutcome {
  if (st.failure !== null) return st.failure;
  return {
    kind: "committed",
    changedCurrentState: registerChanged(st),
    opDispositions: st.dispositions,
  };
}

export function outcomeTerminal(outcome: AttemptOutcome): boolean {
  switch (outcome.kind) {
    case "committed":
    case "rejected":
    case "aborted":
      return true;
    // §3.10 retryable set is exhaustively these three: retryable only when
    // another attempt in the same logical writer slot could repair it.
    // A liveness conflict (§4.5) is a deterministic adjudication, so it
    // is terminal.
    case "merge_required":
    case "clock_skew":
    case "stamp_too_low":
      return false;
  }
}

export function commitAttempt(
  state: RelayState,
  scope: ScopeState,
  writer: WriterState,
  attempt: {
    readonly writerId: WriterId;
    readonly deviceTxnSeq: DeviceTxnSeq;
    readonly txnId: TxnId;
    readonly attemptNo: AttemptNo;
    readonly attemptHash: AttemptHash;
  },
  st: StagedState,
  nowMs: number,
): RelayState {
  const outcome = stagedOutcome(st);
  const terminal = outcomeTerminal(outcome);
  const committedChange = registerChanged(st) && st.failure === null;
  const relaySeq = asRelaySeq(scope.relaySeq + 1);

  const receipt: AttemptReceipt = {
    scopeId: scope.scopeId,
    writerId: attempt.writerId,
    deviceTxnSeq: attempt.deviceTxnSeq,
    txnId: attempt.txnId,
    attemptNo: attempt.attemptNo,
    attemptHash: attempt.attemptHash,
    outcomeEpoch: scope.epoch,
    terminal,
    outcome,
    // §5.5 the head this evaluation saw: newly allocated sequence if
    // authoritative state changed, else the existing head. Either way it is
    // the cursor the client must reach before its shadow reflects this
    // outcome. Finalizing a losing candidate on "changed nothing" is unsound
    // because the winner it lost to may have landed after the client's last pull.
    outcomeRelaySeq: committedChange ? relaySeq : scope.relaySeq,
  };

  const openSlot: OpenSlotBinding | null = terminal
    ? // §3.8 terminal clears the binding.
      null
    : // §3.8 a retryable outcome (re)binds the slot; §3.11 charges the
      // retryable-attempt budget.
      {
        txnId: attempt.txnId,
        attemptNo: attempt.attemptNo,
        attemptHash: attempt.attemptHash,
        retryableCount: (writer.openSlot?.retryableCount ?? 0) + 1,
      };

  const nextWriter: WriterState = {
    ...writer,
    // §3.10 a terminal outcome advances processed_txn_seq by exactly one.
    processedTxnSeq: terminal ? asDeviceTxnSeq(writer.processedTxnSeq + 1) : writer.processedTxnSeq,
    // §2.6 watermark advances only on a transaction that applied; it
    // survives tombstone GC, so a purged UID can never be recreated.
    maxCreatedRowSeq: st.failure === null ? st.maxCreatedRowSeq : writer.maxCreatedRowSeq,
    openSlot,
    lastSeenRelayMs: nowMs,
  };

  const wk = writerKey(scope.scopeId, attempt.writerId);
  const rk = receiptKey(scope.scopeId, attempt.writerId, attempt.deviceTxnSeq, attempt.attemptNo);

  return {
    ...state,
    scopes: {
      ...state.scopes,
      // §4.1: allocate a new relay sequence only if an authoritative register
      // changed. A valid transaction whose candidates all lose does not need
      // one; a rejected or aborted transaction never advances it.
      [scopeKey(scope.scopeId)]: committedChange ? { ...scope, relaySeq } : scope,
    },
    // §4.16: discard staged fields/rows on failure.
    fields: st.failure === null ? st.fields : state.fields,
    rows: st.failure === null ? st.rows : state.rows,
    fieldsByScope:
      st.failure === null ? indexAdd(state.fieldsByScope, scope.scopeId, st.touchedFieldKeys) : state.fieldsByScope,
    rowsByScope:
      st.failure === null ? indexAdd(state.rowsByScope, scope.scopeId, st.touchedRowKeys) : state.rowsByScope,
    writers: { ...state.writers, [wk]: nextWriter },
    receipts: { ...state.receipts, [rk]: receipt },
  };
}

// §3.11 Receipt acknowledgement watermark.

/**
 * Advance a writer's `acknowledged_receipt_seq` and drop detailed receipts
 * through the watermark. `processed_txn_seq` and `acknowledged_receipt_seq`
 * are permanently retained, so this never permits re-execution (§3.15).
 */
export function applyAckWatermark(
  state: RelayState,
  scopeId: ScopeId,
  writerId: WriterId,
  ackSeq: DeviceTxnSeq,
): RelayState {
  const wk = writerKey(scopeId, writerId);
  const writer = state.writers[wk];
  if (writer === undefined) return state;
  const prefix = receiptPrefix(scopeId, writerId);
  const drop = new Set(
    Object.entries(state.receipts)
      .filter(([k, r]) => k.startsWith(prefix) && r.deviceTxnSeq <= ackSeq)
      .map(([k]) => k),
  );
  return {
    ...state,
    writers: { ...state.writers, [wk]: { ...writer, acknowledgedReceiptSeq: ackSeq } },
    receipts: without(state.receipts, drop),
  };
}
