/**
 * §5.9-§5.16 pull/snapshot application, §5.5 terminal outcome finalization,
 * and the overlay reconciliation each of those needs. Section markers refer
 * to SPEC.md.
 */

import { hlcLt, hlcMaxNullable } from "../protocol/index.ts";

import type {
  AttemptReceipt,
  DeviceTxnSeq,
  FieldRecord,
  Hlc,
  PullResponse,
  RowRecord,
  SemanticAttemptBody,
  SnapshotResponse,
  StringKeyed,
  WriterId,
} from "../protocol/index.ts";

import { without } from "../shared/index.ts";

import {
  bodyFieldKeys,
  bodyRowKeys,
  bumpRevision,
  currentAttempt,
  fieldKeyOf,
  isSettled,
  lastMutationOps,
  rowKeyOf,
  txnFieldKeys,
  txnRowKeys,
} from "./records.ts";
import { heldIntentKeys } from "./mutation.ts";
import { ackCandidateFor } from "./sync.ts";
import {
  hasPendingDependents,
  ABORT_REASON_DOOMED,
  ABORT_REASON_RETRY_EXHAUSTED,
  ABORT_REASON_REWIND,
} from "./retry.ts";

import {
  type ApplicationOverlay,
  type ClientDurableState,
  type OverlayFieldValue,
  type OverlayRowValue,
  type PendingTransaction,
  type QuarantinedIntent,
  type RecoveryClassification,
  type ShadowState,
} from "./types.ts";

// =====================================================================
// Views over local transaction storage (§2.12)
// =====================================================================

/** Field and row keys of the overlay ownership set. */
export interface OpenLocalKeys {
  readonly fields: ReadonlySet<string>;
  readonly rows: ReadonlySet<string>;
}

/**
 * Unsettled local-intent keys: the overlay may differ from the shadow on
 * these, and nowhere else. Held intent (§2.12 "accepted but unauthored") owns
 * its keys even without an attempt, because the write is already visible;
 * omitting it would reconcile the key back to the shadow and silently undo
 * the write.
 */
export function openLocalKeys(durable: ClientDurableState): OpenLocalKeys {
  const fields = new Set<string>();
  const rows = new Set<string>();
  for (const txn of Object.values(durable.pendingTransactions)) {
    if (isSettled(txn)) continue;
    // Current attempt. History is already folded into `txnFieldKeys`.
    // §3.19 abort withdraws the intent: ownership ends when the abort is
    // authored (`reconcileUnownedOverlay`), which is before its receipt
    // returns.
    const body = currentAttempt(txn)?.semanticBody ?? null;
    for (const k of bodyFieldKeys(body)) fields.add(k);
    for (const k of bodyRowKeys(body)) rows.add(k);
  }
  const held = heldIntentKeys(durable);
  for (const k of held.fields) fields.add(k);
  for (const k of held.rows) rows.add(k);
  return { fields, rows };
}

// =====================================================================
// §5.9-§5.12 Atomic local pull application
// =====================================================================
//
// §5.10: apply all current-state records from the cut first, then process the
// floor against that post-pull shadow. Reverse order loses §8.16, because an
// old tombstone generation would remove a row the same cut restored.

/**
 * §6.10 floor processing. Authoritative absence is a tombstone with its own
 * server_seq, or a hard purge below the floor, because there is no absence
 * channel.
 */
function purgeBelowFloor(
  rows: StringKeyed<RowRecord>,
  fields: StringKeyed<FieldRecord>,
  floorSeq: number,
): { readonly rows: StringKeyed<RowRecord>; readonly fields: StringKeyed<FieldRecord> } {
  const purgeable = new Set(
    Object.entries(rows)
      .filter(([, r]) => r.liveness.state === "deleted" && r.liveness.tombstoneSeq <= floorSeq)
      .map(([k]) => k),
  );
  if (purgeable.size === 0) return { rows, fields };
  const doomedFields = new Set(
    Object.entries(fields)
      .filter(([, f]) => purgeable.has(rowKeyOf(f)))
      .map(([k]) => k),
  );
  return { rows: without(rows, purgeable), fields: without(fields, doomedFields) };
}

export const overlayEntry = (record: FieldRecord): OverlayFieldValue => ({
  table: record.table,
  rowUid: record.rowUid,
  field: record.field,
  value: record.value,
});

/**
 * Authoritative row liveness. §7.11's un-prefixed column is the state; the
 * stamp stays on `_weft_relay_*`.
 */
export const overlayRowEntry = (record: RowRecord): OverlayRowValue => ({
  table: record.table,
  rowUid: record.rowUid,
  liveness: record.liveness.state,
});

/**
 * Overlay from the new shadow. Unowned keys take the authoritative value;
 * owned keys keep the client's (read-your-own-writes) until settlement (§5.5).
 * Fields and rows follow the same rule. §2.12 puts domain and `_weft_relay_*`
 * columns in one row, and applying a different rule to each would show
 * visibility and field values from different writes (§7.11).
 */
function reconcileOverlay(
  overlay: ApplicationOverlay,
  fields: StringKeyed<FieldRecord>,
  rows: StringKeyed<RowRecord>,
  open: OpenLocalKeys,
): ApplicationOverlay {
  const nextFields: Record<string, OverlayFieldValue> = {};
  for (const [k, v] of Object.entries(overlay.fields)) {
    if (fields[k] === undefined && !open.fields.has(k)) continue;
    nextFields[k] = v;
  }
  for (const [k, rec] of Object.entries(fields)) {
    if (open.fields.has(k)) continue;
    nextFields[k] = overlayEntry(rec);
  }

  const nextRows: Record<string, OverlayRowValue> = {};
  for (const [k, v] of Object.entries(overlay.rows)) {
    if (rows[k] === undefined && !open.rows.has(k)) continue;
    nextRows[k] = v;
  }
  for (const [k, rec] of Object.entries(rows)) {
    if (open.rows.has(k)) continue;
    nextRows[k] = overlayRowEntry(rec);
  }
  return { fields: nextFields, rows: nextRows };
}

export function applyPullShadow(durable: ClientDurableState, response: PullResponse): ClientDurableState {
  // §5.11 same-epoch field application
  const fields: Record<string, FieldRecord> = { ...durable.shadow.fields };
  for (const inc of response.fieldChanges) {
    const k = fieldKeyOf(inc);
    const held = fields[k];
    if (held === undefined || hlcLt(held.hlc, inc.hlc)) fields[k] = inc;
  }

  // §5.12 same-epoch row application (atomic metadata bundle)
  const rows: Record<string, RowRecord> = { ...durable.shadow.rows };
  for (const inc of response.rowChanges) {
    const k = rowKeyOf(inc);
    const held = rows[k];
    if (held === undefined || held.relaySeq < inc.relaySeq) rows[k] = inc;
  }

  // §6.10 floor processing against the post-pull shadow
  const swept = purgeBelowFloor(rows, fields, response.tombstoneFloorSeq);

  const shadow: ShadowState = {
    epoch: durable.shadow.epoch,
    fields: swept.fields,
    rows: swept.rows,
  };

  // §2.11: `observed_hlc_floor` takes only current-epoch HLCs the device
  // knows were authoritative.
  let floorHlc = durable.observedHlcFloor;
  for (const rec of Object.values(swept.fields)) floorHlc = hlcMaxNullable(floorHlc, rec.hlc);

  return {
    ...durable,
    shadow,
    overlay: reconcileOverlay(durable.overlay, swept.fields, swept.rows, openLocalKeys(durable)),
    lastRelaySeq: response.throughSeq,
    tombstoneFloorSeq: response.tombstoneFloorSeq,
    observedHlcFloor: floorHlc,
  };
}

/**
 * §2.11. The HLCs of a transaction whose committed receipt the device stores,
 * and the minimum a `stamp_too_low` receipt carries, enter
 * `observed_hlc_floor`. A receipt from another epoch contributes nothing.
 */
export function observeReceiptHlcs(
  durable: ClientDurableState,
  receipt: AttemptReceipt,
  body: SemanticAttemptBody,
): ClientDurableState {
  if (receipt.outcomeEpoch !== durable.shadowEpoch) return durable;
  const outcome = receipt.outcome;
  let accepted: Hlc | null = null;
  if (outcome.kind === "stamp_too_low") {
    accepted = outcome.minimumExclusiveHlc;
  } else if (outcome.kind === "committed" && body.kind === "mutation") {
    for (const op of body.ops) accepted = hlcMaxNullable(accepted, op.hlc);
  }
  const floor = hlcMaxNullable(durable.observedHlcFloor, accepted);
  return floor === durable.observedHlcFloor ? durable : { ...durable, observedHlcFloor: floor };
}

// =====================================================================
// §5.13-§5.16 Snapshot application
// =====================================================================

/**
 * §5.14: authoritative set replacement. Each address takes the snapshot
 * record or disappears; there is no record-by-record merge.
 * §5.16: nothing is compared across epochs.
 */
export function applySnapshotShadow(durable: ClientDurableState, response: SnapshotResponse): ClientDurableState {
  const fields: Record<string, FieldRecord> = {};
  for (const rec of response.fields) fields[fieldKeyOf(rec)] = rec;
  const rows: Record<string, RowRecord> = {};
  for (const rec of response.rows) rows[rowKeyOf(rec)] = rec;

  const newEpoch = response.epoch !== durable.shadowEpoch;
  // §2.11: epoch replacement retires the old clock lineage; the abandoned
  // epoch's HLC magnitude is not copied forward.
  let floorHlc = newEpoch ? null : durable.observedHlcFloor;
  for (const rec of Object.values(fields)) floorHlc = hlcMaxNullable(floorHlc, rec.hlc);

  return {
    ...durable,
    shadowEpoch: response.epoch,
    shadow: { epoch: response.epoch, fields, rows },
    // §5.14: set replacement of displayed state too, except keys unsettled intent still owns.
    overlay: reconcileOverlay(durable.overlay, fields, rows, openLocalKeys(durable)),
    lastRelaySeq: response.throughSeq,
    tombstoneFloorSeq: response.tombstoneFloorSeq,
    observedHlcFloor: floorHlc,
    // §5.7: a snapshot is the resync. An incremental pull cannot recover a missed hard purge.
    resyncRequired: false,
  };
}

// =====================================================================
// §5.5 Terminal outcome finalization
// =====================================================================

/**
 * §5.5: a terminal transaction resolves when the ordinary replication cursor
 * reaches `outcomeRelaySeq`. No separate refresh phase.
 *
 * Covers a losing candidate too: §5.4 completeness is relative to the cursor,
 * so a client whose cursor predates the winner does not hold it.
 */
export const outcomeVisible = (durable: ClientDurableState, receipt: AttemptReceipt): boolean =>
  durable.lastRelaySeq >= receipt.outcomeRelaySeq;

function quarantineReasonFor(receipt: AttemptReceipt): QuarantinedIntent["reason"] {
  // §3.19 abort is terminal and mutates nothing, so the client's abort reason
  // is the only why. Flattening every abort to "other" loses the §3.16
  // distinction: an aborted slot did not execute (recovery is safe); "other"
  // is refused.
  if (receipt.outcome.kind === "aborted") {
    switch (receipt.outcome.reason) {
      case ABORT_REASON_RETRY_EXHAUSTED:
        return "retry_exhausted";
      case ABORT_REASON_DOOMED:
        return "missing_row";
      case ABORT_REASON_REWIND:
        return "inbox";
      default:
        return "other";
    }
  }
  if (receipt.outcome.kind !== "rejected") return "other";
  switch (receipt.outcome.disposition) {
    case "missing_row":
      return "missing_row";
    case "protocol_retry_cap_exceeded":
      return "retry_exhausted";
    default:
      return "other";
  }
}

export function quarantineOf(
  txn: PendingTransaction,
  reason: QuarantinedIntent["reason"],
  classification: RecoveryClassification | null,
): QuarantinedIntent {
  return {
    // §2.12: never reused, independent of writer sequence, survives migration.
    id: txn.localTxnRecordId,
    // §2.12 retained intent. Quarantine is a place a record lives; §3.16 recover
    // constructs new intent from it.
    logicalIntentId: txn.logicalIntentId,
    originalWriterId: txn.writerId,
    originalDeviceTxnSeq: txn.deviceTxnSeq,
    txnId: txn.txnId,
    reason,
    recoveryClassification: classification,
    ops: lastMutationOps(txn),
  };
}

/**
 * §2.3. Whether removing this record now would leave its writer sequence
 * gapped: the slot belongs to the writer the client still pushes under, and
 * the relay has not terminalized it.
 *
 * §3.17 and §3.18 abandon the whole sequence, so a record of any other writer
 * is not this case.
 */
export function slotStillOpen(durable: Pick<ClientDurableState, "writerId">, txn: PendingTransaction): boolean {
  const kind = txn.slotState.kind;
  return txn.writerId === durable.writerId && (kind === "unprocessed" || kind === "retryable");
}

/**
 * §2.3 / §3.19. Withdraw the intent while the slot stays for its abort.
 *
 * §2.13's PENDING bases are repointed in the same step, as §3.17 step 4 does
 * before its step 5 abort: the body is about to be emptied, so the references
 * describe nothing, and §3.19 refuses to abort a record another one names.
 * Left in place, two withdrawn records would each block the other's abort.
 */
function withdrawnRecord(txn: PendingTransaction, reason: QuarantinedIntent["reason"]): PendingTransaction {
  return {
    ...txn,
    withdrawnTo: reason,
    opMetadata: txn.opMetadata.map((meta) =>
      meta.baseSource !== null && meta.baseSource.kind === "pending"
        ? { ...meta, baseSource: { kind: "relay" as const } }
        : meta,
    ),
  };
}

/** §2.3 / §3.19. Withdraw the intent and keep an open slot for its abort; quarantine any other record. */
function closeOutIntent(
  writer: Pick<ClientDurableState, "writerId">,
  pending: Record<string, PendingTransaction>,
  quarantine: Record<string, QuarantinedIntent>,
  id: string,
  txn: PendingTransaction,
  reason: QuarantinedIntent["reason"],
  classification: RecoveryClassification | null,
): void {
  if (slotStillOpen(writer, txn)) {
    pending[id] = withdrawnRecord(txn, reason);
    return;
  }
  quarantine[id] = quarantineOf(txn, reason, classification);
  delete pending[id];
}

/** §2.3 / §3.19, §2.13. `closeOutIntent` for one record, then its dependents. */
export function removeIntent(
  durable: ClientDurableState,
  id: string,
  reason: QuarantinedIntent["reason"],
  classification: RecoveryClassification | null,
): ClientDurableState {
  const txn = durable.pendingTransactions[id];
  if (txn === undefined) return durable;
  const pending = { ...durable.pendingTransactions };
  const quarantine = { ...durable.quarantine };
  closeOutIntent(durable, pending, quarantine, id, txn, reason, classification);
  return settleRemovedIntent({
    ...durable,
    revision: bumpRevision(durable.revision),
    pendingTransactions: pending,
    quarantine,
  });
}

/**
 * §5.5: finalize a terminal transaction against the existing relay shadow,
 * with no readback. Sound because of §5.4 completeness: a candidate that
 * changed state allocated a `relaySeq` above the cursor and arrives by
 * ordinary pull; one that did not leaves the already-held record authoritative.
 */
export function finalizeTerminals(durable: ClientDurableState): ClientDurableState {
  const pending: Record<string, PendingTransaction> = {};
  const quarantine: Record<string, QuarantinedIntent> = { ...durable.quarantine };
  // §5.5: finalizing is the reconciliation. A losing candidate's optimistic
  // value disappears from the application here, and only here.
  const settledNow = new Set<string>();
  const settledRowsNow = new Set<string>();
  let changed = false;
  let quarantined = false;

  for (const [id, txn] of Object.entries(durable.pendingTransactions)) {
    const slot = txn.slotState;
    if (slot.kind !== "terminal_awaiting_cursor" || !outcomeVisible(durable, slot.receipt)) {
      pending[id] = txn;
      continue;
    }
    // Whole history (`txnFieldKeys`): an aborted slot's current body has no ops.
    const keys = txnFieldKeys(txn);
    const rowKeys = txnRowKeys(txn);
    changed = true;

    if (slot.receipt.outcome.kind === "committed") {
      pending[id] = {
        ...txn,
        slotState: { ...slot, kind: "terminal_finalized" },
      };
    } else {
      // §5.19: one reconciliation decision for the whole transaction. A
      // withdrawn record was decided when its intent was withdrawn; the abort
      // it has just been given a receipt for is how the slot was closed, not
      // why the intent is quarantined.
      quarantine[id] = quarantineOf(
        txn,
        txn.withdrawnTo ?? quarantineReasonFor(slot.receipt),
        txn.recoveryClassification,
      );
      quarantined = true;
    }
    for (const k of keys) settledNow.add(k);
    for (const k of rowKeys) settledRowsNow.add(k);
  }

  // §3.16 `discard` and §3.17 rotation also leave records for the sweep.
  if (!changed) return boundFinalizedRecords(durable);

  // §5.5: release settling keys only if nothing else still owns them.
  // Overwriting would destroy another transaction's optimistic value; the
  // overlay is the only place it exists (§8.21).
  const stillOwned = openLocalKeys({ ...durable, pendingTransactions: pending });

  const overlayFields: Record<string, OverlayFieldValue> = { ...durable.overlay.fields };
  for (const k of settledNow) {
    if (stillOwned.fields.has(k)) continue;
    const rec = durable.shadow.fields[k];
    if (rec === undefined) delete overlayFields[k];
    else overlayFields[k] = overlayEntry(rec);
  }
  const overlayRows: Record<string, OverlayRowValue> = { ...durable.overlay.rows };
  for (const k of settledRowsNow) {
    if (stillOwned.rows.has(k)) continue;
    const rec = durable.shadow.rows[k];
    if (rec === undefined) delete overlayRows[k];
    else overlayRows[k] = overlayRowEntry(rec);
  }

  const settled: ClientDurableState = {
    ...durable,
    pendingTransactions: pending,
    quarantine,
    overlay: { fields: overlayFields, rows: overlayRows },
  };
  // §2.13: quarantine removes the record, so dependents follow it out.
  // §5.19 is transaction-granular; the dependency graph is not.
  return boundFinalizedRecords(quarantined ? settleRemovedIntent(settled) : settled);
}

/**
 * §3.11 acknowledged slots this device keeps a local record of.
 *
 * `IntentStatus.settled` answers from these, so the window is what an
 * application may still ask about after a write lands. Under it the record is
 * gone and §3.15's `unknown` is the honest answer, because the relay has been
 * told it may GC the receipt and §2.5 makes a client-local record no
 * historical evidence in any case.
 */
export const RETAINED_FINALIZED_SLOTS = 32;

/**
 * §2.13's "local transaction-record GC", applied to what a retained record
 * keeps as well as to how many are kept.
 *
 * `IntentStatus.settled` is answered from the slot identity and the receipt.
 * The operations answer nothing further, because §2.13's `PENDING` reference
 * is the only reader of another record's ops, `mutation.ts` authors one
 * against a still-unresolved record alone, and this record is resolved, so no
 * later reference can name it. `opMetadata` goes with them, because every
 * index it holds names an op the body does not have.
 *
 * Kept, they make the size of the client's durable document a function of the
 * largest transaction it has ever committed, re-encoded on every commit
 * behind it. A first sync, a restore, or a bulk import is one transaction of
 * as many operations as it has rows.
 */
function settledStub(txn: PendingTransaction): PendingTransaction {
  let emptied = false;
  const attempts = txn.attempts.map((attempt) => {
    const body = attempt.semanticBody;
    if (body.kind !== "mutation" || body.ops.length === 0) return attempt;
    emptied = true;
    return { ...attempt, semanticBody: { ...body, ops: [] } };
  });
  if (!emptied && txn.opMetadata.length === 0) return txn;
  return { ...txn, attempts, opMetadata: [] };
}

/**
 * §3.11 and §2.13's "local transaction-record GC". Advance the acknowledgement
 * watermark, then reduce the finalized records to what still answers, and drop
 * the ones the watermark has left behind.
 *
 * Three conditions gate a drop.
 *
 *   finalized              §5.5 has resolved the outcome against the shadow.
 *                          A `terminal_awaiting_cursor` record still owes the
 *                          application its optimistic value.
 *   no PENDING dependent   §2.13 retains the operation itself while an
 *                          unresolved transaction names it, because §6.4's
 *                          suffix repair rewrites that operation. Such a
 *                          record keeps its whole body for the same reason.
 *   under the window       `RETAINED_FINALIZED_SLOTS` below that writer's
 *                          watermark, or any slot of a writer this client has
 *                          moved off. An old writer's record answers no
 *                          `IntentStatus` the application can still reach,
 *                          because §2.12 forbids transmitting it and §3.16
 *                          recovery mints a fresh incarnation.
 *
 * The watermarks are read before the drop, so §3.11's map keeps a retired
 * writer's mark after its records are gone. The map is what the handshake
 * carries for it (§3.11 rotation); the records are not.
 *
 * A finalized record inside the window keeps its identity and its receipt and
 * loses its body (`settledStub`).
 */
export function boundFinalizedRecords(durable: ClientDurableState): ClientDurableState {
  const writers = new Set<string>([String(durable.writerId)]);
  for (const txn of Object.values(durable.pendingTransactions)) writers.add(String(txn.writerId));
  for (const intent of Object.values(durable.quarantine)) {
    if (intent.originalWriterId !== null) writers.add(String(intent.originalWriterId));
  }

  const receiptAckSeqs: Record<string, DeviceTxnSeq> = { ...durable.receiptAckSeqs };
  let marksMoved = false;
  for (const key of writers) {
    const candidate = ackCandidateFor(durable, key as WriterId);
    if (receiptAckSeqs[key] === candidate) continue;
    receiptAckSeqs[key] = candidate;
    marksMoved = true;
  }

  const floor = (receiptAckSeqs[String(durable.writerId)] as number) - RETAINED_FINALIZED_SLOTS;
  const pending: Record<string, PendingTransaction> = {};
  let changed = false;

  for (const [id, txn] of Object.entries(durable.pendingTransactions)) {
    if (!isSettled(txn) || hasPendingDependents(durable, id)) {
      pending[id] = txn;
      continue;
    }
    if (txn.writerId !== durable.writerId || (txn.deviceTxnSeq as number) <= floor) {
      changed = true;
      continue;
    }
    const stub = settledStub(txn);
    if (stub !== txn) changed = true;
    pending[id] = stub;
  }

  if (!changed && !marksMoved) return durable;
  return {
    ...durable,
    receiptAckSeqs,
    pendingTransactions: changed ? pending : durable.pendingTransactions,
  };
}

/**
 * §5.5 / §8.21. Reconcile every overlay entry no unsettled intent owns.
 *
 * `finalizeTerminals` does this for the slots it settles; a record can also
 * leave `pendingTransactions` by being quarantined, through §3.15
 * classification, §2.13 dependency cascade, §2.7 refusal, or §3.17
 * closing-out of an old incarnation. Each of those releases the keys that
 * record was holding;
 * an unreleased key is a value the application is shown that no local
 * intent accounts for and the shadow does not hold.
 *
 * Ownership is re-checked against what remains: a key another unsettled
 * transaction still owns keeps its optimistic value, so this is safe after
 * any removal.
 */
export function reconcileUnownedOverlay(durable: ClientDurableState): ClientDurableState {
  const owned = openLocalKeys(durable);
  const fields: Record<string, OverlayFieldValue> = {};
  let changed = false;
  for (const [key, entry] of Object.entries(durable.overlay.fields)) {
    if (owned.fields.has(key)) {
      fields[key] = entry;
      continue;
    }
    const authoritative = durable.shadow.fields[key];
    if (authoritative === undefined) {
      changed = true;
      continue;
    }
    const next = overlayEntry(authoritative);
    if (next.value !== entry.value) changed = true;
    fields[key] = next;
  }
  const rows: Record<string, OverlayRowValue> = {};
  for (const [key, entry] of Object.entries(durable.overlay.rows)) {
    if (owned.rows.has(key)) {
      rows[key] = entry;
      continue;
    }
    const authoritative = durable.shadow.rows[key];
    if (authoritative === undefined) {
      changed = true;
      continue;
    }
    const next = overlayRowEntry(authoritative);
    if (next.liveness !== entry.liveness) changed = true;
    rows[key] = next;
  }
  return changed ? { ...durable, overlay: { fields, rows } } : durable;
}

/** Every record removal: §2.13 dependents follow the record out; §8.21 overlay entries are released. */
export function settleRemovedIntent(durable: ClientDurableState): ClientDurableState {
  return reconcileUnownedOverlay(quarantineDanglingDependents(durable));
}

/**
 * §2.13. Withdraw every unresolved record left naming a record that is gone.
 *
 * Any step that removes records, including §3.17 inboxing and §3.15
 * quarantine, can strand a dependent that was not itself part of that step.
 * The dependent cannot be executed either way, because its exact base names
 * a version that will never exist.
 *
 * A withdrawn record counts as gone here. Its body becomes §3.19's empty one,
 * so a dependent's base names a version that will never exist just the same.
 *
 * A stranded dependent whose slot is still open keeps that slot until its
 * abort lands (§2.3). One whose slot the relay has already closed, or that
 * belongs to a writer being abandoned, leaves now.
 *
 * Run to a fixpoint: withdrawing a dependent can strand its dependents.
 */
export function quarantineDanglingDependents(durable: ClientDurableState): ClientDurableState {
  let pending: Record<string, PendingTransaction> = { ...durable.pendingTransactions };
  const quarantine: Record<string, QuarantinedIntent> = { ...durable.quarantine };
  let changed = false;

  for (;;) {
    const dangling = Object.entries(pending).filter(([, txn]) => {
      if (isSettled(txn) || txn.withdrawnTo !== null) return false;
      return txn.opMetadata.some((meta) => {
        const src = meta.baseSource;
        if (src === null || src.kind !== "pending") return false;
        const target = pending[src.localTxnRecordId];
        return target === undefined || target.withdrawnTo !== null;
      });
    });
    if (dangling.length === 0) break;
    const next = { ...pending };
    for (const [id, txn] of dangling) {
      closeOutIntent(durable, next, quarantine, id, txn, "lineage_uncertain", null);
    }
    pending = next;
    changed = true;
  }

  if (!changed) return durable;
  return { ...durable, pendingTransactions: pending, quarantine };
}
