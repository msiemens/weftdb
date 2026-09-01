/**
 * `openSqliteExecutor` reuses compiled statements. What reuse can get wrong is
 * covered here. A column list goes stale after DDL. A parameter from an earlier
 * call survives into the next one. A statement outlives the handle it belongs
 * to.
 */
import { describe, expect, it } from "vitest";

import { openSqliteExecutor } from "./node-sqlite.ts";
import { PREPARED_STATEMENT_LIMIT } from "../../shared/sql/statement-cache.ts";
import type { SqlRow } from "../../shared/sql/executor.ts";

const text = (column: string) => (row: SqlRow) => (row[column] === null ? null : String(row[column]));

describe("openSqliteExecutor", () => {
  it("answers a repeated statement with the parameters of the current call", () => {
    using executor = openSqliteExecutor(":memory:");
    executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)", parameters: [] });
    for (const [k, v] of [
      ["a", "one"],
      ["b", "two"],
      ["c", "three"],
    ]) {
      executor.run({ sql: "INSERT INTO t (k, v) VALUES (?, ?)", parameters: [k ?? null, v ?? null] });
    }
    const read = (k: string): string | null | undefined =>
      executor.get({ sql: "SELECT v FROM t WHERE k = ?", parameters: [k], decode: text("v") });
    expect(read("a")).toBe("one");
    expect(read("b")).toBe("two");
    expect(read("c")).toBe("three");
    expect(read("a")).toBe("one");
    expect(read("missing")).toBeUndefined();
  });

  it("binds a null where a call passes undefined, and does not keep the previous call's value", () => {
    using executor = openSqliteExecutor(":memory:");
    executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)", parameters: [] });
    const insert = (k: string, v: string | undefined): void => {
      executor.run({
        sql: "INSERT INTO t (k, v) VALUES (?, ?)",
        parameters: [k, v as string | null],
      });
    };
    insert("a", "one");
    insert("b", undefined);
    expect(executor.get({ sql: "SELECT v FROM t WHERE k = ?", parameters: ["b"], decode: text("v") })).toBeNull();
  });

  it("sees a column added after the statement that reads it was already compiled", () => {
    using executor = openSqliteExecutor(":memory:");
    executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY)", parameters: [] });
    executor.run({ sql: "INSERT INTO t (k) VALUES ('a')", parameters: [] });
    const columns = (): readonly string[] =>
      executor.all({
        sql: "SELECT * FROM t",
        parameters: [],
        decode: (row: SqlRow) => Object.keys(row).join(","),
      });
    expect(columns()).toEqual(["k"]);
    executor.run({ sql: "ALTER TABLE t ADD COLUMN added TEXT DEFAULT 'later'", parameters: [] });
    expect(columns()).toEqual(["k,added"]);
  });

  it("reports a failing statement on every call, not only the first", () => {
    using executor = openSqliteExecutor(":memory:");
    executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY)", parameters: [] });
    const insert = (): void => {
      executor.run({ sql: "INSERT INTO t (k) VALUES (?)", parameters: ["a"] });
    };
    insert();
    expect(insert).toThrow(/UNIQUE/);
    expect(insert).toThrow(/UNIQUE/);
    executor.run({ sql: "DELETE FROM t WHERE k = ?", parameters: ["a"] });
    expect(insert).not.toThrow();
  });

  it("fails a call after close the way an uncached connection does", () => {
    const executor = openSqliteExecutor(":memory:");
    executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY)", parameters: [] });
    executor.run({ sql: "INSERT INTO t (k) VALUES ('a')", parameters: [] });
    executor.all({ sql: "SELECT k FROM t", parameters: [], decode: text("k") });
    executor.close();
    expect(() => executor.all({ sql: "SELECT k FROM t", parameters: [], decode: text("k") })).toThrow(
      /database is not open/,
    );
  });

  it("stays correct once more distinct statements have run than it keeps compiled", () => {
    using executor = openSqliteExecutor(":memory:");
    executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)", parameters: [] });
    const distinct = PREPARED_STATEMENT_LIMIT * 3;
    for (let index = 0; index < distinct; index += 1) {
      const placeholders = Array.from({ length: (index % 20) + 1 }, () => "?").join(", ");
      executor.run({
        sql: `INSERT INTO t (k, v) VALUES (?, ?)`,
        parameters: [`k${String(index)}`, `v${String(index)}`],
      });
      const found = executor.all({
        sql: `SELECT k FROM t WHERE k IN (${placeholders})`,
        parameters: Array.from({ length: (index % 20) + 1 }, (_, slot) => `k${String(slot)}`),
        decode: text("k"),
      });
      expect(found).toHaveLength(Math.min((index % 20) + 1, index + 1));
    }
    expect(
      executor.get({ sql: "SELECT COUNT(*) AS n FROM t", parameters: [], decode: (row: SqlRow) => Number(row["n"]) }),
    ).toBe(distinct);
  });
});
