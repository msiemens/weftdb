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
import { installClientSchema } from "../persistence/sqlite.ts";
import { openSqliteExecutor } from "../../relay/storage/node-sqlite.ts";
import { asyncSqlExecutor, type AsyncSqlExecutor } from "../../shared/sql/executor.ts";
import { buildSchemaDescriptor } from "../../codegen/runtime.ts";
import { defineSchema, S } from "../../codegen/dsl.ts";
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
  await installClientSchema(executor, definition);
  const insert = async (rowUid: string, present: 0 | 1, priority: number | null): Promise<void> => {
    await executor.run({
      sql: `INSERT INTO "items" (_weft_row_uid, priority, _weft_present_priority) ` + `VALUES (?, ?, ?)`,
      parameters: [rowUid, priority, present],
    });
  };
  // row1: ABSENT (decodes to the default, 5).
  await insert("row1", 0, null);
  // row2: PRESENT(null) (decodes to null, not the default).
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
    const kysely = compileOnlyKyselyWithDefaults<DB>(new Map([["priority", 5]]));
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
    const kysely = compileOnlyKyselyWithDefaults<DB>(new Map([["priority", 5]]));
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
