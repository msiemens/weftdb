/**
 * A narrowed statement orders the way the caller asked.
 *
 * Kysely appends each `orderBy`, so where the generated base puts its own
 * decides whether a caller's ordering means anything. This compiles the shape
 * `codegen/hooks.ts` emits and reads the SQL.
 */
import { describe, expect, it } from "vitest";
import { compileOnlyKysely, reactiveSqlQuery } from "./index.ts";
import type { TableName } from "../../core/protocol/index.ts";

interface Db {
  todos: { rank: string; created: number; _weft_row_uid: string; _weft_dirty: number; _weft_liveness_state: string };
}

/** The emitted `todosQueryFor`. */
function statement(narrow?: (qb: never) => never) {
  const base = compileOnlyKysely<Db>().selectFrom("todos").select("_weft_row_uid") as never;
  const narrowed = narrow === undefined ? base : narrow(base);
  return reactiveSqlQuery({
    tableName: "todos" as TableName,
    query: (narrowed as unknown as { orderBy(c: string): { compile(): never } }).orderBy("_weft_row_uid").compile(),
  });
}

const sqlOf = (q: ReturnType<typeof statement>): string => q.compiled.sql;

describe("a generated statement's ordering", () => {
  it("orders by the row uid when the caller asks for nothing", () => {
    expect(sqlOf(statement())).toContain('order by "_weft_row_uid"');
  });

  it("puts the caller's ordering first and the uid last", () => {
    const sql = sqlOf(statement(((qb: { orderBy(c: string): unknown }) => qb.orderBy("rank")) as never));
    expect(sql).toContain('order by "rank", "_weft_row_uid"');
  });

  it("keeps a direction the caller gave", () => {
    const sql = sqlOf(
      statement(((qb: { orderBy(c: string, d: string): unknown }) => qb.orderBy("created", "desc")) as never),
    );
    expect(sql).toContain('order by "created" desc, "_weft_row_uid"');
  });

  it("still orders deterministically when the caller only filters", () => {
    const sql = sqlOf(
      statement(((qb: { where(a: string, b: string, c: number): unknown }) =>
        qb.where("_weft_dirty", "!=", 0)) as never),
    );
    expect(sql).toContain('order by "_weft_row_uid"');
    expect(sql).toContain('"_weft_dirty" != ?');
  });
});
