import { afterEach, describe, expect, it } from "vitest";

import {
  sqlite,
  type RelayTransport,
  type RowUid,
  type TransactionResult,
} from "../packages/weftdb/src/client/index.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import { asyncSqlExecutor } from "../packages/weftdb/src/shared/sql/executor.ts";
import { configureClient } from "../packages/weftdb/src/codegen/fixtures/generated/client.ts";
import { watchItems } from "../packages/weftdb/src/codegen/fixtures/generated/hooks.ts";
import {
  appendItemsRank,
  insertItemsRankAfter,
  insertItemsRankBefore,
  moveItemsRankAfter,
  moveItemsRankBefore,
} from "../packages/weftdb/src/codegen/fixtures/generated/ranks.ts";
import { schema } from "../packages/weftdb/src/codegen/fixtures/schema.ts";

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
    namespace: `rank-helpers-${crypto.randomUUID()}`,
  });
  const db = await client.open("scope-1");

  cleanups.push(() => db.close());
  return db;
}

function valueOf<T>(result: TransactionResult<T>): T {
  if (result.kind === "rolled_back") throw new Error("rolled back");
  return result.value;
}

async function labelsInOrder(db: Database, todoId: string): Promise<readonly string[]> {
  const store = watchItems(db.query, { query: (query) => query.where("todoId", "=", todoId).orderBy("rank") });
  const stop = store.subscribe(() => undefined);
  cleanups.push(stop);
  await expect.poll(() => store.getSnapshot()?.length ?? 0).toBeGreaterThan(0);
  return (store.getSnapshot() ?? []).map((item) => item.label);
}

async function ranksOf(db: Database): Promise<readonly string[]> {
  const store = watchItems(db.query);
  const stop = store.subscribe(() => undefined);
  cleanups.push(stop);
  await expect.poll(() => store.getSnapshot()?.length ?? 0).toBeGreaterThan(0);
  return (store.getSnapshot() ?? []).map((item) => item.rank);
}

describe("generated rank helpers", () => {
  it("place rows where the caller asks, with no tie-break argument", async () => {
    const db = await openDatabase();
    const b = valueOf(await appendItemsRank(db, "list", { label: "b" }));
    const d = valueOf(await appendItemsRank(db, "list", { label: "d" }));
    valueOf(await insertItemsRankBefore(db, "list", b, { label: "a" }));
    valueOf(await insertItemsRankAfter(db, "list", b, { label: "c" }));
    const e = valueOf(await appendItemsRank(db, "list", { label: "e" }));
    valueOf(await moveItemsRankBefore(db, "list", e, b));
    valueOf(await moveItemsRankAfter(db, "list", d, e));

    expect(await labelsInOrder(db, "list")).toEqual(["a", "e", "d", "b", "c"]);
  });

  it("give two devices appending at the same position different keys", async () => {
    const laptop = await openDatabase();
    const phone = await openDatabase();
    valueOf(await appendItemsRank(laptop, "list", { label: "from laptop" }));
    valueOf(await appendItemsRank(phone, "list", { label: "from phone" }));

    const [laptopRank] = await ranksOf(laptop);
    const [phoneRank] = await ranksOf(phone);
    expect(laptopRank).toBeDefined();
    expect(laptopRank).not.toBe(phoneRank);
  });

  it("join a caller's transaction", async () => {
    const db = await openDatabase();
    const result = await db.transact(async (tx) => {
      const first: RowUid = await appendItemsRank(tx, "list", { label: "first" });
      await insertItemsRankAfter(tx, "list", first, { label: "second" });
    });
    expect(result.kind).not.toBe("rolled_back");
    expect(await labelsInOrder(db, "list")).toEqual(["first", "second"]);
  });

  it("require the fields a create requires", () => {
    const missingLabel = (db: Database) =>
      // @ts-expect-error `label` is required
      appendItemsRank(db, "list", {});
    expect(missingLabel).toBeTypeOf("function");
  });
});
