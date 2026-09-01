/**
 * Turns a compiled SQL query or schema-checked `QueryKey` into a live,
 * incrementally diffed snapshot.
 *
 * Identity is `rowUid` (§2.6). The domain `id` field has no protocol-level
 * uniqueness, so two live rows may share one. Liveness is §7.11 visible
 * `_weft_liveness_state`. The caller maintains the
 * `ReadonlyMap<string, LocalRow>` from `ChangeSet`s.
 */
import type { FieldName, LivenessState, RowUid, TableName } from "../../core/protocol/index.ts";
import type { AsyncSqlExecutor, SqlStatement, SqlValue } from "../../shared/sql/executor.ts";
import { wireText } from "../../shared/codec/json-value.ts";
import type { SchemaDefinition } from "../../codegen/dsl.ts";
import { queryCacheKey, type CompiledQuery, type QueryBuilderLike } from "./compiled.ts";
import { LIVENESS_STATE_COLUMN } from "./kysely.ts";

// ===========================================================================
// Row shapes this query layer reasons about
// ===========================================================================

/**
 * A locally held row. `rev` mirrors `_weft_rev`; `liveness` mirrors visible
 * `_weft_liveness_state`.
 */
export interface LocalRow {
  readonly tableName: TableName;
  readonly rowUid: RowUid;
  readonly rev: number;
  readonly liveness: LivenessState;
  /** Decoded domain columns held for this row, keyed by field name. */
  readonly fields: ReadonlyMap<FieldName, unknown>;
}

/**
 * Frozen projection of a `LocalRow`. Object identity is preserved while
 * `rev` is unchanged, so reference comparison sees no change when nothing
 * changed.
 */
export interface MaterializedRow {
  readonly rowUid: RowUid;
  readonly fields: ReadonlyMap<FieldName, unknown>;
}

export interface QueryKey {
  readonly tableName: TableName;
  readonly fields: readonly FieldName[];
  readonly orderBy?: FieldName;
}

/** Concrete keys, excluding index-signature `string`/`number`. */
type DeclaredKeys<T> = keyof {
  [Key in keyof T as string extends Key ? never : number extends Key ? never : Key]: T[Key];
};

type CollectionName<Schema extends SchemaDefinition> = DeclaredKeys<Schema["collections"]> & string;

type FieldOf<Schema extends SchemaDefinition, Table extends CollectionName<Schema>> = DeclaredKeys<
  Schema["collections"][Table]["fields"]
> &
  string;

/** Schema-checked `QueryKey` for a collection and its fields. */
export function queryKey<const Schema extends SchemaDefinition, const Table extends CollectionName<Schema>>(
  schema: Schema,
  table: Table,
  options: {
    readonly fields?: readonly FieldOf<Schema, Table>[];
    readonly orderBy?: FieldOf<Schema, Table>;
  } = {},
): QueryKey {
  const collection = schema.collections[table];
  if (collection === undefined) throw new Error(`no such collection: ${table}`);
  const fields = options.fields ?? (Object.keys(collection.fields) as FieldOf<Schema, Table>[]);
  for (const field of fields) {
    if (!(field in collection.fields)) throw new Error(`no such field: ${table}.${field}`);
  }
  return {
    tableName: table as unknown as TableName,
    fields: fields.map((field) => field as unknown as FieldName),
    ...(options.orderBy === undefined ? {} : { orderBy: options.orderBy as unknown as FieldName }),
  };
}

/** Compiled SQL prepared for reactive execution. */
export interface ReactiveSqlQuery {
  readonly tableName: TableName;
  readonly compiled: CompiledQuery;
  readonly cacheKey: string;
}

interface ReactiveSqlQueryOptions {
  /** Table whose rows the result is decoded from. */
  readonly tableName: TableName;
  readonly query: QueryBuilderLike | CompiledQuery;
}

export function reactiveSqlQuery(options: ReactiveSqlQueryOptions): ReactiveSqlQuery {
  const compiled = "compile" in options.query ? options.query.compile() : options.query;
  assertLive(compiled);
  return {
    tableName: options.tableName,
    compiled,
    cacheKey: queryCacheKey(compiled),
  };
}

/**
 * Requires a visible-liveness filter. No `scope_id` check: this database is
 * single-scope and domain tables have no such column.
 */
function assertLive(query: CompiledQuery): void {
  if (!new RegExp(`\\b${LIVENESS_STATE_COLUMN}\\b`, "u").test(query.sql)) {
    throw new Error(`a reactive SQL query must constrain ${LIVENESS_STATE_COLUMN}`);
  }
}

export interface QueryDelta {
  readonly added: readonly RowUid[];
  readonly removed: readonly RowUid[];
  readonly changed: readonly MaterializedRow[];
}

export interface QuerySnapshot {
  readonly rows: readonly MaterializedRow[];
  readonly delta: QueryDelta;
}

type QueryListener = () => void;

export class RowIdentityCache {
  readonly #rows = new Map<string, { readonly rev: number; readonly row: MaterializedRow }>();

  materialize(row: LocalRow): MaterializedRow {
    // Include tableName so uids from different tables cannot collide.
    const key = `${row.tableName}\0${row.rowUid}`;
    const cached = this.#rows.get(key);
    if (cached?.rev === row.rev) return cached.row;
    const materialized = Object.freeze({
      rowUid: row.rowUid,
      fields: new Map(row.fields),
    });
    this.#rows.set(key, { rev: row.rev, row: materialized });
    return materialized;
  }
}

/** Shared empty list so pending results stay referentially stable. */
const NO_IDS: readonly RowUid[] = [];

/** Query subscriptions and snapshot cache for one client. */
export class SubscriptionEngine {
  readonly #rowCache = new RowIdentityCache();
  readonly #snapshots = new Map<string, QuerySnapshot>();
  readonly #listeners = new Map<string, Set<QueryListener>>();
  /** Generation at which each SQL query was last evaluated. */
  readonly #sqlRuns = new Map<string, number>();
  #generation = 0;
  #queued = false;

  getSnapshot(key: QueryKey, rows: Iterable<LocalRow>): QuerySnapshot {
    const cacheKey = queryKeyToString(key);
    const nextRows = [...rows]
      .filter((row) => rowMatches(row, key))
      .sort((left, right) => compareRows(left, right, key))
      .map((row) => this.#rowCache.materialize(row));
    const cached = this.#snapshots.get(cacheKey);
    // Same row identities → reuse the snapshot so consumers see no change.
    if (cached !== undefined && sameRows(cached.rows, nextRows)) return cached;
    const snapshot = Object.freeze({ rows: nextRows, delta: computeDelta(cached?.rows ?? [], nextRows) });
    this.#snapshots.set(cacheKey, snapshot);
    return snapshot;
  }

  /** Evaluates and caches a reactive SQL snapshot. */
  getSqlSnapshot(query: ReactiveSqlQuery, select: RowSelect, rows: ReadonlyMap<string, LocalRow>): QuerySnapshot {
    const cacheKey = `sql\0${query.cacheKey}`;
    const cached = this.#snapshots.get(cacheKey);
    // Reuse the snapshot if this query already ran in the current generation.
    if (cached !== undefined && this.#sqlRuns.get(cacheKey) === this.#generation) return cached;
    this.#sqlRuns.set(cacheKey, this.#generation);

    const nextRows: MaterializedRow[] = [];
    // Materialize only live rows that are already in the cache.
    for (const rowUid of select(query) ?? NO_IDS) {
      const row = rows.get(`${query.tableName}\0${rowUid}`);
      if (row !== undefined && isLive(row)) nextRows.push(this.#rowCache.materialize(row));
    }

    if (cached !== undefined && sameRows(cached.rows, nextRows)) return cached;
    const snapshot = Object.freeze({ rows: nextRows, delta: computeDelta(cached?.rows ?? [], nextRows) });
    this.#snapshots.set(cacheKey, snapshot);
    return snapshot;
  }

  subscribe(key: QueryKey, listener: QueryListener): () => void {
    return this.#subscribeTo(queryKeyToString(key), listener);
  }

  subscribeSql(query: ReactiveSqlQuery, listener: QueryListener): () => void {
    return this.#subscribeTo(`sql\0${query.cacheKey}`, listener);
  }

  #subscribeTo(cacheKey: string, listener: QueryListener): () => void {
    const listeners = this.#listeners.get(cacheKey) ?? new Set<QueryListener>();
    listeners.add(listener);
    this.#listeners.set(cacheKey, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#listeners.delete(cacheKey);
    };
  }

  notify(): void {
    // Bump generation and coalesce listener notification onto a microtask.
    this.#generation += 1;
    if (this.#queued) return;
    this.#queued = true;
    queueMicrotask(() => {
      this.#queued = false;
      for (const listeners of this.#listeners.values()) {
        for (const listener of listeners) listener();
      }
    });
  }
}

/** Matched row uids, or `undefined` while results are pending. */
export type RowSelect = (query: ReactiveSqlQuery) => readonly RowUid[] | undefined;

/** Runs a reactive query through an `AsyncSqlExecutor`. */
export function executorRowSelect(executor: AsyncSqlExecutor): (query: ReactiveSqlQuery) => Promise<readonly RowUid[]> {
  return (query) => executor.all(selectMatchingIds(query));
}

function selectMatchingIds(query: ReactiveSqlQuery): SqlStatement<RowUid> {
  return {
    sql: query.compiled.sql,
    parameters: query.compiled.parameters.map(toSqlValue),
    decode: (row) => {
      const value = row["_weft_row_uid"];
      if (typeof value !== "string") throw new Error("a reactive SQL query must select the _weft_row_uid column");
      return value as RowUid;
    },
  };
}

/** Converts bind values to SQLite-accepted types. */
function toSqlValue(value: unknown): SqlValue {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (value instanceof Uint8Array) return value as Uint8Array<ArrayBuffer>;
  throw new Error(`a SQL parameter of this kind cannot be bound: ${value === undefined ? "undefined" : typeof value}`);
}

/** True when both arrays hold the same row object identities. */
function sameRows(left: readonly MaterializedRow[], right: readonly MaterializedRow[]): boolean {
  return left.length === right.length && left.every((row, index) => row === right[index]);
}

function rowMatches(row: LocalRow, key: QueryKey): boolean {
  // Live and in this table. Field presence is not required: §2.10 absence is
  // a real state, and requiring every named field would drop ordinary rows.
  return isLive(row) && row.tableName === key.tableName;
}

/**
 * §7.11 visible liveness. Reflects an unsettled local delete/restore
 * optimistically, including before the shadow has the authoritative
 * state.
 */
function isLive(row: LocalRow): boolean {
  return row.liveness === "live";
}

/** Deterministic string order. */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Ties break on `rowUid`. The domain `id` field has no uniqueness
 * guarantee, so two live rows may share one.
 */
function compareRows(left: LocalRow, right: LocalRow, key: QueryKey): number {
  if (key.orderBy === undefined) return compareStrings(left.rowUid, right.rowUid);
  const leftValue = left.fields.get(key.orderBy);
  const rightValue = right.fields.get(key.orderBy);
  return (
    compareStrings(wireText(toWireValue(leftValue)), wireText(toWireValue(rightValue))) ||
    compareStrings(left.rowUid, right.rowUid)
  );
}

/** `wireText` accepts `WireValue`; absent or non-wire fields sort as empty. */
function toWireValue(value: unknown): string | number | boolean | null {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null
    ? value
    : "";
}

function computeDelta(previous: readonly MaterializedRow[], next: readonly MaterializedRow[]): QueryDelta {
  // Delta from row-object identity, not deep equality.
  const previousByUid = new Map(previous.map((row) => [row.rowUid, row]));
  const nextUids = new Set(next.map((row) => row.rowUid));
  const added: RowUid[] = [];
  const changed: MaterializedRow[] = [];
  for (const row of next) {
    const before = previousByUid.get(row.rowUid);
    if (before === undefined) added.push(row.rowUid);
    else if (before !== row) changed.push(row);
  }
  return {
    added,
    removed: previous.filter((row) => !nextUids.has(row.rowUid)).map((row) => row.rowUid),
    changed,
  };
}

function queryKeyToString(key: QueryKey): string {
  return JSON.stringify({
    tableName: key.tableName,
    fields: [...key.fields].sort(),
    orderBy: key.orderBy ?? null,
  });
}
