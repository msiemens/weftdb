/**
 * §2.10's three field states, end to end against real SQLite: a field
 * omitted at create (ABSENT), explicitly set to null (PRESENT(null)), and a
 * nullable field with a declared default explicitly set to null (must read
 * back null, not the default). Covers both `db.query.once`/`tx.once` (the
 * raw `MaterializedRow` path `weftField` also decodes from) and the typed
 * `tx.get` path (`rowOfSnapshot`).
 */
import { describe, expect, it } from "vitest";

import {
  configureClient,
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
  items: S.collection({
    title: S.string(),
    tag: S.string({ nullable: true }),
    priority: S.number({ nullable: true, default: 5 }),
  }),
});

type Shape = {
  readonly items: {
    readonly row: {
      readonly title: string;
      readonly tag: string | null | undefined;
      readonly priority: number | null;
    };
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
    namespace: `field-presence-${crypto.randomUUID()}`,
  });
  const db = await client.open("scope-1");
  await db.start();
  return db;
}

function resultValue<T>(result: TransactionResult<T>): T {
  if (result.kind === "rolled_back") throw new Error("expected the transaction to commit");
  return result.value;
}

const liveItems = reactiveSqlQuery({
  tableName: ITEMS,
  query: { sql: `SELECT _weft_row_uid FROM "items" WHERE ${LIVENESS_STATE_COLUMN} = 'live'`, parameters: [] },
});

function whereRowUid(rowUid: string): ReactiveSqlQuery {
  return reactiveSqlQuery({
    tableName: ITEMS,
    query: {
      sql: `SELECT _weft_row_uid FROM "items" WHERE ${LIVENESS_STATE_COLUMN} = 'live' AND _weft_row_uid = '${rowUid}'`,
      parameters: [],
    },
  });
}

describe("db.query.once: create-with-omitted-field reads back as absent", () => {
  it("a nullable field with no default is missing from the row entirely", async () => {
    const db = await openDatabase();
    await db.create("items", { title: "a" });

    const rows = await db.query.once(liveItems);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.fields.has("tag" as never)).toBe(false);

    await db.close();
  });
});

describe("db.query.once: create-with-explicit-null reads back as null", () => {
  it("a nullable field explicitly set to null is present and null, not absent", async () => {
    const db = await openDatabase();
    await db.create("items", { title: "a", tag: null });

    const rows = await db.query.once(liveItems);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.fields.has("tag" as never)).toBe(true);
    expect(rows[0]?.fields.get("tag" as never)).toBeNull();

    await db.close();
  });
});

describe("db.query.once: a nullable field with a default, explicitly set to null", () => {
  it("reads back null, not the declared default", async () => {
    const db = await openDatabase();
    await db.create("items", { title: "a", priority: null });

    const rows = await db.query.once(liveItems);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.fields.get("priority" as never)).toBeNull();

    await db.close();
  });

  it("an omitted priority still reads back as the declared default", async () => {
    const db = await openDatabase();
    await db.create("items", { title: "a" });

    const rows = await db.query.once(liveItems);
    expect(rows[0]?.fields.get("priority" as never)).toBe(5);

    await db.close();
  });
});

describe("tx.once and tx.get see the same distinction on the write connection", () => {
  it("create-with-omitted-field: tx.once has no entry, tx.get has no property", async () => {
    const db = await openDatabase();

    const result = await db.transact(async (tx) => {
      const rowUid = await tx.create("items", { title: "a" });
      const rows = await tx.once(whereRowUid(String(rowUid)));
      const row = await tx.get("items", rowUid);
      return { hasTag: rows[0]?.fields.has("tag" as never) ?? true, row };
    });

    expect(result.kind).not.toBe("rolled_back");
    const { hasTag, row } = resultValue(result);
    expect(hasTag).toBe(false);
    if (row === null) throw new Error("expected tx.get to find the row it just created");
    expect(Object.hasOwn(row, "tag")).toBe(false);
    expect(row.priority).toBe(5);

    await db.close();
  });

  it("create-with-explicit-null: tx.once and tx.get both report null, not absent", async () => {
    const db = await openDatabase();

    const result = await db.transact(async (tx) => {
      const rowUid = await tx.create("items", { title: "a", tag: null });
      const rows = await tx.once(whereRowUid(String(rowUid)));
      const row = await tx.get("items", rowUid);
      return { tagInOnce: rows[0]?.fields.get("tag" as never), row };
    });

    expect(result.kind).not.toBe("rolled_back");
    const { tagInOnce, row } = resultValue(result);
    expect(tagInOnce).toBeNull();
    if (row === null) throw new Error("expected tx.get to find the row it just created");
    expect(row.tag).toBeNull();

    await db.close();
  });

  it("a nullable field with a default, explicitly set to null: tx.get reads null, not the default", async () => {
    const db = await openDatabase();

    const result = await db.transact(async (tx) => {
      const rowUid = await tx.create("items", { title: "a", priority: null });
      return tx.get("items", rowUid);
    });

    expect(result.kind).not.toBe("rolled_back");
    const row = resultValue(result);
    if (row === null) throw new Error("expected tx.get to find the row it just created");
    expect(row.priority).toBeNull();

    await db.close();
  });
});

describe("db.set to explicit null on an existing row", () => {
  it("moves a field from absent to present-null, and back to absent is not possible via set", async () => {
    const db = await openDatabase();
    const created = await db.create("items", { title: "a" });
    const rowUid = created.rowUid;
    if (rowUid === null) throw new Error("expected a row uid");

    const beforeRows = await db.query.once(liveItems);
    expect(beforeRows[0]?.fields.has("tag" as never)).toBe(false);

    resultValue(await db.transact(async (tx) => tx.set("items", rowUid, "tag", null)));

    const afterRows = await db.query.once(liveItems);
    expect(afterRows[0]?.fields.has("tag" as never)).toBe(true);
    expect(afterRows[0]?.fields.get("tag" as never)).toBeNull();

    await db.close();
  });
});
