/**
 * SQLite connector: persistence, relay transport, reactive query execution,
 * and a row cache updated from committed `ChangeSet`s.
 *
 * The cache belongs here rather than in the query layer: that layer's
 * `ReadonlyMap<string, LocalRow>` is maintained from `observeChanges`.
 */

import type { RowUid, TableName, LivenessState } from "../../core/protocol/index.ts";
import type { AsyncSqlExecutor, SqlRow, SqlValue } from "../../shared/sql/executor.ts";
import { KEY_SEP } from "../../core/shared/index.ts";
import type { RelayTransport } from "../transport/relay.ts";
import type { ConnectionSupervisor, MessageTransport } from "../../shared/transport.ts";
import { SqliteClientStore, installFrameworkSchema, reconcileClientSchema } from "../persistence/sqlite.ts";
import {
  applyDomainPreview,
  createMaterializationHook,
  decodeFieldsWithPresence,
  fetchDomainPreviewRow,
  revertDomainPreview,
  selectPreviewRowUids,
  type DomainPreviewUndo,
} from "../persistence/materialize.ts";
import type { SchemaDefinition } from "../../codegen/dsl.ts";
import { initialDurableState } from "../bootstrap.ts";
import { buildSchemaDescriptor } from "../../codegen/runtime.ts";
import type { ScopeId } from "../../core/protocol/index.ts";
import { SubscriptionEngine, executorRowSelect, type LocalRow, type ReactiveSqlQuery } from "../query/index.ts";
import { queryCacheKey } from "../query/index.ts";
import type { QueryContext, RowSource } from "../query/index.ts";
import { requiredColumns, requiredColumnsSql, type SchemaDescriptor } from "../schema.ts";
import { quoteIdent } from "../../codegen/shared.ts";
import type { ChangeSet } from "../api.ts";
import { ClientRuntime, platformTimers, type TimerScheduler } from "../runtime.ts";
import { createClientProtocol, type ClientSyncConfig } from "../../core/client/index.ts";
import { diffChanges } from "../change-set.ts";
import { localHost } from "../status.ts";
import type { Connector } from "../host.ts";
import { createLocalDebug, prepareDebugTransport, summarizeUndeclaredDrift } from "../debug.ts";
import { reportWeftDebug } from "../log.ts";
import { acquireRuntimeLock } from "../storage/runtime-lock.ts";
import { createSerialQueue, type SerialQueue } from "../shared/serial-queue.ts";
import type { ClientDurableState } from "../../core/client/index.ts";

const REV_COLUMN = "_weft_rev";
const ROW_UID_COLUMN = "_weft_row_uid";
const LIVENESS_COLUMN = "_weft_liveness_state";

export interface SqliteConnectorOptions {
  /**
   * SQLite executor. Supplied rather than imported so Node builtins stay out of
   * browser bundles and wa-sqlite stays out of server bundles.
   */
  readonly executor: AsyncSqlExecutor;
  /**
   * Schema definition used to install DDL before the first store `load()`.
   */
  readonly definition: SchemaDefinition;
  /** `websocket({ url })`, `http({ url })`, or a custom `RelayTransport`. */
  readonly relay: RelayTransport;
  /**
   * §5.6's request timeout, idle re-poll interval, and §6.1 skew allowance.
   * Unset leaves `DEFAULT_CLIENT_SYNC_CONFIG`. A deployment whose relay is
   * near enough to poll often says so here; `maxClockSkewMs` must match the
   * relay's.
   */
  readonly sync?: Partial<ClientSyncConfig>;
  readonly timers?: TimerScheduler;
  readonly nowMs?: () => number;
}

/**
 * Creates an in-process SQLite database.
 * Multi-tab OPFS usage requires the SharedWorker connector, because a second
 * runtime for one `(namespace, scopeId)` throws `SecondRuntimeError` instead
 * of becoming a second writer against one `_weft_client_doc`.
 */
export function sqlite(options: SqliteConnectorOptions): Connector {
  return async (identity, schema, openOptions) => {
    const lock = await acquireRuntimeLock(identity);
    try {
      // Per §7.3, framework tables must exist before `store.bootstrap()`.
      await installFrameworkSchema(options.executor);

      // Rebuild from the definition: the hook needs `storage`/`nullable` per
      // field, which the narrower `SchemaDescriptor` from `Connector` omits.
      const generated = buildSchemaDescriptor(options.definition, {
        scopeId: identity.scopeId as ScopeId,
      });
      const store = new SqliteClientStore(options.executor);
      // Idempotent seed: an existing database keeps the identity it already minted.
      await store.bootstrap(initialDurableState({ scopeId: identity.scopeId as ScopeId }));

      const nowMs = options.nowMs ?? (() => Date.now());
      const dialed = options.relay({
        credential: () => openOptions.credential?.() ?? null,
      });
      const prepared = prepareDebugTransport(dialed, openOptions, nowMs, schema);
      const transport = prepared.transport;
      // A dialable transport provides reconnect evidence. Do not dial during open;
      // §1.4 permits remaining offline indefinitely.
      const supervisor = asSupervisor(transport);

      const runtime = new ClientRuntime({
        // §§7.1, 7.2: the descriptor supplies authoring codecs, digest, and ID minting.
        core: createClientProtocol({
          authoring: schema,
          ...(options.sync === undefined ? {} : { sync: options.sync }),
        }),
        store,
        transport,
        beforeStart: async (durable) => {
          await reconcileClientSchema(options.executor, options.definition, generated, durable);
          if (openOptions.debug === true) await reportDevModeSchemaDrift(options.executor, generated, durable);
        },
        // §7.13: without this, protocol state commits and domain columns stay empty.
        domain: {
          transaction: store.domainTransaction(),
          materialize: createMaterializationHook(generated),
          // Connection isolation, not overlay: later `tx.get` on this write
          // connection sees earlier ops. Other connections do not (§7.11).
          clientTxn: {
            apply: (tx, write) => applyDomainPreview(tx, generated, write),
            revert: (tx, undos) => revertDomainPreview(tx, undos as readonly DomainPreviewUndo[]),
            fetch: (tx, table, rowUid) => fetchDomainPreviewRow(tx, generated, table, rowUid),
            selectIds: (tx, query) => selectPreviewRowUids(tx, query),
          },
        },
        encodeRowUid: schema.encodeRowUid,
        ...(supervisor === null ? {} : { connection: supervisor }),
        ...(openOptions.online === undefined ? {} : { online: openOptions.online }),
        timers: options.timers ?? platformTimers(),
        nowMs,
        ...(openOptions.onError === undefined ? {} : { onError: openOptions.onError }),
      });

      // A caller that never reads `query` (e.g. the SharedWorker host, which
      // only takes `host`/`rows`) must not pay for a table scan or an
      // ongoing diff-and-apply subscription. `ensureCache` defers both until
      // the first real access through `query`.
      let cache: RowCache | null = null;
      let cacheContext: QueryContext | null = null;
      let cacheReady: Promise<void> | null = null;
      let feed: { unsubscribe: () => void } | null = null;

      const ensureCache = (): QueryContext => {
        if (cache !== null && cacheContext !== null) return cacheContext;
        const created = new RowCache(options.executor, schema);
        const context = created.context();
        cache = created;
        cacheContext = context;
        cacheReady = created.prime().then(() => {
          // §5.9 delivery is after the durable commit, so this cannot see unpersisted state.
          feed = runtime.observe((notice) => {
            void created.apply(diffChanges(notice, schema));
          });
        });
        return context;
      };

      const query: QueryContext = {
        get engine() {
          return ensureCache().engine;
        },
        get rows() {
          return ensureCache().rows;
        },
        select: (q) => ensureCache().select(q),
        watch: (q) => ensureCache().watch(q),
        unwatch: (q) => cacheContext?.unwatch(q),
        once: (q) => ensureCache().once(q),
      };

      return {
        host: localHost(
          runtime,
          schema,
          prepared.log === null ? undefined : { debug: createLocalDebug(runtime, schema, prepared.log, nowMs) },
        ),
        query,
        // Same executor and schema as the local cache so worker and in-process
        // queries decode rows identically.
        rows: sqliteRowSource(options.executor, schema),
        dispose: async () => {
          if (cacheReady !== null) await cacheReady;
          feed?.unsubscribe();
          await runtime.stop();
          if (cache !== null) await cache.dispose();
          asClosable(dialed)?.close();
          lock.release();
        },
      };
    } catch (error) {
      lock.release();
      throw error;
    }
  };
}

/**
 * Some `MessageTransport`s also supervise their connection. HTTP has nothing
 * to dial; a socket does.
 */
function asSupervisor(transport: MessageTransport): ConnectionSupervisor | null {
  const candidate = transport as Partial<ConnectionSupervisor>;
  return typeof candidate.connect === "function" ? (candidate as ConnectionSupervisor) : null;
}

/** A transport holding an open connection. HTTP holds none, so it has no `close`. */
function asClosable(transport: MessageTransport): { close(): void } | null {
  const candidate = transport as Partial<{ close: () => void }>;
  return typeof candidate.close === "function" ? (candidate as { close(): void }) : null;
}

/**
 * Decodes domain columns into `LocalRow`s. Shared with the schema-blind
 * SharedWorker host, which cannot decode itself.
 */
async function readRows(
  executor: AsyncSqlExecutor,
  schema: SchemaDescriptor,
  table: TableName,
  rowUids: readonly RowUid[] | null,
): Promise<readonly LocalRow[]> {
  const descriptor = schema.tables.find((t) => t.table === table);
  if (descriptor === undefined) return [];
  if (rowUids !== null && rowUids.length === 0) return [];

  const projection = [
    ROW_UID_COLUMN,
    REV_COLUMN,
    LIVENESS_COLUMN,
    ...descriptor.fields.flatMap((f) => [f.column, `_weft_present_${f.column}`]),
  ]
    .map(quoteIdent)
    .join(", ");
  const conditions = [
    ...(rowUids === null ? [] : [`${quoteIdent(ROW_UID_COLUMN)} IN (${rowUids.map(() => "?").join(", ")})`]),
    ...requiredColumnsSql(requiredColumns(descriptor)),
  ];
  const where = conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`;
  const parameters = rowUids === null ? [] : rowUids.map((uid) => String(uid));

  const raw = await executor.all(
    rowStatement(`SELECT ${projection} FROM ${quoteIdent(String(table))}${where}`, parameters),
  );
  return raw.map((columnsOfRow) => decodeRow(descriptor, table, columnsOfRow));
}

function decodeRow(
  descriptor: SchemaDescriptor["tables"][number],
  table: TableName,
  raw: Readonly<Record<string, unknown>>,
): LocalRow {
  const fields = decodeFieldsWithPresence(
    raw,
    descriptor.fields,
    (field, raw) => raw[field.column],
    (field) => field.fallback,
  );
  const liveness = raw[LIVENESS_COLUMN];
  return {
    tableName: table,
    rowUid: String(raw[ROW_UID_COLUMN]) as RowUid,
    rev: Number(raw[REV_COLUMN] ?? 0),
    liveness: (typeof liveness === "string" ? liveness : "live") as LivenessState,
    fields,
  };
}

/**
 * Per §7.3, reports identity drift and per-table row count per required column.
 * Runs after `reconcileClientSchema` to help diagnose schema mismatches.
 */
export async function reportDevModeSchemaDrift(
  executor: AsyncSqlExecutor,
  schema: SchemaDescriptor,
  durable: ClientDurableState,
): Promise<void> {
  for (const line of summarizeUndeclaredDrift(schema, durable)) reportWeftDebug("schema", line);
  for (const table of schema.tables) {
    const required = requiredColumns(table);
    if (required.length === 0) continue;
    const total = await countRows(executor, table.table, []);
    const visible = await countRows(executor, table.table, requiredColumnsSql(required));
    const hidden = total - visible;
    if (hidden <= 0) continue;
    const responsible: string[] = [];
    for (const column of required) {
      const columnVisible = await countRows(executor, table.table, requiredColumnsSql([column]));
      if (total - columnVisible > 0) responsible.push(column.column);
    }
    reportWeftDebug(
      "schema",
      `${String(table.table)}: ${String(hidden)} row(s) hidden by the row-hiding predicate (§7.11); ` +
        `field(s) responsible: ${responsible.join(", ")}`,
    );
  }
}

async function countRows(executor: AsyncSqlExecutor, table: TableName, clauses: readonly string[]): Promise<number> {
  const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
  const count = await executor.get({
    sql: `SELECT COUNT(*) AS n FROM ${quoteIdent(String(table))}${where}`,
    parameters: [],
    decode: (row: SqlRow): number => Number(row["n"]),
  });
  return count ?? 0;
}

/**
 * Schema-aware row decoding for the schema-independent SharedWorker host.
 * Reuses the local reader so worker and in-process queries decode rows identically.
 */
export function sqliteRowSource(executor: AsyncSqlExecutor, schema: SchemaDescriptor): RowSource {
  const select = executorRowSelect(executor);
  return {
    select,
    async fetch(table, rowUids) {
      const rows = await readRows(executor, schema, table, rowUids);
      return new Map(rows.map((row) => [row.rowUid, row]));
    },
  };
}

/** Returns the raw column map; `all` would decode per row. */
function rowStatement(sql: string, parameters: readonly SqlValue[]) {
  return { sql, parameters, decode: (row: SqlRow) => row };
}

/** One registered `watch` and how many callers hold it. */
interface WatchedQuery {
  readonly query: ReactiveSqlQuery;
  refs: number;
}

/**
 * Keeps cached rows and watched-query results synchronized from `ChangeSet`s.
 * Updating rows without refreshing affected query results can leave newly
 * inserted rows permanently absent from live queries.
 *
 * Shadow-only changes do not affect visible query state (§8.21);
 * `resetAll` reloads all rows and watched results (§5.14).
 */
export class RowCache {
  private readonly rows = new Map<string, LocalRow>();
  private readonly engine = new SubscriptionEngine();
  private readonly run: (query: ReactiveSqlQuery) => Promise<readonly RowUid[]>;
  /**
   * `RowSelect` is synchronous and returns `undefined` until a result exists,
   * so execution cannot happen inside it. `watch`/`apply` fill this; `select`
   * only reads it.
   */
  private readonly results = new Map<string, readonly RowUid[]>();
  /**
   * Ref-counted by `queryCacheKey`: equivalent subscribers share results until
   * the final subscriber unregisters.
   */
  private readonly watched = new Map<string, WatchedQuery>();
  /**
   * `apply` is fire-and-forget from an observer, so overlapping changes are
   * tail-chained to keep a slower earlier run from overwriting later `results`.
   */
  private readonly applyQueue: SerialQueue = createSerialQueue();

  constructor(
    private readonly executor: AsyncSqlExecutor,
    private readonly schema: SchemaDescriptor,
  ) {
    this.run = executorRowSelect(executor);
  }

  context(): QueryContext {
    return {
      engine: this.engine,
      rows: this.rows,
      select: (query) => this.results.get(queryCacheKey(query.compiled)),
      watch: async (query) => {
        const key = queryCacheKey(query.compiled);
        const entry = this.watched.get(key);
        if (entry === undefined) this.watched.set(key, { query, refs: 1 });
        else entry.refs += 1;
        await this.load(query.tableName);
        const ids = await this.run(query);
        // Discard results if the query was unwatched during execution.
        if (!this.watched.has(key)) return;
        this.results.set(key, ids);
        this.engine.notify();
      },
      unwatch: (query) => {
        const key = queryCacheKey(query.compiled);
        const entry = this.watched.get(key);
        if (entry === undefined) return;
        entry.refs -= 1;
        if (entry.refs > 0) return;
        this.watched.delete(key);
        this.results.delete(key);
      },
      once: async (query) => {
        const ids = await this.run(query);
        if (ids.length === 0) return [];
        const found = await readRows(this.executor, this.schema, query.tableName, ids);
        return found.map((row) => Object.freeze({ rowUid: row.rowUid, fields: new Map(row.fields) }));
      },
    };
  }

  /**
   * Loads every table so the public row map is complete at open, not only
   * where a watch later fills it in.
   */
  async prime(): Promise<void> {
    for (const table of this.schema.tables) await this.load(table.table);
    this.engine.notify();
  }

  /** Fed by the database change observer. */
  apply(change: ChangeSet): Promise<void> {
    return this.applyQueue.run(() => this.applyChange(change));
  }

  private async applyChange(change: ChangeSet): Promise<void> {
    await this.applyRows(change);
    await this.applyResults(change);
    // Both maps mutate in place; without this, live queries never re-read.
    this.engine.notify();
  }

  /**
   * Re-runs watched statements whose visible inputs changed. Shadow-only
   * fields cannot alter ordinary query results (§8.21).
   */
  private async applyResults(change: ChangeSet): Promise<void> {
    const invalidated = change.resetAll ? null : invalidatedTables(change);
    if (invalidated !== null && invalidated.size === 0) return;
    for (const [key, entry] of this.watched) {
      if (invalidated !== null && !readsAnyOf(entry.query, invalidated)) continue;
      const ids = await this.run(entry.query);
      // Do not restore results after the final subscriber unwatches.
      if (this.watched.has(key)) this.results.set(key, ids);
    }
  }

  private async applyRows(change: ChangeSet): Promise<void> {
    if (change.resetAll) {
      this.rows.clear();
      for (const table of this.schema.tables) await this.load(table.table);
      return;
    }
    for (const row of change.rows) {
      const key = `${String(row.address.table)}${KEY_SEP}${String(row.address.rowUid)}`;
      if (row.purged) {
        this.rows.delete(key);
        continue;
      }
      if (row.visibleFields.length === 0 && !row.livenessChanged) continue;
      const loaded = await this.loadRow(row.address.table, row.address.rowUid);
      if (loaded === null) this.rows.delete(key);
      else this.rows.set(key, loaded);
    }
  }

  /** Clears the cache once changes already in flight have run their last statement. */
  async dispose(): Promise<void> {
    await this.applyQueue.idle;
    this.rows.clear();
    this.watched.clear();
    this.results.clear();
  }

  private async load(table: TableName): Promise<void> {
    for (const row of await readRows(this.executor, this.schema, table, null)) {
      this.rows.set(`${String(table)}${KEY_SEP}${String(row.rowUid)}`, row);
    }
  }

  private async loadRow(table: TableName, rowUid: RowUid): Promise<LocalRow | null> {
    const found = await readRows(this.executor, this.schema, table, [rowUid]);
    return found[0] ?? null;
  }
}

/**
 * Tables whose visible state changed. Not `ChangeSet.tables`, which includes
 * §8.21 shadow-only touches that cannot move a query's answer.
 */
function invalidatedTables(change: ChangeSet): ReadonlySet<TableName> {
  const tables = new Set<TableName>();
  for (const row of change.rows) {
    if (!row.purged && !row.livenessChanged && row.visibleFields.length === 0) continue;
    tables.add(row.address.table);
  }
  return tables;
}

/**
 * Checks both the materialization table and joined-table references.
 * Missing a dependency can leave a live query stale; false positives only
 * cause an extra execution.
 */
function readsAnyOf(query: ReactiveSqlQuery, tables: ReadonlySet<TableName>): boolean {
  for (const table of tables) {
    if (query.tableName === table) return true;
    if (new RegExp(`\\b${escapeRegExp(String(table))}\\b`, "u").test(query.compiled.sql)) return true;
  }
  return false;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
