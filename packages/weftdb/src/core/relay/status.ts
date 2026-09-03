import type { AttemptReceipt, TxnStatusRequest, TxnStatusResponse } from "../protocol/index.ts";

import { receiptPrefix, writerKey } from "./keys.ts";
import type { RelayState, ScopeState } from "./types.ts";

// §3.13 Transaction status read under a fresh fence.

/**
 * Relay side of §3.12-§3.15. Every branch of this read is one classification
 * outcome; the wire form is not a separate mechanism.
 */
export function relayTxnStatus(state: RelayState, scope: ScopeState, req: TxnStatusRequest): TxnStatusResponse {
  const w = state.writers[writerKey(scope.scopeId, req.writerId)];
  const base = { kind: "txn_status" as const, writerId: req.writerId, deviceTxnSeq: req.deviceTxnSeq };

  // §3.18 an old writer is automatically invalid in a new epoch; with no
  // matching retained receipt the historical question is unanswerable.
  if (w === undefined || w.epoch !== scope.epoch) {
    return { ...base, disposition: "unknown_after_epoch_reset" };
  }
  if (w.fence !== req.writerFence) {
    // §3.13 step 2/3: the read must happen under the freshly acquired fence.
    return { ...base, disposition: "stale_writer_fence" };
  }
  if (w.status === "retired") return { ...base, disposition: "writer_retired" }; // §3.7

  const prefix = receiptPrefix(scope.scopeId, req.writerId);
  const slotReceipts = Object.entries(state.receipts)
    .filter(([k, r]) => k.startsWith(prefix) && r.deviceTxnSeq === req.deviceTxnSeq)
    .map(([, r]) => r);

  // Latest retained receipt for the slot answers directly.
  const terminal = slotReceipts.find((r) => r.terminal);
  if (terminal !== undefined) return { ...base, disposition: "terminal_receipt", receipt: terminal };
  const retryable = slotReceipts.reduce<AttemptReceipt | null>(
    (acc, r) => (acc === null || r.attemptNo > acc.attemptNo ? r : acc),
    null,
  );
  if (retryable !== null) return { ...base, disposition: "retryable_receipt", receipt: retryable };

  // §3.15 the slot is terminal but the detailed receipt has been GC'd.
  if (req.deviceTxnSeq <= w.processedTxnSeq) {
    return { ...base, disposition: "terminal_receipt_gone" };
  }
  // §3.14 the slot is bound to a different logical transaction.
  if (w.openSlot !== null && req.deviceTxnSeq === w.processedTxnSeq + 1) {
    return { ...base, disposition: "writer_state_diverged" };
  }
  // §3.13 no matching receipt, no foreign/bound identity, slot not terminal,
  // read under a fence above every transmission fence.
  return { ...base, disposition: "not_processed", observedFence: w.fence };
}
