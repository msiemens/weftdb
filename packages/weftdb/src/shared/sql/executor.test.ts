/**
 * The async SQL port over one connection. These cover the order queued
 * statements reach it in, what a transaction excludes while it is open, and
 * what an error leaves behind.
 */
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  asyncSqlExecutor,
  serializeAsyncSql,
  type AsyncSqlExecutor,
  type AsyncSqlStatements,
} from "weftdb/shared/sql/executor";
import { openSqliteExecutor } from "weftdb/relay/storage/node-sqlite";

test("queued statements reach the connection in call order when it answers out of order", async () => {
  const backend = outOfOrderBackend();
  const executor = serializeAsyncSql(backend.statements, () => undefined);

  await Promise.all([
    executor.run({ sql: "first", parameters: [] }),
    executor.all({ sql: "second", parameters: [], decode: () => null }),
    executor.run({ sql: "third", parameters: [] }),
  ]);

  assert.deepEqual(backend.log, ["first", "second", "third"], "the connection saw its own timings, not the queue");
});

test("a write from outside is not swept into a transaction that rolls back", async () => {
  using database = openSqliteExecutor(":memory:");
  const executor = asyncSqlExecutor(database);
  await executor.run({ sql: "CREATE TABLE probe (value TEXT)", parameters: [] });

  // Held across a macrotask so the write from outside is issued while BEGIN is open.
  const inside = signal();
  const held = signal();
  const rolling = executor
    .transaction(async (tx) => {
      await tx.run({ sql: "INSERT INTO probe (value) VALUES (?)", parameters: ["rolled back"] });
      inside.fire();
      await held.reached;
      throw new Error("refused");
    })
    .then(
      () => "committed",
      () => "rolled back",
    );

  await inside.reached;
  const outside = executor.run({ sql: "INSERT INTO probe (value) VALUES (?)", parameters: ["outside"] });
  held.fire();

  assert.equal(await rolling, "rolled back");
  await outside;
  assert.deepEqual(await values(executor), ["outside"], "a write from outside was rolled back with somebody else's");
});

test("a read from outside answers only once the transaction in flight has settled", async () => {
  using database = openSqliteExecutor(":memory:");
  const executor = asyncSqlExecutor(database);
  await executor.run({ sql: "CREATE TABLE probe (value TEXT)", parameters: [] });

  const inside = signal();
  const held = signal();
  const order: string[] = [];
  const writing = executor
    .transaction(async (tx) => {
      await tx.run({ sql: "INSERT INTO probe (value) VALUES (?)", parameters: ["rolled back"] });
      inside.fire();
      await held.reached;
      throw new Error("refused");
    })
    .catch(() => order.push("transaction"));

  await inside.reached;
  const reading = values(executor).then((rows) => {
    order.push("read");
    return rows;
  });
  held.fire();

  await writing;
  assert.deepEqual(await reading, [], "a read answered from a state that was rolled back");
  assert.deepEqual(order, ["transaction", "read"], "a read ran alongside the transaction rather than after it");
});

test("a nested transaction runs inside the one that holds it", async () => {
  using database = openSqliteExecutor(":memory:");
  const executor = asyncSqlExecutor(database);
  await executor.run({ sql: "CREATE TABLE probe (value TEXT)", parameters: [] });

  await assert.rejects(() =>
    executor.transaction(async (outer) => {
      await outer.run({ sql: "INSERT INTO probe (value) VALUES (?)", parameters: ["outer"] });
      await outer.transaction(async (inner) => {
        await inner.run({ sql: "INSERT INTO probe (value) VALUES (?)", parameters: ["inner"] });
      });
      throw new Error("refused");
    }),
  );

  assert.deepEqual(await values(executor), [], "the inner write committed on its own");

  await executor.run({ sql: "INSERT INTO probe (value) VALUES (?)", parameters: ["after"] });
  assert.deepEqual(await values(executor), ["after"]);
});

test("an error reaches the caller unchanged and the connection keeps taking statements", async () => {
  using database = openSqliteExecutor(":memory:");
  const executor = asyncSqlExecutor(database);
  await executor.run({ sql: "CREATE TABLE probe (value TEXT)", parameters: [] });

  // Compared by identity, because a rethrown copy would lose what the caller threw.
  const refused = new Error("refused");
  await assert.rejects(
    executor.transaction(() => {
      throw refused;
    }),
    (error: unknown) => error === refused,
  );

  await assert.rejects(
    executor.run({ sql: "INSERT INTO absent (value) VALUES (?)", parameters: ["x"] }),
    /absent/u,
    "a statement the connection refused resolved anyway",
  );

  await executor.run({ sql: "INSERT INTO probe (value) VALUES (?)", parameters: ["after"] });
  assert.deepEqual(await values(executor), ["after"], "the queue stalled behind a rejection");
});

/**
 * A connection whose later calls answer sooner than its earlier ones. Anything
 * this records in call order was ordered by the queue and not by the timings.
 */
function outOfOrderBackend(): { readonly statements: AsyncSqlStatements; readonly log: readonly string[] } {
  const log: string[] = [];
  let pending = 3;
  const finish = async (sql: string): Promise<void> => {
    pending -= 1;
    await new Promise((resolve) => setTimeout(resolve, pending * 25));
    log.push(sql);
  };
  return {
    log,
    statements: {
      all: async (statement) => {
        await finish(statement.sql);
        return [];
      },
      get: async (statement) => {
        await finish(statement.sql);
        return undefined;
      },
      run: async (statement) => finish(statement.sql),
    },
  };
}

/** Small barrier used to order concurrent executor calls deterministically. */
function signal(): { readonly reached: Promise<void>; fire: () => void } {
  let fire = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { reached, fire: () => fire() };
}

async function values(executor: AsyncSqlExecutor): Promise<readonly string[]> {
  return executor.all<string>({
    sql: "SELECT value FROM probe ORDER BY rowid",
    parameters: [],
    decode: (row) => String(row["value"]),
  });
}
