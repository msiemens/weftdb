/**
 * `Database.clientTx()`: the bulk `delete(table, { where })` dispatch and
 * `once(query)`, against a faked `DatabaseHost`. Proves the wiring from
 * `ClientTransaction` to `DatabaseHost.queryClientTransactionMatches` /
 * `applyClientTransaction` / `queryClientTransaction`, without a real SQLite
 * connection. `tests/client-transaction.test.ts` proves the read itself
 * observes an open transaction's own writes.
 */
import { describe, expect, it } from "vitest";

import type { InstallationId, RowUid, TableName } from "../core/protocol/index.ts";
import { S, defineSchema } from "../codegen/dsl.ts";
import { buildSchemaDescriptor } from "../codegen/runtime.ts";
import { reactiveSqlQuery, LIVENESS_STATE_COLUMN, type ReactiveSqlQuery } from "./query/index.ts";
import type { ClientTransaction } from "./api.ts";
import { configureClient } from "./open.ts";
import type { Connector } from "./host.ts";
import type { WeftDatabase } from "./api.ts";
import type { SchemaShape } from "./schema.ts";
import { FakeDatabaseHost } from "../../../../tests/client-contracts/database-host.ts";

interface AppSchema extends SchemaShape {
  items: { row: { readonly title: string; readonly projectId: string } };
}

const ITEMS = "items" as TableName;
const definition = defineSchema({
  items: S.collection({ title: S.string(), projectId: S.string() }),
});

function fakeConnector(host: FakeDatabaseHost): Connector {
  return () =>
    Promise.resolve({
      host,
      query: {
        engine: undefined as never,
        rows: new Map(),
        select: () => undefined,
        watch: () => Promise.resolve(),
        unwatch: () => undefined,
        once: () => Promise.resolve([]),
      },
      dispose: () => Promise.resolve(),
    });
}

async function openTestDatabase(): Promise<{ readonly db: WeftDatabase<AppSchema>; readonly host: FakeDatabaseHost }> {
  const host = new FakeDatabaseHost();
  const client = configureClient<AppSchema>({
    schema: (scopeId) => buildSchemaDescriptor(definition, { scopeId }),
    storage: fakeConnector(host),
    namespace: `test-${crypto.randomUUID()}`,
  });
  const db = await client.open("scope-1");
  return { db, host };
}

function whereQuery(sql: string): ReactiveSqlQuery {
  return reactiveSqlQuery({
    tableName: ITEMS,
    query: {
      sql: `SELECT _weft_row_uid FROM "items" WHERE ${LIVENESS_STATE_COLUMN} = 'live' AND ${sql}`,
      parameters: [],
    },
  });
}

describe("ClientTransaction.delete bulk form", () => {
  it("deletes every row the where query matches, inside one transaction", async () => {
    const { db, host } = await openTestDatabase();
    host.matchAnswer = ["row-1" as RowUid, "row-2" as RowUid];

    const result = await db.transact(async (tx: ClientTransaction<AppSchema>) => {
      return tx.delete("items", { where: whereQuery(`"projectId" = 'p1'`) });
    });

    expect(host.matchCalls).toHaveLength(1);
    expect(host.applyCalls).toEqual([
      { kind: "delete", target: { kind: "row", row: { table: ITEMS, rowUid: "row-1" } } },
      { kind: "delete", target: { kind: "row", row: { table: ITEMS, rowUid: "row-2" } } },
    ]);
    expect(result.kind === "authored" ? result.value : null).toBe(2);
  });

  it("deletes nothing when the where query matches nothing", async () => {
    const { db, host } = await openTestDatabase();
    host.matchAnswer = [];

    const result = await db.transact(async (tx: ClientTransaction<AppSchema>) => {
      return tx.delete("items", { where: whereQuery(`"projectId" = 'gone'`) });
    });

    expect(host.applyCalls).toEqual([]);
    expect(result.kind === "authored" ? result.value : null).toBe(0);
  });

  it("still deletes a single row by uid, unaffected by the bulk overload", async () => {
    const { db, host } = await openTestDatabase();

    await db.transact(async (tx: ClientTransaction<AppSchema>) => {
      await tx.delete("items", "row-1" as RowUid);
    });

    expect(host.matchCalls).toEqual([]);
    expect(host.applyCalls).toEqual([
      { kind: "delete", target: { kind: "row", row: { table: ITEMS, rowUid: "row-1" } } },
    ]);
  });
});

describe("ClientTransaction.once", () => {
  it("reads every row a compiled query matches on the write connection", async () => {
    const { db, host } = await openTestDatabase();
    host.matchAnswer = ["row-1" as RowUid];
    host.rowFields.set("row-1" as RowUid, new Map([["title", "first"]]));

    const rows = await db.transact(async (tx: ClientTransaction<AppSchema>) => {
      return tx.once(whereQuery(`"projectId" = 'p1'`));
    });

    const value = rows.kind === "authored" || rows.kind === "empty" ? rows.value : null;
    expect(value?.map((row) => row.rowUid)).toEqual(["row-1"]);
    expect(value?.[0]?.fields.get("title" as never)).toBe("first");
  });
});

describe("WeftDatabase.installationId", () => {
  it("reads DatabaseHost.installationId", async () => {
    const { db, host } = await openTestDatabase();
    (host as FakeDatabaseHost & { installationId?: InstallationId }).installationId = "inst:test" as InstallationId;

    expect(db.installationId).toBe("inst:test");
  });

  it("throws when the host does not report an installationId", async () => {
    const { db } = await openTestDatabase();

    expect(() => db.installationId).toThrow(/not started/);
  });
});

describe("WeftDatabase.create", () => {
  it("writes a non-nullable field's default when the caller omits it", async () => {
    const defaulted = defineSchema({
      items: S.collection({ title: S.string({ default: "untitled" }), projectId: S.string() }),
    });
    const generated = buildSchemaDescriptor(defaulted, { scopeId: "scope-1" as never });
    const host = new FakeDatabaseHost();
    const client = configureClient<AppSchema>({
      schema: (scopeId) => buildSchemaDescriptor(defaulted, { scopeId }),
      storage: fakeConnector(host),
      namespace: `test-${crypto.randomUUID()}`,
    });
    const db = await client.open("scope-1");

    await db.transact(async (tx: ClientTransaction<AppSchema>) => {
      await tx.create("items", { projectId: "p1" });
    });

    const titleField = generated.tables[0]?.fields.find((f) => f.column === "title");
    const setOp = host.applyCalls.find((op) => op.kind === "set" && op.field === titleField?.field);
    expect(setOp?.kind).toBe("set");
    expect(titleField?.codec.decode((setOp as { readonly value: Uint8Array }).value)).toBe("untitled");
  });
});

describe("write side stays closed at runtime, not only at compile time (§7.3)", () => {
  interface IssuesSchema extends SchemaShape {
    issues: { row: { readonly status: string }; write: { readonly status: "open" | "done" } };
  }

  async function openEnumDatabase(): Promise<{
    readonly db: WeftDatabase<IssuesSchema>;
    readonly host: FakeDatabaseHost;
  }> {
    const definition = defineSchema({ issues: S.collection({ status: S.enum(["open", "done"]) }) });
    const host = new FakeDatabaseHost();
    const client = configureClient<IssuesSchema>({
      schema: (scopeId) => buildSchemaDescriptor(definition, { scopeId }),
      storage: fakeConnector(host),
      namespace: `test-${crypto.randomUUID()}`,
    });
    const db = await client.open("scope-1");
    return { db, host };
  }

  /** Bypasses the compile-time type for testing. */
  function unchecked<T>(value: string): T {
    return value as unknown as T;
  }

  it("refuses create's opening field for a value the schema does not declare", async () => {
    const { db } = await openEnumDatabase();
    await expect(db.create("issues", { status: unchecked("shipped") })).rejects.toMatchObject({
      refusal: { kind: "schema_violation" },
    });
  });

  it("refuses set for a value the schema does not declare", async () => {
    const { db } = await openEnumDatabase();
    await expect(db.set("issues", "row-1" as RowUid, "status", unchecked("shipped"))).rejects.toMatchObject({
      refusal: { kind: "schema_violation" },
    });
  });

  it("refuses update for a value the schema does not declare", async () => {
    const { db } = await openEnumDatabase();
    await expect(db.update("issues", "row-1" as RowUid, { status: unchecked("shipped") })).rejects.toMatchObject({
      refusal: { kind: "schema_violation" },
    });
  });

  it("still accepts a declared value", async () => {
    const { db, host } = await openEnumDatabase();
    await expect(db.set("issues", "row-1" as RowUid, "status", "done")).resolves.toBeDefined();
    expect(host.mutateCalls).toHaveLength(1);
  });
});
