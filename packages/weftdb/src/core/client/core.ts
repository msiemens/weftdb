/**
 * Client protocol semantics as pure functions of their arguments.
 * Section markers refer to SPEC.md. Omissions are listed at
 * `createClientProtocol`.
 */

import { hlcLt, hlcMaxNullable } from "../protocol/index.ts";
import { WEFT_PROTOCOL_VERSION } from "../protocol/index.ts";
import {
  ackCandidateFor,
  admitHandshake,
  authoringPaused,
  closeAllCarriers,
  closeCarrier,
  DEFAULT_CLIENT_SYNC_CONFIG,
  advanceStatusScan,
  beginStatusScan,
  restartSession,
  restartStatusScan,
  migrationWarranted,
  syncStep,
  type ClientSyncConfig,
} from "./sync.ts";
import {
  authorHeldIntent,
  authorLocalMutation,
  heldIntentAdmits,
  heldIntentKeys,
  heldIntentPressure,
  holdLocalMutation,
} from "./mutation.ts";
import {
  abortDoomedSlot,
  abortWithdrawnSlot,
  dependencyClosure,
  hasPendingDependents,
  prepareRewindAbort,
  reconcileRetryables,
  retryStaleSchemaGeneration,
  ABORT_REASON_DOOMED,
  ABORT_REASON_RETRY_EXHAUSTED,
  ABORT_REASON_REWIND,
} from "./retry.ts";
import { discardQuarantined, inboxRecoverableSet, openEpochWriter, recoverAmbiguous } from "./migration.ts";
import { joinKey, without } from "../shared/index.ts";

import type {
  AttemptNo,
  AttemptReceipt,
  DeviceTxnSeq,
  Epoch,
  FieldAddress,
  FieldRecord,
  MutationOp,
  PullResponse,
  RelayEnvelope,
  RowAddress,
  RowRecord,
  SchemaGeneration,
  SemanticAttemptBody,
  SessionRelayBody,
  SnapshotResponse,
  TxnStatusResponse,
  WriterId,
  StringKeyed,
  TxnId,
} from "../protocol/index.ts";

import {
  carrierOf,
  emptyEphemeralState,
  bumpRevision,
  type ActiveCarrier,
  type ApplicationOverlay,
  type CarrierKind,
  type ClientAuthoringConfig,
  type ClientEffect,
  type ClientDurableState,
  type ClientEvent,
  type ClientProtocol,
  type ClientState,
  type ClientTransition,
  type LocalMutationIntent,
  type LocalOpMetadata,
  type OverlayFieldValue,
  type OverlayRowValue,
  type PendingTransaction,
  type PersistedAttempt,
  type QuarantinedIntent,
  type QuarantineDecision,
  type RecoveryClassification,
  type ShadowState,
  type SlotState,
} from "./types.ts";

// =====================================================================
// Storage keys
// =====================================================================
//
// Single-scope: keys have no scope component. §2.12 puts `_weft_relay_*`
// shadow columns and domain columns in the same row, so shadow and overlay
// must key alike. The join rule lives in `core/shared` so this and `world.ts`
// cannot drift.

export const rowKeyOf = (row: RowAddress): string => joinKey(row.table, row.rowUid);

export const fieldKeyOf = (field: FieldAddress): string => joinKey(field.table, field.rowUid, field.field);

// =====================================================================
// Views over local transaction storage (§2.12)
// =====================================================================

/**
 * Latest authored attempt. §2.5 records no transmission history, so nothing
 * else distinguishes them.
 */
export function currentAttempt(txn: PendingTransaction): PersistedAttempt | null {
  return txn.attempts.length === 0 ? null : txn.attempts[txn.attempts.length - 1];
}

/**
 * §3.11/§4.9 process pending slots in `deviceTxnSeq` order. The first
 * non-null result of `fn`, tried smallest sequence first.
 */
export function firstPendingBySeq<T>(
  durable: ClientDurableState,
  fn: (id: string, txn: PendingTransaction) => T | null,
): T | null {
  const ordered = Object.entries(durable.pendingTransactions).sort(
    (a, b) => (a[1].deviceTxnSeq as number) - (b[1].deviceTxnSeq as number),
  );
  for (const [id, txn] of ordered) {
    const result = fn(id, txn);
    if (result !== null) return result;
  }
  return null;
}

/**
 * §2.13 dependency provenance for one op. Lookup is by `opIndex`, not array
 * position, because the two arrays are not assumed aligned.
 */
export function opMetaAt(txn: PendingTransaction, opIndex: number): LocalOpMetadata | null {
  return txn.opMetadata.find((m) => m.opIndex === opIndex) ?? null;
}

export function bodyOps(body: SemanticAttemptBody | null): readonly MutationOp[] {
  return body !== null && body.kind === "mutation" ? body.ops : [];
}

/**
 * Leftover application ops. §3.19 abort empties the current body; recover
 * and inbox still need the mutation that was withdrawn.
 */
export function lastMutationOps(txn: PendingTransaction): readonly MutationOp[] {
  for (let i = txn.attempts.length - 1; i >= 0; i -= 1) {
    const body = txn.attempts[i]?.semanticBody;
    if (body !== undefined && body.kind === "mutation") return body.ops;
  }
  return [];
}

/** Field keys a body's ops touch. §3.19's abort body touches none. */
export function bodyFieldKeys(body: SemanticAttemptBody | null): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const op of bodyOps(body)) {
    if (op.kind === "set") {
      keys.add(fieldKeyOf({ table: op.table, rowUid: op.rowUid, field: op.field }));
    }
  }
  return keys;
}

/**
 * Rows whose visible liveness (§7.11) this intent writes. `create` counts:
 * §4.3 installs the register live at the create's stamp, so the row is
 * visible before any relay outcome. `set` writes no register (§4.11).
 */
export function bodyRowKeys(body: SemanticAttemptBody | null): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const op of bodyOps(body)) {
    if (op.kind === "set") continue;
    keys.add(rowKeyOf({ table: op.table, rowUid: op.rowUid }));
  }
  return keys;
}

/**
 * §3.11: `receipt_ack_seq` advances only after every terminal transaction
 * through that sequence is durably finalized. Quarantined intent is settled
 * too, but lives in `durable.quarantine`, not `pendingTransactions`.
 */
export const isSettled = (txn: PendingTransaction): boolean => txn.slotState.kind === "terminal_finalized";

function keysAcrossAttempts(
  txn: PendingTransaction,
  keysOf: (body: SemanticAttemptBody | null) => ReadonlySet<string>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const attempt of txn.attempts) {
    for (const k of keysOf(attempt.semanticBody)) keys.add(k);
  }
  return keys;
}

/**
 * Field keys this intent owns across the whole attempt history. Overlay
 * ownership is of the intent: §3.19 abort empties the body, and reading
 * the current attempt alone would strand optimistic values with nothing
 * accounting for them (§8.21). Released only at settlement (§5.5).
 */
export function txnFieldKeys(txn: PendingTransaction): ReadonlySet<string> {
  return keysAcrossAttempts(txn, bodyFieldKeys);
}

/** Row keys this intent owns across the whole attempt history, for the same reason as `txnFieldKeys`. */
export function txnRowKeys(txn: PendingTransaction): ReadonlySet<string> {
  return keysAcrossAttempts(txn, bodyRowKeys);
}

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
// Fresh protocol incarnation (`mutation.ts` §7.13, `migration.ts` §3.16/§3.17)
// =====================================================================

/** §3.8 a freshly authored slot has no relay binding at all. */
export function freshSlotState(): SlotState {
  return { kind: "unprocessed", currentAttemptNo: 0 as AttemptNo, latestEvaluatedAttemptNo: null };
}

export function freshMutationBody(params: {
  readonly writerId: WriterId;
  readonly deviceTxnSeq: DeviceTxnSeq;
  readonly txnId: TxnId;
  readonly authoredEpoch: Epoch;
  readonly authoredSchemaGeneration: SchemaGeneration;
  readonly ops: readonly MutationOp[];
}): SemanticAttemptBody {
  return {
    protocolVersion: WEFT_PROTOCOL_VERSION,
    attemptNo: 0 as AttemptNo,
    kind: "mutation",
    ...params,
  };
}

export function freshAttempts(
  body: SemanticAttemptBody,
  config: Pick<ClientAuthoringConfig, "attemptHash">,
): readonly PersistedAttempt[] {
  return [{ attemptNo: 0 as AttemptNo, semanticBody: body, attemptHash: config.attemptHash(body) }];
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
 * Overlay entries a batch of ops writes, merged onto `overlay`. §2.12: a
 * `create`/`delete`/`restore` owns the row's visible liveness; a `set` owns
 * one field's value.
 */
export function overlayFromOps(overlay: ApplicationOverlay, ops: readonly MutationOp[]): ApplicationOverlay {
  const fields = { ...overlay.fields };
  const rows = { ...overlay.rows };
  for (const op of ops) {
    const row = { table: op.table, rowUid: op.rowUid };
    switch (op.kind) {
      case "create":
        rows[rowKeyOf(row)] = { ...row, liveness: "live" };
        break;
      case "set":
        fields[fieldKeyOf({ ...row, field: op.field })] = {
          ...row,
          field: op.field,
          value: op.value,
        };
        break;
      case "delete":
        rows[rowKeyOf(row)] = { ...row, liveness: "deleted" };
        break;
      case "restore":
        rows[rowKeyOf(row)] = { ...row, liveness: "live" };
        break;
    }
  }
  return { fields, rows };
}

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
    schemaGeneration: response.schemaGeneration,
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

function quarantineOf(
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
function slotStillOpen(durable: ClientDurableState, txn: PendingTransaction): boolean {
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

// =====================================================================
// §3.12-§3.15 Stable transaction-status classification
// =====================================================================
//
// Against relay state read inside a freshly fenced session: §3.13 steps 1-5
// are one procedure, and step 2 must acquire the fence itself. A fence that
// is merely current-but-older, or remembered from an earlier session, is not
// admissible.
//
// Client-remembered transmission state is not consulted. §2.5 / §3.13: a
// database rollback can restore a stale "never sent", so it is never proof
// of non-execution.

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
 * The exemption is epoch-scoped. §3.18 / §5.16: across an epoch replacement
 * nothing from the abandoned history is comparable, so a committed outcome
 * from an old epoch settles nothing about the new one.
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
  const authoredEpoch = currentAttempt(txn)?.semanticBody.authoredEpoch ?? null;
  if (holdsCommitted && authoredEpoch === currentEpoch) {
    return { kind: "pending", transaction: txn };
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

// =====================================================================
// The ClientProtocol step
// =====================================================================

function notifying(state: ClientState): ClientTransition {
  return { state, effects: [{ kind: "notify_local_observers" }], durableChanged: true };
}

/** Shared tail of `admitPull` / `admitSnapshot`: install `durable`, close `kind`, bump revision, notify. */
function admitted(state: ClientState, durable: ClientDurableState, kind: CarrierKind): ClientTransition {
  return notifying(
    closeCarrier(
      {
        durable: { ...durable, revision: bumpRevision(state.durable.revision) },
        ephemeral: state.ephemeral,
      },
      kind,
    ),
  );
}

function admittedPull(state: ClientState, carrier: ActiveCarrier, response: PullResponse): boolean {
  return (
    carrier.kind === "pull" &&
    // §5.8 pull-carrier admission
    response.epoch === state.durable.shadowEpoch &&
    response.schemaGeneration === state.durable.schemaGeneration &&
    response.fromSeq === state.durable.lastRelaySeq &&
    carrier.fromSeq === state.durable.lastRelaySeq
  );
}

function admittedSnapshot(carrier: ActiveCarrier, response: SnapshotResponse): boolean {
  // §5.13: session, request, and epoch/generation must match the target this
  // request was issued against. The first two alone would admit a response
  // built under a different epoch or generation; `applySnapshotShadow` adopts
  // both unconditionally.
  return (
    carrier.kind === "snapshot" &&
    response.epoch === carrier.targetEpoch &&
    response.schemaGeneration === carrier.targetSchemaGeneration
  );
}

/**
 * §5.1: which phase's carrier a response body belongs to. No open carrier, or
 * a mismatched request id, is discarded before payload interpretation.
 */
function phaseOf(body: SessionRelayBody): CarrierKind {
  switch (body.kind) {
    case "pull":
      return "pull";
    case "snapshot":
      return "snapshot";
    case "txn_status":
      return "txn_status";
    case "retire_writer":
      return "retire_writer";
    default:
      return "push";
  }
}

interface AuthoringContext {
  readonly authoring: ClientAuthoringConfig | undefined;
  readonly nowMs: number;
}

function receiveEnvelope(state: ClientState, envelope: RelayEnvelope, ctx: AuthoringContext): ClientTransition {
  const unchanged: ClientTransition = { state, effects: [], durableChanged: false };

  if (envelope.kind === "handshake_envelope") {
    // §5.1: a handshake predates the session, so request id and expected
    // phase are the whole of its admission.
    const carrier = carrierOf(state.ephemeral, "handshake");
    if (carrier === null || carrier.requestId !== envelope.requestId) return unchanged;
    return admitHandshake(state, envelope.body);
  }

  if (envelope.kind === "advance_envelope") {
    // §5.22. Makes a pull due and installs nothing, so a stale or forged
    // notice costs one pull that finds nothing.
    if (envelope.scopeId !== state.durable.scopeId) return unchanged;
    if (state.ephemeral.advanceNotified) return unchanged;
    return {
      state: {
        durable: state.durable,
        ephemeral: { ...state.ephemeral, advanceNotified: true },
      },
      effects: [],
      durableChanged: false,
    };
  }

  if (state.ephemeral.sessionId === null) return unchanged;
  if (envelope.sessionId !== state.ephemeral.sessionId) return unchanged;

  const phase = phaseOf(envelope.body);
  const carrier = carrierOf(state.ephemeral, phase);
  if (carrier === null || carrier.requestId !== envelope.requestId) return unchanged;

  const body = envelope.body;

  if (body.kind === "pull") return admitPull(state, carrier, body);
  if (body.kind === "snapshot") return admitSnapshot(state, carrier, body, ctx);

  if (
    body.kind === "push_receipt" ||
    body.kind === "attempt_identity_conflict" ||
    body.kind === "push_protocol_error"
  ) {
    return admitPushResponse(state, carrier, body, ctx);
  }

  if (body.kind === "txn_status") return admitTxnStatus(state, carrier, body);
  if (body.kind === "retire_writer") return admitRetireWriter(state, body, ctx);

  // §5.1: the response matched the outstanding carrier, so the carrier closes
  // whether or not the payload is interpreted.
  return {
    state: closeCarrier(state, phase),
    effects: [],
    durableChanged: false,
  };
}

function admitPull(
  state: ClientState,
  carrier: ActiveCarrier,
  body: Extract<SessionRelayBody, { kind: "pull" }>,
): ClientTransition {
  if (body.disposition !== null) {
    // Pull-admission refusals, and the one recovery that discharges each:
    //
    //   cursor_below_tombstone_floor  §5.7. A hard purge was missed, so only a
    //                                 snapshot can be correct again.
    //   cursor_ahead                  relay is behind the client's cursor;
    //                                 after §1.4 restoration the shadow
    //                                 describes history the relay no longer
    //                                 has. Snapshot is the only shared cut.
    //   epoch_mismatch                §5.16. Nothing across an epoch
    //                                 replacement is comparable, so reinstall
    //                                 the set wholesale. §3.5 invalidates
    //                                 the session the pull was issued under.
    //   schema_generation_changed     §7.6. The client may not proceed on a
    //                                 generation it has not negotiated.
    //                                 §7.5 handshake is the only place a
    //                                 generation is established.
    const needsSnapshot =
      body.disposition === "cursor_below_tombstone_floor" ||
      body.disposition === "cursor_ahead" ||
      body.disposition === "epoch_mismatch";
    const needsHandshake = body.disposition === "epoch_mismatch" || body.disposition === "schema_generation_changed";
    const durable: ClientDurableState = {
      ...state.durable,
      revision: bumpRevision(state.durable.revision),
      resyncRequired: state.durable.resyncRequired || needsSnapshot,
    };
    const withDurable = closeCarrier({ durable, ephemeral: state.ephemeral }, "pull");
    return notifying(needsHandshake ? restartSession(withDurable) : withDurable);
  }
  if (!admittedPull(state, carrier, body)) {
    return { state, effects: [], durableChanged: false };
  }
  // One atomic local transaction: shadow application, floor processing, then
  // transaction-granular reconciliation (§5.9, §5.10, §5.19).
  const durable = finalizeTerminals(applyPullShadow(state.durable, body));
  // A cut the relay reached is a head it had: known head never goes backwards
  // and never falls behind the cursor. Without this, `planNextRequest` would
  // pull once against the handshake head and then never again.
  const head = state.ephemeral.knownRelayHead;
  const known = head === null || body.throughSeq > head ? body.throughSeq : head;
  return admitted(
    { durable: state.durable, ephemeral: { ...state.ephemeral, knownRelayHead: known } },
    durable,
    "pull",
  );
}

function admitSnapshot(
  state: ClientState,
  carrier: ActiveCarrier,
  body: Extract<SessionRelayBody, { kind: "snapshot" }>,
  ctx: AuthoringContext,
): ClientTransition {
  if (!admittedSnapshot(carrier, body)) {
    // §5.13. The response is for the outstanding request but was built
    // against a different epoch or schema generation than it targeted, so it
    // may not be applied, because `applySnapshotShadow` adopts both
    // unconditionally. Retrying the same target would loop forever, because
    // the target comes from the last handshake, and only a new handshake can
    // move it (§3.5, §7.5).
    return {
      state: restartSession(state),
      effects: [],
      durableChanged: false,
    };
  }
  const applied = applySnapshotShadow(state.durable, body);
  if (body.epoch === state.durable.shadowEpoch) {
    return admitted(state, finalizeTerminals(applied), "snapshot");
  }
  // §2.1 / §2.7: the replacement identity is minted against the state this
  // transition began from, which no later transition can present again.
  const replacement = ctx.authoring === undefined ? null : ctx.authoring.mintWriter(state.durable);
  return admitted(state, replaceEpoch(applied, body.epoch, replacement), "snapshot");
}

/**
 * §3.18, in its order. Install the replacement-epoch snapshot as current-state
 * truth, quarantine intent the abandoned history cannot answer for, then
 * create a fresh writer.
 *
 * §3.18 / §5.16: across an epoch boundary the client's writer is
 * automatically invalid, so its fence is dropped.
 *
 * Old-epoch intent is reclassified rather than finalized: §5.16 says nothing
 * from the abandoned history is comparable, so a receipt's `outcomeRelaySeq`
 * cannot be measured against the replacement shadow's cursor. §3.18 makes
 * that intent `historically_ambiguous` by construction; §3.15 sends it to
 * `lineage_uncertain` quarantine.
 *
 * Skipping finalization without reclassifying would strand those slots:
 * never finalized, never quarantined, overlay keys owned by intent that can
 * no longer resolve.
 *
 * Held intent is inboxed before the mint (§2.12's rewind rule), so no `create`
 * reaches `openEpochWriter` holding a uid drawn from the abandoned namespace.
 *
 * A build with no authoring surface can neither mint nor author, so it keeps
 * the writer it cannot use.
 */
function replaceEpoch(applied: ClientDurableState, epoch: Epoch, replacement: WriterId | null): ClientDurableState {
  const quarantined = inboxHeldIntents(
    reclassifyForEpoch({ ...applied, writerFence: null, lastEmittedHlc: null }, epoch, (txn) =>
      (currentAttempt(txn)?.semanticBody.authoredEpoch ?? null) === epoch ? null : "historically_ambiguous",
    ),
  );
  if (replacement === null) return quarantined;
  // §2.13 / §8.21: the records `openEpochWriter` inboxes take their dependents
  // with them and release the overlay entries they were holding.
  return settleRemovedIntent(openEpochWriter(quarantined, replacement, epoch));
}

// =====================================================================
// §3.8-§3.10 / §5.1 Push response admission and slot-state advancement
// =====================================================================

/**
 * §2.12: the local record holding a writer slot. Storage is keyed by
 * `localTxnRecordId`, never `device_txn_seq`, because §2.1 restarts the writer
 * sequence at 1 while §3.17 requires the old writer's unresolved
 * transactions to survive. A response naming `(writer_id, device_txn_seq)`
 * is therefore matched by scanning both.
 */
function findSlotRecord(
  durable: ClientDurableState,
  writerId: WriterId,
  deviceTxnSeq: DeviceTxnSeq,
): readonly [string, PendingTransaction] | null {
  for (const [id, txn] of Object.entries(durable.pendingTransactions)) {
    if (txn.writerId === writerId && txn.deviceTxnSeq === deviceTxnSeq) return [id, txn];
  }
  return null;
}

/**
 * §3.9: slot still accepting outcomes. `unprocessed` and `retryable` do;
 * `terminal` is absorbing; `diverged` needs recovery.
 */
function slotAcceptsOutcome(txn: PendingTransaction): boolean {
  return txn.slotState.kind === "unprocessed" || txn.slotState.kind === "retryable";
}

/**
 * §3.8: slot state an admitted receipt puts the local record into.
 *
 * `latestEvaluatedAttemptNo` is the whole of the client's slot binding: the
 * next attempt is this number plus one. It comes from the admitted receipt,
 * never the client's latest authored attempt. The two diverge when an
 * attempt is refused by a non-outcome error, which creates no receipt and
 * does not advance the relay's slot. Numbering from the client's counter
 * would then skip a number and fail §3.8's successor test forever.
 *
 * A terminal outcome has no binding. §3.10 clears the open-slot binding.
 */
function slotStateFor(receipt: AttemptReceipt): SlotState {
  if (receipt.terminal) {
    return {
      // §5.5: outcome known but the cursor has not reached `outcomeRelaySeq`,
      // so the shadow does not yet reflect it. The ordinary sync loop
      // advances the cursor.
      kind: "terminal_awaiting_cursor",
      terminalAttemptNo: receipt.attemptNo,
      receipt,
    };
  }
  return {
    kind: "retryable",
    currentAttemptNo: receipt.attemptNo,
    latestEvaluatedAttemptNo: receipt.attemptNo,
    receipt,
  };
}

function admitPushResponse(
  state: ClientState,
  carrier: ActiveCarrier,
  body: Extract<SessionRelayBody, { kind: `push_${string}` } | { kind: "attempt_identity_conflict" }>,
  ctx: AuthoringContext,
): ClientTransition {
  const closed = closeCarrier(state, "push");
  const untouched: ClientTransition = {
    state: closed,
    effects: [],
    durableChanged: false,
  };

  // §3.10: which errors do not consume the slot. `missing_predecessor`, a
  // stale fence, schema or epoch mismatch, `attempt_identity_conflict`,
  // `slot_identity_conflict`, `invalid_attempt_progression`,
  // `receipt_window_full` and the other writer-divergence errors are not
  // outcomes: they create no receipt, do not advance `processed_txn_seq`,
  // do not mutate synchronized state, and do not change the open-slot
  // binding. The carrier closes and the slot is left as it was.
  //
  // `stale_writer_fence` is the exception. §2.2: a newer fence revokes this
  // connection's authority, so re-sending under the fence it still holds
  // can never succeed. Drop the fence and the session so the next handshake
  // re-acquires under §3.6. `admitRetireWriter` uses the same answer.
  if (body.kind === "push_protocol_error" && body.disposition === "stale_writer_fence") {
    return {
      state: restartSession({
        durable: {
          ...closed.durable,
          revision: bumpRevision(closed.durable.revision),
          writerFence: null,
        },
        ephemeral: closed.ephemeral,
      }),
      effects: [],
      durableChanged: true,
    };
  }
  // §7.6 / §7.5 / §7.7: the carrier names the slot this response is about,
  // since `push_protocol_error` itself carries no writer/slot identity.
  // `retryStaleSchemaGeneration` re-stamps it once a later handshake has
  // granted a newer generation than the one this attempt was authored with.
  if (body.kind === "push_protocol_error" && body.disposition === "schema_generation_changed") {
    const generation = closed.durable.schemaGeneration;
    const config = ctx.authoring;
    if (generation === null || config === undefined || carrier.kind !== "push") return untouched;
    const found = findSlotRecord(closed.durable, carrier.writerId, carrier.deviceTxnSeq);
    if (found === null) return untouched;
    const [id, txn] = found;
    const attempt = currentAttempt(txn);
    if (attempt === null || attempt.attemptNo !== carrier.attemptNo || !slotAcceptsOutcome(txn)) return untouched;
    const repaired = retryStaleSchemaGeneration(closed.durable, id, txn, generation, config);
    if (repaired === null) return untouched;
    return notifying({ durable: repaired, ephemeral: closed.ephemeral });
  }
  if (body.kind !== "push_receipt") return untouched;

  const receipt = body.receipt;
  const found = findSlotRecord(state.durable, receipt.writerId, receipt.deviceTxnSeq);
  if (found === null) return untouched;
  const [id, txn] = found;

  const attempt = currentAttempt(txn);
  if (attempt === null) return untouched;

  // §3.9. An attempt response older than the client's current attempt number
  // is historical information only: it cannot create another retry, restore
  // `retryable`, change a terminal slot, or alter the relay shadow. The hash
  // is checked with it because §3.8 binds one attempt key to one semantic
  // hash, so a differing hash names a body this record never authored.
  if (receipt.attemptNo !== attempt.attemptNo) {
    // §3.9 also treats a response whose attempt number is greater than local
    // state as a divergence unless that attempt was already durably prepared
    // here. Every attempt this database authored is in `attempts`, so one
    // above all of them was authored by a different copy of this writer.
    const prepared = txn.attempts.some((a) => a.attemptNo >= receipt.attemptNo);
    if (!prepared && slotAcceptsOutcome(txn)) {
      return divergeSlot(
        closed,
        id,
        txn,
        `push receipt for attempt ${String(receipt.attemptNo)}, above every attempt prepared locally`,
      );
    }
    return untouched;
  }
  if (receipt.attemptHash !== attempt.attemptHash) {
    return untouched;
  }
  if (!slotAcceptsOutcome(txn)) return untouched;

  const pendingTransactions = {
    ...state.durable.pendingTransactions,
    [id]: { ...txn, slotState: slotStateFor(receipt) },
  };
  // §5.5: finalize immediately when the cursor has already reached
  // `outcomeRelaySeq`. A transaction whose candidates all lost allocated no
  // sequence, so its outcome sequence can be one the client already holds.
  // The ordinary sync loop resolves the rest on its next admitted pull.
  const durable = finalizeTerminals({
    ...state.durable,
    revision: bumpRevision(state.durable.revision),
    pendingTransactions,
  });

  return notifying({ durable, ephemeral: closed.ephemeral });
}

// =====================================================================
// §3.13 Fenced status scan that admits one status read
// =====================================================================

/**
 * §3.13 step 4. Classify one unresolved transaction from a status read made
 * under the fence this procedure acquired, and apply §3.15's consequence.
 *
 * The fence check is the whole guarantee. A response read under any other
 * fence, such as after the scan restarted or a clone advanced the writer,
 * does not satisfy steps 1-4 as one procedure, so nothing may be concluded
 * and the scan begins again.
 */
function admitTxnStatus(
  state: ClientState,
  carrier: ActiveCarrier,
  body: Extract<SessionRelayBody, { kind: "txn_status" }>,
): ClientTransition {
  const closed = closeCarrier(state, "txn_status");
  const scan = state.ephemeral.statusScan;
  if (scan === null || scan.fence === null || carrier.kind !== "txn_status") {
    return { state: closed, effects: [], durableChanged: false };
  }

  // Slot comes from the carrier. Receipt-bearing variants of
  // `TxnStatusResponse` include no slot identity, and the carrier is what
  // §5.1 already matched the response against. The payload cannot name
  // the slot.
  const found = findSlotRecord(state.durable, carrier.writerId, carrier.deviceTxnSeq);
  if (found === null) {
    // The record went away under the scan. Advance past the id the scan asked
    // about rather than passing nothing, or `pending` never drains and the
    // writer stays paused.
    return {
      state: advanceStatusScan(closed, scan.pending[0] ?? ""),
      effects: [],
      durableChanged: false,
    };
  }
  const [id, txn] = found;

  // The read must have happened under this procedure's fence.
  if (body.disposition === "stale_writer_fence") {
    return { state: restartStatusScan(closed), effects: [], durableChanged: false };
  }

  const classification = classifyFromTxnStatus(body, txn);
  const advanced = advanceStatusScan(closed, id);
  if (classification === null) {
    // Inconclusive, or an ordinary outcome the slot already accounts for.
    // Either way this record is done with the scan and nothing is recorded.
    return { state: advanced, effects: [], durableChanged: false };
  }

  // §3.18 owns an epoch replacement, and its first step is installing the
  // replacement-epoch snapshot. Removing the record here consumes a
  // `device_txn_seq` the relay has not terminalized, and §2.3 then refuses
  // every later slot of this writer for as long as it lives. §3.19's abort
  // cannot close that slot either, because §2.4 fixes `authored_epoch` into
  // the attempt and §3.19 chains the abort from it, so the abort names the
  // abandoned epoch too. `replaceEpoch` inboxes this record and opens a
  // replacement writer once the snapshot arrives.
  if (body.disposition === "unknown_after_epoch_reset" && slotStillOpen(state.durable, txn)) {
    return { state: advanced, effects: [], durableChanged: false };
  }

  const effect = applyClassification(txn, classification, state.durable.shadowEpoch);
  const pendingTransactions = { ...state.durable.pendingTransactions };
  const quarantine = { ...state.durable.quarantine };
  if (effect.kind === "pending") pendingTransactions[id] = effect.transaction;
  else {
    // §3.15 quarantines a slot §3.13 read as terminal-with-no-receipt, whose
    // number the relay's `processed_txn_seq` already covers, so this record
    // owes no §3.19 abort.
    //
    // §2.13: the referenced operation must be retained while any unresolved
    // transaction names it, and a transaction built on intent whose fate
    // cannot be settled has a lineage that cannot be settled either.
    // `settleRemovedIntent` below takes that closure, and keeps a dependent
    // whose own slot is still open for its abort (§2.3).
    quarantine[id] = effect.intent;
    delete pendingTransactions[id];
  }

  return notifying({
    // §2.13 / §8.21: a quarantined record takes its dependents and releases
    // the overlay entries it was holding.
    durable: settleRemovedIntent({
      ...state.durable,
      revision: bumpRevision(state.durable.revision),
      pendingTransactions,
      quarantine,
    }),
    ephemeral: advanced.ephemeral,
  });
}

// =====================================================================
// §3.17 Writer migration
// =====================================================================

/**
 * §3.7 / §3.17 steps 6 and 8. The old writer is retired, so a new one may be
 * created and the recoverable set inboxed in one atomic local transaction.
 *
 * Steps 4–5 (drop PENDING, abort the bound retryable) run before this
 * request is issued. `retire_writer` alone does not terminalize the slot.
 *
 * `already_retired` counts: the requirement is that the old writer cannot
 * create another state transition, and a writer some other copy already
 * retired satisfies it.
 *
 * `stale_writer_fence` does not. §3.7: another clone acquired a newer fence,
 * so this copy's view is not authoritative and recovery must restart. The
 * fence is dropped so the next handshake re-establishes it.
 */
function admitRetireWriter(
  state: ClientState,
  body: Extract<SessionRelayBody, { kind: "retire_writer" }>,
  ctx: AuthoringContext,
): ClientTransition {
  const closed = closeCarrier(state, "retire_writer");
  if (body.disposition === "stale_writer_fence") {
    return {
      state: {
        durable: { ...closed.durable, revision: bumpRevision(closed.durable.revision), writerFence: null },
        ephemeral: closed.ephemeral,
      },
      effects: [],
      durableChanged: true,
    };
  }
  const authoring = ctx.authoring;
  if (authoring === undefined) return { state: closed, effects: [], durableChanged: false };

  // §2.1: a new writer is created when the old one was explicitly retired.
  // Transaction sequence begins at 1; fresh creation namespace.
  const newWriterId = authoring.mintWriter(closed.durable);

  // Rotation first: "the recoverable set" is the intent of a writer that is
  // no longer current (§3.17). Inboxing against a state that still named
  // the old writer as current would find nothing to recover. §3.11's
  // acknowledgement for the writer being retired is read there too, which is
  // why the retiring identity is passed rather than inferred from the map.
  const rotated: ClientDurableState = { ...closed.durable, writerId: newWriterId };
  const inboxed = inboxRecoverableSet(rotated, closed.durable.writerId);

  // §2.13: inboxed records leave `pendingTransactions`, so anything left
  // naming one of them is swept into quarantine rather than left dangling.
  return notifying({
    durable: settleRemovedIntent(inboxed),
    ephemeral: closed.ephemeral,
  });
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
function reconcileUnownedOverlay(durable: ClientDurableState): ClientDurableState {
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
function settleRemovedIntent(durable: ClientDurableState): ClientDurableState {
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
function quarantineDanglingDependents(durable: ClientDurableState): ClientDurableState {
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
      if (slotStillOpen(durable, txn)) {
        next[id] = withdrawnRecord(txn, "lineage_uncertain");
      } else {
        quarantine[id] = quarantineOf(txn, "lineage_uncertain", null);
        delete next[id];
      }
    }
    pending = next;
    changed = true;
  }

  if (!changed) return durable;
  return { ...durable, pendingTransactions: pending, quarantine };
}

/**
 * §3.9 `diverged`, and its recovery trigger.
 *
 * §3.9 defines the condition, §3.13 the fenced status scan that answers
 * "what happened?", and §3.17 the writer migration that follows. A diverged
 * slot that waits for an unrelated restart holds its writer sequence for an
 * arbitrary time, and nothing else in the loop ever asks about it.
 *
 * Entering `diverged` begins the scan. `beginStatusScan` already includes
 * diverged slots, and it drops the session so §3.13 step 2's fence
 * acquisition happens inside the procedure. That is why the scan cannot
 * reuse the fence the client is holding.
 */
function divergeSlot(state: ClientState, id: string, txn: PendingTransaction, reason: string): ClientTransition {
  const diverged: ClientState = {
    durable: {
      ...state.durable,
      revision: bumpRevision(state.durable.revision),
      pendingTransactions: {
        ...state.durable.pendingTransactions,
        [id]: { ...txn, slotState: { kind: "diverged", reason } },
      },
    },
    ephemeral: state.ephemeral,
  };
  return notifying(beginStatusScan(diverged));
}

// =====================================================================
// §2.12 Authoring axis
// =====================================================================

/**
 * May this client author a new semantic attempt right now?
 *
 * Distinct from `transmissionPaused`. The two do not coincide:
 *
 *   §3.13 fenced status scan   transmission only. The scan classifies what
 *                              was unresolved when it began, so intent
 *                              authored afterwards is not in that set.
 *                              That is why `transmissionPaused` is not a
 *                              disjunct.
 *   §6.2 clock-skew repair     transmission and authoring: a transaction
 *                              stamped from the unrepaired clock would miss
 *                              the suffix the repair rewrites and survive
 *                              with the HLC the repair exists to eliminate.
 *   §3.17 writer migration     transmission and authoring: a transaction
 *                              authored under a writer about to be retired
 *                              cannot be transmitted, and would be another
 *                              old-writer record after the inbox set is
 *                              defined.
 *   §6.3 blocked clock         authoring: no valid stamp strictly above the
 *                              accepted floor exists. Local mutation is not
 *                              refused; it is accepted and held instead (§2.12).
 *   §7.5 schema refused        authoring: the relay's selection has moved past
 *                              the generation this build holds, so §7.6 refuses
 *                              every attempt naming it and §2.3 blocks the
 *                              slots behind it. Held instead (§2.12).
 *
 * The §6.2 / §3.17 conditions are derived (`migrationWarranted`; §6.2
 * repair is one atomic step inside `reconcileRetryables`) rather than stored
 * as a flag that could disagree with the condition. `blockedClock` and
 * `schemaRefusal` outlive the step that established them, and are durable for
 * that reason (§6.3, §2.12).
 *
 * Defined in `./sync` beside `migrationWarranted` (a disjunct) because
 * `handshakeNeedsFence` needs it too; importing the other way would cycle
 * `sync` ↔ this module.
 */
export { authoringPaused } from "./sync.ts";

/**
 * §7.13. One local mutation: the domain change and its protocol intent commit
 * together, then the core takes §5.6's next step.
 *
 * While authoring is paused the intent is accepted and held with no semantic
 * attempt (§2.12); `continueWith` authors it the moment authoring resumes.
 * The one refusal is §2.12's bound on how much may be held at once, reported
 * as `heldIntentRefusal` so the caller can fail the write with a reason.
 */
function applyLocalMutation(
  state: ClientState,
  intent: LocalMutationIntent,
  authoring: ClientAuthoringConfig | undefined,
  nowMs: number,
): ClientTransition {
  const unchanged: ClientTransition = { state, effects: [], durableChanged: false };
  // Authoring surface is application-supplied (§2.4 attempt hash, §2.6
  // row-uid codec, §2.12 id mint). Without it the core cannot author or hold.
  if (authoring === undefined) return unchanged;

  const paused = authoringPaused(state);
  if (paused && intent.ops.length > 0 && !heldIntentAdmits(state.durable, authoring, intent.ops)) {
    return { ...unchanged, heldIntentRefusal: heldIntentPressure(state.durable, authoring) };
  }

  const retained = intent.identity;
  const result = paused
    ? // §2.12: row identity is allocated at hold time wherever the writer is
      // stable, which is every pause except §3.17. Under §6.2, §6.3 and §2.1
      // genesis the writer is already minted and only the HLC or epoch is
      // missing, so the created row is optimistically visible at once.
      holdLocalMutation(state.durable, intent, authoring, !migrationWarranted(state.durable), retained)
    : authorLocalMutation(
        state.durable,
        intent,
        authoring,
        nowMs,
        // Client-transaction commit: UIDs were tentative in the session,
        // not hold-time reservations. `buildOps` allocates from
        // `nextCreatorRowSeq` in the same order the session minted.
        retained === undefined ? undefined : { ...retained, reservedRows: new Map() },
      );
  if (result === null) return unchanged;

  return {
    ...notifying({ durable: result.durable, ephemeral: state.ephemeral }),
    mutationCommit: result.commit,
  };
}

/**
 * §2.3. One withdrawn slot per wake, in writer-sequence order. The relay
 * evaluates them in that order, and every later slot waits behind the
 * earliest open one.
 */
function sweepWithdrawnSlots(durable: ClientDurableState, authoring: ClientAuthoringConfig): ClientDurableState | null {
  return firstPendingBySeq(durable, (id, txn) => abortWithdrawnSlot(durable, id, txn, authoring));
}

/**
 * §5.19. One doomed slot per wake, in writer-sequence order, so a wake stays
 * a bounded step.
 */
function sweepDoomedSlots(durable: ClientDurableState, authoring: ClientAuthoringConfig): ClientDurableState | null {
  return firstPendingBySeq(durable, (id, txn) => abortDoomedSlot(durable, id, txn, authoring));
}

/**
 * §3.16. Apply one operator decision about one quarantined intent.
 *
 * The two outcomes are not symmetric, and neither is a default. `recover`
 * may duplicate work that already executed, and `discard` may lose work that
 * never did. The protocol cannot settle which is correct, because that is
 * what `historically_ambiguous` means, so this only records the decision.
 */
function resolveQuarantined(
  state: ClientState,
  quarantineId: string,
  decision: QuarantineDecision,
  authoring: ClientAuthoringConfig | undefined,
  nowMs: number,
): ClientTransition {
  const unchanged: ClientTransition = { state, effects: [], durableChanged: false };

  if (decision === "discard") {
    const durable = discardQuarantined(state.durable, quarantineId);
    if (durable === null) return unchanged;
    return notifying({ durable, ephemeral: state.ephemeral });
  }

  // Recovery authors a new intent, so it needs the authoring surface. The attempt hash,
  // local id mint, and §2.6 row-uid codec are all application-supplied.
  if (authoring === undefined) return unchanged;
  // §6.3: a blocked clock cannot stamp a recovered body any more than a new one.
  if (state.durable.blockedClock) return unchanged;
  const durable = recoverAmbiguous(state.durable, quarantineId, authoring, nowMs);
  if (durable === null) return unchanged;
  return notifying({ durable, ephemeral: state.ephemeral });
}

export interface ClientProtocolOptions {
  readonly sync?: Partial<ClientSyncConfig>;
  /**
   * Application-supplied authoring surface (§2.4 attempt hash, §2.6 row-uid
   * codec, §2.12 id mint, §4.9 merge). Omitted, the core can neither author
   * nor repair.
   */
  readonly authoring?: ClientAuthoringConfig;
}

/**
 * Sync, pull/snapshot application, push admission, authoring, retry/repair,
 * fenced status scan, and writer migration.
 *
 * There is no standalone §3.11 acknowledgement request. The watermark rides
 * on the push (`ackCandidateFor`), which is §3.2's fused form, and on the
 * handshake, which is what a client with no push left to send has.
 */
export function createClientProtocol(options: ClientProtocolOptions = {}): ClientProtocol {
  const config: ClientSyncConfig = { ...DEFAULT_CLIENT_SYNC_CONFIG, ...options.sync };
  const authoring = options.authoring;

  /** The wake's authoring work, then §5.6's next step. */
  function continueWith(before: ClientTransition, nowMs: number): ClientTransition {
    let state = before.state;
    let authored = false;
    if (authoring !== undefined) {
      if (migrationWarranted(state.durable)) {
        // §3.17 steps 4–5: drop PENDING from inbox-bound records, then abort
        // the open bound retryable. Do not rebase it (§3.17 does not
        // reconstruct) and do not §5.19-abort a PU slot that rewind inboxes.
        const rewind = prepareRewindAbort(state.durable, authoring);
        if (rewind !== null) {
          state = { durable: rewind, ephemeral: state.ephemeral };
          authored = true;
        }
      } else {
        // §2.3: a withdrawn slot blocks every later one until its abort lands,
        // so it is closed before any repair or newly authored intent queues
        // behind it.
        const withdrawn = sweepWithdrawnSlots(state.durable, authoring);
        if (withdrawn !== null) {
          state = { durable: withdrawn, ephemeral: state.ephemeral };
          authored = true;
        }
        // §5.6: finalize (on admission) → reconcile known-nonterminal → push.
        // Repair before the doomed sweep so a repaired attempt stays ahead of
        // newly authored intent in the writer sequence.
        const reconciled = reconcileRetryables(state.durable, authoring, config.maxClockSkewMs);
        if (reconciled !== null) {
          state = { durable: reconciled, ephemeral: state.ephemeral };
          authored = true;
        }
        // §5.19: abort a doomed slot after repairs, before it can be pushed.
        const doomed = sweepDoomedSlots(state.durable, authoring);
        if (doomed !== null) {
          state = { durable: doomed, ephemeral: state.ephemeral };
          authored = true;
        }
        // §2.12: stamp held intent after repairs, in acceptance order, above the
        // corrected floor / new writer. Drain the whole queue this wake: unlike
        // the shadow-bounded sweeps above, this queue is the pause's accepted
        // work, and one-per-wake would make stamp order depend on wake timing.
        while (!authoringPaused(state)) {
          const held = authorHeldIntent(state.durable, authoring, nowMs);
          if (held === null) break;
          state = { durable: held, ephemeral: state.ephemeral };
          authored = true;
        }
      }
    }
    if (authored) {
      // §3.19/§5.19: abort withdraws intent; release its overlay keys now.
      state = { durable: reconcileUnownedOverlay(state.durable), ephemeral: state.ephemeral };
    }
    const after = syncStep(state, nowMs, config);
    // §5.9: one notification per commit. Admission may already have emitted one.
    const alreadyNotified = before.effects.some((effect) => effect.kind === "notify_local_observers");
    const notify: readonly ClientEffect[] = authored && !alreadyNotified ? [{ kind: "notify_local_observers" }] : [];
    return {
      state: after.state,
      effects: [...before.effects, ...notify, ...after.effects],
      durableChanged: before.durableChanged || authored || after.durableChanged,
      mutationCommit: before.mutationCommit,
      heldIntentRefusal: before.heldIntentRefusal,
    };
  }

  const idle = (state: ClientState): ClientTransition => ({
    state,
    effects: [],
    durableChanged: false,
  });

  return {
    config,

    hydrate(durable: ClientDurableState): ClientState {
      // Ephemeral state is derived solely from durable state: no session, no
      // carrier. §5.7's outstanding resync obligation survives in `durable`.
      return { durable, ephemeral: emptyEphemeralState() };
    },

    step(state: ClientState, event: ClientEvent): ClientTransition {
      switch (event.kind) {
        case "receive":
          // An admitted response closes the carrier, so the loop runs again
          // to take §5.6's next step.
          return continueWith(receiveEnvelope(state, event.envelope, { authoring, nowMs: event.nowMs }), event.nowMs);

        case "request_timeout": {
          // §5.2. Closing the carrier is a client-side admission rule only;
          // it does not cancel the request, which may still arrive and
          // execute. The timeout names a request id, so it retires whichever
          // phase's carrier is holding that id. If no carrier holds it,
          // nothing is retired.
          let next = state;
          for (const carrier of Object.values(state.ephemeral.carriers)) {
            if (carrier !== undefined && carrier.requestId === event.requestId) {
              next = closeCarrier(next, carrier.kind);
            }
          }
          if (next === state) return { state, effects: [], durableChanged: false };
          return syncStep(next, event.nowMs, config);
        }

        case "wake_sync":
          return continueWith(idle({ ...state, ephemeral: { ...state.ephemeral, pullRequested: true } }), event.nowMs);

        case "timer_fired":
        case "durable_local_state_changed":
          return continueWith(idle(state), event.nowMs);

        case "local_mutation":
          // §7.13: domain change and protocol intent commit together, then
          // the ordinary loop runs so freshly authored intent, which is
          // transmittable, can go out on this wake.
          return continueWith(applyLocalMutation(state, event.intent, authoring, event.nowMs), event.nowMs);

        case "resolve_quarantined":
          // §3.16 applies the operator decision, then the ordinary loop runs
          // so a recovered record can be transmitted on this wake.
          return continueWith(
            resolveQuarantined(state, event.quarantineId, event.decision, authoring, event.nowMs),
            event.nowMs,
          );

        case "transport_online":
        case "transport_offline": {
          const online = event.kind === "transport_online";
          if (state.ephemeral.online === online) {
            return { state, effects: [], durableChanged: false };
          }
          const next: ClientState = {
            ...state,
            ephemeral: { ...state.ephemeral, online },
          };
          // Going offline abandons every outstanding admission window; §5.2
          // again, the requests themselves are not cancelled.
          return syncStep(online ? next : closeAllCarriers(next), event.nowMs, config);
        }

        case "restart": {
          // §2.5: restart recovers no transmission provenance. Begin the §3.13
          // fenced scan rather than resending from what the database remembers,
          // because a restore can bring back a stale "never sent".
          const fresh: ClientState = {
            durable: state.durable,
            ephemeral: emptyEphemeralState(),
          };
          return continueWith(idle(beginStatusScan(fresh)), event.nowMs);
        }
      }
    },
  };
}
