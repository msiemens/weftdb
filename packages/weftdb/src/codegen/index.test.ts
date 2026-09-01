/**
 * Structural check: DDL and runtime descriptor agree on table and column
 * names. Nothing else in this tree checks that statically.
 */
import { describe, expect, it } from "vitest";

import { S, defineSchema } from "./dsl.ts";
import { generateClientDdl, generateDatabaseTypes, lintAdditiveEvolution } from "./index.ts";
import { buildSchemaDescriptor } from "./runtime.ts";
import type { ScopeId } from "../core/protocol/index.ts";

const demoSchema = defineSchema({
  todos: S.collection({
    title: S.string(),
    notes: S.string({ merge: "diff3" }),
    done: S.boolean(),
    priority: S.number({ nullable: true }),
    status: S.enum(["open", "closed"]),
    tags: S.json<readonly string[]>(),
  }),
  events: S.eventLog({
    kind: S.string(),
  }),
});

describe("codegen", () => {
  it("generates client DDL naming every domain and internal column", () => {
    const ddl = generateClientDdl(demoSchema);
    for (const column of [
      // `_weft_row_uid` is protocol identity. No injected `id`: columns are
      // exactly those the table declared.
      "_weft_row_uid",
      "title",
      "notes",
      "_weft_relay_title",
      "_weft_relay_hlc_title",
      "_weft_relay_liveness_state",
      "_weft_relay_liveness_hlc",
      "_weft_row_server_seq",
      "_weft_tombstone_seq",
      "_weft_rev",
      "_weft_dirty",
      "_weft_liveness_state",
      "_weft_deleted_hlc",
    ]) {
      expect(ddl).toContain(`"${column}"`);
    }
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "todos"');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "events"');
    // Client tables have no outbox or sync_state.
    expect(ddl).not.toContain("outbox");
    expect(ddl).not.toContain("sync_state");
  });

  it("builds a schema descriptor whose column names match the DDL", () => {
    const descriptor = buildSchemaDescriptor(demoSchema, { scopeId: "scope-1" as ScopeId });
    const todos = descriptor.tables.find((t) => t.table === "todos");
    expect(todos).toBeDefined();
    expect(todos?.kind).toBe("collection");
    const events = descriptor.tables.find((t) => t.table === "events");
    expect(events?.kind).toBe("eventLog");
    const notes = todos?.fields.find((f) => f.field === "notes");
    expect(notes?.merge).toBe("diff3");
    expect(notes?.storage).toBe("text");
    const title = todos?.fields.find((f) => f.field === "title");
    expect(title?.column).toBe("title");
    const encoded = title?.codec.encode("hello");
    expect(encoded).toBeInstanceOf(Uint8Array);
    expect(title?.codec.decode(encoded as Uint8Array)).toBe("hello");
  });

  it("diff3 field codec is plain UTF-8, not JSON-quoted", () => {
    const descriptor = buildSchemaDescriptor(demoSchema, { scopeId: "scope-1" as ScopeId });
    const notes = descriptor.tables.find((t) => t.table === "todos")?.fields.find((f) => f.field === "notes");
    const bytes = notes?.codec.encode("plain text");
    expect(new TextDecoder().decode(bytes as Uint8Array)).toBe("plain text");
  });

  it("generates Database types including internal columns", () => {
    const types = generateDatabaseTypes(demoSchema);
    expect(types).toContain("_weft_row_uid: string;");
    expect(types).toContain('_weft_liveness_state: "live" | "deleted";');
    expect(types).toContain("tags: unknown;");
  });

  it("flags removed collections and changed enum values", () => {
    const next = defineSchema({
      todos: S.collection({
        title: S.string(),
        notes: S.string({ merge: "diff3" }),
        done: S.boolean(),
        priority: S.number({ nullable: true }),
        status: S.enum(["open", "closed", "archived"]),
        tags: S.json<readonly string[]>(),
      }),
    });
    const issues = lintAdditiveEvolution(demoSchema, next);
    expect(issues.some((issue) => issue.code === "removed_collection" && issue.path === "events")).toBe(true);
    expect(issues.some((issue) => issue.code === "changed_enum_values" && issue.path === "todos.status")).toBe(true);
  });

  it("rejects a diff3 field that is not a string", () => {
    expect(() =>
      defineSchema({
        bad: S.collection({
          amount: S.number({ merge: "diff3" }),
        }),
      }),
    ).toThrow(/diff3/);
  });
});
