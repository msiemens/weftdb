/**
 * Relationship includes on the generated watch functions, against a real
 * page-owned SQLite connector. The generated hooks come from
 * `codegen/fixtures`, so what runs is what `generate()` emits.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { sqlite, type RelayTransport, type RowUid } from "../packages/weftdb/src/client/index.ts";
import type { QueryContext, ReactiveSqlQuery } from "../packages/weftdb/src/client/query/index.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import { asyncSqlExecutor } from "../packages/weftdb/src/shared/sql/executor.ts";
import { configureClient } from "../packages/weftdb/src/codegen/fixtures/generated/client.ts";
import { watchEvents, watchItems, watchTodos } from "../packages/weftdb/src/codegen/fixtures/generated/hooks.ts";
import {
  createEvents,
  createItems,
  createTodos,
  updateItems,
  updateTodos,
} from "../packages/weftdb/src/codegen/fixtures/generated/mutators.ts";
import { schema } from "../packages/weftdb/src/codegen/fixtures/schema.ts";
import type { ExternalStore } from "../packages/weftdb/src/client/query/index.ts";

const silentRelay: RelayTransport = () => ({
  send: () => Promise.resolve(),
  subscribe: () => () => undefined,
});

type Database = Awaited<ReturnType<typeof openDatabase>>;

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function openDatabase() {
  const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
  const client = configureClient({
    storage: sqlite({ executor, definition: schema, relay: silentRelay }),
    namespace: `include-watch-${crypto.randomUUID()}`,
  });
  const db = await client.open("scope-1");

  cleanups.push(() => db.close());
  return db;
}

function live<Row>(store: ExternalStore<readonly Row[] | undefined>): () => readonly Row[] {
  const stop = store.subscribe(() => undefined);
  cleanups.push(stop);
  return () => store.getSnapshot() ?? [];
}

async function addTodo(db: Database, id: string, done = false): Promise<RowUid> {
  const created = await createTodos(db, { id, title: id, notes: "", done, status: "open", tags: [] });
  if (created.rowUid === null) throw new Error("create returned no row uid");
  return created.rowUid;
}

async function addEvent(db: Database, todoUid: RowUid, kind: string): Promise<void> {
  await createEvents(db, { kind, todoUid });
}

async function addItem(db: Database, todoId: string, label: string, rank: string): Promise<RowUid> {
  const created = await createItems(db, { todoId, label, rank });
  if (created.rowUid === null) throw new Error("create returned no row uid");
  return created.rowUid;
}

function kinds(row: { readonly events: readonly { readonly kind: string }[] }): readonly string[] {
  return row.events.map((event) => event.kind);
}

describe("watch with include", () => {
  it("a todo that starts matching the parent filter gains its events, and one that stops matching loses them", async () => {
    const db = await openDatabase();
    const first = await addTodo(db, "first");
    const second = await addTodo(db, "second", true);
    await addEvent(db, first, "opened");
    await addEvent(db, second, "reopened");

    const rows = live(
      watchTodos(db.query, {
        query: (query) => query.where("done", "=", false).orderBy("id"),
        include: { events: true },
      }),
    );
    await vi.waitFor(() => expect(rows().map((row) => row.id)).toEqual(["first"]));
    expect(kinds(rows()[0])).toEqual(["opened"]);

    await updateTodos(db, second, { done: false });
    await vi.waitFor(() => expect(rows().map((row) => row.id)).toEqual(["first", "second"]));
    expect(rows().map(kinds)).toEqual([["opened"], ["reopened"]]);

    await updateTodos(db, first, { done: true });
    await vi.waitFor(() => expect(rows().map((row) => row.id)).toEqual(["second"]));
    expect(rows().map(kinds)).toEqual([["reopened"]]);
  });

  it("selects only the children of the parents a limit returned", async () => {
    const db = await openDatabase();
    const seen: ReactiveSqlQuery[] = [];
    const context: QueryContext = new Proxy(db.query, {
      get(target, property) {
        if (property === "watch") {
          return (query: ReactiveSqlQuery) => {
            seen.push(query);
            return target.watch(query);
          };
        }
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const uids = new Map<string, RowUid>();
    for (const id of ["a", "b", "c"]) {
      const uid = await addTodo(db, id);
      uids.set(id, uid);
      await addEvent(db, uid, `event-${id}`);
    }

    const rows = live(
      watchTodos(context, { query: (query) => query.orderBy("id").limit(2), include: { events: true } }),
    );
    await vi.waitFor(() => expect(rows().map((row) => row.id)).toEqual(["a", "b"]));
    await vi.waitFor(() => expect(rows().map(kinds)).toEqual([["event-a"], ["event-b"]]));

    const childStatement = seen.find((query) => String(query.tableName) === "events");
    expect(childStatement).toBeDefined();
    const selected = await db.query.once(childStatement as ReactiveSqlQuery);
    expect(selected.map((row) => String(row.rowUid)).length).toBe(2);
    expect(selected.map((row) => row.fields.get("kind" as never)).sort()).toEqual(["event-a", "event-b"]);
  });

  it("changing one todo's item leaves every other todo's output object and arrays identical", async () => {
    const db = await openDatabase();
    for (const id of ["a", "b", "c"]) await addTodo(db, id);
    const itemA = await addItem(db, "a", "a-label", "1");
    await addItem(db, "b", "b-label", "1");

    const rows = live(
      watchTodos(db.query, { query: (query) => query.orderBy("id"), include: { items: true, events: true } }),
    );
    await vi.waitFor(() => expect(rows().map((row) => row.items.length)).toEqual([1, 1, 0]));
    const before = rows();

    await updateItems(db, itemA, { label: "renamed" });
    await vi.waitFor(() => expect(rows()[0]?.items[0]?.label).toBe("renamed"));
    const after = rows();

    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).toBe(before[2]);
    expect(after[1]?.items).toBe(before[1]?.items);
    expect(after[0]?.events).toBe(before[0]?.events);
  });

  it("gives every parent without matches one shared empty array", async () => {
    const db = await openDatabase();
    await addTodo(db, "a");
    await addTodo(db, "b");

    const rows = live(watchTodos(db.query, { query: (query) => query.orderBy("id"), include: { items: true } }));
    await vi.waitFor(() => expect(rows()).toHaveLength(2));

    expect(rows()[0]?.items).toEqual([]);
    expect(rows()[0]?.items).toBe(rows()[1]?.items);
  });

  it("returns the same snapshot until something changes", async () => {
    const db = await openDatabase();
    await addTodo(db, "a");
    const rows = live(watchTodos(db.query, { include: { items: true } }));
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    expect(rows()).toBe(rows());
  });

  it("returns one store for calls with equal arguments", async () => {
    const db = await openDatabase();
    const call = (narrowTo: string) =>
      watchTodos(db.query, {
        query: (query) => query.where("title", "=", narrowTo),
        include: { events: (query) => query.where("kind", "=", "opened"), items: { include: { todo: true } } },
      });

    expect(call("x")).toBe(call("x"));
    expect(call("x")).not.toBe(call("y"));
    expect(watchTodos(db.query)).toBe(watchTodos(db.query));
    expect(watchTodos(db.query, { include: { items: true } })).not.toBe(watchTodos(db.query));
    expect(watchTodos(db.query, { include: { items: true } })).not.toBe(
      watchTodos(db.query, { include: { events: true } }),
    );
  });

  it("refuses limit and offset in an include when the store is built", async () => {
    const db = await openDatabase();

    expect(() => watchTodos(db.query, { include: { events: (query) => query.limit(1) } })).toThrow(
      /per-parent limits are not supported/u,
    );
    expect(() => watchTodos(db.query, { include: { events: { query: (query) => query.offset(1) } } })).toThrow(
      /per-parent limits are not supported/u,
    );
    expect(() =>
      watchTodos(db.query, { include: { items: { include: { todo: (query) => query.limit(1) } } } }),
    ).toThrow(/per-parent limits are not supported/u);
    expect(() => watchTodos(db.query, { query: (query) => query.limit(1).offset(1) })).not.toThrow();
  });

  it("reads a hasOne through a declared field and a hasMany through S.rowUid on either side", async () => {
    const db = await openDatabase();
    const uid = await addTodo(db, "a");
    await addTodo(db, "b");
    await addEvent(db, uid, "opened");
    await addItem(db, "a", "item", "1");

    const todos = live(watchTodos(db.query, { query: (query) => query.orderBy("id"), include: { events: true } }));
    await vi.waitFor(() => expect(todos().map(kinds)).toEqual([["opened"], []]));

    const events = live(watchEvents(db.query, { include: { todo: true } }));
    await vi.waitFor(() => expect(events()).toHaveLength(1));
    expect(events()[0]?.todo?.id).toBe("a");

    const items = live(watchItems(db.query, { include: { todo: true } }));
    await vi.waitFor(() => expect(items()).toHaveLength(1));
    expect(items()[0]?.todo?.title).toBe("a");
  });

  it("a hasOne with no match is undefined", async () => {
    const db = await openDatabase();
    await addItem(db, "missing", "orphan", "1");

    const items = live(watchItems(db.query, { include: { todo: true } }));
    await vi.waitFor(() => expect(items()).toHaveLength(1));
    expect(items()[0]?.todo).toBeUndefined();
  });

  it("applies a nested include to the rows the outer include selected", async () => {
    const db = await openDatabase();
    const uid = await addTodo(db, "a");
    await addTodo(db, "b");
    await addEvent(db, uid, "opened");
    await addItem(db, "a", "first", "1");
    await addItem(db, "b", "other", "1");

    const events = live(
      watchEvents(db.query, { include: { todo: { include: { items: (query) => query.orderBy("label") } } } }),
    );
    await vi.waitFor(() => expect(events()[0]?.todo?.items.map((item) => item.label)).toEqual(["first"]));

    await addItem(db, "a", "second", "2");
    await vi.waitFor(() => expect(events()[0]?.todo?.items.map((item) => item.label)).toEqual(["first", "second"]));
  });
});
