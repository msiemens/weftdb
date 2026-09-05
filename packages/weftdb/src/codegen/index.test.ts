/**
 * Structural check: DDL and runtime descriptor agree on table and column
 * names. Nothing else in this tree checks that statically.
 */
import { describe, expect, it } from "vitest";
import { Temporal } from "@js-temporal/polyfill";

import { S, defineSchema } from "./dsl.ts";
import {
  generateClientAddMissingColumnDdl,
  generateClientBinding,
  generateClientDdl,
  generateClientIndexDdl,
  generateDatabaseTypes,
  lintAdditiveEvolution,
} from "./index.ts";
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
  events: S.log({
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
      "_weft_present_title",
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

  it("declares _weft_present_<field> as a NOT NULL 0/1 flag, one per field", () => {
    const ddl = generateClientDdl(demoSchema);
    expect(ddl).toContain(`"_weft_present_title" INTEGER NOT NULL DEFAULT 0 CHECK ("_weft_present_title" IN (0,1))`);
    expect(ddl).toContain("_weft_present_notes");
    expect(ddl).toContain("_weft_present_done");
    expect(ddl).toContain("_weft_present_priority");
    expect(ddl).toContain("_weft_present_status");
    expect(ddl).toContain("_weft_present_tags");
    // §2.10 is a per-field state; a table-wide flag could not tell which
    // field of a multi-field row is absent.
    expect(ddl).not.toContain('"_weft_relay_present"');
  });

  it("adds a missing _weft_present_<field> column via ALTER TABLE, for an existing database", () => {
    const existingColumns = new Set([
      "_weft_row_uid",
      "title",
      "notes",
      "done",
      "priority",
      "status",
      "tags",
      "_weft_relay_title",
      "_weft_relay_hlc_title",
      "_weft_relay_notes",
      "_weft_relay_hlc_notes",
      "_weft_relay_done",
      "_weft_relay_hlc_done",
      "_weft_relay_priority",
      "_weft_relay_hlc_priority",
      "_weft_relay_status",
      "_weft_relay_hlc_status",
      "_weft_relay_tags",
      "_weft_relay_hlc_tags",
      "_weft_relay_liveness_state",
      "_weft_relay_liveness_hlc",
      "_weft_row_server_seq",
      "_weft_tombstone_seq",
      "_weft_rev",
      "_weft_dirty",
      "_weft_liveness_state",
      "_weft_deleted_hlc",
    ]);
    const statements = generateClientAddMissingColumnDdl("todos", demoSchema.collections["todos"], existingColumns);
    expect(statements).toHaveLength(6);
    expect(statements).toContain(
      `ALTER TABLE "todos" ADD COLUMN "_weft_present_title" INTEGER NOT NULL DEFAULT 0 CHECK ("_weft_present_title" IN (0,1));`,
    );
  });

  it("keeps index DDL out of generateClientDdl and generateClientAddMissingColumnDdl alike", () => {
    const indexed = defineSchema({
      todos: S.collection({ title: S.string({ index: true }) }),
    });
    expect(generateClientDdl(indexed)).not.toContain("CREATE INDEX");
    const statements = generateClientAddMissingColumnDdl("todos", indexed.collections["todos"], new Set());
    expect(statements.every((sql) => !sql.includes("CREATE INDEX"))).toBe(true);
  });

  it("generateClientIndexDdl covers the fixed liveness index and every index: true field", () => {
    const indexed = defineSchema({
      todos: S.collection({
        title: S.string({ index: true }),
        notes: S.string(),
      }),
    });
    const ddl = generateClientIndexDdl(indexed);
    expect(ddl).toContain(
      'CREATE INDEX IF NOT EXISTS "todos__weft_liveness_state" ON "todos" ("_weft_liveness_state")',
    );
    expect(ddl).toContain('CREATE INDEX IF NOT EXISTS "todos_title" ON "todos" ("title")');
    expect(ddl).not.toContain("todos_notes");
  });

  it("builds a schema descriptor whose column names match the DDL", () => {
    const descriptor = buildSchemaDescriptor(demoSchema, { scopeId: "scope-1" as ScopeId });
    const todos = descriptor.tables.find((t) => t.table === "todos");
    expect(todos).toBeDefined();
    expect(todos?.kind).toBe("collection");
    const events = descriptor.tables.find((t) => t.table === "events");
    expect(events?.kind).toBe("log");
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
    // The Kysely column type stays `0 | 1`, not widened for absence: SQL has
    // no `undefined`, only the decoded row shape admits a third state.
    expect(types).toContain("_weft_present_title: 0 | 1;");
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

describe("S.rank", () => {
  it("declares a plain lww string field, indexed, with no merge option to override", () => {
    const ranked = defineSchema({
      items: S.collection({
        listId: S.string(),
        rank: S.rank({ scope: "listId" }),
      }),
    });
    const field = ranked.collections["items"]?.fields["rank"];
    expect(field?.type).toBe("string");
    expect(field?.merge).toBe("lww");
    expect(field?.nullable).toBe(false);
    expect(field?.index).toBe(true);
    expect(field?.rank).toEqual({ scope: "listId" });
  });

  it("rejects a scope field the collection does not declare", () => {
    expect(() =>
      defineSchema({
        items: S.collection({
          rank: S.rank({ scope: "listId" }),
        }),
      }),
    ).toThrow(/listId/);
  });

  it("rejects a rank field scoped by itself", () => {
    expect(() =>
      defineSchema({
        items: S.collection({
          rank: S.rank({ scope: "rank" }),
        }),
      }),
    ).toThrow(/scopes its rank by itself/);
  });

  it("emits one composite (scope, rank) index, not a single-column index on either field", () => {
    const ranked = defineSchema({
      items: S.collection({
        listId: S.string(),
        rank: S.rank({ scope: "listId" }),
      }),
    });
    const ddl = generateClientIndexDdl(ranked);
    expect(ddl).toContain('CREATE INDEX IF NOT EXISTS "items_listId_rank" ON "items" ("listId", "rank")');
    expect(ddl).not.toContain('"items_rank"');
    expect(ddl).not.toContain('"items_listId"');
  });

  /**
   * `generateClientIndexDdl` filtering `field.rank === undefined` out of the
   * single-column pass is what keeps this from also emitting `items_rank`;
   * dropping that filter turns this red.
   */
  it("does not emit a redundant single-column index for the rank field", () => {
    const ranked = defineSchema({
      items: S.collection({
        listId: S.string(),
        rank: S.rank({ scope: "listId" }),
      }),
    });
    const statements = generateClientIndexDdl(ranked)
      .split("\n\n")
      .filter((statement) => statement.includes("CREATE INDEX"));
    expect(statements).toHaveLength(2);
  });

  it("refuses a rank field's composite index name colliding with another field's single-column index", () => {
    expect(() =>
      defineSchema({
        items: S.collection({
          a: S.string(),
          b: S.rank({ scope: "a" }),
          a_b: S.string({ index: true }),
        }),
      }),
    ).toThrow(/items_a_b/);
  });
});

describe("S.date", () => {
  const dateSchema = defineSchema({
    notes: S.collection({
      archivedAt: S.date({ nullable: true }),
    }),
  });

  it("stays a TEXT-backed string column in the Kysely Database type", () => {
    const types = generateDatabaseTypes(dateSchema);
    expect(types).toContain("archivedAt: string | null;");
    expect(types).not.toContain("Temporal");
  });

  it("decodes to Temporal.Instant in the generated application row type", () => {
    const client = generateClientBinding(dateSchema, {
      clientModule: "weftdb/client",
      runtimeModule: "weftdb/schema",
      schemaModule: "./schema.ts",
    });
    expect(client).toContain("archivedAt: Temporal.Instant | null | undefined;");
    expect(client).toContain("type Temporal");
  });

  it("rejects a diff3 date field, the same restriction S.rank relies on for its own field", () => {
    expect(() =>
      defineSchema({
        notes: S.collection({
          archivedAt: S.date({ merge: "diff3" }),
        }),
      }),
    ).toThrow(/diff3/);
  });

  it("field codec encodes a Temporal.Instant deterministically and decodes it back", () => {
    const descriptor = buildSchemaDescriptor(dateSchema, { scopeId: "scope-1" as ScopeId });
    const archivedAt = descriptor.tables[0]?.fields.find((f) => f.field === "archivedAt");
    const instant = Temporal.Instant.from("2024-01-01T00:00:00Z");
    const sameInstantByOtherPath = Temporal.Instant.fromEpochMilliseconds(instant.epochMilliseconds);

    const encoded = archivedAt?.codec.encode(instant);
    expect(encoded).toBeInstanceOf(Uint8Array);
    expect(archivedAt?.codec.decode(encoded as Uint8Array)).toBeInstanceOf(Temporal.Instant);
    expect((archivedAt?.codec.decode(encoded as Uint8Array) as Temporal.Instant).equals(instant)).toBe(true);

    // §4.6 duplicate detection is decided bytewise, so two `Temporal.Instant`
    // instances for the same point in time must encode identically.
    expect(archivedAt?.codec.encode(sameInstantByOtherPath)).toEqual(encoded);
  });
});
