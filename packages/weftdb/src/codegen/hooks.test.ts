/**
 * `generateHooks`: decode/watch per table, relationship table handed to the
 * include runtime. Typechecked output: `fixtures/generated/hooks.ts`.
 */
import { describe, expect, it } from "vitest";

import { S, defineSchema } from "./dsl.ts";
import { generateHooks } from "./hooks.ts";

const schema = defineSchema({
  todos: S.collection(
    { id: S.string({ merge: "immutable" }), title: S.string() },
    { items: S.hasMany("items", "id", "todoId"), owner: S.hasOne("people", "title", S.rowUid) },
  ),
  items: S.collection({ todoId: S.string(), label: S.string() }),
  people: S.collection({ name: S.string() }),
});

const options = {
  clientModule: "weft/client",
  queryModule: "weft/client/query",
  databaseModule: "./database",
};

describe("generateHooks", () => {
  const output = generateHooks(schema, options);

  it("imports ExternalStore from the query module, not a framework", () => {
    expect(output).toContain('from "weft/client/query"');
    expect(output).not.toMatch(/from "react"/);
  });

  it("generates a decoded row type and a watch function per table", () => {
    expect(output).toContain("export interface TodosRow {");
    expect(output).toContain("readonly title: string;");
    expect(output).toContain("export function watchTodos<");
    expect(output).toContain("export interface ItemsRow {");
    expect(output).toContain("export function watchItems<");
    expect(output).toContain("  context: QueryContext,");
  });

  it("takes query and include as one options argument", () => {
    expect(output).toContain('options?: WatchOptions<WeftTables, Database, "todos", I>,');
    expect(output).not.toContain("query?: (qb:");
  });

  it("validates decoded fields against the declared type, not by casting", () => {
    expect(output).toContain('weftField(row, "todos", "title", "string", undefined)');
    expect(output).not.toMatch(/row\.fields\.get\([^)]*\) as /u);
    expect(output).toContain('weftField(row, "items", "label", "string", undefined)');
    expect(output).not.toContain("function weftField(");
  });

  it("builds the statement with the query builder, not SQL text", () => {
    expect(output).toContain(
      'compileOnlyKyselyWithDefaults<Database>(todosQueryDefaults, "todos", [{ column: "id", hasDefault: false }, { column: "title", hasDefault: false }])',
    );
    expect(output).toContain('.selectFrom("todos")');
    expect(output).toContain('.select("_weft_row_uid")');
    expect(output).not.toContain("compileOnlyKysely<Database>()");
    expect(output).not.toContain("SELECT _weft_row_uid FROM");
    expect(output).not.toContain("LIVENESS_STATE_COLUMN");
  });

  it("hands each table's relationships to the include runtime", () => {
    expect(output).toContain('items: { table: "items", many: true, localField: "id", foreignField: "todoId" },');
    expect(output).toContain(
      'owner: { table: "people", many: false, localField: "title", foreignField: "_weft_row_uid" },',
    );
    expect(output).toContain("return watchWithIncludes(context, weftTables,");
  });

  it("emits no per-relationship watch and no relationship module import", () => {
    expect(output).not.toMatch(/watch\w+With\w+/u);
    expect(output).not.toContain("./relationships");
    expect(output).not.toContain("combineExternalStores");
  });
});
