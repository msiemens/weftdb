/**
 * `generateHooks`: decode/watch per table, joined store per relationship.
 * Typechecked output: `fixtures/generated/hooks.ts`.
 */
import { describe, expect, it } from "vitest";

import { S, defineSchema } from "./dsl.ts";
import { generateHooks } from "./hooks.ts";

const schema = defineSchema({
  todos: S.collection(
    // `id` is declared, not injected: a relationship's local field must be a
    // field the collection has.
    { id: S.string({ merge: "immutable" }), title: S.string() },
    { items: S.hasMany("items", "id", "todoId") },
  ),
  items: S.collection({ todoId: S.string(), label: S.string() }),
});

describe("generateHooks", () => {
  const output = generateHooks(schema, {
    clientModule: "weft/client",
    queryModule: "weft/client/query",
    databaseModule: "./database",
    relationshipsModule: "./relationships",
  });

  it("imports ExternalStore from the query module, not a framework", () => {
    expect(output).toContain('from "weft/client/query"');
    expect(output).not.toMatch(/from "react"/);
  });

  /**
   * A caller's ordering has to win. Kysely appends each `orderBy`, so ordering
   * by the uid before handing the builder over made every narrowing's
   * `.orderBy(...)` a tiebreak of a value that is already unique, which is to
   * say it did nothing at all.
   */
  it("orders by the row uid after the narrowing, not before it", () => {
    expect(output).toContain("const narrowed = narrow === undefined ? base : narrow(base);");
    expect(output).toContain('query: narrowed.orderBy("_weft_row_uid").compile(),');
    expect(output).not.toContain('.select("_weft_row_uid")\n    .orderBy("_weft_row_uid")');
  });

  it("generates a decoded row type and a watch function per table", () => {
    expect(output).toContain("export interface TodosRow {");
    expect(output).toContain("readonly title: string;");
    expect(output).toContain("export function watchTodos(");
    expect(output).toContain("export interface ItemsRow {");
    expect(output).toContain("export function watchItems(");
    // `context` is the row source. Naming it `query` would collide with the
    // optional narrowing argument.
    expect(output).toContain("  context: QueryContext,");
  });

  /**
   * A generated row type promises what the columns hold. Casting
   * `ReadonlyMap<FieldName, unknown>` entries asserts that instead of checking.
   */
  it("validates decoded fields against the declared type, not by casting", () => {
    expect(output).toContain('weftField(row, "todos", "title", "string", false, null, undefined)');
    expect(output).not.toMatch(/row\.fields\.get\([^)]*\) as /u);
    expect(output).toContain('weftField(row, "items", "label", "string", false, null, undefined)');
    // §2.10 absence: read-time default, then undefined if nullable, else
    // error (the row type would otherwise lie about that row).
    expect(output).toContain("row.fields.has(field as FieldName)");
    expect(output).toContain("if (fallback !== undefined) return fallback;");
    expect(output).toContain("if (nullable) return undefined;");
    // A stored null is a distinct, present value: no default, and only null
    // (not undefined) when nullable.
    expect(output).toContain("if (nullable) return null;");
    expect(output).toContain("throw new TypeError(");
  });

  it("passes caller narrowing to the builder, typed against Database", () => {
    expect(output).toContain('import type { Database } from "./database";');
    expect(output).toContain('query?: (qb: RowUidQuery<Database, "todos">) => RowUidQuery<Database, "todos">');
    // The unfiltered statement stays shared, so plain consumers watch one.
    expect(output).toContain("const todosQuery = todosQueryFor();");
  });

  /**
   * Registers the statement instead of reading the loaded-row cache, so the
   * hook matches over `WorkerMirror` (cache holds only watched rows) as over
   * in-process `RowCache`.
   */
  it("builds the statement with the query builder, not SQL text", () => {
    expect(output).toContain("compileOnlyKyselyWithDefaults<Database>(todosQueryDefaults)");
    expect(output).toContain('.selectFrom("todos")');
    expect(output).toContain('.select("_weft_row_uid")');
    expect(output).toContain("mapExternalStore(useWeftQuerySnapshot(context, statement), decodeTodosRow)");
    expect(output).not.toContain("useWeftRows");
    // §2.10: the builder always carries its table's defaults, so an
    // application cannot compile a predicate that disagrees with a decoded row.
    expect(output).not.toContain("compileOnlyKysely<Database>()");
    // No hand-written SQL, including no liveness filter: `LivenessTransformer`
    // injects that into every selected table, so a copy here would drift.
    expect(output).not.toContain("SELECT _weft_row_uid FROM");
    expect(output).not.toContain("LIVENESS_STATE_COLUMN");
  });

  it("generates a joined hook that imports the relationship helper", () => {
    expect(output).toContain('import { todos_itemsRelation } from "./relationships";');
    expect(output).toContain(
      "export function watchTodosWithItems(context: QueryContext): ExternalStore<readonly (TodosRow & { readonly items: readonly ItemsRow[] })[]> {",
    );
    expect(output).toContain("const related = todos_itemsRelation(targets);");
  });

  it("omits the relationships import when the schema declares none", () => {
    const noRelations = defineSchema({ notes: S.collection({ body: S.string() }) });
    const generated = generateHooks(noRelations, {
      clientModule: "weft/client",
      queryModule: "weft/client/query",
      databaseModule: "./database",
      relationshipsModule: "./relationships",
    });
    expect(generated).not.toContain("./relationships");
    expect(generated).not.toMatch(/watchNotesWith/);
  });
});
