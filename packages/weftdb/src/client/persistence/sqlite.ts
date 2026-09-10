/**
 * SQLite `AtomicStore` and schema installer over `AsyncSqlExecutor`.
 * `materialize.ts` turns `(previous, next)` into domain-column writes.
 *
 * `shadow.fields`, `shadow.rows`, `overlay.fields` and `overlay.rows` are
 * tables keyed by their map key, with the address in separate columns and
 * values bound as blobs. The rest of `ClientDurableState` is one JSON row.
 * A commit writes only the keys it touched, diffed by object identity against
 * the state this store last wrote or read.
 *
 * The key column is a blob. `joinKey` separates with NUL, and SQLite text is
 * a C string, so wa-sqlite reads a text key up to the first NUL and no
 * further. A blob carries its length. The store returns whatever key it was
 * given, which is why the key is stored rather than derived from the address
 * columns beside it.
 *
 * `AtomicStore.load()` rebuilds the exact `ClientDurableState` the core
 * needs; domain columns cannot reconstruct `FieldRecord.relaySeq`, row
 * `class`, or `tombstonedAtRelayMs`. Domain columns are an atomically
 * synced query projection of protocol state, never the other way around.
 *
 * `commit()` reuses the ambient `domainTransaction()` rather than opening a
 * nested `executor.transaction`: that would deadlock `serializeAsyncSql`'s
 * queue. A rollback of that ambient transaction puts the diff base back.
 */

import type { AsyncSqlExecutor, AsyncSqlTransaction, SqlRow, SqlValue } from "../../shared/sql/executor.ts";
import { splitSql } from "../../shared/sql/ddl.ts";
import {
  generateClientAddMissingColumnDdl,
  generateClientDdl,
  generateClientIndexDdl,
  quoteIdent,
} from "../../codegen/index.ts";
import { identityOf, type SchemaDefinition } from "../../codegen/dsl.ts";
import type { GeneratedSchema } from "../../codegen/runtime.ts";
import { joinKey } from "../../core/shared/keys.ts";
import { isRevisionConflict, RevisionConflictError, type AtomicStore, type DomainTransaction } from "./index.ts";
import { applyMaterializationBatch, buildMaterializationBatch } from "./materialize.ts";
import type {
  ApplicationOverlay,
  ClientDurableState,
  OverlayFieldValue,
  OverlayRowValue,
} from "../../core/client/index.ts";
import type {
  FieldName,
  FieldRecord,
  Hlc,
  LivenessRegister,
  LivenessState,
  RelaySeq,
  RowRecord,
  RowUid,
  ScopeId,
  StringKeyed,
  TableName,
  TombstoneSeq,
  WriterId,
} from "../../core/protocol/index.ts";
import { decodeClientDurableState, encodeClientDurableState } from "./codec.ts";

export { isRevisionConflict, RevisionConflictError };
export * from "./materialize.ts";

const DOC_TABLE = "_weft_client_doc";
const SHADOW_FIELD_TABLE = "_weft_client_shadow_field";
const SHADOW_ROW_TABLE = "_weft_client_shadow_row";
const OVERLAY_FIELD_TABLE = "_weft_client_overlay_field";
const OVERLAY_ROW_TABLE = "_weft_client_overlay_row";
const SCHEMA_COLUMNS_TABLE = "_weft_client_schema_columns";

const KEYED_TABLES: readonly string[] = [SHADOW_FIELD_TABLE, SHADOW_ROW_TABLE, OVERLAY_FIELD_TABLE, OVERLAY_ROW_TABLE];

const FRAMEWORK_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ${DOC_TABLE} (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     revision INTEGER NOT NULL,
     doc_json TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS ${SHADOW_FIELD_TABLE} (
     key BLOB PRIMARY KEY,
     tbl TEXT NOT NULL,
     row_uid TEXT NOT NULL,
     field TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     value BLOB NOT NULL,
     hlc_wall_ms INTEGER NOT NULL,
     hlc_counter INTEGER NOT NULL,
     hlc_writer TEXT NOT NULL,
     relay_seq INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS ${SHADOW_ROW_TABLE} (
     key BLOB PRIMARY KEY,
     tbl TEXT NOT NULL,
     row_uid TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     liveness_state TEXT NOT NULL,
     hlc_wall_ms INTEGER NOT NULL,
     hlc_counter INTEGER NOT NULL,
     hlc_writer TEXT NOT NULL,
     tombstone_seq INTEGER,
     tombstoned_at_relay_ms INTEGER,
     relay_seq INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS ${OVERLAY_FIELD_TABLE} (
     key BLOB PRIMARY KEY,
     tbl TEXT NOT NULL,
     row_uid TEXT NOT NULL,
     field TEXT NOT NULL,
     value BLOB NOT NULL
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS ${OVERLAY_ROW_TABLE} (
     key BLOB PRIMARY KEY,
     tbl TEXT NOT NULL,
     row_uid TEXT NOT NULL,
     liveness TEXT NOT NULL
   ) WITHOUT ROWID`,
  // Per §7.3, each domain column tracks which identity it was last materialized from.
  `CREATE TABLE IF NOT EXISTS ${SCHEMA_COLUMNS_TABLE} (
     table_name TEXT NOT NULL,
     column_name TEXT NOT NULL,
     identity TEXT NOT NULL,
     PRIMARY KEY (table_name, column_name)
   )`,
];

async function tableColumns(tx: AsyncSqlTransaction, tableName: string): Promise<ReadonlySet<string>> {
  const rows = await tx.all({
    sql: `PRAGMA table_info(${quoteIdent(tableName)})`,
    parameters: [],
    decode: (row: SqlRow): string => String(row["name"]),
  });
  return new Set(rows);
}

/**
 * Per §7.3, installs framework tables only. Runs before `SqliteClientStore.bootstrap()`,
 * which needs `${DOC_TABLE}` to exist.
 */
export async function installFrameworkSchema(executor: AsyncSqlExecutor): Promise<void> {
  await executor.transaction(async (tx) => {
    for (const sql of FRAMEWORK_DDL) {
      await tx.run({ sql, parameters: [] });
    }
  });
}

async function trackedIdentities(tx: AsyncSqlTransaction): Promise<Map<string, string>> {
  const rows = await tx.all({
    sql: `SELECT table_name, column_name, identity FROM ${SCHEMA_COLUMNS_TABLE}`,
    parameters: [],
    decode: (row: SqlRow): readonly [string, string] => [
      joinKey(String(row["table_name"]), String(row["column_name"])),
      String(row["identity"]),
    ],
  });
  return new Map(rows);
}

/**
 * Per §7.3, reconciles domain DDL over the durable state `store.load()`
 * returned. A missing column is added with its companions; a column whose
 * tracked identity differs is cleared. Re-materializes `durable` filtered to
 * the identities just reconciled, touching only those columns. The presence
 * column is materialized with the same logic every write uses.
 */
export async function reconcileClientSchema(
  executor: AsyncSqlExecutor,
  schema: SchemaDefinition,
  generated: GeneratedSchema,
  durable: ClientDurableState,
): Promise<void> {
  await executor.transaction(async (tx) => {
    for (const sql of splitSql(generateClientDdl(schema))) {
      await tx.run({ sql, parameters: [] });
    }
    const tracked = await trackedIdentities(tx);
    const reconciled = new Set<string>();
    for (const [tableName, collection] of Object.entries(schema.collections)) {
      const existingColumns = await tableColumns(tx, tableName);
      for (const sql of generateClientAddMissingColumnDdl(tableName, collection, existingColumns)) {
        await tx.run({ sql, parameters: [] });
      }
      for (const [columnName, field] of Object.entries(collection.fields)) {
        const identity = identityOf(columnName, field);
        const trackedKey = joinKey(tableName, columnName);
        const trackedIdentity = tracked.get(trackedKey);
        if (trackedIdentity === identity) continue;
        if (trackedIdentity !== undefined) {
          await tx.run({
            sql:
              `UPDATE ${quoteIdent(tableName)} SET ${quoteIdent(columnName)} = NULL, ` +
              `${quoteIdent(`_weft_present_${columnName}`)} = 0, ` +
              `${quoteIdent(`_weft_relay_${columnName}`)} = NULL, ` +
              `${quoteIdent(`_weft_relay_hlc_${columnName}`)} = NULL`,
            parameters: [],
          });
        }
        await tx.run({
          sql:
            `INSERT INTO ${SCHEMA_COLUMNS_TABLE} (table_name, column_name, identity) VALUES (?, ?, ?) ` +
            "ON CONFLICT (table_name, column_name) DO UPDATE SET identity = excluded.identity",
          parameters: [tableName, columnName, identity],
        });
        reconciled.add(identity);
      }
    }
    for (const sql of splitSql(generateClientIndexDdl(schema))) {
      await tx.run({ sql, parameters: [] });
    }
    if (reconciled.size > 0) {
      const empty: ClientDurableState = {
        ...durable,
        shadow: { epoch: durable.shadow.epoch, fields: {}, rows: {} },
        overlay: { fields: {}, rows: {} },
      };
      const batch = buildMaterializationBatch(generated, empty, durable, reconciled);
      await applyMaterializationBatch(tx, generated, batch);
    }
  });
}

interface TableSpec<Value> {
  readonly table: string;
  readonly columns: readonly string[];
  bind(key: string, value: Value): readonly SqlValue[];
}

/** Sizes of the shadow and overlay maps as of the state the store last wrote or read. */
interface MapCounts {
  readonly shadowFields: number;
  readonly shadowRows: number;
  readonly overlayFields: number;
  readonly overlayRows: number;
}

/** The state a commit diffs against, and the map sizes that let it skip a delete scan. */
interface DiffBase {
  readonly state: ClientDurableState;
  readonly counts: MapCounts;
}

const SHADOW_FIELD_SPEC: TableSpec<FieldRecord> = {
  table: SHADOW_FIELD_TABLE,
  columns: [
    "key",
    "tbl",
    "row_uid",
    "field",
    "scope_id",
    "value",
    "hlc_wall_ms",
    "hlc_counter",
    "hlc_writer",
    "relay_seq",
  ],
  bind: (key, record) => [
    encodeKey(key),
    record.table,
    record.rowUid,
    record.field,
    record.scopeId,
    blob(record.value),
    record.hlc.wallMs,
    record.hlc.logicalCounter,
    record.hlc.writerId,
    record.relaySeq,
  ],
};

const SHADOW_ROW_SPEC: TableSpec<RowRecord> = {
  table: SHADOW_ROW_TABLE,
  columns: [
    "key",
    "tbl",
    "row_uid",
    "scope_id",
    "liveness_state",
    "hlc_wall_ms",
    "hlc_counter",
    "hlc_writer",
    "tombstone_seq",
    "tombstoned_at_relay_ms",
    "relay_seq",
  ],
  bind: (key, record) => [
    encodeKey(key),
    record.table,
    record.rowUid,
    record.scopeId,
    record.liveness.state,
    record.liveness.hlc.wallMs,
    record.liveness.hlc.logicalCounter,
    record.liveness.hlc.writerId,
    record.liveness.state === "deleted" ? record.liveness.tombstoneSeq : null,
    record.liveness.state === "deleted" ? record.liveness.tombstonedAtRelayMs : null,
    record.relaySeq,
  ],
};

const OVERLAY_FIELD_SPEC: TableSpec<OverlayFieldValue> = {
  table: OVERLAY_FIELD_TABLE,
  columns: ["key", "tbl", "row_uid", "field", "value"],
  bind: (key, value) => [encodeKey(key), value.table, value.rowUid, value.field, blob(value.value)],
};

const OVERLAY_ROW_SPEC: TableSpec<OverlayRowValue> = {
  table: OVERLAY_ROW_TABLE,
  columns: ["key", "tbl", "row_uid", "liveness"],
  bind: (key, value) => [encodeKey(key), value.table, value.rowUid, value.liveness],
};

/**
 * `AtomicStore` and `DomainTransaction` over one executor, so durable
 * commits and domain materialization share a SQLite transaction.
 *
 * Not safe for concurrent writers: the ambient-transaction slot and the diff
 * base are single fields, correct because `ClientRuntime` already serializes
 * commits.
 */
export class SqliteClientStore implements AtomicStore {
  private ambientTx: AsyncSqlTransaction | null = null;
  private base: DiffBase | null = null;

  constructor(private readonly executor: AsyncSqlExecutor) {}

  async load(): Promise<ClientDurableState> {
    const state = await this.executor.transaction((tx) => readState(tx));
    this.base = { state, counts: countMaps(state) };
    return state;
  }

  async commit(expectedRevision: ClientDurableState["revision"], next: ClientDurableState): Promise<void> {
    if (this.ambientTx !== null) {
      await this.commitWithin(this.ambientTx, expectedRevision, next);
      return;
    }
    await this.executor.transaction((tx) => this.commitWithin(tx, expectedRevision, next));
  }

  /**
   * Revision check and write, on a fresh `commit()` transaction or the
   * ambient `domainTransaction()` handle.
   */
  async commitWithin(
    tx: AsyncSqlTransaction,
    expectedRevision: ClientDurableState["revision"],
    next: ClientDurableState,
  ): Promise<void> {
    const current = await readRevision(tx);
    if (current === undefined) {
      throw new Error(`${DOC_TABLE} has no row yet; call bootstrap() before commit()`);
    }
    if (current !== expectedRevision) {
      throw new RevisionConflictError(expectedRevision);
    }
    await tx.run({
      sql: `UPDATE ${DOC_TABLE} SET revision = ?, doc_json = ? WHERE id = 1`,
      parameters: [next.revision, encodeDocument(next)],
    });
    const counts = await writeMaps(tx, this.base, next);
    this.base = { state: next, counts };
  }

  /**
   * Seeds the framework row and the maps that go with it. Idempotent; the
   * first call wins. Runs after `installFrameworkSchema` and before the first `load()`.
   */
  async bootstrap(initial: ClientDurableState): Promise<void> {
    const base = await this.executor.transaction(async (tx) => {
      if ((await readRevision(tx)) !== undefined) return null;
      await tx.run({
        sql: `INSERT INTO ${DOC_TABLE} (id, revision, doc_json) VALUES (1, ?, ?) ` + "ON CONFLICT (id) DO NOTHING",
        parameters: [initial.revision, encodeDocument(initial)],
      });
      return { state: initial, counts: await writeMaps(tx, null, initial) };
    });
    if (base !== null) this.base = base;
  }

  /**
   * Opens one transaction and marks it ambient so a nested `commit()`
   * reuses it instead of deadlocking the executor queue. A rollback restores
   * the diff base, which the rolled-back `commit()` had already moved on.
   */
  domainTransaction(): DomainTransaction<AsyncSqlTransaction> {
    return {
      run: async (fn) =>
        this.executor.transaction(async (tx) => {
          const outerTx = this.ambientTx;
          const outerBase = this.base;
          this.ambientTx = tx;
          try {
            return await fn(tx);
          } catch (error) {
            this.base = outerBase;
            throw error;
          } finally {
            this.ambientTx = outerTx;
          }
        }),
    };
  }
}

async function readRevision(tx: AsyncSqlTransaction): Promise<number | undefined> {
  return tx.get({
    sql: `SELECT revision FROM ${DOC_TABLE} WHERE id = 1`,
    parameters: [],
    decode: (row: SqlRow): number => Number(row["revision"]),
  });
}

async function writeMaps(tx: AsyncSqlTransaction, base: DiffBase | null, next: ClientDurableState): Promise<MapCounts> {
  if (base === null) {
    for (const table of KEYED_TABLES) await tx.run({ sql: `DELETE FROM ${table}`, parameters: [] });
  }
  const empty = {};
  return {
    shadowFields: await syncTable(
      tx,
      SHADOW_FIELD_SPEC,
      base?.state.shadow.fields ?? empty,
      base?.counts.shadowFields ?? 0,
      next.shadow.fields,
    ),
    shadowRows: await syncTable(
      tx,
      SHADOW_ROW_SPEC,
      base?.state.shadow.rows ?? empty,
      base?.counts.shadowRows ?? 0,
      next.shadow.rows,
    ),
    overlayFields: await syncTable(
      tx,
      OVERLAY_FIELD_SPEC,
      base?.state.overlay.fields ?? empty,
      base?.counts.overlayFields ?? 0,
      next.overlay.fields,
    ),
    overlayRows: await syncTable(
      tx,
      OVERLAY_ROW_SPEC,
      base?.state.overlay.rows ?? empty,
      base?.counts.overlayRows ?? 0,
      next.overlay.rows,
    ),
  };
}

const PARAMETER_BUDGET = 1800;
const DELETE_CHUNK = 400;

/**
 * Writes the entries of `next` that are not the entry `base` holds under the
 * same key, deletes the keys `base` had and `next` does not, and returns the
 * size of `next`. That size is the base count of the following commit, which
 * is what lets the delete scan be skipped when the arithmetic says nothing
 * was dropped.
 */
async function syncTable<Value>(
  tx: AsyncSqlTransaction,
  spec: TableSpec<Value>,
  base: StringKeyed<Value>,
  baseCount: number,
  next: StringKeyed<Value>,
): Promise<number> {
  const changed: (readonly [string, Value])[] = [];
  let nextCount = 0;
  let added = 0;
  for (const key in next) {
    nextCount += 1;
    const before = base[key];
    const value = next[key];
    if (before === value) continue;
    if (before === undefined) added += 1;
    changed.push([key, value]);
  }
  if (changed.length > 0) await upsert(tx, spec, changed);
  if (baseCount + added !== nextCount) {
    const dropped: string[] = [];
    for (const key in base) {
      if (!(key in next)) dropped.push(key);
    }
    if (dropped.length > 0) await removeKeys(tx, spec.table, dropped);
  }
  return nextCount;
}

async function upsert<Value>(
  tx: AsyncSqlTransaction,
  spec: TableSpec<Value>,
  entries: readonly (readonly [string, Value])[],
): Promise<void> {
  const chunkSize = Math.max(1, Math.floor(PARAMETER_BUDGET / spec.columns.length));
  const tuple = `(${spec.columns.map(() => "?").join(",")})`;
  for (let start = 0; start < entries.length; start += chunkSize) {
    const chunk = entries.slice(start, start + chunkSize);
    const parameters: SqlValue[] = [];
    for (const [key, value] of chunk) parameters.push(...spec.bind(key, value));
    await tx.run({
      sql: `INSERT OR REPLACE INTO ${spec.table} (${spec.columns.join(",")}) VALUES ${chunk.map(() => tuple).join(",")}`,
      parameters,
    });
  }
}

async function removeKeys(tx: AsyncSqlTransaction, table: string, keys: readonly string[]): Promise<void> {
  for (let start = 0; start < keys.length; start += DELETE_CHUNK) {
    const chunk = keys.slice(start, start + DELETE_CHUNK);
    await tx.run({
      sql: `DELETE FROM ${table} WHERE key IN (${chunk.map(() => "?").join(",")})`,
      parameters: chunk.map(encodeKey),
    });
  }
}

async function readState(tx: AsyncSqlTransaction): Promise<ClientDurableState> {
  const json = await tx.get({
    sql: `SELECT doc_json FROM ${DOC_TABLE} WHERE id = 1`,
    parameters: [],
    decode: (row: SqlRow): string => String(row["doc_json"]),
  });
  if (json === undefined) {
    throw new Error(`${DOC_TABLE} has no row yet; call bootstrap() with an initial ClientDurableState before load()`);
  }
  let document: ClientDurableState;
  try {
    document = decodeClientDurableState(json);
  } catch (error) {
    throw new Error(`${DOC_TABLE}.doc_json for id 1 is not valid JSON (${String(json.length)} bytes)`, {
      cause: error,
    });
  }
  const shadowFields = await tx.all({
    sql: `SELECT * FROM ${SHADOW_FIELD_TABLE}`,
    parameters: [],
    decode: decodeShadowField,
  });
  const shadowRows = await tx.all({
    sql: `SELECT * FROM ${SHADOW_ROW_TABLE}`,
    parameters: [],
    decode: decodeShadowRow,
  });
  const overlayFields = await tx.all({
    sql: `SELECT * FROM ${OVERLAY_FIELD_TABLE}`,
    parameters: [],
    decode: decodeOverlayField,
  });
  const overlayRows = await tx.all({
    sql: `SELECT * FROM ${OVERLAY_ROW_TABLE}`,
    parameters: [],
    decode: decodeOverlayRow,
  });
  const overlay: ApplicationOverlay = {
    fields: Object.fromEntries(overlayFields),
    rows: Object.fromEntries(overlayRows),
  };
  return {
    ...document,
    shadow: {
      epoch: document.shadow.epoch,
      fields: Object.fromEntries(shadowFields),
      rows: Object.fromEntries(shadowRows),
    },
    overlay,
  };
}

/** The document row holds durable state with the four keyed maps left empty. */
function encodeDocument(state: ClientDurableState): string {
  return encodeClientDurableState({
    ...state,
    shadow: { epoch: state.shadow.epoch, fields: {}, rows: {} },
    overlay: { fields: {}, rows: {} },
  });
}

function decodeShadowField(row: SqlRow): readonly [string, FieldRecord] {
  return [
    decodeKey(row["key"]),
    {
      table: String(row["tbl"]) as TableName,
      rowUid: String(row["row_uid"]) as RowUid,
      field: String(row["field"]) as FieldName,
      scopeId: String(row["scope_id"]) as ScopeId,
      value: bytes(row["value"]),
      hlc: hlcOf(row),
      relaySeq: Number(row["relay_seq"]) as RelaySeq,
    },
  ];
}

function decodeShadowRow(row: SqlRow): readonly [string, RowRecord] {
  const hlc = hlcOf(row);
  const liveness: LivenessRegister =
    String(row["liveness_state"]) === "deleted"
      ? {
          state: "deleted",
          hlc,
          tombstoneSeq: Number(row["tombstone_seq"]) as TombstoneSeq,
          tombstonedAtRelayMs: Number(row["tombstoned_at_relay_ms"]),
        }
      : { state: "live", hlc };
  return [
    decodeKey(row["key"]),
    {
      table: String(row["tbl"]) as TableName,
      rowUid: String(row["row_uid"]) as RowUid,
      scopeId: String(row["scope_id"]) as ScopeId,
      liveness,
      relaySeq: Number(row["relay_seq"]) as RelaySeq,
    },
  ];
}

function decodeOverlayField(row: SqlRow): readonly [string, OverlayFieldValue] {
  return [
    decodeKey(row["key"]),
    {
      table: String(row["tbl"]) as TableName,
      rowUid: String(row["row_uid"]) as RowUid,
      field: String(row["field"]) as FieldName,
      value: bytes(row["value"]),
    },
  ];
}

function decodeOverlayRow(row: SqlRow): readonly [string, OverlayRowValue] {
  return [
    decodeKey(row["key"]),
    {
      table: String(row["tbl"]) as TableName,
      rowUid: String(row["row_uid"]) as RowUid,
      liveness: String(row["liveness"]) as LivenessState,
    },
  ];
}

function hlcOf(row: SqlRow): Hlc {
  return {
    wallMs: Number(row["hlc_wall_ms"]),
    logicalCounter: Number(row["hlc_counter"]),
    writerId: String(row["hlc_writer"]) as WriterId,
  };
}

function bytes(value: SqlValue): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("a value column held something other than a blob");
  return new Uint8Array(value);
}

function blob(value: Uint8Array): Uint8Array<ArrayBuffer> {
  return value as Uint8Array<ArrayBuffer>;
}

const KEY_ENCODER = new TextEncoder();
const KEY_DECODER = new TextDecoder();

/** A map key holds NUL separators, which SQLite text cannot carry (§2.6). */
function encodeKey(key: string): Uint8Array<ArrayBuffer> {
  // `encode` is typed over `ArrayBufferLike`, which a consumer compiling these sources reports as
  // unassignable to the `ArrayBuffer` the executor port asks for.
  return blob(KEY_ENCODER.encode(key));
}

function decodeKey(value: SqlValue): string {
  if (!(value instanceof Uint8Array)) throw new Error("a key column held something other than a blob");
  return KEY_DECODER.decode(value);
}

function countMaps(state: ClientDurableState): MapCounts {
  return {
    shadowFields: size(state.shadow.fields),
    shadowRows: size(state.shadow.rows),
    overlayFields: size(state.overlay.fields),
    overlayRows: size(state.overlay.rows),
  };
}

function size(map: StringKeyed<unknown>): number {
  let count = 0;
  for (const _key in map) count += 1;
  return count;
}
