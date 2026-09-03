/**
 * `AsyncSqlExecutor` conformance suite, run against every backend
 * (`node:sqlite`, wa-sqlite), so a change to `serializeAsyncSql`'s
 * guarantees is caught once, in one place.
 */
import { describe, expect, it } from "vitest";

import type { AsyncSqlExecutor } from "../../packages/weftdb/src/shared/sql/executor.ts";

export interface SqlExecutorContractFixture {
  /** A fresh, empty executor and a way to release it. */
  open(): Promise<{ readonly executor: AsyncSqlExecutor; readonly close: () => Promise<void> }>;
}

export function runSqlExecutorContract(label: string, fixture: SqlExecutorContractFixture): void {
  describe(`AsyncSqlExecutor contract: ${label}`, () => {
    it("writes with run() and reads it back with all() and get()", async () => {
      const { executor, close } = await fixture.open();
      try {
        await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)", parameters: [] });
        await executor.run({ sql: "INSERT INTO t (k, v) VALUES (?, ?)", parameters: ["a", "one"] });

        const rows = await executor.all({
          sql: "SELECT v FROM t WHERE k = ?",
          parameters: ["a"],
          decode: (row) => String(row["v"]),
        });
        expect(rows).toEqual(["one"]);

        const single = await executor.get({
          sql: "SELECT v FROM t WHERE k = ?",
          parameters: ["a"],
          decode: (row) => String(row["v"]),
        });
        expect(single).toBe("one");
      } finally {
        await close();
      }
    });

    it("commits a transaction's writes", async () => {
      const { executor, close } = await fixture.open();
      try {
        await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY)", parameters: [] });
        await executor.transaction(async (tx) => {
          await tx.run({ sql: "INSERT INTO t (k) VALUES (?)", parameters: ["a"] });
          await tx.run({ sql: "INSERT INTO t (k) VALUES (?)", parameters: ["b"] });
        });
        const rows = await executor.all({
          sql: "SELECT k FROM t ORDER BY k",
          parameters: [],
          decode: (r) => String(r["k"]),
        });
        expect(rows).toEqual(["a", "b"]);
      } finally {
        await close();
      }
    });

    it("rolls a transaction back on a throw, leaving no partial write", async () => {
      const { executor, close } = await fixture.open();
      try {
        await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY)", parameters: [] });
        await expect(
          executor.transaction(async (tx) => {
            await tx.run({ sql: "INSERT INTO t (k) VALUES (?)", parameters: ["a"] });
            throw new Error("aborted");
          }),
        ).rejects.toThrow("aborted");
        const rows = await executor.all({ sql: "SELECT k FROM t", parameters: [], decode: (r) => String(r["k"]) });
        expect(rows).toEqual([]);
      } finally {
        await close();
      }
    });

    it("still runs a later statement after an earlier one throws partway through a serialized chain", async () => {
      const { executor, close } = await fixture.open();
      try {
        await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY)", parameters: [] });

        const failing = executor.run({ sql: "not valid sql", parameters: [] });
        const succeeding = executor.run({ sql: "INSERT INTO t (k) VALUES (?)", parameters: ["a"] });

        await expect(failing).rejects.toThrow();
        await succeeding;

        const rows = await executor.all({ sql: "SELECT k FROM t", parameters: [], decode: (r) => String(r["k"]) });
        expect(rows).toEqual(["a"]);
      } finally {
        await close();
      }
    });

    it("serializes two concurrent calls in issue order", async () => {
      const { executor, close } = await fixture.open();
      try {
        await executor.run({ sql: "CREATE TABLE t (k TEXT PRIMARY KEY, v INTEGER)", parameters: [] });
        await executor.run({ sql: "INSERT INTO t (k, v) VALUES ('a', 0)", parameters: [] });

        const write = executor.run({ sql: "UPDATE t SET v = 1 WHERE k = 'a'", parameters: [] });
        const read = executor.get({
          sql: "SELECT v FROM t WHERE k = 'a'",
          parameters: [],
          decode: (r) => Number(r["v"]),
        });
        await write;
        expect(await read).toBe(1);
      } finally {
        await close();
      }
    });
  });
}
