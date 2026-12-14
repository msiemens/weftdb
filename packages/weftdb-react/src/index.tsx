/**
 * React binding. Codegen emits framework-free `ExternalStore` values
 * (`{ subscribe, getSnapshot }`), so this file only holds the database and
 * binds those stores.
 *
 * Store identity is memoized in the query layer by
 * `(context, ReactiveSqlQuery.cacheKey)` and the include tree's statement
 * cache keys, so `watchNotes(db.query, { query: (q) => q.where(…) })` returns
 * the same store across renders even though it compiles a fresh statement
 * each call. Keying on cache key (the same key `SubscriptionEngine` dedupes
 * on) makes structurally identical statements one subscription. No `useRef`/`useCallback` dance
 * here; every consumer of the store benefits.
 *
 * Absent:
 * - Per-query Suspense. Reads are synchronous once the database is open;
 *   suspend at the provider once. Per-query suspend would retrigger on
 *   every compiled statement.
 * - A `QueryKey` subscription path. Everything goes through the compiled
 *   statement so SharedWorker and page-owned hooks mean the same thing.
 */

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { sameSyncStatus, TextFieldBuffer, type SchemaShape, type SyncStatus, type WeftDatabase } from "weftdb/client";
import { observedStore, type ExternalStore } from "weftdb/client/query";

/**
 * Subscribes to any Weft store and returns its current value.
 *
 * ```tsx
 * const notes = useWeft(watchNotes(db.query));
 * const pinned = useWeft(watchNotes(db.query, { query: (q) => q.where("pinned", "=", true) }));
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
        (previous, next) => !sameSyncStatus(previous, next),
      ),
    [database],
  );
  return useWeft(store);
}

export interface TextFieldOptions {
  readonly saveAfterMs?: number;
}

export interface TextFieldProps {
  readonly value: string;
  readonly onChange: (event: { readonly target: { readonly value: string } }) => void;
  readonly onFocus: () => void;
  readonly onBlur: () => void;
}

const DEFAULT_SAVE_AFTER_MS = 600;

export function useTextField(
  value: string,
  save: (value: string) => void,
  options: TextFieldOptions = {},
): TextFieldProps {
  const saveAfterMs = options.saveAfterMs ?? DEFAULT_SAVE_AFTER_MS;
  const [draft, setDraft] = useState(value);
  const latest = useRef({ draft: value, shown: value, save });
  const buffer = useRef(new TextFieldBuffer());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  latest.current.save = save;

  const show = (next: string): void => {
    latest.current.draft = next;
    latest.current.shown = next;
    setDraft(next);
  };

  const flush = (): void => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
    const { draft: typed, shown } = latest.current;
    if (typed === shown) return;
    latest.current.shown = typed;
    latest.current.save(typed);
  };

  useEffect(() => {
    const released = buffer.current.receive(value);
    if (released !== undefined) show(released);
  }, [value]);

  useEffect(() => {
    const onHide = (): void => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      flush();
    };
  }, []);

  return {
    value: draft,
    onChange: (event) => {
      const next = event.target.value;
      latest.current.draft = next;
      setDraft(next);
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = setTimeout(flush, saveAfterMs);
    },
    onFocus: () => buffer.current.focus(),
    onBlur: () => {
      const typed = latest.current.draft !== latest.current.shown;
      flush();
      const held = buffer.current.blur();
      if (!typed && held !== undefined) show(held);
    },
  };
}
