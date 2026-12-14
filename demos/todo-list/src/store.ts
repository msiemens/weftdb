/**
 * What is left of an application's data layer once the library and codegen
 * have taken their parts of it.
 *
 * Row types, decoders, watches and mutators come from `src/generated`, which
 * `weft generate` writes from the schema. The database, the worker holding it
 * and the sync session come from `openDemoDatabase`. What belongs to this
 * application alone is here: the statements the page reads, the writes it
 * makes, and the list a first visit arrives at.
 *
 * Nothing here holds the database. A component reads it from `WeftProvider`
 * and passes it in, so no value in this module can be read before something
 * has subscribed to it.
 *
 * A row is addressed by its `RowUid` (§2.6), which the protocol allocates from
 * the creating writer's namespace. The application mints no ids, and
 * `todo_events.todo_id` stores that uid as its own value.
 */

import { openDemoDatabase, seedScopeOnce, type DemoDatabase, type DemoOpenOverrides } from "weftdb-demo-shared/open";
import { tabIdentity, type KeyValueStorage, type TabIdentity } from "weftdb-demo-shared/identity";
import { rankBetween, ranksForAppend, ranksForMove, type MoveDirection } from "weftdb-demo-shared/rank";
import { hasConflictMarkers, type RowUid, type WeftDatabase } from "weftdb/client";
import type { ExternalStore } from "weftdb/client/query";
import { DEMO } from "./scope.ts";
import relayWorkerUrl from "./relay-worker.ts?sharedworker&url";
import storageWorkerUrl from "./storage-worker.ts?sharedworker&url";
import { configureClient, type AppSchema } from "./generated/client.ts";
import { watchTodoEvents, watchTodos, type TodoEventsRow, type TodosRow } from "./generated/hooks.ts";
import { createTodoEvents, createTodos, deleteTodos, updateTodos } from "./generated/mutators.ts";

export type { TodoEventsRow, TodosRow };
export type TodoDatabase = WeftDatabase<AppSchema>;
export type TodoTransaction = Parameters<Parameters<TodoDatabase["transact"]>[0]>[0];

/** A row as the list needs it, the generated row type plus what only the client knows. */
export interface TodoView extends TodosRow {
  /** Local work no relay has acknowledged, read off `_weft_dirty` (§2.12). */
  readonly dirty: boolean;
  /** The notes hold diff3 markers (§4.10), so two tabs edited one line while apart. */
  readonly conflicted: boolean;
}

// ===========================================================================
// Opening
// ===========================================================================

export interface WindowStorages {
  readonly sessionStorage: KeyValueStorage;
  readonly localStorage: KeyValueStorage;
}

export interface TodoApp {
  readonly identity: TabIdentity;
  readonly database: DemoDatabase<AppSchema>;
  readonly db: TodoDatabase;
}

/**
 * Opens this tab's database.
 *
 * The scope comes from local storage, so every tab of this browser opens the
 * same list while another visitor opens their own. The namespace comes from
 * session storage, so each tab is a database of its own: its own client in the
 * storage worker, its own file and its own writer, which makes a second tab a
 * second device instead of a second view.
 */
export async function openTodoApp(window: WindowStorages, overrides?: DemoOpenOverrides): Promise<TodoApp> {
  const identity = await tabIdentity(window.sessionStorage, window.localStorage, { demo: DEMO });
  const database = await openDemoDatabase<AppSchema>({
    configure: configureClient,
    identity,
    storageWorker: storageWorkerUrl,
    relayWorker: relayWorkerUrl,
    ...(overrides === undefined ? {} : { overrides }),
  });
  return { identity, database, db: database.db };
}

// ===========================================================================
// Statements
// ===========================================================================

/**
 * The list, in rank order. §7.11 injects the liveness filter, so a deleted row
 * leaves without this statement mentioning it.
 */
export function todosStore(db: TodoDatabase): ExternalStore<readonly TodosRow[] | undefined> {
  return watchTodos(db.query, { query: (statement) => statement.orderBy("rank") });
}

/**
 * Rows this device holds unsettled intent for (§2.12). Its own statement
 * instead of a column on the row type, because `_weft_dirty` is protocol state
 * and the generated row is the application's schema.
 */
export function dirtyTodosStore(db: TodoDatabase): ExternalStore<readonly TodosRow[] | undefined> {
  return watchTodos(db.query, { query: (statement) => statement.where("_weft_dirty", "!=", 0) });
}

/** What the activity panel shows, and how much of it. Bound parameters of one statement. */
export const ACTIVITY_KINDS = ["added", "completed", "reopened"];
export const ACTIVITY_ROWS = 8;

/**
 * The last few things anyone did, newest first.
 *
 * The `where`, the ordering and the bound go down to SQLite in the storage
 * worker, so eight rows cross the port instead of every event the scope holds.
 */
export function activityStore(db: TodoDatabase): ExternalStore<readonly TodoEventsRow[] | undefined> {
  return watchTodoEvents(db.query, {
    query: (statement) => statement.where("kind", "in", ACTIVITY_KINDS).orderBy("created", "desc").limit(ACTIVITY_ROWS),
  });
}

/** Adds what only the client knows to a decoded row. */
export function todoView(row: TodosRow, dirty: ReadonlySet<string>): TodoView {
  return {
    ...row,
    dirty: dirty.has(String(row.rowUid)),
    conflicted: hasConflictMarkers(row.notes),
  };
}

// ===========================================================================
// Writes
// ===========================================================================

function recordEvent(tx: TodoTransaction, identity: TabIdentity, rowUid: RowUid, kind: string): Promise<RowUid> {
  return createTodoEvents(tx, {
    todo_id: String(rowUid),
    kind,
    actor: identity.label,
    created: Date.now(),
  });
}

export interface NewTodo {
  readonly title: string;
  readonly notes?: string;
  readonly done?: boolean;
}

/** Where a row sits, and what a rewrite of its key is addressed to. */
export interface RankedTodo {
  readonly rowUid: RowUid;
  readonly rank: string;
}

async function writeTodo(tx: TodoTransaction, identity: TabIdentity, todo: NewTodo, rank: string): Promise<void> {
  const rowUid = await createTodos(tx, {
    title: todo.title,
    notes: todo.notes ?? "",
    done: todo.done ?? false,
    rank,
    due_at: null,
    auto_delete_days: null,
  });
  await recordEvent(tx, identity, rowUid, "added");
}

/**
 * One todo, the history entry recording it, and whatever respacing the new key
 * needed, as one §7.13 transaction.
 *
 * `transact` makes them durable together or neither, which is what keeps a
 * log honest: an entry naming a row nobody created would outlive the
 * write it claims to describe. It is the same guarantee a respacing needs, so
 * no other device reads a list where some of the run has been rewritten and
 * some has not.
 *
 * The list is an argument because the new key is a position among rows, and the
 * caller is what holds them. A lookup here would read a subscription the caller
 * owns and could answer with an empty list.
 */
export async function addTodo(
  db: TodoDatabase,
  identity: TabIdentity,
  todo: NewTodo,
  rows: readonly RankedTodo[],
): Promise<void> {
  const placement = ranksForAppend(rows, identity.deviceId);
  await db.transact(async (tx) => {
    await writeTodo(tx, identity, todo, placement.rank);
    for (const change of placement.changes) {
      const row = rows[change.at];
      if (row !== undefined) await updateTodos(tx, row.rowUid, { rank: change.rank });
    }
  });
}

export async function setTodoDone(
  db: TodoDatabase,
  identity: TabIdentity,
  rowUid: RowUid,
  done: boolean,
): Promise<void> {
  await db.transact(async (tx) => {
    await tx.update("todos", rowUid, { done });
    await recordEvent(tx, identity, rowUid, done ? "completed" : "reopened");
  });
}

export async function renameTodo(db: TodoDatabase, rowUid: RowUid, title: string): Promise<void> {
  await updateTodos(db, rowUid, { title });
}

export async function setTodoNotes(db: TodoDatabase, rowUid: RowUid, notes: string): Promise<void> {
  await updateTodos(db, rowUid, { notes });
}

export async function removeTodo(db: TodoDatabase, rowUid: RowUid): Promise<void> {
  await deleteTodos(db, rowUid);
}

/**
 * One field write, because a fractional index needs no renumbering, until a
 * key has grown past `RANK_CORE_LIMIT` and the run around it is respaced with
 * the move. §7.13 makes that respacing one transaction, so no other device
 * ever reads a list where some of the run has been rewritten and some has not.
 */
export async function moveTodo(
  db: TodoDatabase,
  identity: TabIdentity,
  rows: readonly TodosRow[],
  index: number,
  direction: MoveDirection,
): Promise<void> {
  const changes = ranksForMove(rows, index, direction, identity.deviceId);
  if (changes.length === 0) return;
  await db.transact(async (tx) => {
    for (const change of changes) {
      const row = rows[change.at];
      if (row !== undefined) await updateTodos(tx, row.rowUid, { rank: change.rank });
    }
  });
}

// ===========================================================================
// The list a first visit arrives at
// ===========================================================================

/** Namespaces the seed mark alongside the keys `weftdb-demo-shared/identity` writes. */
const SEED_MARK = `weftdb-demo/${DEMO}/seeded`;

/**
 * Two rows carry several lines of notes, which is what diff3 needs to merge
 * two devices writing at once, and one is done, so the list shows both states
 * before anything is clicked.
 */
const SEED: readonly NewTodo[] = [
  {
    title: "Run the relay against the staging database",
    notes: "Listens on 8787.\nTokens come from WEFT_TOKENS.",
    done: true,
  },
  {
    title: "Write the migration notes",
    notes: "List the fields the schema adds.\nSay what happens to rows written before the change.",
    done: false,
  },
  {
    title: "Measure sync over a slow connection",
    notes: "Throttle one tab to 3G.\nRecord how long the unsent count takes to drain.",
    done: false,
  },
  {
    title: "Reorder the backlog",
    notes: "Blocked work goes last.",
    done: false,
  },
];

/**
 * Writes the starting rows once per visitor scope, through the same mutators
 * the composer uses, so they sync and merge like anything typed in.
 *
 * `count` says how many rows the scope already holds, which keeps a scope the
 * visitor emptied from being seeded again. The ranks are chained from the one
 * before instead of read back, because React re-renders no subscription
 * between two awaits inside this loop. Four rows are nowhere near the length a
 * key has to reach for a respacing, which is why the loop mints keys itself
 * where the composer asks `addTodo` for one.
 */
export function seedTodos(app: TodoApp, storage: KeyValueStorage, count: () => number): Promise<void> {
  return seedScopeOnce({
    storage,
    key: `${SEED_MARK}/${String(app.identity.scopeId)}`,
    database: app.database,
    count,
    write: async () => {
      let previous: string | null = null;
      for (const seed of SEED) {
        const rank = rankBetween(previous, null, app.identity.deviceId);
        await app.db.transact((tx) => writeTodo(tx, app.identity, seed, rank));
        previous = rank;
      }
    },
  });
}
