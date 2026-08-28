// Bug: `persistScope` forgets a write is pending *before* it has been written. A failure
// part-way through the flush rolls the SQL transaction back but not the JS bookkeeping, so
// the writes that were already dropped from the pending set are never retried — the server
// keeps serving them from memory while the durable store will never hold them again.
//
// Rule violated: unlisted. §4.2 makes the server's SQLite tables the durable record of the
// scope, and §5.8's acknowledgment contract means the client has already been told these
// writes landed and has drained them from its outbox. Proposed as a new number:
//
//   §9.47  A write the server has acknowledged is either durable or still pending. A
//          failed flush leaves every unwritten record in the pending set, so the next flush
//          retries it; no acknowledged write is ever dropped from both memory's pending set
//          and the durable store.
//
// Origin: packages/weftdb/src/server/sqlite.ts:118-222 — the whole body of `persistScope`
// runs inside one `this.executor.transaction(...)`, and each branch does
// `this.touchedFields.delete(key)` / `this.touchedRows.delete(key)` immediately *before* its
// paired `this.executor.run(...)` (sqlite.ts:127/128, 135/136, 161/162, 169/170).
// `node-sqlite.ts`'s `transaction()` issues `ROLLBACK` and rethrows on any error, and
// nothing anywhere re-adds keys to the touched sets — the only writers are `index.ts`,
// which adds on mutation, and this method, which deletes. There is no reconciliation pass.
//
// Reachability is not exotic: `node-sqlite.ts` sets `journal_mode = WAL` and
// `synchronous = FULL` but never sets `busy_timeout`, so `SQLITE_BUSY` from any concurrent
// opener of the same file — a backup, a replica shipper, a second process — throws here, as
// do disk-full and IO errors. The failure does not self-heal: replaying the same op is
// refused `row_exists`, because the in-memory state was never rolled back either.
//
// This test injects the failure through the executor rather than generating it, because a
// mid-transaction storage fault is exactly the arrangement no honest generator over ops
// would reach — the trigger is not in the op space at all. The *space* it does generate is
// which write in the flush fails, which is the axis that matters.
//
// Reproduce:
//   pnpm test -- tests/bughunt-server-persistence.test.ts
//   WEFT_PROPERTY_SEED=1 pnpm test -- tests/bughunt-server-persistence.test.ts
// Shrunk counterexample: fail the first write of the flush; the record it was about to
// write is gone from `touchedFields` and absent from SQLite, and no later flush restores it.
import assert from "node:assert/strict";
import { test } from "vitest";
import fc from "fast-check";
import { DatabaseSync } from "node:sqlite";
import { rowId, scopeId, txnId, encodeHlc, deviceId, type WeftOp } from "weftdb/core";
import type { SqlExecutor } from "weftdb/shared";
import { SqliteWeftServer } from "weftdb/server/sqlite";
import { SCENARIO_RUNS } from "./property-model.ts";

const SCOPE = scopeId("persistence-scope");
const NOW = 1_700_000_000_000;

test("§9.47 a failed flush leaves the unwritten records pending, so a later flush still persists them", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 8 }), fc.integer({ min: 1, max: 3 }), (failAt, rowCount) => {
      const database = new DatabaseSync(":memory:");
      try {
        const executor = failingExecutor(database, failAt);
        const server = new SqliteWeftServer(executor.executor, () => NOW);

        const ops: WeftOp[] = [];
        for (let index = 0; index < rowCount; index += 1) {
          const row = rowId(`row-${index}`);
          const txn = txnId(`create-${index}`);
          const base = { scopeId: SCOPE, tableName: "tasks" as WeftOp["tableName"], rowId: row };
          ops.push(
            { ...base, kind: "create", hlc: stamp(index * 2), txnId: txn },
            {
              ...base,
              kind: "set",
              field: "title" as never,
              value: `title-${index}`,
              hlc: stamp(index * 2 + 1),
              txnId: txn,
            },
          );
        }

        // The push acknowledges the transactions, then the flush fails part-way.
        executor.armed = true;
        try {
          server.push(SCOPE, ops);
        } catch {
          // The storage fault surfaces; that on its own is fine and expected.
        }
        executor.armed = false;

        // Everything the server holds in memory is a write it acknowledged. Flushing again
        // with a healthy executor must make all of it durable. This is the rule: a fault
        // may delay durability, never cancel it.
        server.handshake({
          scopeId: SCOPE,
          deviceId: deviceId("flusher"),
          schemaHash: undefined as never,
          schemaVersion: 1,
          lastServerSeq: 0,
        });

        const stored = new Set(
          database
            .prepare("SELECT scope_id, table_name, row_id, field FROM fields")
            .all()
            .map((record) => {
              const row = record as Record<string, unknown>;
              return `${String(row["table_name"])}/${String(row["row_id"])}/${String(row["field"])}`;
            }),
        );

        const inMemory = [...server.fields.values()]
          .filter((field) => field.scopeId === SCOPE)
          .map((field) => `${String(field.tableName)}/${String(field.rowId)}/${String(field.field)}`);

        for (const key of inMemory) {
          assert.equal(
            stored.has(key),
            true,
            `${key} is live in the server's memory but was dropped from durable storage by a ` +
              `fault at write #${failAt}, and no later flush brought it back`,
          );
        }
      } finally {
        database.close();
      }
    }),
    { numRuns: SCENARIO_RUNS },
  );
});

/** Wraps a real executor so the `failAt`-th `run` inside an armed transaction throws. */
function failingExecutor(database: DatabaseSync, failAt: number): { executor: SqlExecutor; armed: boolean } {
  const state = { armed: false, runs: 0 };
  const executor: SqlExecutor = {
    all: (statement) =>
      database
        .prepare(statement.sql)
        .all(...(statement.parameters as never[]))
        .map((row) => statement.decode(row as never)),
    get: (statement) => {
      const row = database.prepare(statement.sql).get(...(statement.parameters as never[]));
      return row === undefined ? undefined : statement.decode(row);
    },
    run: (statement) => {
      if (state.armed) {
        state.runs += 1;
        if (state.runs === failAt) throw new Error("simulated SQLITE_BUSY");
      }
      database.prepare(statement.sql).run(...(statement.parameters as never[]));
    },
    transaction: (body) => {
      database.exec("BEGIN");
      try {
        const result = body();
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return {
    executor,
    get armed() {
      return state.armed;
    },
    set armed(value: boolean) {
      state.armed = value;
      state.runs = 0;
    },
  };
}

function stamp(counter: number): ReturnType<typeof encodeHlc> {
  return encodeHlc({ wallMs: NOW, counter, deviceId: deviceId("persistence-device") });
}
