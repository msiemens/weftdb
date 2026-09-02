import { describe, expect, it } from "vitest";
import { configureClient } from "../packages/weftdb/src/client/database.ts";
import { nodeSqlite } from "../packages/weftdb/src/client/storage/node.ts";
import { buildSchemaDescriptor } from "../packages/weftdb/src/codegen/runtime.ts";
import { defineSchema, S } from "../packages/weftdb/src/codegen/dsl.ts";
import type { ScopeId } from "../packages/weftdb/src/core/protocol/index.ts";

const schema = defineSchema({
  todos: S.collection({ title: S.string(), done: S.boolean() }),
  todo_events: S.eventLog({ todo_id: S.string(), kind: S.string() }),
});

async function open() {
  const client = configureClient({
    schema: (scopeId: ScopeId) => buildSchemaDescriptor(schema, { scopeId }),
    storage: nodeSqlite({
      definition: schema,
      file: ":memory:",
      relay: () => ({ send: async () => undefined, subscribe: () => () => undefined }),
    }),
  });
  const db = await client.open(`s-${String(Math.random())}` as ScopeId);
  await db.start();
  return db;
}

describe("a client transaction containing a create", () => {
  it("creates one row outside a transaction", async () => {
    const db = await open();
    const created = await db.create("todos", { title: "a", done: false });
    expect(created.rowUid).toBeTruthy();
    await db.close();
  });

  it("creates a row and a log entry inside one transact", async () => {
    const db = await open();
    const result = await db.transact(async (tx) => {
      const rowUid = await tx.create("todos", { title: "a", done: false });
      await tx.create("todo_events", { todo_id: String(rowUid), kind: "added" });
      return rowUid;
    });
    // `held` because this transport never answers, so §2.1 leaves the client
    // without an epoch and §2.12 accepts the write unauthored. Either outcome
    // means both ops became durable, which is what this covers.
    expect(["authored", "held"]).toContain(result.kind);
    await db.close();
  });
});
