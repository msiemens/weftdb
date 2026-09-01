/**
 * SPEC §3.17 writer migration, §3.16 explicit recovery of inbox material,
 * and §2.7's recover-safety check.
 *
 * §3.17 does not reconstruct local authored intent. After the old writer
 * is retired, the recoverable set is inboxed; the replacement writer does
 * not inherit a rewritten graph. §3.16 recover mints a fresh local record
 * and a fresh logical intent, remaps creates into the current writer's
 * namespace, and restamps sets as LWW.
 */

import type { CreatorRowSeq, DeviceTxnSeq, Epoch, Hlc, MutationOp, RowUid, WriterId } from "../protocol/index.ts";

import { emitCorrectedHlc } from "./hlc.ts";
import { ackCandidateFor } from "./sync.ts";
import {
  lastMutationOps,
  fieldKeyOf,
  freshAttempts,
  freshMutationBody,
  freshSlotState,
  isSettled,
  rowKeyOf,
} from "./core.ts";
import {
  bumpRevision,
  type ClientAuthoringConfig,
  type ClientDurableState,
  type PendingTransaction,
  type QuarantinedIntent,
} from "./types.ts";

/**
 * §3.17. The old writer's recoverable set, in `deviceTxnSeq` order.
 *
 * Only `proven_unprocessed` and `proven_foreign`. §3.15 excludes
 * historically-ambiguous from any automatic path because it is already in
 * `lineage_uncertain` quarantine and leaves only by §3.16's explicit
 * decision.
 */
export function recoverableSet(durable: ClientDurableState): readonly (readonly [string, PendingTransaction])[] {
  return Object.entries(durable.pendingTransactions)
    .filter(
      ([, t]) =>
        !isSettled(t) &&
        t.writerId !== durable.writerId &&
        (t.recoveryClassification === "proven_unprocessed" || t.recoveryClassification === "proven_foreign"),
    )
    .sort((a, b) => (a[1].deviceTxnSeq as number) - (b[1].deviceTxnSeq as number));
}

/**
 * §3.16. Creates are always recoverable. Every other op must name a row
 * this body creates or a row that is still in the current shadow. A
 * reference to an abandoned identity (hard-purged, or a create that will
 * not be reminted into this recovery) is refused.
 */
export function recoverSafe(ops: readonly MutationOp[], durable: ClientDurableState): boolean {
  const created = new Set<string>();
  for (const op of ops) {
    if (op.kind === "create") created.add(rowKeyOf({ table: op.table, rowUid: op.rowUid }));
  }
  for (const op of ops) {
    if (op.kind === "create") continue;
    const key = rowKeyOf({ table: op.table, rowUid: op.rowUid });
    if (created.has(key)) continue;
    if (durable.shadow.rows[key] !== undefined) continue;
    return false;
  }
  return true;
}

function inboxOf(txn: PendingTransaction, reason: QuarantinedIntent["reason"] = "inbox"): QuarantinedIntent {
  return {
    id: txn.localTxnRecordId,
    logicalIntentId: txn.logicalIntentId,
    originalWriterId: txn.writerId,
    originalDeviceTxnSeq: txn.deviceTxnSeq,
    txnId: txn.txnId,
    reason,
    recoveryClassification: txn.recoveryClassification,
    ops: lastMutationOps(txn),
  };
}

/**
 * §3.17. Inbox the old writer's recoverable set and open a replacement
 * writer sequence. Caller must already have rotated `writerId`.
 *
 * Does not mint new protocol bodies. Held intent in a known-current lineage
 * is not inboxed here; `inboxHeldIntents` covers clone, rollback, and a
 * new-epoch snapshot.
 */
export function inboxRecoverableSet(durable: ClientDurableState, retiring: WriterId): ClientDurableState {
  const set = recoverableSet(durable);
  const pending: Record<string, PendingTransaction> = { ...durable.pendingTransactions };
  const quarantine: Record<string, QuarantinedIntent> = { ...durable.quarantine };
  for (const [id, txn] of set) {
    quarantine[id] = inboxOf(txn);
    delete pending[id];
  }
  const inboxed: ClientDurableState = { ...durable, pendingTransactions: pending, quarantine };

  // §3.11 rotation. The retiring writer's watermark is read here, against the
  // state that still holds its records and the intent just inboxed under it,
  // and kept so the handshake can deliver it and the relay can GC. §2.1 starts
  // the replacement at zero. Every earlier writer is dropped, because §3.17
  // restarts the session for its status scan, so the entry an earlier rotation
  // left has already had a handshake to travel on.
  const receiptAckSeqs: Record<string, DeviceTxnSeq> = {
    [String(durable.writerId)]: 0 as DeviceTxnSeq,
    [String(retiring)]: ackCandidateFor(inboxed, retiring),
  };

  return {
    ...inboxed,
    revision: bumpRevision(durable.revision),
    writerFence: null,
    nextDeviceTxnSeq: 1 as DeviceTxnSeq,
    nextCreatorRowSeq: 1 as CreatorRowSeq,
    receiptAckSeqs,
    lastEmittedHlc: null,
  };
}

/**
 * §3.18 step 3. Open a replacement writer sequence in the new epoch.
 *
 * Every unresolved record left after reclassification belongs to a writer of
 * the abandoned lineage, which §3.18 makes automatically invalid, so no relay
 * will ever evaluate its slot. Its material goes to the inbox, where §3.16
 * `recover` can author it again under the writer this opens. A record kept in
 * place holds a `device_txn_seq` nothing can terminalize and an overlay entry
 * nothing can settle.
 *
 * A record already withdrawn keeps the reason its withdrawal recorded, because
 * §5.19 gives one transaction one reconciliation decision. §3.18 abandons the
 * writer's sequence, so the abort that reason was waiting for is never sent.
 *
 * The epoch is adopted here because §2.1 has the client learn it from the
 * recovery itself, and §2.4 fixes it into every attempt this writer authors.
 * An attempt stamped with the abandoned epoch is refused for its whole life,
 * and §2.3 then refuses every slot behind it.
 */
export function openEpochWriter(durable: ClientDurableState, writerId: WriterId, epoch: Epoch): ClientDurableState {
  const pending: Record<string, PendingTransaction> = {};
  const quarantine: Record<string, QuarantinedIntent> = { ...durable.quarantine };
  for (const [id, txn] of Object.entries(durable.pendingTransactions)) {
    if (isSettled(txn)) pending[id] = txn;
    else quarantine[id] = inboxOf(txn, txn.withdrawnTo ?? "inbox");
  }
  return {
    ...durable,
    revision: bumpRevision(durable.revision),
    writerId,
    writerEpoch: epoch,
    writerFence: null,
    nextDeviceTxnSeq: 1 as DeviceTxnSeq,
    nextCreatorRowSeq: 1 as CreatorRowSeq,
    // §3.11 is per writer, and §2.1 restarts the sequence at 1. The abandoned
    // writer's entry goes with it: §5.17 leaves its receipts as retained
    // history of an epoch this client no longer holds, and the relay refuses
    // an acknowledgement for a writer whose epoch is not the scope's.
    receiptAckSeqs: { [String(writerId)]: 0 as DeviceTxnSeq },
    lastEmittedHlc: null,
    pendingTransactions: pending,
    quarantine,
  };
}

/**
 * §3.16. Which quarantine reasons an explicit `recover` may act on.
 *
 *   inbox               §3.17 leftover after rewind. Recover mints a new intent.
 *   lineage_uncertain   §3.15/§3.16. Execution is undecidable.
 *   retry_exhausted     §3.19/§3.20. The abort mutated nothing.
 *   missing_row         §5.19 / missing-row rejection. Recoverable only when
 *                       `recoverSafe` still holds (a purged target does not).
 *
 * Refused: `writer_diverged` and `other`. All reasons remain available to
 * `discard`. `recoverAmbiguous` also requires `recoverSafe`.
 */
export function isRecoverable(reason: QuarantinedIntent["reason"]): boolean {
  return (
    reason === "inbox" || reason === "lineage_uncertain" || reason === "retry_exhausted" || reason === "missing_row"
  );
}

function remappedRowUid(op: MutationOp, rowMap: ReadonlyMap<string, RowUid>): RowUid {
  return rowMap.get(rowKeyOf({ table: op.table, rowUid: op.rowUid })) ?? op.rowUid;
}

function recoveredOp(
  op: MutationOp,
  hlc: Hlc,
  rowUid: RowUid,
  create: { readonly rowUid: RowUid; readonly creatorRowSeq: CreatorRowSeq } | null,
): MutationOp {
  switch (op.kind) {
    case "create":
      return {
        kind: "create",
        table: op.table,
        rowUid: create!.rowUid,
        creatorRowSeq: create!.creatorRowSeq,
        hlc,
      };
    case "set":
      return {
        kind: "set",
        mode: "lww",
        table: op.table,
        rowUid,
        field: op.field,
        value: op.value,
        hlc,
      };
    case "delete":
      return { kind: "delete", table: op.table, rowUid, hlc };
    case "restore":
      return { kind: "restore", table: op.table, rowUid, hlc };
  }
}

function overlayFromOps(
  overlay: ClientDurableState["overlay"],
  ops: readonly MutationOp[],
): ClientDurableState["overlay"] {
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
 * §3.16. Explicit recovery of quarantined intent as a new intent.
 *
 * Mints a fresh `local_txn_record_id` and a fresh `logical_intent_id`.
 * Creates take UIDs from the current writer's namespace. Sets become LWW:
 * exact-base ancestry of the abandoned body does not survive.
 */
export function recoverAmbiguous(
  durable: ClientDurableState,
  quarantineId: string,
  config: ClientAuthoringConfig,
  nowMs: number,
): ClientDurableState | null {
  const intent = durable.quarantine[quarantineId];
  if (intent === undefined) return null;
  if (!isRecoverable(intent.reason)) return null;
  if (intent.ops.length === 0) return null;
  if (!recoverSafe(intent.ops, durable)) return null;
  const { writerEpoch, schemaGeneration } = durable;
  if (writerEpoch === null || schemaGeneration === null) return null;

  let nextCreatorRowSeq = durable.nextCreatorRowSeq as number;
  let previous: Hlc | null = durable.observedHlcFloor;
  const rowMap = new Map<string, RowUid>();

  const ops: MutationOp[] = intent.ops.map((op) => {
    const hlc = emitCorrectedHlc(durable, previous, nowMs);
    previous = hlc;
    if (op.kind === "create") {
      const creatorRowSeq = nextCreatorRowSeq as CreatorRowSeq;
      const rowUid = config.encodeRowUid(durable.writerId, creatorRowSeq);
      nextCreatorRowSeq += 1;
      rowMap.set(rowKeyOf({ table: op.table, rowUid: op.rowUid }), rowUid);
      return recoveredOp(op, hlc, rowUid, { rowUid, creatorRowSeq });
    }
    return recoveredOp(op, hlc, remappedRowUid(op, rowMap), null);
  });

  const ids = config.mintIds(durable, `recover:${quarantineId}`);
  const body = freshMutationBody({
    writerId: durable.writerId,
    deviceTxnSeq: durable.nextDeviceTxnSeq,
    txnId: ids.txnId,
    authoredEpoch: writerEpoch,
    authoredSchemaGeneration: schemaGeneration,
    ops,
  });

  const quarantine: Record<string, QuarantinedIntent> = { ...durable.quarantine };
  delete quarantine[quarantineId];

  return {
    ...durable,
    revision: bumpRevision(durable.revision),
    nextDeviceTxnSeq: ((durable.nextDeviceTxnSeq as number) + 1) as DeviceTxnSeq,
    nextCreatorRowSeq: nextCreatorRowSeq as CreatorRowSeq,
    lastEmittedHlc: previous,
    quarantine,
    overlay: overlayFromOps(durable.overlay, ops),
    pendingTransactions: {
      ...durable.pendingTransactions,
      [ids.localTxnRecordId]: {
        localTxnRecordId: ids.localTxnRecordId,
        logicalIntentId: ids.logicalIntentId,
        writerId: durable.writerId,
        deviceTxnSeq: durable.nextDeviceTxnSeq,
        txnId: ids.txnId,
        attempts: freshAttempts(body, config),
        slotState: freshSlotState(),
        opMetadata: ops.map((_, i) => ({
          opIndex: i,
          baseValue: null,
          baseSource: { kind: "relay" as const },
        })),
        rebaseAttempts: 0,
        skewAttempts: 0,
        recoveryClassification: null,
        explicitlyRecovered: true,
        withdrawnTo: null,
      },
    },
  };
}

/**
 * §3.16 discard. Abandon quarantined intent.
 *
 * Applies to every reason, including the ones `recover` refuses. An operator
 * must be able to clear `missing_row`, `inbox`, and `writer_diverged`
 * material, and without this quarantine only ever grows.
 *
 * The record is deleted. It names no relay state, and a quarantined intent has
 * already received its one reconciliation decision (§8.24). Its writer
 * sequence counts toward §3.11's watermark, which is why that watermark is
 * recorded durably: recomputed from the records, a discard would take the
 * mark back below a value already acknowledged.
 *
 * Discarding is a real loss when the intent turns out to have executed. For
 * `lineage_uncertain` nothing can rule that out, so this is the explicit
 * counterpart to `recover`'s risk of duplication, never a default.
 */
export function discardQuarantined(durable: ClientDurableState, quarantineId: string): ClientDurableState | null {
  if (durable.quarantine[quarantineId] === undefined) return null;
  const quarantine: Record<string, QuarantinedIntent> = { ...durable.quarantine };
  delete quarantine[quarantineId];
  return {
    ...durable,
    revision: bumpRevision(durable.revision),
    quarantine,
  };
}
