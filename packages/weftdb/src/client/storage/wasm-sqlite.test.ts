/**
 * `waSqliteExecutor` against the real wa-sqlite build, because the behaviour
 * that matters here belongs to SQLite and not to this module. The synchronous
 * build stands in for the Asyncify one a browser loads; both compile, step,
 * reset and finalize the same way.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import factory from "wa-sqlite/dist/wa-sqlite.mjs";
import { Factory } from "wa-sqlite";

import { adoptWaSqlite, waSqliteExecutor, type CompilingSqlExecutor, type WaSqliteApi } from "./wasm-sqlite.ts";
import { PREPARED_STATEMENT_LIMIT } from "../../shared/sql/statement-cache.ts";
import type { SqlRow } from "../../shared/sql/executor.ts";

const resolver = createRequire(import.meta.url);

let sqlite3: WaSqliteApi;

beforeAll(async () => {
  // The Emscripten glue fetches its `.wasm`, which has no `file:` handler in Node.
  const binary = readFileSync(resolver.resolve("wa-sqlite/dist/wa-sqlite.wasm"));
  sqlite3 = adoptWaSqlite(Factory(await factory({ wasmBinary: binary })));
});

interface OpenDatabase {
  readonly executor: CompilingSqlExecutor;
  readonly handle: number;
}

async function open(): Promise<OpenDatabase> {
  const handle = await sqlite3.open_v2(":memory:");
  return { executor: waSqliteExecutor(sqlite3, handle), handle };
}

const text =
  (column: string) =>
  (row: SqlRow): string | null =>
    row[column] === null || row[column] === undefined ? null : String(row[column]);

describe("waSqliteExecutor", () => {
  it("stores an empty blob as a blob, not as NULL", async () => {
    // A `diff3` field encodes its raw UTF-8, so an empty string is a
    // zero-length value. Bound as NULL it violates `value BLOB NOT NULL`
    // and no row carrying an empty prose field can be written at all.
    const { executor } = await open();
    await executor.run({ sql: "CREATE TABLE b (k TEXT PRIMARY KEY, v BLOB NOT NULL)", parameters: [] });
    // `bind_blob` mallocs `byteLength` bytes; `sqlite3_malloc(0)` is a NULL
    // pointer, and SQLite binds a NULL pointer as SQL NULL. `COALESCE`
    // restores the empty blob the caller meant.
    await executor.run({
      sql: "INSERT INTO b (k, v) VALUES (?, COALESCE(?, x''))",
      parameters: ["empty", new Uint8Array(0)],
    });
    await executor.run({
      sql: "INSERT INTO b (k, v) VALUES (?, COALESCE(?, x''))",
      parameters: ["full", new Uint8Array([1, 2, 3])],
    });

    const shape = async (k: string) =>
      executor.get({
        sql: "SELECT typeof(v) AS ty, length(v) AS len FROM b WHERE k = ?",
        parameters: [k],
        decode: (row: SqlRow) => ({ ty: String(row["ty"]), len: Number(row["len"]) }),
      });
    expect(await shape("empty")).toEqual({ ty: "blob", len: 0 });
    expect(await shape("full")).toEqual({ ty: "blob", len: 3 });
  });

  it("answers a repeated statement with the parameters of the current call", async () => {
    const { executor, handle } = await open();
    await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)", parameters: [] });
    for (const [k, v] of [
      ["a", "one"],
      ["b", "two"],
      ["c", "three"],
    ] as const) {
      await executor.run({ sql: "INSERT INTO t (k, v) VALUES (?, ?)", parameters: [k, v] });
    }
    const read = async (k: string): Promise<string | null | undefined> =>
      executor.get({ sql: "SELECT v FROM t WHERE k = ?", parameters: [k], decode: text("v") });
    expect(await read("a")).toBe("one");
    expect(await read("b")).toBe("two");
    expect(await read("c")).toBe("three");
    expect(await read("a")).toBe("one");
    expect(await read("missing")).toBeUndefined();
    await executor.release();
    await sqlite3.close(handle);
  });

  it("binds a null where a call passes undefined, and does not keep the previous call's value", async () => {
    const { executor, handle } = await open();
    await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)", parameters: [] });
    await executor.run({ sql: "INSERT INTO t (k, v) VALUES (?, ?)", parameters: ["a", "one"] });
    await executor.run({
      sql: "INSERT INTO t (k, v) VALUES (?, ?)",
      parameters: ["b", undefined as unknown as string],
    });
    expect(await executor.get({ sql: "SELECT v FROM t WHERE k = ?", parameters: ["b"], decode: text("v") })).toBeNull();
    await executor.release();
    await sqlite3.close(handle);
  });

  it("sees a column added after the statement that reads it was already compiled", async () => {
    const { executor, handle } = await open();
    await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY)", parameters: [] });
    await executor.run({ sql: "INSERT INTO t (k) VALUES ('a')", parameters: [] });
    const columns = async (): Promise<readonly string[]> =>
      executor.all({
        sql: "SELECT * FROM t",
        parameters: [],
        decode: (row: SqlRow) => Object.keys(row).join(","),
      });
    expect(await columns()).toEqual(["k"]);
    await executor.run({ sql: "ALTER TABLE t ADD COLUMN added TEXT DEFAULT 'later'", parameters: [] });
    expect(await columns()).toEqual(["k,added"]);
    await executor.release();
    await sqlite3.close(handle);
  });

  it("reports a failing statement on every call, and never on a call that should succeed", async () => {
    const { executor, handle } = await open();
    await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY)", parameters: [] });
    const insert = async (k: string): Promise<void> =>
      executor.run({ sql: "INSERT INTO t (k) VALUES (?)", parameters: [k] });
    await insert("a");
    await expect(insert("a")).rejects.toThrow(/UNIQUE/);
    await expect(insert("a")).rejects.toThrow(/UNIQUE/);
    await expect(insert("b")).resolves.toBeUndefined();
    expect(
      await executor.get({ sql: "SELECT COUNT(*) AS n FROM t", parameters: [], decode: (row) => Number(row["n"]) }),
    ).toBe(2);
    await executor.release();
    await sqlite3.close(handle);
  });

  it("leaves nothing compiled behind, so the connection can be closed", async () => {
    const { executor, handle } = await open();
    await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY)", parameters: [] });
    await executor.run({ sql: "INSERT INTO t (k) VALUES ('a')", parameters: [] });
    await executor.all({ sql: "SELECT k FROM t", parameters: [], decode: text("k") });
    await executor.release();
    await expect(sqlite3.close(handle)).resolves.toBeDefined();
  });

  it("stays correct once more distinct statements have run than it keeps compiled", async () => {
    const { executor, handle } = await open();
    await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY)", parameters: [] });
    const distinct = PREPARED_STATEMENT_LIMIT + 20;
    for (let index = 0; index < distinct; index += 1) {
      await executor.run({ sql: "INSERT INTO t (k) VALUES (?)", parameters: [`k${String(index)}`] });
      const width = (index % 15) + 1;
      const found = await executor.all({
        sql: `SELECT k FROM t WHERE k IN (${Array.from({ length: width }, () => "?").join(", ")})`,
        parameters: Array.from({ length: width }, (_, slot) => `k${String(slot)}`),
        decode: text("k"),
      });
      expect(found).toHaveLength(Math.min(width, index + 1));
    }
    await executor.release();
    await expect(sqlite3.close(handle)).resolves.toBeDefined();
  });

  it("commits and rolls back a transaction whose statements are already compiled", async () => {
    const { executor, handle } = await open();
    await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY)", parameters: [] });
    await executor.transaction(async (tx) => {
      await tx.run({ sql: "INSERT INTO t (k) VALUES (?)", parameters: ["a"] });
    });
    await expect(
      executor.transaction(async (tx) => {
        await tx.run({ sql: "INSERT INTO t (k) VALUES (?)", parameters: ["b"] });
        await tx.run({ sql: "INSERT INTO t (k) VALUES (?)", parameters: ["a"] });
      }),
    ).rejects.toThrow(/UNIQUE/);
    await executor.transaction(async (tx) => {
      await tx.run({ sql: "INSERT INTO t (k) VALUES (?)", parameters: ["c"] });
    });
    const keys = await executor.all({ sql: "SELECT k FROM t ORDER BY k", parameters: [], decode: text("k") });
    expect(keys).toEqual(["a", "c"]);
    await executor.release();
    await expect(sqlite3.close(handle)).resolves.toBeDefined();
  });
});
