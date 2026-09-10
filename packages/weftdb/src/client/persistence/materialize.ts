/**
 * Turns a `MaterializationHook` `(tx, previous, next)` into domain-column
 * writes. Diffs the two durable states itself: `core/client` exports
 * `openLocalKeys` as the ownership rule, not a ready-built batch.
 *
 * Per key, the domain column shows the overlay if that key is in
 * `openLocalKeys(next)`, otherwise the shadow. Snapshot omissions fall out
 * of the same key-union: a dropped row is in previous but not next, unowned,
 * and queued for deletion: §5.14 without a separate `replacesAll` path.
 */

import { Temporal } from "@js-temporal/polyfill";

import {
  bodyOps,
  currentAttempt,
  isSettled,
  openLocalKeys,
  rowKeyOf,
  type ClientDurableState,
} from "../../core/client/index.ts";
import type {
  CanonicalBytes,
  FieldAddress,
  FieldName,
  Hlc,
  LivenessState,
  RowAddress,
  RowUid,
  StringKeyed,
  TableName,
} from "../../core/protocol/index.ts";
import type { DomainColumnWrite, MaterializationBatch, ShadowColumnWrite, VisibleLivenessWrite } from "./index.ts";
import type { AsyncSqlTransaction, SqlRow, SqlValue } from "../../shared/sql/executor.ts";
import type { GeneratedFieldDescriptor, GeneratedSchema } from "../../codegen/runtime.ts";
import type { MaterializationHook } from "../runtime.ts";
import { fieldIndex, requiredColumns, requiredColumnsSql } from "../schema.ts";
import { encodeHlc } from "./codec.ts";
import { quoteIdent } from "../../codegen/index.ts";
import { compiledRowUidStatement, type CompiledQuery } from "../query/index.ts";

/**
 * Rows gone entirely (no shadow record, not locally owned) must be deleted
 * rather than column-rewritten. `MaterializationBatch` has no field for that.
 */
export interface ClientMaterializationBatch extends MaterializationBatch {
  readonly deleteRows: readonly RowAddress[];
}

function isKeySet(source: StringKeyed<unknown> | ReadonlySet<string>): source is ReadonlySet<string> {
  return source instanceof Set;
}

function unionKeys(...sources: readonly (StringKeyed<unknown> | ReadonlySet<string>)[]): Set<string> {
  const keys = new Set<string>();
  for (const source of sources) {
    if (isKeySet(source)) {
      for (const key of source) keys.add(key);
    } else {
      for (const key of Object.keys(source)) keys.add(key);
    }
  }
  return keys;
}

function fieldAddressOf(key: string, previous: ClientDurableState, next: ClientDurableState): FieldAddress {
  const entry =
    next.overlay.fields[key] ?? previous.overlay.fields[key] ?? next.shadow.fields[key] ?? previous.shadow.fields[key];
  if (entry === undefined) throw new Error(`materialization diff: no address recorded for field key ${key}`);
  return { table: entry.table, rowUid: entry.rowUid, field: entry.field };
}

function rowAddressOf(
  key: string,
  previous: ClientDurableState,
  next: ClientDurableState,
  fromFields: ReadonlyMap<string, { readonly address: RowAddress }>,
): RowAddress {
  const entry =
    next.shadow.rows[key] ??
    previous.shadow.rows[key] ??
    next.overlay.rows[key] ??
    previous.overlay.rows[key] ??
    fromFields.get(key)?.address;
  if (entry === undefined) throw new Error(`materialization diff: no address recorded for row key ${key}`);
  return { table: entry.table, rowUid: entry.rowUid };
}

/**
 * HLC from an unsettled local `delete`/`restore`, or null if the row is
 * unowned or owned only by a held intent (§2.12: no HLC yet).
 */
function ownedDeleteHlc(durable: ClientDurableState, row: RowAddress): Hlc | null {
  const key = rowKeyOf(row);
  for (const txn of Object.values(durable.pendingTransactions)) {
    if (isSettled(txn)) continue;
    const body = currentAttempt(txn)?.semanticBody ?? null;
    for (const op of bodyOps(body)) {
      if ((op.kind === "delete" || op.kind === "restore") && rowKeyOf({ table: op.table, rowUid: op.rowUid }) === key) {
        return op.hlc;
      }
    }
  }
  return null;
}

/**
 * Column writes for one `MaterializationHook` call. Pure; SQL is
 * `applyMaterializationBatch`.
 *
 * `identityFilter`, when given, restricts domain-column writes to those
 * identities. Used by reconcile's re-materialization pass over the durable
 * state to scope columns recently added or cleared.
 */
export function buildMaterializationBatch(
  schema: GeneratedSchema,
  previous: ClientDurableState,
  next: ClientDurableState,
  identityFilter?: ReadonlySet<string>,
): ClientMaterializationBatch {
  const ownership = openLocalKeys(next);
  const findField = fieldIndex(schema.tables);
  const declaredTables = new Set(schema.tables.map((table) => String(table.table)));

  // Per §7.3, an identity skipped by the field loop cannot leave its row's
  // dirty flag unset, independent of which identities are filtered.
  const dirtyRows = new Set<string>(ownership.rows);
  for (const key of ownership.fields) {
    dirtyRows.add(rowKeyOf(fieldAddressOf(key, previous, next)));
  }

  // ---- Fields: domain-column writes, and the per-row shadow field deltas. ----
  const touchedFieldKeys = unionKeys(
    previous.shadow.fields,
    next.shadow.fields,
    previous.overlay.fields,
    next.overlay.fields,
  );

  const domain: DomainColumnWrite[] = [];
  const shadowFieldsByRow = new Map<
    string,
    {
      readonly address: RowAddress;
      readonly fields: Record<string, { readonly value: Uint8Array; readonly hlc: Hlc } | null>;
    }
  >();

  for (const key of touchedFieldKeys) {
    const address = fieldAddressOf(key, previous, next);
    if (identityFilter !== undefined && !identityFilter.has(String(address.field))) continue;
    const column = findField(address.table, address.field)?.column;
    if (column === undefined) continue;

    const owned = ownership.fields.has(key);
    const value = owned ? (next.overlay.fields[key]?.value ?? null) : (next.shadow.fields[key]?.value ?? null);
    domain.push({ address, column, value, source: owned ? "local" : "authoritative" });

    const rk = rowKeyOf(address);
    let bucket = shadowFieldsByRow.get(rk);
    if (bucket === undefined) {
      bucket = { address: { table: address.table, rowUid: address.rowUid }, fields: {} };
      shadowFieldsByRow.set(rk, bucket);
    }
    const shadowRecord = next.shadow.fields[key];
    bucket.fields[column] = shadowRecord === undefined ? null : { value: shadowRecord.value, hlc: shadowRecord.hlc };
  }

  // ---- Rows: shadow row deltas, visible liveness, dirty, and deletions. ----
  const touchedRowKeys = unionKeys(
    previous.shadow.rows,
    next.shadow.rows,
    previous.overlay.rows,
    next.overlay.rows,
    new Set(shadowFieldsByRow.keys()),
  );

  const shadow: ShadowColumnWrite[] = [];
  const liveness: VisibleLivenessWrite[] = [];
  const deleteRows: RowAddress[] = [];

  for (const key of touchedRowKeys) {
    const address = rowAddressOf(key, previous, next, shadowFieldsByRow);
    if (!declaredTables.has(String(address.table))) continue;
    const shadowRow = next.shadow.rows[key];
    const owned = ownership.rows.has(key);

    if (shadowRow === undefined && !owned) {
      // Gone from shadow and unowned: §5.14/§6.10 purge or snapshot omission.
      deleteRows.push(address);
      continue;
    }

    if (shadowRow !== undefined) {
      shadow.push({
        row: address,
        rowServerSeq: shadowRow.relaySeq,
        tombstoneSeq: shadowRow.liveness.state === "deleted" ? shadowRow.liveness.tombstoneSeq : null,
        livenessState: shadowRow.liveness.state,
        livenessHlc: shadowRow.liveness.hlc,
        fields: shadowFieldsByRow.get(key)?.fields ?? {},
      });
    }

    const visible: LivenessState = owned
      ? (next.overlay.rows[key]?.liveness ?? shadowRow?.liveness.state ?? "live")
      : (shadowRow?.liveness.state ?? "live");
    const deletedHlc: Hlc | null =
      visible !== "deleted"
        ? null
        : ((owned ? ownedDeleteHlc(next, address) : null) ??
          (shadowRow !== undefined && shadowRow.liveness.state === "deleted" ? shadowRow.liveness.hlc : null));

    liveness.push({ row: address, visible, deletedHlc, dirty: dirtyRows.has(key) });
  }

  const deletedRowKeys = new Set(deleteRows.map(rowKeyOf));
  return {
    revision: next.revision,
    shadow,
    // Skip writes targeting a row about to be deleted.
    domain: domain.filter((write) => !deletedRowKeys.has(rowKeyOf(write.address))),
    liveness,
    // Always false: the per-key diff already implements §5.14 snapshot
    // omission, so apply need not branch on `replacesAll`.
    replacesAll: false,
    cursor: next.lastRelaySeq,
    deleteRows,
  };
}

/** Native value → storage kind. */
function encodeForStorage(value: unknown, storage: GeneratedFieldDescriptor["storage"]): SqlValue {
  // Decoded `null` is declared absence: write SQL NULL for every storage
  // kind (mirrors NULL → JS null on read).
  if (value === null) return null;
  switch (storage) {
    case "number":
      if (typeof value !== "number") throw new Error(`expected a number for a "number" column, got ${typeof value}`);
      return value;
    case "boolean":
      if (typeof value !== "boolean") throw new Error(`expected a boolean for a "boolean" column, got ${typeof value}`);
      return value ? 1 : 0;
    case "text":
      if (value instanceof Temporal.Instant) return value.toString();
      if (typeof value !== "string") throw new Error(`expected a string for a "text" column, got ${typeof value}`);
      return value;
    case "json":
      return JSON.stringify(value);
  }
}

interface RowUpsert {
  readonly table: string;
  readonly rowUid: string;
  readonly columns: Map<string, SqlValue>;
}

/**
 * Applies a batch as SQL inside `tx`: one upsert per touched row (shadow,
 * domain, and liveness columns together) plus one `DELETE` per gone row.
 * `revision`/`cursor` are already in the `ClientDurableState` JSON this
 * same transaction persists: writing them here would be a second copy.
 */
export async function applyMaterializationBatch(
  tx: AsyncSqlTransaction,
  schema: GeneratedSchema,
  batch: ClientMaterializationBatch,
): Promise<void> {
  const findField = fieldIndex(schema.tables);
  const deleteRowKeys = new Set(batch.deleteRows.map(rowKeyOf));

  const upserts = new Map<string, RowUpsert>();
  const upsertFor = (table: string, rowUid: string): RowUpsert => {
    const key = `${table}\u0000${rowUid}`;
    let entry = upserts.get(key);
    if (entry === undefined) {
      entry = { table, rowUid, columns: new Map() };
      upserts.set(key, entry);
    }
    return entry;
  };

  for (const write of batch.shadow) {
    if (deleteRowKeys.has(rowKeyOf(write.row))) continue;
    const entry = upsertFor(String(write.row.table), String(write.row.rowUid));
    entry.columns.set("_weft_row_server_seq", write.rowServerSeq);
    entry.columns.set("_weft_tombstone_seq", write.tombstoneSeq);
    entry.columns.set("_weft_relay_liveness_state", write.livenessState);
    entry.columns.set("_weft_relay_liveness_hlc", encodeHlc(write.livenessHlc));
    for (const [column, field] of Object.entries(write.fields)) {
      entry.columns.set(`_weft_relay_${column}`, field === null ? null : new Uint8Array(field.value));
      entry.columns.set(`_weft_relay_hlc_${column}`, field === null ? null : encodeHlc(field.hlc));
    }
  }

  for (const write of batch.domain) {
    if (deleteRowKeys.has(rowKeyOf(write.address))) continue;
    const entry = upsertFor(String(write.address.table), String(write.address.rowUid));
    const presenceColumn = `_weft_present_${write.column}`;
    if (write.value === null) {
      entry.columns.set(write.column, null);
      entry.columns.set(presenceColumn, 0);
      continue;
    }
    const descriptor = findField(write.address.table, write.address.field);
    if (descriptor === undefined) continue;
    // Per §7.3, non-conformant bytes may not match this identity's codec.
    // Treat as absent, like a declared absence.
    try {
      entry.columns.set(write.column, encodeForStorage(descriptor.codec.decode(write.value), descriptor.storage));
      entry.columns.set(presenceColumn, 1);
    } catch {
      entry.columns.set(write.column, null);
      entry.columns.set(presenceColumn, 0);
    }
  }

  for (const write of batch.liveness) {
    if (deleteRowKeys.has(rowKeyOf(write.row))) continue;
    const entry = upsertFor(String(write.row.table), String(write.row.rowUid));
    entry.columns.set("_weft_liveness_state", write.visible);
    entry.columns.set("_weft_deleted_hlc", write.deletedHlc === null ? null : encodeHlc(write.deletedHlc));
    entry.columns.set("_weft_dirty", write.dirty ? 1 : 0);
  }

  for (const upsert of upserts.values()) {
    const columns = ["_weft_row_uid", ...upsert.columns.keys()];
    const values: SqlValue[] = [upsert.rowUid, ...upsert.columns.values()];
    const assignments = [...upsert.columns.keys()].map((name) => `${quoteIdent(name)} = excluded.${quoteIdent(name)}`);
    // `_weft_rev` is this store's "bumped on every write" mechanism, not
    // part of any schema type. Computed from the existing row. A new row
    // stays at the DDL default (0).
    assignments.push(`${quoteIdent("_weft_rev")} = ${quoteIdent("_weft_rev")} + 1`);
    await tx.run({
      sql:
        `INSERT INTO ${quoteIdent(upsert.table)} (${columns.map(quoteIdent).join(", ")}) ` +
        `VALUES (${columns.map(() => "?").join(", ")}) ` +
        `ON CONFLICT (${quoteIdent("_weft_row_uid")}) DO UPDATE SET ${assignments.join(", ")}`,
      parameters: values,
    });
  }

  for (const row of batch.deleteRows) {
    await tx.run({
      sql: `DELETE FROM ${quoteIdent(String(row.table))} WHERE ${quoteIdent("_weft_row_uid")} = ?`,
      parameters: [String(row.rowUid)],
    });
  }
}

/** `MaterializationHook` for `domain.materialize`. */
export function createMaterializationHook(schema: GeneratedSchema): MaterializationHook<AsyncSqlTransaction> {
  return async (tx, previous, next) => {
    const batch = buildMaterializationBatch(schema, previous, next);
    await applyMaterializationBatch(tx, schema, batch);
  };
}

// ---------------------------------------------------------------------------
// Uncommitted domain-column preview for an open client transaction
// ---------------------------------------------------------------------------

export type DomainPreviewUndo =
  | { readonly kind: "delete_row"; readonly table: string; readonly rowUid: string }
  | {
      readonly kind: "restore_columns";
      readonly table: string;
      readonly rowUid: string;
      readonly columns: Readonly<Record<string, SqlValue>>;
    };

export interface DomainPreviewWrite {
  readonly table: TableName;
  readonly rowUid: RowUid;
  readonly liveness?: LivenessState;
  readonly fields?: readonly { readonly field: FieldName; readonly value: CanonicalBytes }[];
}

export interface DomainPreviewRow {
  readonly fields: ReadonlyMap<FieldName, unknown>;
  readonly liveness: LivenessState;
}

interface PresenceDecodedField {
  readonly field: FieldName;
  readonly column: string;
}

/**
 * Per §2.10, presence is decided by `_weft_present_<column>`. `valueOf` shapes
 * the domain column only when present. `fallbackOf`'s read-time default applies
 * on absence. Persisting it misattributes it to local intent (§8.21).
 *
 * Per §7.3, keyed by local column name as the application-facing surface
 * (`LocalRow.fields`, a client-transaction preview).
 */
export function decodeFieldsWithPresence<F extends PresenceDecodedField>(
  raw: Readonly<Record<string, unknown>>,
  fields: readonly F[],
  valueOf: (field: F, raw: Readonly<Record<string, unknown>>) => unknown,
  fallbackOf: (field: F) => unknown,
): Map<FieldName, unknown> {
  const decoded = new Map<FieldName, unknown>();
  for (const field of fields) {
    const local = field.column as FieldName;
    if (Number(raw[`_weft_present_${field.column}`]) === 1) {
      decoded.set(local, valueOf(field, raw));
      continue;
    }
    const fallback = fallbackOf(field);
    if (fallback !== undefined) decoded.set(local, fallback);
  }
  return decoded;
}

/**
 * Writes domain columns on the ambient SQL transaction so later `tx` reads
 * see earlier ops (connection isolation, not overlay). Undo records let a
 * migration-held commit revert them before observers are notified.
 */
export async function applyDomainPreview(
  tx: AsyncSqlTransaction,
  schema: GeneratedSchema,
  write: DomainPreviewWrite,
): Promise<DomainPreviewUndo> {
  const table = String(write.table);
  const rowUid = String(write.rowUid);
  const descriptor = schema.tables.find((t) => String(t.table) === table);
  if (descriptor === undefined) {
    throw new Error(`preview write references unknown table ${table}`);
  }

  const existing = await tx.get({
    sql: `SELECT * FROM ${quoteIdent(table)} WHERE ${quoteIdent("_weft_row_uid")} = ?`,
    parameters: [rowUid],
    decode: (row: SqlRow) => row,
  });

  const columns = new Map<string, SqlValue>();
  if (write.liveness !== undefined) columns.set("_weft_liveness_state", write.liveness);
  for (const field of write.fields ?? []) {
    const declared = descriptor.fields.find((f) => String(f.field) === String(field.field));
    if (declared === undefined) continue;
    columns.set(declared.column, encodeForStorage(declared.codec.decode(field.value), declared.storage));
    columns.set(`_weft_present_${declared.column}`, 1);
  }

  if (existing === undefined) {
    const names = ["_weft_row_uid", ...columns.keys()];
    const values: SqlValue[] = [rowUid, ...columns.values()];
    await tx.run({
      sql:
        `INSERT INTO ${quoteIdent(table)} (${names.map(quoteIdent).join(", ")}) ` +
        `VALUES (${names.map(() => "?").join(", ")})`,
      parameters: values,
    });
    return { kind: "delete_row", table, rowUid };
  }

  const previous: Record<string, SqlValue> = {};
  for (const name of columns.keys()) {
    previous[name] = existing[name] ?? null;
  }

  // A `create` op names no field and no liveness, so a second op against a row
  // this transaction already inserted has nothing to assign. `SET` accepts no
  // empty list, and the statement was a syntax error rather than a no-op.
  if (columns.size === 0) return { kind: "restore_columns", table, rowUid, columns: previous };

  const assignments = [...columns.keys()].map((name) => `${quoteIdent(name)} = ?`);
  await tx.run({
    sql: `UPDATE ${quoteIdent(table)} SET ${assignments.join(", ")} WHERE ${quoteIdent("_weft_row_uid")} = ?`,
    parameters: [...columns.values(), rowUid],
  });
  return { kind: "restore_columns", table, rowUid, columns: previous };
}

/** Applies undo records in reverse order. */
export async function revertDomainPreview(tx: AsyncSqlTransaction, undos: readonly DomainPreviewUndo[]): Promise<void> {
  for (let i = undos.length - 1; i >= 0; i -= 1) {
    const undo = undos[i];
    if (undo.kind === "delete_row") {
      await tx.run({
        sql: `DELETE FROM ${quoteIdent(undo.table)} WHERE ${quoteIdent("_weft_row_uid")} = ?`,
        parameters: [undo.rowUid],
      });
      continue;
    }
    const names = Object.keys(undo.columns);
    if (names.length === 0) continue;
    const assignments = names.map((name) => `${quoteIdent(name)} = ?`);
    await tx.run({
      sql: `UPDATE ${quoteIdent(undo.table)} SET ${assignments.join(", ")} WHERE ${quoteIdent("_weft_row_uid")} = ?`,
      parameters: [...names.map((name) => undo.columns[name] ?? null), undo.rowUid],
    });
  }
}

/** Row uids `query` matches on the write connection, including uncommitted preview. */
export async function selectPreviewRowUids(tx: AsyncSqlTransaction, query: CompiledQuery): Promise<readonly RowUid[]> {
  return tx.all(compiledRowUidStatement(query));
}

/** Snapshot of one row on the write connection, including uncommitted preview. */
export async function fetchDomainPreviewRow(
  tx: AsyncSqlTransaction,
  schema: GeneratedSchema,
  table: TableName,
  rowUid: RowUid,
): Promise<DomainPreviewRow | null> {
  const descriptor = schema.tables.find((t) => t.table === table);
  if (descriptor === undefined) return null;
  const conditions = [`${quoteIdent("_weft_row_uid")} = ?`, ...requiredColumnsSql(requiredColumns(descriptor))];
  const raw = await tx.get({
    sql: `SELECT * FROM ${quoteIdent(String(table))} WHERE ${conditions.join(" AND ")}`,
    parameters: [String(rowUid)],
    decode: (row: SqlRow) => row,
  });
  if (raw === undefined) return null;
  const fields = decodeFieldsWithPresence(
    raw,
    descriptor.fields,
    (field, raw) => {
      const value = raw[field.column];
      return field.storage === "boolean" ? value === 1 : value;
    },
    (field) => field.fallback,
  );
  return {
    fields,
    liveness: String(raw["_weft_liveness_state"] ?? "live") as LivenessState,
  };
}
