/**
 * `db.query.once`, `ClientTransaction.once`, and the bulk `ClientTransaction.delete`,
 * end to end against real SQLite (`nodeSqlite`-style wiring, in-memory).
 *
 * A client transaction owns the single SQLite connection for its whole
 * duration (see `client/persistence/sqlite.ts`'s
 * `SqliteClientStore.domainTransaction`), so `db.query.once` refuses with
 * `transaction_open` while one is open rather than waiting on a lock its own
 * caller holds. `ClientTransaction.once` is the read that runs on that
 * connection and sees the transaction's own ops.
 *
 * No relay ever answers here, so every write is §2.12 held rather than
 * authored; held creates still materialize domain columns, which is all
 * these tests read.
 */
import { describe, expect, it } from "vitest";

import {
  configureClient,
  MutationError,
  sqlite,
  type RelayTransport,
  type WeftDatabase,
} from "../packages/weftdb/src/client/index.ts";
import type { TransactionResult } from "../packages/weftdb/src/client/api.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import { asyncSqlExecutor } from "../packages/weftdb/src/shared/sql/executor.ts";
import { buildSchemaDescriptor } from "../packages/weftdb/src/codegen/runtime.ts";
import { defineSchema, S } from "../packages/weftdb/src/codegen/dsl.ts";
import {
  reactiveSqlQuery,
  LIVENESS_STATE_COLUMN,
  type ReactiveSqlQuery,
} from "../packages/weftdb/src/client/query/index.ts";
import type { TableName } from "../packages/weftdb/src/core/protocol/index.ts";

const ITEMS = "items" as TableName;

const definition = defineSchema({
  items: S.collection({ title: S.string(), projectId: S.string(), tags: S.json({ nullable: true }) }),
  item_events: S.eventLog({ item_id: S.string(), kind: S.string() }),
});

type Shape = {
  readonly items: {
    readonly row: { readonly title: string; readonly projectId: string; readonly tags: unknown };
  };
  readonly item_events: {
    readonly row: { readonly item_id: string; readonly kind: string };
  };
};

const silentRelay: RelayTransport = () => ({
  send: () => Promise.resolve(),
  subscribe: () => () => undefined,
});

async function openDatabase(): Promise<WeftDatabase<Shape>> {
  const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
  const client = configureClient<Shape>({
    schema: (scopeId) => buildSchemaDescriptor(definition, { scopeId }),
    storage: sqlite({ executor, definition, relay: silentRelay }),
    namespace: `client-transaction-${crypto.randomUUID()}`,
  });
  const db = await client.open("scope-1");
  await db.start();
  return db;
}

/** `TransactionResult.value` however the write settled; only `rolled_back` has none. */
function resultValue<T>(result: TransactionResult<T>): T {
  if (result.kind === "rolled_back") throw new Error("expected the transaction to commit");
  return result.value;
}

function itemsWhere(sql: string): ReactiveSqlQuery {
  return reactiveSqlQuery({
    tableName: ITEMS,
    query: {
      sql: `SELECT _weft_row_uid FROM "items" WHERE ${LIVENESS_STATE_COLUMN} = 'live' AND ${sql}`,
      parameters: [],
    },
  });
}

const liveItems = reactiveSqlQuery({
  tableName: ITEMS,
  query: { sql: `SELECT _weft_row_uid FROM "items" WHERE ${LIVENESS_STATE_COLUMN} = 'live'`, parameters: [] },
});

describe("db.query.once during a transaction", () => {
  it("refuses rather than waiting on the connection the caller holds", async () => {
    const db = await openDatabase();

    let refusal: unknown;
    await db.transact(async (tx) => {
      await tx.create("items", { title: "draft", projectId: "p1" });
      refusal = await db.query.once(liveItems).then(
        () => null,
        (error: unknown) => error,
      );
    });

    expect(refusal).toBeInstanceOf(MutationError);
    expect((refusal as MutationError).refusal.kind).toBe("transaction_open");
  });

  it("reads again once the transaction has committed", async () => {
    const db = await openDatabase();
    resultValue(await db.transact(async (tx) => tx.create("items", { title: "kept", projectId: "p1" })));

    expect((await db.query.once(liveItems)).length).toBe(1);
  });
});

describe("ClientTransaction.once", () => {
  it("sees a row this transaction created and set, before commit", async () => {
    const db = await openDatabase();
    expect(await db.query.once(liveItems)).toEqual([]);

    let seenCount = -1;
    let seenTitle: unknown;
    const result = await db.transact(async (tx) => {
      const rowUid = await tx.create("items", { title: "draft", projectId: "p1" });
      await tx.set("items", rowUid, "title", "final");
      const rows = await tx.once(liveItems);
      seenCount = rows.length;
      seenTitle = rows[0]?.fields.get("title" as never);
    });

    // `tx.once` observed this transaction's own uncommitted create and set.
    expect(result.kind).not.toBe("rolled_back");
    expect(seenCount).toBe(1);
    expect(seenTitle).toBe("final");

    // Materialized now: the ordinary, non-transactional read agrees.
    const after = await db.query.once(liveItems);
    expect(after).toHaveLength(1);
    expect(after[0]?.fields.get("title" as never)).toBe("final");

    await db.close();
  });

  it("sees nothing for a query that matches no row on the write connection", async () => {
    const db = await openDatabase();
    const result = await db.transact(async (tx) => {
      await tx.create("items", { title: "draft", projectId: "p1" });
      return tx.once(itemsWhere(`"projectId" = 'no-such-project'`));
    });
    expect(resultValue(result)).toEqual([]);
    await db.close();
  });
});

describe("ClientTransaction.delete bulk form", () => {
  it("deletes every row a where query matches, in one transaction", async () => {
    const db = await openDatabase();
    const created = await db.transact(async (tx) => {
      const a = await tx.create("items", { title: "a", projectId: "p1" });
      const b = await tx.create("items", { title: "b", projectId: "p1" });
      const c = await tx.create("items", { title: "c", projectId: "p2" });
      return { a, b, c };
    });
    resultValue(created);

    const deleted = await db.transact(async (tx) => tx.delete("items", { where: itemsWhere(`"projectId" = 'p1'`) }));
    expect(resultValue(deleted)).toBe(2);

    const remaining = await db.query.once(liveItems);
    expect(remaining.map((row) => row.fields.get("title" as never))).toEqual(["c"]);

    await db.close();
  });

  it("deletes nothing, and returns 0, when the where query matches nothing", async () => {
    const db = await openDatabase();
    await db.transact(async (tx) => {
      await tx.create("items", { title: "a", projectId: "p1" });
    });

    const deleted = await db.transact(async (tx) => tx.delete("items", { where: itemsWhere(`"projectId" = 'p2'`) }));
    expect(resultValue(deleted)).toBe(0);
    expect(await db.query.once(liveItems)).toHaveLength(1);

    await db.close();
  });

  it("sees a row created earlier in the same transaction", async () => {
    const db = await openDatabase();
    const deleted = await db.transact(async (tx) => {
      await tx.create("items", { title: "a", projectId: "p1" });
      return tx.delete("items", { where: itemsWhere(`"projectId" = 'p1'`) });
    });
    expect(resultValue(deleted)).toBe(1);
    expect(await db.query.once(liveItems)).toEqual([]);

    await db.close();
  });
});

describe("an opening field explicitly set to undefined", () => {
  it("is absent rather than reaching the json codec, inside a transaction", async () => {
    const db = await openDatabase();
    const result = await db.transact(async (tx) => {
      const rowUid = await tx.create("items", { title: "a", projectId: "p1", tags: undefined });
      return tx.once(itemsWhere(`_weft_row_uid = '${String(rowUid)}'`));
    });
    const rows = resultValue(result);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.fields.has("tags" as never)).toBe(false);

    await db.close();
  });

  it("is absent rather than reaching the json codec, outside a transaction", async () => {
    const db = await openDatabase();
    const created = await db.create("items", { title: "a", projectId: "p1", tags: undefined });
    expect(created.rowUid).not.toBeNull();

    const rows = await db.query.once(liveItems);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.fields.has("tags" as never)).toBe(false);

    await db.close();
  });
});

describe("db.set with an explicit undefined value", () => {
  it("refuses rather than storing a zero-length json value", async () => {
    const db = await openDatabase();
    const created = await db.create("items", { title: "a", projectId: "p1" });
    const rowUid = created.rowUid;
    if (rowUid === null) throw new Error("expected a row uid");

    await expect(db.set("items", rowUid, "tags", undefined)).rejects.toThrow(
      "value is not representable on the wire: undefined",
    );

    const rows = await db.query.once(liveItems);
    expect(rows[0]?.fields.get("title" as never)).toBe("a");

    await db.close();
  });
});

describe("a create reaching two collections", () => {
  it("creates one row outside a transaction", async () => {
    const db = await openDatabase();
    const created = await db.create("items", { title: "a", projectId: "p1" });

    expect(created.rowUid).toBeTruthy();
    await db.close();
  });

  it("creates a row and a log entry in one transact", async () => {
    const db = await openDatabase();
    const result = await db.transact(async (tx) => {
      const rowUid = await tx.create("items", { title: "a", projectId: "p1" });
      await tx.create("item_events", { item_id: String(rowUid), kind: "added" });
      return rowUid;
    });

    // §2.12: no relay answers here, so the write is held rather than
    // authored. Either settlement means both ops became durable together.
    expect(["authored", "held"]).toContain(result.kind);
    await db.close();
  });
});
