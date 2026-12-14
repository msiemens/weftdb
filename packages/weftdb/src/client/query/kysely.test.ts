/**
 * `compileOnlyKyselyWithDefaults`'s `DefaultsTransformer` against real
 * SQLite. §2.10: a stored null is a present value, so `WHERE priority = 5`
 * must not match a row whose `priority` is explicitly null, even though 5 is
 * the declared default for an ABSENT row. The property under test is that
 * SQL filtering and `decodeRow`'s decoding agree on every row, not just that
 * either one looks right alone.
 */
import { describe, expect, it } from "vitest";

import { compileOnlyKyselyWithDefaults } from "./kysely.ts";
import { RowCache } from "../connectors/sqlite.ts";
import { installFrameworkSchema, reconcileClientSchema } from "../persistence/sqlite.ts";
import { initialDurableState } from "../bootstrap.ts";
import { openSqliteExecutor } from "../../relay/storage/node-sqlite.ts";
import { asyncSqlExecutor, type AsyncSqlExecutor } from "../../shared/sql/executor.ts";
import { buildSchemaDescriptor } from "../../codegen/runtime.ts";
import { defineSchema, S } from "../../codegen/dsl.ts";
import { requiredColumns } from "../schema.ts";
import type { FieldName, ScopeId, TableName } from "../../core/protocol/index.ts";

interface DB {
  readonly items: {
    readonly _weft_row_uid: string;
    readonly priority: number | null;
    readonly _weft_present_priority: 0 | 1;
    readonly _weft_liveness_state: "live" | "deleted";
  };
}

const ITEMS = "items" as TableName;

const definition = defineSchema({
  items: S.collection({ priority: S.number({ nullable: true, default: 5 }) }),
});
const schema = buildSchemaDescriptor(definition, { scopeId: "scope-1" as ScopeId });

async function seededExecutor(): Promise<AsyncSqlExecutor> {
  const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
  await installFrameworkSchema(executor);
  await reconcileClientSchema(executor, definition, schema, initialDurableState({ scopeId: "scope-1" as ScopeId }));
  const insert = async (rowUid: string, present: 0 | 1, priority: number | null): Promise<void> => {
    await executor.run({
      sql: `INSERT INTO "items" (_weft_row_uid, priority, _weft_present_priority) ` + `VALUES (?, ?, ?)`,
      parameters: [rowUid, priority, present],
    });
  };
  // row1 is ABSENT and decodes to the default, 5.
  await insert("row1", 0, null);
  // row2 is PRESENT(null) and decodes to null.
  await insert("row2", 1, null);
  // row3: PRESENT(5), the same number as the default but a real stored value.
  await insert("row3", 1, 5);
  // row4: PRESENT(7).
  await insert("row4", 1, 7);
  return executor;
}

describe("DefaultsTransformer: SQL filtering agrees with decoding", () => {
  it("WHERE priority = 5 matches exactly the rows that decode to 5", async () => {
    const executor = await seededExecutor();
    const kysely = compileOnlyKyselyWithDefaults<DB>(new Map([["priority", 5]]), "items", []);
    const compiled = kysely.selectFrom("items").select("_weft_row_uid").where("priority", "=", 5).compile();

    const sqlMatches = [
      ...(await executor.all({
        sql: compiled.sql,
        parameters: compiled.parameters as readonly (string | number | null)[],
        decode: (row: Record<string, unknown>) => String(row["_weft_row_uid"]),
      })),
    ].sort();

    const cache = new RowCache(executor, schema);
    await cache.prime();
    const decodedMatches = [...cache.context().rows.values()]
      .filter((row) => row.tableName === ITEMS && row.fields.get("priority" as FieldName) === 5)
      .map((row) => String(row.rowUid))
      .sort();

    expect(sqlMatches).toEqual(["row1", "row3"]);
    expect(sqlMatches).toEqual(decodedMatches);
  });

  it("WHERE priority IS NULL matches only the explicitly-null row", async () => {
    const executor = await seededExecutor();
    const kysely = compileOnlyKyselyWithDefaults<DB>(new Map([["priority", 5]]), "items", []);
    const compiled = kysely.selectFrom("items").select("_weft_row_uid").where("priority", "is", null).compile();

    const sqlMatches = [
      ...(await executor.all({
        sql: compiled.sql,
        parameters: compiled.parameters as readonly (string | number | null)[],
        decode: (row: Record<string, unknown>) => String(row["_weft_row_uid"]),
      })),
    ].sort();

    expect(sqlMatches).toEqual(["row2"]);
  });
});

interface RequiredDB {
  readonly items: {
    readonly _weft_row_uid: string;
    readonly title: string | null;
    readonly _weft_present_title: 0 | 1;
    readonly _weft_liveness_state: "live" | "deleted";
  };
}

const requiredDefinition = defineSchema({ items: S.collection({ title: S.string() }) });
const requiredSchema = buildSchemaDescriptor(requiredDefinition, { scopeId: "scope-1" as ScopeId });

async function seededRequiredExecutor(): Promise<AsyncSqlExecutor> {
  const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
  await installFrameworkSchema(executor);
  await reconcileClientSchema(
    executor,
    requiredDefinition,
    requiredSchema,
    initialDurableState({ scopeId: "scope-1" as ScopeId }),
  );
  const insert = async (rowUid: string, present: 0 | 1, title: string | null): Promise<void> => {
    await executor.run({
      sql: `INSERT INTO "items" (_weft_row_uid, title, _weft_present_title) VALUES (?, ?, ?)`,
      parameters: [rowUid, title, present],
    });
  };
  // row1 is PRESENT("hello"), a stored value.
  await insert("row1", 1, "hello");
  // row2 is PRESENT(null), the shape a codec mismatch leaves.
  await insert("row2", 1, null);
  // row3 is ABSENT.
  await insert("row3", 0, null);
  return executor;
}

interface JoinedDB {
  readonly items: {
    readonly _weft_row_uid: string;
    readonly title: string | null;
    readonly _weft_present_title: 0 | 1;
    readonly tagId: string | null;
    readonly _weft_liveness_state: "live" | "deleted";
  };
  readonly tags: {
    readonly _weft_row_uid: string;
    readonly title: string | null;
    readonly _weft_present_title: 0 | 1;
    readonly _weft_liveness_state: "live" | "deleted";
  };
}

async function seededJoinedExecutor(): Promise<{
  readonly executor: AsyncSqlExecutor;
  readonly itemsTable: (typeof joinedGenerated)["tables"][number];
}> {
  const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
  await installFrameworkSchema(executor);
  await reconcileClientSchema(
    executor,
    joined,
    joinedGenerated,
    initialDurableState({ scopeId: "scope-1" as ScopeId }),
  );
  await executor.run({
    sql: `INSERT INTO "tags" (_weft_row_uid, title, _weft_present_title) VALUES ('tag-1', 'a tag', 1)`,
    parameters: [],
  });
  await executor.run({
    sql:
      `INSERT INTO "items" (_weft_row_uid, title, _weft_present_title, tagId, _weft_present_tagId) ` +
      `VALUES ('item-1', 'an item', 1, 'tag-1', 1)`,
    parameters: [],
  });
  const itemsTable = joinedGenerated.tables.find((t) => String(t.table) === "items");
  if (itemsTable === undefined) throw new Error("unreachable: defineSchema always builds the declared table");
  return { executor, itemsTable };
}

const joined = defineSchema({
  items: S.collection({ title: S.string(), tagId: S.string({ nullable: true }) }),
  tags: S.collection({ title: S.string() }),
});
const joinedGenerated = buildSchemaDescriptor(joined, { scopeId: "scope-1" as ScopeId });

async function runJoinedQuery(
  compiled: ReturnType<ReturnType<ReturnType<typeof compileOnlyKyselyWithDefaults<JoinedDB>>["selectFrom"]>["compile"]>,
  executor: AsyncSqlExecutor,
): Promise<readonly string[]> {
  return executor.all({
    sql: compiled.sql,
    parameters: compiled.parameters as readonly (string | number | null)[],
    decode: (row: Record<string, unknown>) => String(row["_weft_row_uid"]),
  });
}

describe("RequiredFieldsTransformer: SQL filtering agrees with readRows (§7.11)", () => {
  it("hides a present-null row and an absent row, matching what readRows returns", async () => {
    const executor = await seededRequiredExecutor();
    const required = requiredColumns(requiredSchema.tables[0]);
    const kysely = compileOnlyKyselyWithDefaults<RequiredDB>(new Map(), "items", required);
    const compiled = kysely.selectFrom("items").select("_weft_row_uid").compile();

    const sqlMatches = [
      ...(await executor.all({
        sql: compiled.sql,
        parameters: compiled.parameters as readonly (string | number | null)[],
        decode: (row: Record<string, unknown>) => String(row["_weft_row_uid"]),
      })),
    ].sort();

    const cache = new RowCache(executor, requiredSchema);
    await cache.prime();
    const readerMatches = [...cache.context().rows.values()]
      .filter((row) => row.tableName === ITEMS)
      .map((row) => String(row.rowUid))
      .sort();

    expect(sqlMatches).toEqual(["row1"]);
    expect(sqlMatches).toEqual(readerMatches);
  });

  it("table-qualifies its predicate, so a join to a table with a same-named required column is unambiguous", async () => {
    const { executor, itemsTable } = await seededJoinedExecutor();
    const kysely = compileOnlyKyselyWithDefaults<JoinedDB>(new Map(), "items", requiredColumns(itemsTable));
    const compiled = kysely
      .selectFrom("items")
      .innerJoin("tags", "tags._weft_row_uid", "items.tagId")
      .select("items._weft_row_uid")
      .compile();

    expect(await runJoinedQuery(compiled, executor)).toEqual(["item-1"]);
  });

  it("compiles a narrow callback's IN subquery against another table without error", async () => {
    const { executor, itemsTable } = await seededJoinedExecutor();
    const kysely = compileOnlyKyselyWithDefaults<JoinedDB>(new Map(), "items", requiredColumns(itemsTable));
    const compiled = kysely
      .selectFrom("items")
      .select("_weft_row_uid")
      .where("tagId", "in", kysely.selectFrom("tags").select("_weft_row_uid"))
      .compile();

    expect(await runJoinedQuery(compiled, executor)).toEqual(["item-1"]);
  });

  it("adds the required-column predicate only to a select whose FROM or JOIN names the table", async () => {
    const { executor, itemsTable } = await seededJoinedExecutor();
    const kysely = compileOnlyKyselyWithDefaults<JoinedDB>(new Map(), "items", requiredColumns(itemsTable));

    const itemsCompiled = kysely.selectFrom("items").select("_weft_row_uid").compile();
    expect(await runJoinedQuery(itemsCompiled, executor)).toEqual(["item-1"]);

    const tagsCompiled = kysely.selectFrom("tags").select("_weft_row_uid").compile();
    expect(await runJoinedQuery(tagsCompiled, executor)).toEqual(["tag-1"]);
  });
});

interface SubqueryDB {
  readonly parents: {
    readonly _weft_row_uid: string;
    readonly id: string | null;
    readonly title: string | null;
    readonly flag: number | null;
    readonly _weft_present_id: 0 | 1;
    readonly _weft_present_title: 0 | 1;
    readonly _weft_present_flag: 0 | 1;
    readonly _weft_liveness_state: "live" | "deleted";
  };
  readonly children: {
    readonly _weft_row_uid: string;
    readonly parent_id: string | null;
    readonly flag: number | null;
    readonly _weft_present_parent_id: 0 | 1;
    readonly _weft_present_flag: 0 | 1;
    readonly _weft_liveness_state: "live" | "deleted";
  };
}

const subqueryDefinition = defineSchema({
  parents: S.collection({ id: S.string(), title: S.string(), flag: S.number({ nullable: true }) }),
  children: S.collection({ parent_id: S.string(), flag: S.number({ nullable: true, default: 9 }) }),
});
const subquerySchema = buildSchemaDescriptor(subqueryDefinition, { scopeId: "scope-1" as ScopeId });

async function seededSubqueryExecutor(): Promise<AsyncSqlExecutor> {
  const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
  await installFrameworkSchema(executor);
  await reconcileClientSchema(
    executor,
    subqueryDefinition,
    subquerySchema,
    initialDurableState({ scopeId: "scope-1" as ScopeId }),
  );
  const parent = (uid: string, id: string, title: string | null, flag: number | null, live = "live"): Promise<void> =>
    executor.run({
      sql:
        `INSERT INTO "parents" (_weft_row_uid, id, _weft_present_id, title, _weft_present_title, flag, _weft_present_flag, ` +
        `_weft_liveness_state) VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
      parameters: [uid, id, title, title === null ? 0 : 1, flag, flag === null ? 0 : 1, live],
    });
  const child = (uid: string, parentId: string): Promise<void> =>
    executor.run({
      sql: `INSERT INTO "children" (_weft_row_uid, parent_id, _weft_present_parent_id) VALUES (?, ?, 1)`,
      parameters: [uid, parentId],
    });
  await parent("pa", "a", "A", null);
  await parent("pb", "b", "B", 9);
  await parent("pc", "c", null, 9);
  await parent("pd", "d", "D", 9, "deleted");
  for (const id of ["a", "b", "c", "d"]) await child(`child-${id}`, id);
  return executor;
}

function tableRequired(table: string): ReturnType<typeof requiredColumns> {
  const found = subquerySchema.tables.find((t) => String(t.table) === table);
  if (found === undefined) throw new Error(`no table ${table}`);
  return requiredColumns(found);
}

async function childrenOf(
  parentIds: (kysely: ReturnType<typeof compileOnlyKyselyWithDefaults<SubqueryDB>>) => unknown,
): Promise<readonly string[]> {
  const executor = await seededSubqueryExecutor();
  const parents = compileOnlyKyselyWithDefaults<SubqueryDB>(new Map(), "parents", tableRequired("parents"));
  const children = compileOnlyKyselyWithDefaults<SubqueryDB>(
    new Map([["flag", 9]]),
    "children",
    tableRequired("children"),
  );
  const compiled = children
    .selectFrom("children")
    .select("_weft_row_uid")
    .where("parent_id", "in", parentIds(parents) as never)
    .orderBy("_weft_row_uid")
    .compile();
  return executor.all({
    sql: compiled.sql,
    parameters: compiled.parameters as readonly (string | number | null)[],
    decode: (row: Record<string, unknown>) => String(row["_weft_row_uid"]),
  });
}

describe("a parent statement embedded as a child's IN subquery", () => {
  it("keeps the parent's column free of the child's same-named read-time default", async () => {
    const rows = await childrenOf((parents) => parents.selectFrom("parents").select("id").where("flag", "=", 9));
    expect(rows).toEqual(["child-b"]);
  });

  it("applies the parent's liveness and required-field predicates inside the subquery", async () => {
    const rows = await childrenOf((parents) => parents.selectFrom("parents").select("id"));
    expect(rows).toEqual(["child-a", "child-b"]);
  });
});
