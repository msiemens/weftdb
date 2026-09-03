/**
 * SPEC §7.13 local mutation: application intent into a durable protocol
 * transaction, or a hold when authoring is paused (§2.12).
 *
 * Lives in `core/` because the world model only sees `ClientProtocol.step`.
 * Authoring outside it would make §8.22's exact-base ancestry and §8.25's
 * suffix repair vacuous for anything shippable.
 *
 * The application supplies the table, the row, the field, the canonical
 * value (§2.10) and the field's declared merge mode (§7.2). Everything else
 * is assigned here: HLCs (§2.8 / §2.11), `device_txn_seq` (§2.1), `txn_id`
 * (§2.4), `row_uid` / `creator_row_seq` (§2.6), exact base (§4.7 / §4.8).
 *
 * All but `row_uid` are allocated at authoring: they need a settled writer
 * slot, a usable clock, a confirmed epoch. `row_uid` is
 * `encode(creator_writer_id, creator_row_seq)`, and both parts are local, so §2.12
 * allocates it at hold time wherever the writer is stable, and the created
 * row is optimistically visible from that moment. A recovered create under a
 * replacement writer takes a uid from that writer's namespace (§2.7).
 *
 * Pure function of its arguments.
 */

import type {
  CanonicalBytes,
  CreatorRowSeq,
  DeviceTxnSeq,
  Digest,
  ExactFieldBase,
  FieldAddress,
  Hlc,
  LocalTxnRecordId,
  MutationOp,
  PendingValueSource,
  RowAddress,
  RowUid,
} from "../protocol/index.ts";
import { hlcLt } from "../protocol/index.ts";

import { emitHlcRun } from "./hlc.ts";
import {
  currentAttempt,
  fieldKeyOf,
  freshAttempts,
  freshMutationBody,
  freshSlotState,
  isSettled,
  overlayFromOps,
  rowKeyOf,
} from "./records.ts";
import {
  bumpRevision,
  type ApplicationOverlay,
  type ClientAuthoringConfig,
  type ClientDurableState,
  type ClientEffect,
  type HeldIntent,
  type HeldIntentPressure,
  type HeldRowIdentity,
  type LocalMutationCommit,
  type LocalMutationIntent,
  type LocalMutationOp,
  type LocalMutationTarget,
  type OverlayFieldValue,
  type OverlayRowValue,
  type PendingTransaction,
} from "./types.ts";

export interface LocalMutationResult {
  readonly durable: ClientDurableState;
  readonly commit: LocalMutationCommit;
  /** §2.8 / §2.11. One `emitted_hlc` per op this call stamped. */
  readonly effects: readonly ClientEffect[];
}

export interface HeldIntentAuthorResult {
  readonly durable: ClientDurableState;
  /** §2.8 / §2.11. Empty on the quarantine branch: nothing was stamped. */
  readonly effects: readonly ClientEffect[];
}

// =====================================================================
// Resolving a target to a row that exists
// =====================================================================

/**
 * What the client knows about the row an op names.
 *
 * The relay shadow is consulted first. A still-unresolved local create is
 * the §2.13 pending case: a user may edit a row it just created before the
 * create has a relay outcome. The reference names the local record, never
 * the writer slot (§2.1 restarts the slot sequence).
 */
interface ResolvedRow {
  readonly row: RowAddress;
}

/**
 * The row uid a still-unresolved local `create` installed, if any did.
 */
function pendingCreateOf(durable: ClientDurableState, row: RowAddress): ResolvedRow | null {
  const wanted = rowKeyOf(row);
  for (const id of Object.keys(durable.pendingTransactions).sort()) {
    const txn = durable.pendingTransactions[id];
    if (isSettled(txn)) continue;
    const body = currentAttempt(txn)?.semanticBody ?? null;
    if (body === null || body.kind !== "mutation") continue;
    for (let i = 0; i < body.ops.length; i += 1) {
      const op = body.ops[i];
      if (op.kind !== "create") continue;
      if (rowKeyOf({ table: op.table, rowUid: op.rowUid }) !== wanted) continue;
      return { row: { table: op.table, rowUid: op.rowUid } };
    }
  }
  return null;
}

/**
 * The row uid a still-held `create` reserved at hold time (§2.12), if one did.
 *
 * Same reason as `pendingCreateOf`: a user may edit, archive or restore the
 * row it just created. Under §2.1 genesis that "before" lasts until the first
 * handshake; without this, follow-up writes to a genesis-created row resolve
 * to nothing and are silently dropped.
 *
 * A reservation drawn under a writer that is no longer current is ignored:
 * §2.7 never reuses the old namespace, so that uid will not be the row that
 * is eventually created.
 */
function heldCreateOf(durable: ClientDurableState, row: RowAddress): RowAddress | null {
  const wanted = rowKeyOf(row);
  for (const id of Object.keys(durable.heldIntents).sort()) {
    const held = durable.heldIntents[id];
    for (const reserved of reservationsOf(held, durable.writerId).values()) {
      const op = held.intent.ops[reserved.opIndex];
      if (op === undefined || op.kind !== "create") continue;
      const address: RowAddress = { table: op.table, rowUid: reserved.rowUid };
      if (rowKeyOf(address) === wanted) return address;
    }
  }
  return null;
}

/**
 * Resolve one target. Null when the row has no identity the client can
 * name, because inventing a uid would author a transaction the relay must
 * reject with `missing_row`.
 *
 * The relay shadow is consulted first. A row that is authoritatively deleted
 * still resolves: editing it is an ordinary field write (§4.6, §8.23). A
 * hard-purged row does not. §5.19's doomed-slot abort is the place that
 * decision is made for already-authored intent, and only for intent §3.13
 * has proved unprocessed.
 */
function resolveTarget(
  durable: ClientDurableState,
  target: LocalMutationTarget,
  createdHere: ReadonlyMap<number, ResolvedRow>,
): ResolvedRow | null {
  if (target.kind === "created") {
    return createdHere.get(target.opIndex) ?? null;
  }
  const record = durable.shadow.rows[rowKeyOf(target.row)];
  if (record !== undefined) {
    return { row: { table: record.table, rowUid: record.rowUid } };
  }
  return pendingCreateOf(durable, target.row);
}

/** §4.7 / §4.8. The declared ancestor for an exact-base set: version AND hash. */
function shadowBase(
  durable: ClientDurableState,
  address: FieldAddress,
  digest: ClientAuthoringConfig["digest"],
): { readonly base: ExactFieldBase; readonly baseValue: CanonicalBytes | null } {
  const record = durable.shadow.fields[fieldKeyOf(address)];
  if (record === undefined) return { base: { kind: "absent" }, baseValue: null };
  return {
    base: { kind: "present", hlc: record.hlc, hash: digest(record.value) },
    baseValue: record.value,
  };
}

/**
 * Every still-unresolved local write of this field that is a candidate
 * exact-base ancestor: a `set` of the field, or the pending create that
 * opened the row.
 *
 * A pending `set` of the field is a live version, including an LWW write of
 * it: `present` at that op's HLC, PENDING naming it. Several can coexist;
 * the caller picks the one with the latest HLC, since `local_txn_record_id`
 * order is not causal (§2.8). A create with no field write is not a version:
 * ancestor is ABSENT and PENDING names the create so §2.13 retains it.
 *
 * Same-record PENDING is `base_source` only (§2.13).
 */
function pendingFieldSource(
  durable: ClientDurableState,
  address: FieldAddress,
  digest: ClientAuthoringConfig["digest"],
): {
  readonly base: ExactFieldBase;
  readonly baseValue: CanonicalBytes | null;
  readonly baseSource: PendingValueSource;
} | null {
  const wantedField = fieldKeyOf(address);
  const wantedRow = rowKeyOf(address);
  let best: {
    readonly hlc: Hlc;
    readonly hash: Digest;
    readonly value: CanonicalBytes;
    readonly source: PendingValueSource;
  } | null = null;
  let createSrc: PendingValueSource | null = null;

  for (const id of Object.keys(durable.pendingTransactions).sort()) {
    const txn = durable.pendingTransactions[id];
    if (isSettled(txn)) continue;
    const body = currentAttempt(txn)?.semanticBody ?? null;
    if (body === null || body.kind !== "mutation") continue;
    for (let i = 0; i < body.ops.length; i += 1) {
      const op = body.ops[i];
      if (op.kind === "create" && rowKeyOf({ table: op.table, rowUid: op.rowUid }) === wantedRow) {
        createSrc = pendingSelf(txn.localTxnRecordId, i);
      }
      if (op.kind !== "set") continue;
      if (fieldKeyOf({ table: op.table, rowUid: op.rowUid, field: op.field }) !== wantedField) {
        continue;
      }
      if (best === null || hlcLt(best.hlc, op.hlc)) {
        best = {
          hlc: op.hlc,
          hash: digest(op.value),
          value: op.value,
          source: pendingSelf(txn.localTxnRecordId, i),
        };
      }
    }
  }

  if (best !== null) {
    return {
      base: { kind: "present", hlc: best.hlc, hash: best.hash },
      baseValue: best.value,
      baseSource: best.source,
    };
  }
  if (createSrc !== null) {
    return { base: { kind: "absent" }, baseValue: null, baseSource: createSrc };
  }
  return null;
}

/**
 * §2.13 exact-base ancestor for a field write that is not the intra-attempt
 * prefix: the newest live version of the field, whichever of the relay
 * shadow (RELAY) or a still-unresolved local `set` (PENDING) carries the
 * greater HLC. §4.10: a queued transaction keeps its own ancestor even when
 * a same-field predecessor it is not authored against later moves.
 *
 * Falls back to a still-unresolved local `create` of the row (PENDING naming
 * the create, ancestor ABSENT) when neither candidate exists, then to ABSENT
 * with no dependency.
 */
function fieldAncestor(
  fromShadow: { readonly base: ExactFieldBase; readonly baseValue: CanonicalBytes | null },
  pending: {
    readonly base: ExactFieldBase;
    readonly baseValue: CanonicalBytes | null;
    readonly baseSource: PendingValueSource;
  } | null,
): {
  readonly base: ExactFieldBase;
  readonly baseValue: CanonicalBytes | null;
  readonly baseSource: PendingValueSource;
} {
  const shadowCandidate =
    fromShadow.base.kind === "present"
      ? {
          hlc: fromShadow.base.hlc,
          base: fromShadow.base,
          baseValue: fromShadow.baseValue,
          baseSource: { kind: "relay" as const },
        }
      : null;
  const pendingCandidate =
    pending !== null && pending.base.kind === "present"
      ? { hlc: pending.base.hlc, base: pending.base, baseValue: pending.baseValue, baseSource: pending.baseSource }
      : null;

  if (shadowCandidate !== null && pendingCandidate !== null) {
    return hlcLt(shadowCandidate.hlc, pendingCandidate.hlc) ? pendingCandidate : shadowCandidate;
  }
  if (shadowCandidate !== null) return shadowCandidate;
  if (pendingCandidate !== null) return pendingCandidate;
  if (pending !== null) return pending;
  return { base: { kind: "absent" }, baseValue: null, baseSource: { kind: "absent" } };
}

/**
 * §2.12 / §2.6 / §4.3. A held intent's usable row reservations, by op index.
 *
 * §4.3 rejects `row_uid_collision` for a uid naming any writer but the
 * pushing one, so a reservation drawn under a writer §3.17 has replaced is
 * not a row identity. Dropping it here makes every reader agree: the overlay
 * stops showing the row, and authoring draws a fresh uid from the new
 * writer's namespace as §2.7 requires.
 */
function reservationsOf(
  held: HeldIntent,
  writerId: ClientDurableState["writerId"],
): ReadonlyMap<number, HeldRowIdentity> {
  const usable = new Map<number, HeldRowIdentity>();
  for (const reserved of held.reservedRows) {
    if (reserved.writerId !== writerId) continue;
    usable.set(reserved.opIndex, reserved);
  }
  return usable;
}

// =====================================================================
// §7.13 authoring
// =====================================================================

interface BuiltOps {
  readonly ops: readonly MutationOp[];
  readonly opMetadata: readonly PendingTransaction["opMetadata"][number][];
  readonly createdRowUids: readonly RowUid[];
  readonly nextCreatorRowSeq: number;
}

/** Same-record §2.13 PENDING. Lives and dies with this body. */
function pendingSelf(localTxnRecordId: LocalTxnRecordId, opIndex: number): PendingValueSource {
  return { kind: "pending", localTxnRecordId, opIndex };
}

/**
 * Turn application intent into protocol ops. Null when any target cannot be
 * resolved, so the whole mutation is a no-op rather than a partial transaction
 * (§7.13 commits one transaction or none).
 */
function buildOps(
  durable: ClientDurableState,
  intent: LocalMutationIntent,
  config: ClientAuthoringConfig,
  nowMs: number,
  /**
   * §2.12. Row identities this intent was already given at hold time, by op
   * index. Empty when authored directly, or when §3.17 invalidated the reservations.
   */
  reserved: ReadonlyMap<number, HeldRowIdentity>,
  /**
   * Minted before this walk so §2.13 PENDING can name this record. Same-record
   * PENDING dies with the body; abort retention is inter-record only.
   */
  localTxnRecordId: LocalTxnRecordId,
): BuiltOps | null {
  if (intent.ops.length === 0) return null;
  // §2.8 / §2.11: one strictly increasing run for the body, so the ops are
  // totally ordered among themselves as well as above the emission floor.
  const stamps = emitHlcRun(durable, nowMs, intent.ops.length);

  const ops: MutationOp[] = [];
  const opMetadata: PendingTransaction["opMetadata"][number][] = [];
  const createdRowUids: RowUid[] = [];
  const createdHere = new Map<number, ResolvedRow>();
  let nextCreatorRowSeq = durable.nextCreatorRowSeq as number;
  // §4.7 intra-attempt: later ops read the prefix 0..i-1, not the
  // pre-attempt shadow, when this body already wrote that field.
  const fieldWritten = new Map<
    string,
    { readonly hlc: Hlc; readonly hash: Digest; readonly value: CanonicalBytes; readonly opIndex: number }
  >();

  for (let i = 0; i < intent.ops.length; i += 1) {
    const source = intent.ops[i];
    const hlc = stamps[i];

    if (source.kind === "create") {
      // §2.6 / §4.3: uid from this writer's creation namespace; the relay
      // re-derives it and a uid naming any other writer is `row_uid_collision`.
      //
      // A uid reserved at hold time (§2.12) is reused, never re-allocated: the
      // row is already visible and may be named by a §2.13 dependency.
      // Minting a second uid would swap one row for another. The sequence was
      // consumed durably at reservation, so the watermark is not advanced again.
      const held = reserved.get(i) ?? null;
      const creatorRowSeq = held?.creatorRowSeq ?? (nextCreatorRowSeq as CreatorRowSeq);
      const rowUid = held?.rowUid ?? config.encodeRowUid(durable.writerId, creatorRowSeq);
      if (held === null) nextCreatorRowSeq += 1;
      const row: RowAddress = { table: source.table, rowUid };
      ops.push({
        kind: "create",
        table: source.table,
        rowUid,
        creatorRowSeq,
        hlc,
      });
      opMetadata.push({
        opIndex: i,
        baseValue: null,
        baseSource: null,
      });
      createdHere.set(i, { row });
      createdRowUids.push(rowUid);
      continue;
    }

    const target = resolveTarget(durable, source.target, createdHere);
    if (target === null) return null;

    if (source.kind === "delete" || source.kind === "restore") {
      // §4.11 delete and restore are LWW liveness writes, ordered by HLC,
      // with no expected-register operand and no precondition.
      ops.push({
        kind: source.kind,
        table: target.row.table,
        rowUid: target.row.rowUid,
        hlc,
      });
      opMetadata.push({
        opIndex: i,
        baseValue: null,
        baseSource: null,
      });
      continue;
    }

    const address: FieldAddress = { ...target.row, field: source.field };
    if (source.mode === "exact_base") {
      const prior = fieldWritten.get(fieldKeyOf(address));
      let base: ExactFieldBase;
      let baseValue: CanonicalBytes | null;
      let baseSource: PendingValueSource;
      if (prior !== undefined) {
        // Same-attempt write of this field: ancestor is the prefix op, not
        // the shadow. §4.10 would name a *different* queued transaction.
        base = { kind: "present", hlc: prior.hlc, hash: prior.hash };
        baseValue = prior.value;
        baseSource = pendingSelf(localTxnRecordId, prior.opIndex);
      } else if (source.target.kind === "created") {
        // Opening exact-base set in the same body as the create: the field
        // has never been written, so the ancestor is ABSENT, and PENDING
        // names the create so §2.13 retains it.
        base = { kind: "absent" };
        baseValue = null;
        baseSource = pendingSelf(localTxnRecordId, source.target.opIndex);
      } else {
        const resolved = fieldAncestor(
          shadowBase(durable, address, config.digest),
          pendingFieldSource(durable, address, config.digest),
        );
        base = resolved.base;
        baseValue = resolved.baseValue;
        baseSource = resolved.baseSource;
      }
      ops.push({
        kind: "set",
        mode: "exact_base",
        ...address,
        value: source.value,
        hlc,
        base,
      });
      opMetadata.push({
        opIndex: i,
        baseValue,
        baseSource,
      });
    } else {
      ops.push({
        kind: "set",
        mode: "lww",
        ...address,
        value: source.value,
        hlc,
      });
      opMetadata.push({
        opIndex: i,
        baseValue: null,
        baseSource: null,
      });
    }
    fieldWritten.set(fieldKeyOf(address), {
      hlc,
      hash: config.digest(source.value),
      value: source.value,
      opIndex: i,
    });
  }

  return {
    ops,
    opMetadata,
    createdRowUids,
    nextCreatorRowSeq,
  };
}

/** §7.13. The optimistic domain change this transaction makes visible. */
function withOverlay(
  overlay: ApplicationOverlay,
  fields: readonly OverlayFieldValue[],
  rows: readonly OverlayRowValue[],
): ApplicationOverlay {
  if (fields.length === 0 && rows.length === 0) return overlay;
  const nextFields: Record<string, OverlayFieldValue> = { ...overlay.fields };
  for (const entry of fields) nextFields[fieldKeyOf(entry)] = entry;
  const nextRows: Record<string, OverlayRowValue> = { ...overlay.rows };
  for (const entry of rows) nextRows[rowKeyOf(entry)] = entry;
  return { fields: nextFields, rows: nextRows };
}

/**
 * §7.13. Author one local mutation: the domain change and its protocol
 * transaction in one commit.
 *
 * `identity` lets a held record keep the identities it was already given
 * (§2.12): the storage key and the retained intent, plus the row uids its
 * creates reserved wherever the writer was stable. Only the protocol incarnation
 * is minted here.
 */
export function authorLocalMutation(
  durable: ClientDurableState,
  intent: LocalMutationIntent,
  config: ClientAuthoringConfig,
  nowMs: number,
  identity?: {
    readonly localTxnRecordId: LocalTxnRecordId;
    readonly logicalIntentId: PendingTransaction["logicalIntentId"];
    /** §2.12 the row identities reserved at hold time, by op index. */
    readonly reservedRows: ReadonlyMap<number, HeldRowIdentity>;
  },
): LocalMutationResult | null {
  // §2.1/§7.5. An attempt must include a confirmed epoch (§3.5) and a granted
  // generation; one authored before any handshake is refused `epoch_changed`
  // / `schema_generation_changed` for its whole life (§3.8 fixes identity, so
  // nothing can re-stamp it). `authoringPaused` already holds the intent
  // (§2.12) in that state; this is defensive.
  const { writerEpoch, schemaGeneration } = durable;
  if (writerEpoch === null || schemaGeneration === null) return null;

  // Mint before `buildOps` so intra-attempt PENDING can name this record.
  const minted = config.mintIds(
    durable,
    identity === undefined ? "local" : `author:${String(identity.localTxnRecordId)}`,
  );
  const localTxnRecordId = identity?.localTxnRecordId ?? minted.localTxnRecordId;
  const logicalIntentId = identity?.logicalIntentId ?? minted.logicalIntentId;

  const built = buildOps(
    durable,
    intent,
    config,
    nowMs,
    identity?.reservedRows ?? new Map<number, HeldRowIdentity>(),
    localTxnRecordId,
  );
  if (built === null) return null;

  const body = freshMutationBody({
    writerId: durable.writerId,
    deviceTxnSeq: durable.nextDeviceTxnSeq,
    txnId: minted.txnId,
    authoredEpoch: writerEpoch,
    authoredSchemaGeneration: schemaGeneration,
    ops: built.ops,
  });

  const authored: PendingTransaction = {
    localTxnRecordId,
    logicalIntentId,
    writerId: durable.writerId,
    deviceTxnSeq: durable.nextDeviceTxnSeq,
    txnId: minted.txnId,
    attempts: freshAttempts(body, config),
    slotState: freshSlotState(),
    opMetadata: built.opMetadata,
    rebaseAttempts: 0,
    skewAttempts: 0,
    // §3.12 freshly authored intent has not been through a fenced status scan.
    recoveryClassification: null,
    explicitlyRecovered: false,
    withdrawnTo: null,
  };

  const heldIntents: Record<string, HeldIntent> = { ...durable.heldIntents };
  delete heldIntents[String(localTxnRecordId)];

  const effects: ClientEffect[] = built.ops.map((op, opIndex) => ({
    kind: "emitted_hlc",
    hlc: op.hlc,
    localTxnRecordId,
    opIndex,
  }));

  return {
    commit: {
      localTxnRecordId,
      logicalIntentId,
      createdRowUids: built.createdRowUids,
      incarnation: {
        txnId: minted.txnId,
        writerId: durable.writerId,
        deviceTxnSeq: durable.nextDeviceTxnSeq,
      },
    },
    effects,
    durable: {
      ...durable,
      revision: bumpRevision(durable.revision),
      nextDeviceTxnSeq: ((durable.nextDeviceTxnSeq as number) + 1) as DeviceTxnSeq,
      nextCreatorRowSeq: built.nextCreatorRowSeq as CreatorRowSeq,
      lastEmittedHlc: built.ops[built.ops.length - 1].hlc,
      overlay: overlayFromOps(durable.overlay, built.ops),
      pendingTransactions: {
        ...durable.pendingTransactions,
        [String(localTxnRecordId)]: authored,
      },
      heldIntents,
    },
  };
}

// =====================================================================
// §2.12 accepted but unauthored intent
// =====================================================================

/**
 * The overlay effect a held intent already shows.
 *
 * Every op of a held intent is optimistically visible, a create included.
 * §2.12: row identity is allocated at hold time wherever the writer is
 * stable. §2.6 derives the uid from `(creator_writer_id, creator_row_seq)`,
 * and both parts are local, so under §6.2 clock repair, §6.3 blocked clock and §2.1
 * genesis the row has an identity to key an overlay entry by. Holding it
 * back would mean the user's row does not exist for the duration, and forever
 * if the first handshake never completes, which is the refusal §2.12
 * exists to avoid and §1.4 forbids.
 *
 * Exception: §3.17 writer migration, where the replacement writer has not
 * been minted and `reservedRows` is empty. Such a create becomes visible
 * when authored under the new writer. Later ops in the same intent that
 * target it inherit that, which is why the created-row map is keyed off
 * the reservations rather than the op list.
 */
function heldOverlay(
  durable: ClientDurableState,
  held: HeldIntent,
): { readonly fields: readonly OverlayFieldValue[]; readonly rows: readonly OverlayRowValue[] } {
  const fields: OverlayFieldValue[] = [];
  const rows: OverlayRowValue[] = [];
  const reserved = reservationsOf(held, durable.writerId);
  // §3.17: a create with no reservation has no uid to key overlay by. Defer
  // every domain effect of this intent until authoring assigns identities;
  // mixing overlay of later ops with a withheld create would split the
  // transaction the application committed as one.
  const unassignedCreate = held.intent.ops.some((op, i) => op.kind === "create" && reserved.get(i) === undefined);
  if (unassignedCreate) return { fields: [], rows: [] };
  // §4.16 evaluates an attempt as one transaction; a later op of this intent
  // may name a row an earlier one creates, identified by the reserved uid.
  const createdHere = new Map<number, RowAddress>();
  const reservedKeys = reservedRowKeys(durable);

  for (let i = 0; i < held.intent.ops.length; i += 1) {
    const op = held.intent.ops[i];
    if (op.kind === "create") {
      const identity = reserved.get(i);
      if (identity === undefined) continue;
      const row: RowAddress = { table: op.table, rowUid: identity.rowUid };
      createdHere.set(i, row);
      // §4.3 a create establishes a LIVE row.
      rows.push({ ...row, liveness: "live" });
      continue;
    }
    // A `row` target names its row (§2.6), so the overlay key is known from
    // the target alone. Resolvers are consulted first for the register a
    // later authoring needs, but their failure is not a reason to disown the
    // key, except when the failure is a stale reservation, which is not a row identity.
    // Ownership is a property of the intent: deriving it from the shadow
    // lets a §6.10 purge revoke it retroactively and strand the value the
    // application is already showing.
    const row =
      op.target.kind === "created"
        ? (createdHere.get(op.target.opIndex) ?? null)
        : (resolveTarget(durable, op.target, new Map())?.row ??
          heldCreateOf(durable, op.target.row) ??
          (reservedKeys.has(rowKeyOf(op.target.row)) ? null : op.target.row));
    if (row === null) continue;
    if (op.kind === "set") {
      fields.push({ ...row, field: op.field, value: op.value });
    } else {
      rows.push({ ...row, liveness: op.kind === "delete" ? "deleted" : "live" });
    }
  }
  return { fields, rows };
}

/**
 * Every row uid a held intent has reserved under any writer, including one
 * §3.17 has since replaced (which `reservationsOf` filters out).
 *
 * A `row` target can name a stale reservation. §4.3 rejects
 * `row_uid_collision` for a uid minted under any writer but the pushing one,
 * so that reservation can never be committed and nothing may keep an overlay
 * key on it.
 *
 * A missing shadow record is a different case. A row the relay hard-purged
 * below the §6.10 floor was authoritative; the client can still name it, and
 * an intent targeting it is answered `missing_row` when authored. Treating the
 * two alike let a floor purge silently revoke ownership of an accepted local
 * write while its value stayed on screen.
 */
function reservedRowKeys(durable: ClientDurableState): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const held of Object.values(durable.heldIntents)) {
    for (const reserved of held.reservedRows) {
      const op = held.intent.ops[reserved.opIndex];
      if (op === undefined || op.kind !== "create") continue;
      keys.add(rowKeyOf({ table: op.table, rowUid: reserved.rowUid }));
    }
  }
  return keys;
}

/** §2.12 the row and field keys a held intent owns in the overlay. */
export function heldIntentKeys(durable: ClientDurableState): {
  readonly fields: ReadonlySet<string>;
  readonly rows: ReadonlySet<string>;
} {
  const fields = new Set<string>();
  const rows = new Set<string>();
  for (const held of Object.values(durable.heldIntents)) {
    const effect = heldOverlay(durable, held);
    for (const entry of effect.fields) fields.add(fieldKeyOf(entry));
    for (const entry of effect.rows) rows.add(rowKeyOf(entry));
  }
  return { fields, rows };
}

/**
 * Per-op charge in the §2.12 held-intent accounting, on top of the op's
 * canonical value.
 *
 * A count of intents cannot be the unit, because one `transact` counts as one
 * however many ops it holds. A count of ops cannot be it either, because one
 * op holds a value of any size. Value bytes alone cannot be it, because
 * `create`, `delete` and `restore` carry no value and would accumulate for
 * free. The charge stands for the identities, target and op record stored
 * beside the value; it is not a measurement of what storage will use.
 */
export const HELD_INTENT_OP_BYTES = 256;

/** §2.12 accounting size of one intent. */
export function heldIntentCostBytes(ops: readonly LocalMutationOp[]): number {
  let bytes = 0;
  for (const op of ops) {
    bytes += HELD_INTENT_OP_BYTES;
    if (op.kind === "set") bytes += op.value.byteLength;
  }
  return bytes;
}

/** §2.12 accounting size of everything this client is holding unauthored. */
export function heldIntentBytes(durable: ClientDurableState): number {
  let bytes = 0;
  for (const held of Object.values(durable.heldIntents)) {
    bytes += heldIntentCostBytes(held.intent.ops);
  }
  return bytes;
}

/** §2.12 pressure, as the application is shown it. */
export function heldIntentPressure(durable: ClientDurableState, config: ClientAuthoringConfig): HeldIntentPressure {
  const count = Object.keys(durable.heldIntents).length;
  const bytes = heldIntentBytes(durable);
  return {
    count,
    bytes,
    limitBytes: config.heldIntentLimitBytes,
    // The cheapest intent the application can make is one op with no value,
    // so this is the point where the queue takes nothing at all.
    atLimit: count > 0 && bytes + HELD_INTENT_OP_BYTES > config.heldIntentLimitBytes,
  };
}

/**
 * §2.12. Whether one more intent may join the held queue.
 *
 * An empty queue takes anything. A write large enough to exceed the bound on
 * its own is a write the application could have made with authoring live, and
 * refusing it would make the pause the user-visible failure §2.12 exists to
 * avoid. The bound is on accumulation, so it binds from the second intent on.
 *
 * Once the remaining room is under one op's charge nothing at all fits, and
 * `heldIntentPressure` reports that as `atLimit`.
 */
export function heldIntentAdmits(
  durable: ClientDurableState,
  config: ClientAuthoringConfig,
  ops: readonly LocalMutationOp[],
): boolean {
  if (Object.keys(durable.heldIntents).length === 0) return true;
  return heldIntentBytes(durable) + heldIntentCostBytes(ops) <= config.heldIntentLimitBytes;
}

/**
 * §2.12. Accept a local mutation while authoring is paused, which is the axis
 * distinct from §3.13's transmission pause (`transmissionPaused` in `types.ts`).
 *
 * The domain change commits and the intent is recorded durably with no
 * semantic attempt; §7.13 is satisfied because both land in one local
 * transaction. Refusing would surface an internal recovery condition, which
 * for four of the five pauses the application can neither observe nor
 * influence and which has no bounded duration, as a user-visible failure.
 * §2.12 keeps the same rule over the fifth, §7.5's refused schema identity,
 * and answers the accumulation with `heldIntentAdmits` and the pressure the
 * application is shown.
 *
 * For §6.2 this is also the simpler order. Unauthored intent has no HLC,
 * so it is outside the suffix being rewritten and is stamped afterwards,
 * above the corrected floor.
 */
export function holdLocalMutation(
  durable: ClientDurableState,
  intent: LocalMutationIntent,
  config: ClientAuthoringConfig,
  /**
   * §2.12. Whether the writer this client would create rows under is the one
   * that will still be pushing them when authoring resumes. The value is false for
   * §3.17's migration, where the replacement writer has not been minted yet.
   * Passed in rather than derived: `migrationWarranted` is the §3.17
   * condition and lives with the sync loop that owns it.
   */
  writerStable: boolean,
  identity?: {
    readonly localTxnRecordId: LocalTxnRecordId;
    readonly logicalIntentId: PendingTransaction["logicalIntentId"];
  },
): LocalMutationResult | null {
  if (intent.ops.length === 0) return null;
  const ids = identity ?? config.mintIds(durable, "hold");

  // §2.12 / §2.6: allocate row identity here wherever the writer is stable,
  // and advance `next_creator_row_seq` in the same local transaction
  // (§7.13). Reserving without advancing would hand the same uid to the
  // next held create; §4.3 would reject the second as `row_uid_collision`.
  const reservedRows: HeldRowIdentity[] = [];
  let nextCreatorRowSeq = durable.nextCreatorRowSeq as number;
  if (writerStable) {
    for (let i = 0; i < intent.ops.length; i += 1) {
      if (intent.ops[i].kind !== "create") continue;
      const creatorRowSeq = nextCreatorRowSeq as CreatorRowSeq;
      reservedRows.push({
        opIndex: i,
        rowUid: config.encodeRowUid(durable.writerId, creatorRowSeq),
        creatorRowSeq,
        writerId: durable.writerId,
      });
      nextCreatorRowSeq += 1;
    }
  }

  const held: HeldIntent = {
    localTxnRecordId: ids.localTxnRecordId,
    logicalIntentId: ids.logicalIntentId,
    intent,
    reservedRows,
    acceptedAtRevision: durable.revision,
  };
  const effect = heldOverlay(durable, held);
  return {
    commit: {
      localTxnRecordId: ids.localTxnRecordId,
      logicalIntentId: ids.logicalIntentId,
      // §2.6: the application can address the row it just created, as with
      // an authored create. Empty under §3.17, where there is no uid to report.
      createdRowUids: reservedRows.map((reserved) => reserved.rowUid),
      incarnation: null,
    },
    // §2.12: unauthored intent has no HLC, so a hold reports no emission.
    effects: [],
    durable: {
      ...durable,
      revision: bumpRevision(durable.revision),
      nextCreatorRowSeq: nextCreatorRowSeq as CreatorRowSeq,
      overlay: withOverlay(durable.overlay, effect.fields, effect.rows),
      heldIntents: {
        ...durable.heldIntents,
        [String(ids.localTxnRecordId)]: held,
      },
    },
  };
}

/**
 * §2.12. Author the earliest held intent, in acceptance order.
 *
 * One per call, like every other authoring step in `continueWith`, so a
 * wake stays a bounded step. Acceptance order makes the stamps agree with
 * the order the user made the changes, and keeps reserved `creator_row_seq`s
 * ascending in `device_txn_seq` order, which is the order §3.2 commits them in and
 * §2.6's watermark test requires.
 *
 * Nothing can author a newer intent in between: `continueWith` drains this
 * queue to empty in the same step that clears the pause.
 *
 * A held intent whose targets no longer resolve is dropped rather than left
 * in the queue: a record that can never be authored would block every later
 * one. A reservation §3.17 has invalidated is not a reason to drop: §2.7
 * applies and `buildOps` draws a fresh uid from the new writer's namespace.
 */
export function authorHeldIntent(
  durable: ClientDurableState,
  config: ClientAuthoringConfig,
  nowMs: number,
): HeldIntentAuthorResult | null {
  const queued = Object.values(durable.heldIntents).sort(
    (a, b) =>
      (a.acceptedAtRevision as number) - (b.acceptedAtRevision as number) ||
      String(a.localTxnRecordId).localeCompare(String(b.localTxnRecordId)),
  );
  if (queued.length === 0) return null;
  const next = queued[0];
  const authored = authorLocalMutation(durable, next.intent, config, nowMs, {
    localTxnRecordId: next.localTxnRecordId,
    logicalIntentId: next.logicalIntentId,
    // §2.12: the uid the user's row is already visible under. A second uid
    // would swap one row for another and dangle every §2.13 reference to the first.
    reservedRows: reservationsOf(next, durable.writerId),
  });
  if (authored !== null) return { durable: authored.durable, effects: authored.effects };

  // §2.12. The write was accepted, so it may not simply disappear.
  //
  // `authorLocalMutation` returns null when a target cannot be resolved.
  // That happens when the row was hard-purged below the §6.10 tombstone floor, or every
  // reservation was minted under a replaced writer. The intent has no
  // attempt it could ever make, so it cannot stay queued; but deleting it
  // would revert a local write the user was told had succeeded, with
  // nothing recorded and its overlay keys owned by nobody.
  //
  // Quarantine is what §2.12 provides: retained under `logicalIntentId`,
  // visible to the application, recoverable by §3.16, and
  // `reconcileUnownedOverlay` in the caller releases the keys as it leaves.
  // `missing_row` names the condition without claiming a relay adjudicated it,
  // which is why `txnId` and the writer/sequence fields are null: this
  // intent never had a protocol incarnation.
  const heldIntents: Record<string, HeldIntent> = { ...durable.heldIntents };
  delete heldIntents[String(next.localTxnRecordId)];
  return {
    durable: {
      ...durable,
      revision: bumpRevision(durable.revision),
      heldIntents,
      quarantine: {
        ...durable.quarantine,
        [String(next.localTxnRecordId)]: {
          id: next.localTxnRecordId,
          logicalIntentId: next.logicalIntentId,
          originalWriterId: null,
          originalDeviceTxnSeq: null,
          txnId: null,
          reason: "missing_row",
          recoveryClassification: null,
          ops: [],
        },
      },
    },
    effects: [],
  };
}
