/**
 * §3.12-§3.15 stable transaction-status classification. Section markers
 * refer to SPEC.md.
 *
 * Against relay state read inside a freshly fenced session: §3.13 steps 1-5
 * are one procedure, and step 2 must acquire the fence itself. A fence that
 * is merely current-but-older, or remembered from an earlier session, is not
 * admissible.
 *
 * Client-remembered transmission state is not consulted. §2.5 / §3.13: a
 * database rollback can restore a stale "never sent", so it is never proof
 * of non-execution.
 */

import type { Epoch, TxnStatusResponse } from "../protocol/index.ts";

import { bumpRevision, currentAttempt, isSettled } from "./records.ts";
import { quarantineOf, reconcileUnownedOverlay } from "./shadow.ts";
import { dependencyClosure } from "./retry.ts";

import {
  type ClientDurableState,
  type PendingTransaction,
  type QuarantinedIntent,
  type RecoveryClassification,
} from "./types.ts";

/**
 * §3.13 step 3 in wire form: the classification a `txn_status` response read
 * under the freshly acquired fence supports.
 *
 * The caller must have established the fence itself inside the paused
 * procedure, because this function cannot check that. A fence that is merely
 * current-but-older, or remembered from an earlier session, is not
 * admissible (§3.13). `runStatusScan` enforces it.
 *
 * Null is inconclusive. Either the slot has an ordinary matching outcome
 * (§3.12-§3.15 do not apply), or the read cannot support a classification
 * and the procedure must be repeated.
 *
 * Two statuses have no positive classification:
 *
 *   writer_retired      §3.7 lets a retired writer's historical receipts be
 *                       queried, but consulting `retired` here would not
 *                       support a classification. Returning `proven_unprocessed`
 *                       would be an invention; the conservative answer is
 *                       inconclusive.
 *   stale_writer_fence  the read was not under the fence the scan acquired,
 *                       so §3.13 steps 1-4 did not hold as one procedure.
 *                       Nothing may be concluded; the scan restarts.
 */
export function classifyFromTxnStatus(
  response: Extract<TxnStatusResponse, { kind: "txn_status" }>,
  txn: PendingTransaction,
): RecoveryClassification | null {
  switch (response.disposition) {
    case "not_processed":
      return "proven_unprocessed";

    case "terminal_receipt":
    case "retryable_receipt": {
      const r = response.receipt;
      // §3.14: retained receipt data proves the slot was occupied by a different
      // semantic transaction identity (XA != XB or HA != HB).
      if (r.txnId !== txn.txnId) return "proven_foreign";
      const prepared = txn.attempts.some((a) => a.attemptNo === r.attemptNo && a.attemptHash === r.attemptHash);
      if (!prepared && txn.attempts.some((a) => a.attemptNo === r.attemptNo)) {
        return "proven_foreign";
      }
      // Own transaction, ordinary outcome. This is not a classification,
      // because §3.12-§3.15 answer "what happened?" only where the outcome is
      // unknown.
      return null;
    }

    // §3.15: the slot is terminal but the detailed receipt has been GC'd.
    case "terminal_receipt_gone":
      return "historically_ambiguous";

    // §3.18: an old writer is automatically invalid in a new epoch.
    case "unknown_after_epoch_reset":
      return "historically_ambiguous";

    // §3.14: the slot is bound to a different logical transaction.
    case "writer_state_diverged":
      return "proven_foreign";

    case "writer_retired":
    case "stale_writer_fence":
      return null;
  }
}

type ClassificationEffect =
  | { readonly kind: "pending"; readonly transaction: PendingTransaction }
  | { readonly kind: "quarantined"; readonly intent: QuarantinedIntent };

/**
 * §3.15: `historically_ambiguous` intent is never automatically recovered;
 * it enters `lineage_uncertain` quarantine.
 *
 * A client that already holds a committed terminal receipt is not in doubt,
 * so classification does not apply. Receipt GC (§3.15) makes a stale reading
 * reachable: once the detailed receipt is dropped the slot reads as
 * terminal-with-no-receipt (`historically_ambiguous`) even though the client
 * already learned the committed outcome. Recording that would contradict the
 * held outcome; quarantining on top of it would put two decisions on one
 * slot (§8.24).
 *
 * §5.17: the exemption itself is not epoch-scoped, because an old-epoch
 * receipt still establishes that the transaction committed regardless of
 * which epoch is now current. What differs by epoch is what the client may
 * still wait for. Same-epoch, §5.5's ordinary cursor-advancing pull remains
 * the only thing that finalizes the record, so it is left `pending`
 * unchanged. Across a replacement there is no cursor left to advance
 * against: `outcomeRelaySeq` names a position in the abandoned epoch's
 * changefeed, one the replacement shadow's cursor cannot be compared to. The
 * record is finalized directly, the same disposition §5.5 gives a committed
 * outcome once its cursor condition is met.
 */
export function applyClassification(
  txn: PendingTransaction,
  classification: RecoveryClassification | null,
  currentEpoch: Epoch,
): ClassificationEffect {
  const slot = txn.slotState;
  const holdsCommitted =
    (slot.kind === "terminal_awaiting_cursor" || slot.kind === "terminal_finalized") &&
    slot.receipt.outcome.kind === "committed";
  if (holdsCommitted) {
    const authoredEpoch = currentAttempt(txn)?.semanticBody.authoredEpoch ?? null;
    if (authoredEpoch === currentEpoch || slot.kind === "terminal_finalized") {
      return { kind: "pending", transaction: txn };
    }
    return {
      kind: "pending",
      transaction: { ...txn, slotState: { ...slot, kind: "terminal_finalized" } },
    };
  }
  if (classification === "historically_ambiguous") {
    return {
      kind: "quarantined",
      intent: quarantineOf(txn, "lineage_uncertain", classification),
    };
  }
  return {
    kind: "pending",
    transaction: { ...txn, recoveryClassification: classification },
  };
}

/**
 * §3.18 / §5.16: an old writer is automatically invalid in a new epoch;
 * unresolved old-epoch intent is classified against retained receipts only.
 *
 * `classifyOne` supplies the fenced status read; the core never reaches for
 * relay state itself.
 */
export function reclassifyForEpoch(
  durable: ClientDurableState,
  currentEpoch: Epoch,
  classifyOne: (txn: PendingTransaction) => RecoveryClassification | null,
): ClientDurableState {
  const pending: Record<string, PendingTransaction> = {};
  const quarantine: Record<string, QuarantinedIntent> = { ...durable.quarantine };
  const tainted = new Set<string>();

  for (const [id, txn] of Object.entries(durable.pendingTransactions)) {
    if (isSettled(txn)) {
      pending[id] = txn;
      continue;
    }
    const effect = applyClassification(txn, classifyOne(txn), currentEpoch);
    if (effect.kind === "pending") pending[id] = effect.transaction;
    else {
      quarantine[id] = effect.intent;
      // §2.13 as in `admitTxnStatus`: removing a record takes everything that
      // depends on it, or dependents are left naming a record that is gone.
      for (const dependentId of dependencyClosure(durable, id)) tainted.add(dependentId);
    }
  }

  for (const id of tainted) {
    const txn = pending[id];
    if (txn === undefined) continue;
    quarantine[id] = quarantineOf(txn, "lineage_uncertain", null);
    delete pending[id];
  }
  // §8.21: quarantined records release their overlay entries.
  return reconcileUnownedOverlay({
    ...durable,
    pendingTransactions: pending,
    quarantine,
  });
}

/**
 * §3.17 / §3.18. Held intent is leftover local material, not current-state
 * truth. After clone, client rollback, or a new-epoch snapshot, move every
 * held intent to the inbox rather than flushing it as if the lineage were
 * still known-current.
 */
export function inboxHeldIntents(durable: ClientDurableState): ClientDurableState {
  const held = Object.values(durable.heldIntents);
  if (held.length === 0) return durable;
  const quarantine: Record<string, QuarantinedIntent> = { ...durable.quarantine };
  for (const next of held) {
    quarantine[String(next.localTxnRecordId)] = {
      id: next.localTxnRecordId,
      logicalIntentId: next.logicalIntentId,
      originalWriterId: null,
      originalDeviceTxnSeq: null,
      txnId: null,
      reason: "inbox",
      recoveryClassification: null,
      ops: [],
    };
  }
  return reconcileUnownedOverlay({
    ...durable,
    revision: bumpRevision(durable.revision),
    heldIntents: {},
    quarantine,
  });
}
