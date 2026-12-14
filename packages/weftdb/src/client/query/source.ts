/**
 * Query execution context: rows, subscription engine, and statement
 * execution. Single-scope: generated queries filter only on liveness.
 */
import type { RowUid, TableName } from "../../core/protocol/index.ts";
import type { LocalRow, MaterializedRow, ReactiveSqlQuery, RowSelect, SubscriptionEngine } from "./subscriptions.ts";

/**
 * Asynchronous row reads. Distinct from `QueryContext` (what a hook renders
 * from): a schema-blind SharedWorker host multiplexes one database to many
 * tabs and cannot decode domain columns itself.
 */
export interface RowSource {
  select(query: ReactiveSqlQuery): Promise<readonly RowUid[]>;
  /** Absent rows are gone or no longer live. */
  fetch(table: TableName, rowUids: readonly RowUid[]): Promise<ReadonlyMap<RowUid, LocalRow>>;
}

/**
 * Decoded rows without statement execution. `getSqlSnapshot` intersects a
 * watched statement's uid list with this map. Which rows are present differs
 * by arrangement (primed locally, pushed per watch through a worker); only
 * the watched uid list means the same thing on both.
 */
interface QueryRows {
  readonly engine: SubscriptionEngine;
  /** Loaded rows, keyed `${tableName}\0${rowUid}`. */
  readonly rows: ReadonlyMap<string, LocalRow>;
}

/** Full query context used by generated hooks. */
export interface QueryContext extends QueryRows {
  /**
   * Matched row uids, or `undefined` while results are still pending
   * (e.g. waiting on a worker push).
   */
  readonly select: RowSelect;
  /**
   * Registers a watch. Resolves when the initial result arrives; later
   * updates arrive through the subscription engine.
   */
  watch(query: ReactiveSqlQuery): Promise<void>;
  unwatch(query: ReactiveSqlQuery): void;

  /**
   * Runs `query` now and returns freshly decoded rows. Does not register a
   * watch and does not observe an open `transact()` on this database: a
   * client transaction owns the write connection, so a read that must see
   * its own uncommitted ops has to go through `ClientTransaction.once`.
   */
  once(query: ReactiveSqlQuery): Promise<readonly MaterializedRow[]>;
}

/**
 * `useSyncExternalStore(subscribe, getSnapshot)` as a value, without a React
 * dependency. `getSnapshot` must be referentially stable between two calls
 * that observed no change.
 */
export interface ExternalStore<Snapshot> {
  /** Registers `onStoreChange`; returns the unregister function. */
  readonly subscribe: (onStoreChange: () => void) => () => void;
  readonly getSnapshot: () => Snapshot;
}

/**
 * Store over one `ReactiveSqlQuery`. Generated per-table hooks and
 * hand-written statements (joins, aggregates, custom `WHERE`) share this
 * path; a store that reads `rows` without watching is empty against a
 * demand-driven worker cache.
 *
 * One store per `(context, cacheKey)` so equivalent statements share a
 * subscription. `useSyncExternalStore` re-subscribes when `subscribe`
 * identity changes, and a generated hook compiles a fresh query per call.
 * `watch`/`unwatch` are 1:1 with subscribe/unsubscribe and are ref-counted
 * by cache key.
 */
const storesByContext = new WeakMap<QueryContext, Map<string, ExternalStore<readonly MaterializedRow[] | undefined>>>();

export function useWeftQuerySnapshot(
  context: QueryContext,
  query: ReactiveSqlQuery,
): ExternalStore<readonly MaterializedRow[] | undefined> {
  let byKey = storesByContext.get(context);
  if (byKey === undefined) {
    byKey = new Map();
    storesByContext.set(context, byKey);
  }
  const existing = byKey.get(query.cacheKey);
  if (existing !== undefined) return existing;

  const read = (): readonly MaterializedRow[] | undefined =>
    context.select(query) === undefined
      ? undefined
      : context.engine.getSqlSnapshot(query, context.select, context.rows).rows;

  const store: ExternalStore<readonly MaterializedRow[] | undefined> = {
    subscribe: (onStoreChange) => {
      let live = true;
      let lastRows: readonly MaterializedRow[] | undefined;
      // Both `watch` resolving and an engine recompute can fire against an
      // unchanged result; notify only when `getSnapshot` would actually differ.
      const notifyIfChanged = () => {
        const rows = read();
        if (rows === lastRows) return;
        lastRows = rows;
        onStoreChange();
      };
      // `watch` is async; `subscribe` must return synchronously, so the first
      // result arrives as an ordinary store-change notification.
      void context.watch(query).then(() => {
        if (live) notifyIfChanged();
      });
      const unsubscribe = context.engine.subscribeSql(query, notifyIfChanged);
      return () => {
        live = false;
        unsubscribe();
        context.unwatch(query);
      };
    },
    getSnapshot: read,
  };
  byKey.set(query.cacheKey, store);
  return store;
}

/**
 * Derived store that caches the decoded array by the last raw snapshot
 * identity. The inner `getSnapshot` is already stable; rebuilding the decoded
 * array on every call would break `useSyncExternalStore`. Memoized on
 * `(store, decode)` so a generated module-level decoder yields one wrapper.
 */
const derivedStores = new WeakMap<object, WeakMap<object, unknown>>();

export function mapExternalStore<From, To>(
  store: ExternalStore<readonly From[] | undefined>,
  decode: (row: From) => To,
): ExternalStore<readonly To[] | undefined> {
  let byDecode = derivedStores.get(store);
  if (byDecode === undefined) {
    byDecode = new WeakMap();
    derivedStores.set(store, byDecode);
  }
  const existing = byDecode.get(decode);
  if (existing !== undefined) return existing as ExternalStore<readonly To[] | undefined>;

  let lastInput: readonly From[] | undefined | null = null;
  let lastOutput: readonly To[] | undefined;
  const derived: ExternalStore<readonly To[] | undefined> = {
    subscribe: store.subscribe,
    getSnapshot: () => {
      const input = store.getSnapshot();
      if (input !== lastInput) {
        lastInput = input;
        lastOutput = input?.map(decode);
      }
      return lastOutput;
    },
  };
  byDecode.set(decode, derived);
  return derived;
}

/**
 * Store over a subscribe-and-read pair (`observeStatus`, quarantine). Caches
 * the last value and replaces it only when `changed` says so, because
 * projections like `status()` allocate a new object every read.
 */
export function observedStore<T>(
  observe: (listener: () => void) => () => void,
  read: () => T,
  changed: (previous: T, next: T) => boolean = (previous, next) => previous !== next,
): ExternalStore<T> {
  let cached: { value: T } | null = null;
  return {
    subscribe: observe,
    getSnapshot: () => {
      const next = read();
      if (cached === null || changed(cached.value, next)) cached = { value: next };
      return cached.value;
    },
  };
}
