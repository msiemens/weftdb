/**
 * React binding. Codegen emits framework-free `ExternalStore` values
 * (`{ subscribe, getSnapshot }`), so this file only holds the database and
 * binds those stores.
 *
 * Store identity is memoized in the query layer by
 * `(context, ReactiveSqlQuery.cacheKey)` / `(store, decode)`, so
 * `watchNotes(db.query, q => q.where(…))` returns the same store across
 * renders even though it compiles a fresh statement each call. Keying on
 * cache key (the same key `SubscriptionEngine` dedupes on) makes structurally
 * identical statements one subscription. No `useRef`/`useCallback` dance
 * here; every consumer of the store benefits.
 *
 * Absent:
 * - Per-query Suspense. Reads are synchronous once the database is open;
 *   suspend at the provider once. Per-query suspend would retrigger on
 *   every compiled statement.
 * - A `QueryKey` subscription path. Everything goes through the compiled
 *   statement so SharedWorker and page-owned hooks mean the same thing.
 * - A conflicts hook. Finding markers in already-fetched rows is a pure
 *   derivation (`conflictsIn`), usable outside React.
 */

import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";

import { hasConflictMarkers, type SchemaShape, type SyncStatus, type WeftDatabase } from "../../client/index.ts";
import { observedStore, type ExternalStore, type MaterializedRow } from "../../client/query/index.ts";

/**
 * Subscribes to any Weft store and returns its current value.
 *
 * ```tsx
 * const notes = useWeft(watchNotes(db.query));
 * const pinned = useWeft(watchNotes(db.query, (q) => q.where("pinned", "=", true)));
 * ```
 *
 * The `useSyncExternalStore` server snapshot is the same reader: a Weft store
 * has no separate server representation, so SSR reads whatever the store
 * holds (empty if the database is unopened).
 */
export function useWeft<Value>(store: ExternalStore<Value>): Value {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/**
 * Context stores `SchemaShape`; `useWeftDatabase<Schema>()` restores the
 * application's type. Safe because one provider holds one database whose
 * schema the caller already knows.
 */
const DatabaseContext = createContext<WeftDatabase<SchemaShape> | null>(null);

export interface WeftProviderProps {
  /**
   * An already-open database. Opening is async and application-shaped
   * (scope, credential, storage), so this takes the already-open database.
   * Suspend or splash around the await with whatever the app already uses.
   */
  readonly database: WeftDatabase<SchemaShape>;
  readonly children: ReactNode;
}

export function WeftProvider({ database, children }: WeftProviderProps): ReactNode {
  return <DatabaseContext.Provider value={database}>{children}</DatabaseContext.Provider>;
}

/**
 * The database this subtree is bound to.
 *
 * Generated mutators take the database as their first argument, so there is
 * no `useMutation`:
 *
 * ```tsx
 * const db = useWeftDatabase();
 * const onAdd = () => void createNotes(db, { title: "New note", pinned: false });
 * ```
 *
 * A hook would add a render-state machine to an already fire-and-forget
 * write and hide that a local write is accepted immediately (§7.13).
 */
export function useWeftDatabase<Schema extends SchemaShape>(): WeftDatabase<Schema> {
  const database = useContext(DatabaseContext);
  if (database === null) {
    throw new Error("useWeftDatabase: no <WeftProvider> above this component");
  }
  return database;
}

/** The `QueryContext` generated read hooks take as their first argument. */
export function useWeftQueryContext(): WeftDatabase<SchemaShape>["query"] {
  return useWeftDatabase<SchemaShape>().query;
}

/**
 * Current `SyncStatus`, re-rendering when it changes.
 *
 * `status()` returns a fresh object each call, so the store compares
 * field-by-field and reuses the previous object when nothing moved.
 * `outstandingPhases` is compared by content for the same reason.
 */
export function useWeftStatus(): SyncStatus {
  const database = useWeftDatabase<SchemaShape>();
  const store = useMemo(
    () =>
      observedStore<SyncStatus>(
        (listener) => {
          const subscription = database.observeStatus(() => listener());
          return () => subscription.unsubscribe();
        },
        () => database.status(),
        sameStatus,
      ),
    [database],
  );
  return useWeft(store);
}

function sameStatus(previous: SyncStatus, next: SyncStatus): boolean {
  const phasesDiffer =
    previous.outstandingPhases.length !== next.outstandingPhases.length ||
    previous.outstandingPhases.some((phase, i) => phase !== next.outstandingPhases[i]);
  return (
    phasesDiffer ||
    previous.started !== next.started ||
    previous.online !== next.online ||
    previous.sessionEstablished !== next.sessionEstablished ||
    previous.pendingIntentCount !== next.pendingIntentCount ||
    previous.awaitingVisibilityCount !== next.awaitingVisibilityCount ||
    previous.resyncRequired !== next.resyncRequired ||
    previous.blockedClock !== next.blockedClock ||
    previous.writerPaused !== next.writerPaused ||
    previous.quarantinedCount !== next.quarantinedCount ||
    previous.cursor !== next.cursor ||
    previous.epoch !== next.epoch ||
    previous.schemaRefusal !== next.schemaRefusal ||
    previous.schemaGeneration !== next.schemaGeneration ||
    previous.writerId !== next.writerId
  );
}

export interface ConflictRecord {
  readonly row: MaterializedRow;
  readonly field: string;
  readonly value: string;
}

/**
 * Every diff3 field in `rows` that still has merge markers (§4.10).
 *
 * A plain function. It derives from rows the caller already has, so a
 * hook would subscribe to nothing extra. Memoize at the call site if
 * the list is large (`useMemo(() => conflictsIn(notes), [notes])`); a
 * store snapshot is referentially stable across unchanged reads.
 */
export function conflictsIn(rows: readonly MaterializedRow[]): readonly ConflictRecord[] {
  return rows.flatMap((row) =>
    [...row.fields.entries()].flatMap(([field, value]) =>
      typeof value === "string" && hasConflictMarkers(value) ? [{ row, field: String(field), value }] : [],
    ),
  );
}
