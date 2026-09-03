/**
 * Checks the DDL against SQLite, the emitted TypeScript against the packages
 * it imports, and the names the DSL refuses before either is generated.
 */
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import ts from "typescript";
import {
  generateClientDdl,
  generateClientIndexDdl,
  generateDatabaseTypes,
  generateRelationshipHelpers,
  lintAdditiveEvolution,
} from "weftdb/codegen";
import { generate } from "weftdb/codegen/generate";
import { defineSchema, S, schemaHash, type SchemaDefinition } from "weftdb/schema";
import { asyncSqlExecutor, type SqlExecutor } from "weftdb/shared/sql/executor";
import { openSqliteExecutor } from "weftdb/relay/storage/node-sqlite";
import { splitSql } from "#root/packages/weftdb/src/shared/sql/ddl.ts";
import { installClientSchema } from "#root/packages/weftdb/src/client/persistence/sqlite.ts";

/** The specifiers an application generates against, so the output is compiled as it ships. */
const MODULES = {
  clientModule: "weftdb/client",
  runtimeModule: "weftdb/schema",
  schemaModule: "./schema.ts",
  queryModule: "weftdb/client/query",
};

// ===========================================================================
// Client DDL
// ===========================================================================

test("a field the schema marks indexed gets an index of its own, and no other field does", () => {
  const schema = defineSchema({
    todos: S.collection({ title: S.string(), done: S.boolean({ index: true }) }),
  });

  expect(splitSql(generateClientDdl(schema)).some((statement) => statement.startsWith("CREATE INDEX"))).toBe(false);
  expect(splitSql(generateClientIndexDdl(schema))).toEqual([
    'CREATE INDEX IF NOT EXISTS "todos__weft_liveness_state" ON "todos" ("_weft_liveness_state")',
    'CREATE INDEX IF NOT EXISTS "todos_done" ON "todos" ("done")',
  ]);
});

test("an index is invisible to the schema hash, so adding one syncs no differently", () => {
  const plain = defineSchema({ todos: S.collection({ title: S.string(), done: S.boolean() }) });
  const indexed = defineSchema({ todos: S.collection({ title: S.string(), done: S.boolean({ index: true }) }) });

  expect(schemaHash(indexed)).toBe(schemaHash(plain));
  expect(lintAdditiveEvolution(plain, indexed), "adding an index was reported as a schema change").toEqual([]);
});

test("the columns SQLite ends up with are the columns the Database type declares", () => {
  const schema = defineSchema({
    todos: S.collection({ title: S.string(), done: S.boolean(), priority: S.number({ nullable: true }) }),
    todo_events: S.eventLog({ kind: S.string() }),
  });

  using database = new DatabaseSync(":memory:");
  database.exec(generateClientDdl(schema));

  const declared = declaredColumns(generateDatabaseTypes(schema));
  expect([...declared.keys()]).toEqual(["todos", "todo_events"]);
  for (const [table, columns] of declared) {
    // Order differs by emitter and means nothing to either; the column set is
    // what a compiled statement stands or falls on.
    expect(
      [...installedColumns(database, table)].sort(),
      `${table} was installed with other columns than it is typed with`,
    ).toEqual([...columns].sort());
  }
});

test("a domain column takes no value at all, because a field omitted from create is absent", () => {
  const schema = defineSchema({ todos: S.collection({ title: S.string(), done: S.boolean() }) });

  using database = new DatabaseSync(":memory:");
  database.exec(generateClientDdl(schema));

  // §2.10: an omitted create field is ABSENT, so NOT NULL would refuse a
  // protocol-legal row before the reader ever applies a default.
  expect(() => database.exec(`INSERT INTO "todos" ("_weft_row_uid") VALUES ('row-1')`)).not.toThrow();
});

test("an enum column refuses a value the schema does not list", () => {
  const schema = defineSchema({
    todos: S.collection({
      status: S.enum(["open", "doing", "done"]),
      priority: S.enum(["low", "high"], { nullable: true }),
    }),
  });

  using database = new DatabaseSync(":memory:");
  database.exec(generateClientDdl(schema));

  const insert = (status: string, priority: string | null): void => {
    database
      .prepare(`INSERT INTO "todos" ("_weft_row_uid", "status", "priority") VALUES (?, ?, ?)`)
      .run(`row-${status}-${String(priority)}`, status, priority);
  };

  expect(() => insert("doing", "low")).not.toThrow();
  expect(() => insert("doing", null)).not.toThrow();
  expect(() => insert("shipped", null)).toThrow(/CHECK constraint failed/u);
  expect(() => insert("open", "urgent")).toThrow(/CHECK constraint failed/u);
});

test("two column names SQLite tells apart stay two columns", () => {
  const schema = defineSchema({ notes: S.collection({ Ä: S.string(), ä: S.string() }) });

  using database = new DatabaseSync(":memory:");
  database.exec(generateClientDdl(schema));

  expect(installedColumns(database, "notes")).toContain("Ä");
  expect(installedColumns(database, "notes")).toContain("ä");
});

// ===========================================================================
// Schema evolution
// ===========================================================================

test("evolution lint names every non-additive change and nothing else", () => {
  const from = defineSchema(
    {
      tasks: S.collection({
        title: S.string(),
        status: S.string({ nullable: true }),
        notes: S.string({ merge: "diff3" }),
        dropped: S.string(),
      }),
      archive: S.collection({ title: S.string() }),
    },
    1,
  );
  const to = defineSchema(
    {
      tasks: S.collection({
        title: S.number(),
        status: S.string(),
        notes: S.string(),
        added: S.string(),
      }),
    },
    2,
  );

  expect(lintAdditiveEvolution(from, to).map((issue) => `${issue.code} ${issue.path}`)).toEqual([
    "required_field_without_default tasks.added",
    "changed_field_type tasks.title",
    "field_became_required tasks.status",
    "changed_field_merge tasks.notes",
    "removed_field tasks.dropped",
    "removed_collection archive",
  ]);
});

test("a field a later version adds is additive when it is nullable or has a default", () => {
  const from = defineSchema({ tasks: S.collection({ title: S.string() }) }, 1);
  const to = defineSchema(
    {
      tasks: S.collection({
        title: S.string(),
        assignee: S.string({ nullable: true }),
        points: S.number({ default: 0 }),
      }),
    },
    2,
  );

  expect(lintAdditiveEvolution(from, to)).toEqual([]);
});

test("installing a later schema adds its new column and leaves an existing one as it was", async () => {
  const before = defineSchema({ tasks: S.collection({ count: S.number() }) }, 1);
  const after = defineSchema({ tasks: S.collection({ count: S.string(), label: S.string({ nullable: true }) }) }, 2);

  using executor = openSqliteExecutor(":memory:");
  const async = asyncSqlExecutor(executor);
  await installClientSchema(async, before);
  expect(declaredType(executor, "tasks", "count"), "the first install is already wrong").toBe("INTEGER");

  await installClientSchema(async, after);

  expect(
    declaredType(executor, "tasks", "count"),
    "reconciliation migrated the column, so the schema-changes guide now understates what is safe",
  ).toBe("INTEGER");
  expect(declaredType(executor, "tasks", "label"), "an added column never reached the installed table").toBe("TEXT");
  expect(lintAdditiveEvolution(before, after).map((issue) => issue.code)).toEqual(["changed_field_type"]);
});

// ===========================================================================
// Names the schema refuses
// ===========================================================================

test("names SQLite folds together are refused where the schema declares them", () => {
  expect(() => defineSchema({ todos: S.collection({ title: S.string(), Title: S.string() }) })).toThrow(
    /todos\.title and todos\.Title are one column to SQLite/u,
  );
  expect(() => defineSchema({ todos: S.collection({ _WEFT_rev: S.number() }) })).toThrow(
    /todos\._WEFT_rev uses reserved _weft_ prefix/u,
  );
  expect(() =>
    defineSchema({ todos: S.collection({ title: S.string() }), toDos: S.collection({ body: S.string() }) }),
  ).toThrow(/collections "todos" and "toDos" are one table to SQLite/u);
  expect(() => defineSchema({ _Weft_rows: S.collection({ title: S.string() }) })).toThrow(
    /collection "_Weft_rows" uses the reserved _weft_ table-name prefix/u,
  );
});

test("an index name that is already a table, or already another index, is refused before the DDL runs", () => {
  expect(() =>
    defineSchema({ a: S.collection({ b: S.string({ index: true }) }), a_b: S.collection({ c: S.string() }) }),
  ).toThrow(/the index on a\.b is named "a_b", which is already the table "a_b"/u);

  expect(() =>
    defineSchema({
      a: S.collection({ b_c: S.string({ index: true }) }),
      a_b: S.collection({ c: S.string({ index: true }) }),
    }),
  ).toThrow(/the indexes on a\.b_c and a_b\.c are both named "a_b_c"/u);
});

test("two collections that would generate one type name are refused", () => {
  const colliding = defineSchema({
    "todo-items": S.collection({ title: S.string() }),
    todo_items: S.collection({ title: S.string() }),
  });

  expect(() => generateDatabaseTypes(colliding)).toThrow(/generate the same name \(TodoItems\)/u);
  expect(() => generate(colliding, MODULES)).toThrow(/generate the same name \(TodoItems\)/u);
});

test("two relationships that would generate one helper name are refused", () => {
  const colliding = defineSchema({
    a_b: S.collection({ id: S.string() }, { c: S.hasOne("x", "id", "id") }),
    a: S.collection({ id: S.string() }, { b_c: S.hasOne("x", "id", "id") }),
    x: S.collection({ id: S.string() }),
  });

  expect(() => generateRelationshipHelpers(colliding)).toThrow(/generate the same name \(a_b_cRelation\)/u);
  expect(() => generate(colliding, MODULES)).toThrow(/generate the same name \(a_b_cRelation\)/u);
});

test("a relationship is refused unless all three of its names resolve", () => {
  expect(() =>
    defineSchema({
      projects: S.collection({ id: S.string() }, { issues: S.hasMany("issus" as "issues", "id", "project_id") }),
      issues: S.collection({ project_id: S.string() }),
    }),
  ).toThrow(/projects\.issues joins to "issus", which this schema does not define/u);

  expect(() =>
    defineSchema({
      projects: S.collection({ name: S.string() }, { issues: S.hasMany("issues", "idd" as "name", "project_id") }),
      issues: S.collection({ project_id: S.string() }),
    }),
  ).toThrow(/projects\.issues joins on projects\."idd", which projects does not declare/u);

  expect(() =>
    defineSchema({
      projects: S.collection(
        { name: S.string() },
        { issues: S.hasMany("issues", "name", "projct_id" as "project_id") },
      ),
      issues: S.collection({ project_id: S.string() }),
    }),
  ).toThrow(/projects\.issues joins on issues\."projct_id", which issues does not declare/u);

  // A name every object inherits is not a name the collection declares.
  expect(() =>
    defineSchema({
      projects: S.collection({ name: S.string() }, { issues: S.hasMany("issues", "toString" as "name", "project_id") }),
      issues: S.collection({ project_id: S.string() }),
    }),
  ).toThrow(/which projects does not declare/u);

  expect(() =>
    defineSchema({
      projects: S.collection(
        { id: S.string(), parent_id: S.string() },
        { children: S.hasMany("projects", "id", "parent_id") },
      ),
    }),
  ).not.toThrow();
});

test("an enum cannot be declared with a value twice", () => {
  expect(() => S.enum(["open", "open"])).toThrow(/repeat/u);
});

test("a json type that has to be imported has to be an identifier", () => {
  expect(() => S.json({ as: "readonly string[]", from: "./types.ts" })).toThrow(/single identifier/u);
  expect(() => S.json({ as: "  ", from: "./types.ts" })).toThrow(/cannot be empty/u);
  expect(() => S.json({ as: "Record<string, number>" })).not.toThrow();
});

test("two json types cannot share a name unless they share a module", () => {
  const colliding = defineSchema({
    cards: S.collection({ label: S.json({ as: "Label", from: "./cards.ts" }) }),
    tickets: S.collection({ label: S.json({ as: "Label", from: "./tickets.ts" }) }),
  });
  expect(() => generateDatabaseTypes(colliding)).toThrow(/both named "Label"/u);

  const shared = defineSchema({
    cards: S.collection({ label: S.json({ as: "Label", from: "./types.ts" }) }),
    tickets: S.collection({ label: S.json({ as: "Label", from: "./types.ts" }) }),
  });
  expect(generateDatabaseTypes(shared).split("\n").filter(isImportLine)).toEqual([
    'import type { Label } from "./types.ts";',
  ]);
});

test("the wire schema is what the hash is taken over, and it has not moved", () => {
  const schema = defineSchema({
    projects: S.collection({ id: S.string() }, { issues: S.hasMany("issues", "id", "project_id") }),
    issues: S.collection(
      { project_id: S.string(), status: S.enum(["open", "closed"]) },
      { project: S.hasOne("projects", "project_id", "id") },
    ),
  });

  expect(schemaHash(schema)).toBe("96cef6947fc2277f1ff9ca12603c2d575fd94a9411496754080635400efa4a0b");
});

// ===========================================================================
// Relationship helpers
// ===========================================================================

const JOINED = defineSchema({
  projects: S.collection({ id: S.string() }, { issues: S.hasMany("issues", "id", "project_id") }),
  issues: S.collection(
    { id: S.string(), project_id: S.string(), title: S.string() },
    { project: S.hasOne("projects", "project_id", "id") },
  ),
});

interface ProjectRow {
  readonly id: string;
}

interface IssueRow {
  readonly id: string;
  readonly project_id: string;
  readonly title: string;
}

type IssuesOfProject = (targets: readonly IssueRow[]) => (source: { readonly id: string }) => readonly IssueRow[];
type ProjectOfIssue = (
  targets: readonly ProjectRow[],
) => (source: { readonly project_id: string }) => ProjectRow | undefined;

const PROJECTS: readonly ProjectRow[] = [{ id: "p1" }, { id: "p2" }];

const ISSUES: readonly IssueRow[] = [
  { id: "i1", project_id: "p1", title: "Shuttle stalls" },
  { id: "i2", project_id: "p1", title: "Tension drifts" },
  { id: "i3", project_id: "p2", title: "Re-thread the beam" },
];

test("a relationship result is the row type of the collection it names", () => {
  const relationships = generateRelationshipHelpers(JOINED);

  expect(relationships).toMatch(
    /export type ProjectsIssuesResult<Target = Database\["issues"\]> = readonly Target\[\];/u,
  );
  expect(relationships).toMatch(
    /export type IssuesProjectResult<Target = Database\["projects"\]> = Target \| undefined;/u,
  );
  // `database.ts` is an ordinary source file, so the specifier names its extension.
  expect(relationships.split("\n").filter(isImportLine)).toEqual(['import type { Database } from "./database.ts";']);
  expect(typeDiagnostics("relationships.ts", relationships, { "database.ts": generateDatabaseTypes(JOINED) })).toEqual(
    [],
  );
});

test("a generated accessor relates a parent to its children and a child back to its parent", () => {
  const generated = relationshipModule(JOINED);
  const issuesOf = (generated["projects_issuesRelation"] as IssuesOfProject)(ISSUES);
  const projectOf = (generated["issues_projectRelation"] as ProjectOfIssue)(PROJECTS);

  expect(issuesOf({ id: "p1" }).map((issue) => issue.id)).toEqual(["i1", "i2"]);
  expect(issuesOf({ id: "p2" }).map((issue) => issue.id)).toEqual(["i3"]);
  expect(projectOf({ project_id: "p1" })?.id).toBe("p1");
  expect(projectOf({ project_id: "p2" })?.id).toBe("p2");
});

test("a parent with no children resolves to one shared empty array, and an absent parent to nothing", () => {
  const generated = relationshipModule(JOINED);
  const issuesOf = (generated["projects_issuesRelation"] as IssuesOfProject)(ISSUES);
  const projectOf = (generated["issues_projectRelation"] as ProjectOfIssue)(PROJECTS);

  expect(issuesOf({ id: "p3" })).toEqual([]);
  expect(projectOf({ project_id: "p9" })).toBeUndefined();
  // A fresh array per miss would re-render every childless row on every read.
  expect(issuesOf({ id: "p3" })).toBe(issuesOf({ id: "p4" }));
});

test("a generated accessor indexes its targets once and answers every lookup from that index", () => {
  const generated = relationshipModule(JOINED);

  let reads = 0;
  const issues = ISSUES.map((issue) => ({
    id: issue.id,
    title: issue.title,
    get project_id(): string {
      reads += 1;
      return issue.project_id;
    },
  }));

  const issuesOf = (generated["projects_issuesRelation"] as IssuesOfProject)(issues);
  expect(reads, "the targets were not read once each on the way in").toBe(issues.length);

  for (let round = 0; round < 4; round += 1) {
    expect(issuesOf({ id: "p1" })).toHaveLength(2);
    expect(issuesOf({ id: "p2" })).toHaveLength(1);
    expect(issuesOf({ id: "p3" })).toHaveLength(0);
  }

  expect(reads, "a lookup read the target rows again, so the index is rebuilt per call").toBe(issues.length);
});

test("an accessor's result is the target row type, so a call site needs no cast", () => {
  const files = generate(JOINED, MODULES);
  const siblings = { "relationships.ts": files["relationships.ts"] ?? "", "database.ts": files["database.ts"] ?? "" };
  const application = (field: string): string =>
    [
      'import { issues_projectRelation, projects_issuesRelation } from "./relationships.ts";',
      'import type { Database } from "./database.ts";',
      "export function titles(project: Database['projects'], issues: readonly Database['issues'][]): readonly string[] {",
      `  return projects_issuesRelation(issues)(project).map((issue) => issue.${field});`,
      "}",
      "export function owner(issue: Database['issues'], projects: readonly Database['projects'][]): string {",
      "  return issues_projectRelation(projects)(issue)?.id ?? 'none';",
      "}",
      "type IssueView = Database['issues'] & { readonly dirty: boolean };",
      "export function unsent(project: Database['projects'], issues: readonly IssueView[]): boolean {",
      "  return projects_issuesRelation(issues)(project).some((issue) => issue.dirty);",
      "}",
    ].join("\n");

  expect(typeDiagnostics("application.ts", application("title"), siblings)).toEqual([]);
  expect(
    ownDiagnostics("application.ts", application("ttile"), siblings),
    "the accessor's result accepts a field the target row does not have",
  ).not.toEqual([]);
});

test("a relationship naming a collection the schema does not define stays unknown", () => {
  // Not reachable through `defineSchema`, which refuses the unresolved name.
  // The emitter still has to hold, because the CLI loads a schema module.
  const schema: SchemaDefinition = {
    schemaVersion: 1,
    collections: {
      tasks: S.collection({ owner_id: S.string() }, { owner: S.hasOne("users", "owner_id", "id") }),
    },
  };
  const relationships = generateRelationshipHelpers(schema);

  expect(relationships).toMatch(/export type TasksOwnerResult<Target = unknown> = Target \| undefined;/u);
  expect(relationships).toMatch(/<Target extends Readonly<Record<string, unknown>>>/u);
  expect(relationships).toMatch(/source: Pick<Database\["tasks"\], "owner_id">/u);
  expect(typeDiagnostics("relationships.ts", relationships, { "database.ts": generateDatabaseTypes(schema) })).toEqual(
    [],
  );
});

// ===========================================================================
// The generated file set
// ===========================================================================

const APPLICATION = defineSchema({
  todo_items: S.collection(
    {
      id: S.string({ merge: "immutable" }),
      title: S.string(),
      notes: S.string({ merge: "diff3" }),
      done: S.boolean(),
      due_at: S.number({ nullable: true }),
      status: S.enum(["open", "doing", "done"]),
      label: S.json({ as: "Label", from: "./types.ts" }),
      sketch: S.json({ as: "readonly string[]", nullable: true }),
      freeform: S.json(),
    },
    { events: S.hasMany("todo_events", "id", "item_id") },
  ),
  todo_events: S.eventLog({ item_id: S.string(), kind: S.string() }),
});

const LABEL_MODULE = [
  "export interface Label {",
  "  readonly text: string;",
  "  readonly weights: readonly number[];",
  "}",
].join("\n");

/** A stand-in for the module `client.ts` imports the definition from. */
const SCHEMA_MODULE = [
  'import type { SchemaDefinition } from "weftdb/schema";',
  "export const schema: SchemaDefinition = { schemaVersion: 1, collections: {} };",
].join("\n");

function generatedFileSet(): Record<string, string> {
  return {
    ...generate(APPLICATION, MODULES),
    "types.ts": LABEL_MODULE,
    "schema.ts": SCHEMA_MODULE,
  };
}

test("a schema with a relationship emits the five files, and one without emits four", () => {
  expect(Object.keys(generate(APPLICATION, MODULES)).sort()).toEqual([
    "client.ts",
    "database.ts",
    "hooks.ts",
    "mutators.ts",
    "relationships.ts",
  ]);
  expect(Object.keys(generate(defineSchema({ notes: S.collection({ body: S.string() }) }), MODULES)).sort()).toEqual([
    "client.ts",
    "database.ts",
    "hooks.ts",
    "mutators.ts",
  ]);
});

test("the generated file set compiles against the packages it imports", () => {
  const files = generatedFileSet();

  expect(typeDiagnostics("database.ts", files["database.ts"] ?? "", files)).toEqual([]);
});

test("an application reads and writes the generated types without a cast", () => {
  const application = [
    'import type { WeftDatabase } from "weftdb/client";',
    'import type { AppSchema } from "./client.ts";',
    'import type { TodoItemsRow } from "./hooks.ts";',
    'import { createTodoItems, setTodoItems, updateTodoItems, createTodoEvents } from "./mutators.ts";',
    'import type { Label } from "./types.ts";',
    "export function text(row: TodoItemsRow): string {",
    "  return row.label.text;",
    "}",
    "export function due(row: TodoItemsRow): number | null | undefined {",
    "  return row.due_at;",
    "}",
    "export async function add(db: WeftDatabase<AppSchema>, label: Label): Promise<void> {",
    "  const created = await createTodoItems(db, {",
    '    id: "1", title: "t", notes: "", done: false, status: "open", label, freeform: { any: 1 },',
    "  });",
    '  await setTodoItems(db, created.rowUid, "title", "renamed");',
    '  await updateTodoItems(db, created.rowUid, { done: true, status: "done" });',
    '  await createTodoEvents(db, { item_id: "1", kind: "created" });',
    "}",
  ].join("\n");

  expect(typeDiagnostics("application.ts", application, generatedFileSet())).toEqual([]);
});

test("the generated types refuse what the schema does not allow", () => {
  const files = generatedFileSet();
  const application = (body: string): string =>
    [
      'import type { WeftDatabase } from "weftdb/client";',
      'import type { AppSchema } from "./client.ts";',
      'import type { RowUid } from "weftdb/client";',
      'import * as mutators from "./mutators.ts";',
      "export async function run(db: WeftDatabase<AppSchema>, rowUid: RowUid): Promise<void> {",
      `  ${body}`,
      "}",
    ].join("\n");

  // An error anywhere in the generated set satisfies every one of these, so
  // only what the application file itself is refused for counts.
  const refused = (body: string, why: string): void => {
    expect(ownDiagnostics("application.ts", application(body), files), why).not.toEqual([]);
  };

  refused(
    'await mutators.createTodoItems(db, { title: "t" });',
    "create accepted a row missing a field that is neither nullable nor defaulted",
  );
  refused(
    'await mutators.setTodoItems(db, rowUid, "id", "2");',
    "an immutable field was offered to set, which §7.2 refuses after create",
  );
  refused(
    'await mutators.setTodoItems(db, rowUid, "status", "shipped");',
    "set accepted a value outside the enum the schema declares",
  );
  refused("await mutators.deleteTodoEvents(db, rowUid);", "an event log was given a delete mutator");
  refused("await mutators.updateTodoEvents(db, rowUid, {});", "an event log was given an update mutator");
});

test("an enum is worth its values everywhere they can be enforced", () => {
  const files = generate(APPLICATION, MODULES);

  expect(files["database.ts"]).toMatch(/status: "open" \| "doing" \| "done";/u);
  expect(files["client.ts"]).toMatch(/status: "open" \| "doing" \| "done";/u);
  expect(files["hooks.ts"]).toMatch(/readonly status: "open" \| "doing" \| "done";/u);
  expect(generateClientDdl(APPLICATION)).toMatch(/CHECK \("status" IN \('open', 'doing', 'done'\)\)/u);
  // The decoder is given the values, so it names a stored string outside them,
  // because the row type it hands back excludes such a value.
  expect(files["hooks.ts"]).toMatch(/"status", "enum", false, \["open","doing","done"\]/u);
});

test("a json field is worth the type the schema declares for it", () => {
  const files = generate(APPLICATION, MODULES);

  expect((files["database.ts"] ?? "").split("\n").filter(isImportLine)).toEqual([
    'import type { Label } from "./types.ts";',
  ]);
  expect(files["database.ts"]).toMatch(/label: Label;/u);
  expect(files["database.ts"]).toMatch(/sketch: readonly string\[\] \| null;/u);
  expect(files["database.ts"]).toMatch(/freeform: unknown;/u);
  expect(files["client.ts"]).toMatch(/label: Label;/u);
  expect(files["hooks.ts"]).toMatch(/readonly label: Label;/u);
  // Stored as text; a cast would hand the application the unparsed string.
  expect(files["hooks.ts"]).toMatch(/"label", "json", false, null, undefined\) as Label/u);
});

test("a declared json type is checked against what JSON can carry", () => {
  const schema = defineSchema({ cards: S.collection({ label: S.json({ as: "Label", from: "./types.ts" }) }) });
  const databaseTs = generateDatabaseTypes(schema);
  expect(databaseTs).toMatch(/export type WeftJsonCheck1 = WeftDeclaredJson<Label, WeftJsonCarriable<Label>>;/u);

  const declare = (label: string): readonly string[] =>
    typeDiagnostics("database.ts", databaseTs, { "types.ts": label });

  expect(declare(LABEL_MODULE), "a plain interface was refused for lacking an index signature").toEqual([]);
  expect(
    declare(LABEL_MODULE.replace("readonly text: string;", "readonly when: Date;")),
    "a Date reduces to methods and has no wire form, and was accepted anyway",
  ).not.toEqual([]);
});

test("a declared json type does not reach the schema hash", () => {
  const bare = defineSchema({ cards: S.collection({ label: S.json() }) });
  const declared = defineSchema({ cards: S.collection({ label: S.json({ as: "Label", from: "./types.ts" }) }) });

  expect(schemaHash(declared)).toBe(schemaHash(bare));
  expect(lintAdditiveEvolution(bare, declared)).toEqual([]);
});

test("a table's generated members are named for it, and no member keeps its snake_case name", () => {
  const files = generate(APPLICATION, MODULES);
  const hooks = files["hooks.ts"] ?? "";

  for (const expected of ["TodoItemsRow", "watchTodoItems", "watchTodoItemsWithEvents", "TodoEventsRow"]) {
    expect(hooks, `missing ${expected}`).toMatch(new RegExp(`export (interface|function) ${expected}\\b`, "u"));
  }
  expect(hooks).toMatch(/const todoItemsQuery = todoItemsQueryFor\(\);/u);
  expect(hooks, "a generated member kept its snake_case table name").not.toMatch(/\btodo_itemsQuery\b/u);
  expect(files["mutators.ts"]).toMatch(/export function createTodoItems\(/u);
  expect(files["mutators.ts"], "an event log was given a mutator it cannot use").not.toMatch(/function setTodoEvents/u);
});

test("the emitted cross-file imports name the files the generator writes", () => {
  const files = generate(APPLICATION, MODULES);

  expect((files["mutators.ts"] ?? "").split("\n").filter(isImportLine)).toEqual([
    'import type { ClientTransaction, CreateCommit, MutationCommit, RowUid, WeftDatabase } from "weftdb/client";',
    'import type { AppSchema } from "./client.ts";',
  ]);
  expect(files["hooks.ts"]).toMatch(/^import type \{ Database \} from "\.\/database\.ts";$/mu);
  expect(files["hooks.ts"]).toMatch(/^import \{ todo_items_eventsRelation \} from "\.\/relationships\.ts";$/mu);
  expect(files["client.ts"]).toMatch(/^import \{ schema \} from "\.\/schema\.ts";$/mu);
});

// ===========================================================================
// Helpers
// ===========================================================================

function isImportLine(line: string): boolean {
  return line.startsWith("import ");
}

function installedColumns(database: DatabaseSync, table: string): readonly string[] {
  return database
    .prepare("SELECT name FROM pragma_table_info(?)")
    .all(table)
    .map((row) => String((row as Record<string, unknown>)["name"]));
}

/** `PRAGMA table_info`'s declared type for one column, or undefined if there is no such column. */
function declaredType(executor: SqlExecutor, table: string, column: string): string | undefined {
  const rows = executor.all({
    sql: "SELECT name, type FROM pragma_table_info(?)",
    parameters: [table],
    decode: (row) => ({ name: String(row["name"]), type: String(row["type"]) }),
  });
  return rows.find((row) => row.name === column)?.type;
}

/** Table-to-column names as the emitted `Database` interface declares them. */
function declaredColumns(databaseTs: string): ReadonlyMap<string, readonly string[]> {
  const source = ts.createSourceFile("database.ts", databaseTs, ts.ScriptTarget.ES2022, true);
  const tables = new Map<string, readonly string[]>();
  for (const statement of source.statements) {
    if (!ts.isInterfaceDeclaration(statement) || statement.name.text !== "Database") continue;
    for (const member of statement.members) {
      if (!ts.isPropertySignature(member) || member.type === undefined || !ts.isTypeLiteralNode(member.type)) continue;
      tables.set(
        memberName(member.name),
        member.type.members.filter(ts.isPropertySignature).map((column) => memberName(column.name)),
      );
    }
  }
  return tables;
}

function memberName(name: ts.PropertyName): string {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : name.getText();
}

/** Runs the emitted relationship helpers, so the accessors are exercised as code. */
function relationshipModule(schema: SchemaDefinition): Readonly<Record<string, unknown>> {
  const transpiled = ts.transpileModule(generateRelationshipHelpers(schema), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const body = vm.runInThisContext(`(function (exports) {\n${transpiled}\n})`) as (
    exports: Record<string, unknown>,
  ) => void;
  const exported: Record<string, unknown> = {};
  body(exported);
  return exported;
}

const TYPE_OPTIONS: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  skipLibCheck: true,
};

const libraryFiles = new Map<string, ts.SourceFile | undefined>();

/** What one file is refused for, with its siblings' diagnostics left out. */
function ownDiagnostics(
  fileName: string,
  source: string,
  siblings: Readonly<Record<string, string>> = {},
): readonly string[] {
  return typeDiagnostics(fileName, source, siblings).filter((line) => line.startsWith(`${fileName} `));
}

/** Compiles a generated file with its siblings supplied in memory. */
function typeDiagnostics(
  fileName: string,
  source: string,
  siblings: Readonly<Record<string, string>> = {},
): readonly string[] {
  const options = TYPE_OPTIONS;
  const files = new Map<string, string>([[fileName, source], ...Object.entries(siblings)]);
  const host = ts.createCompilerHost(options);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (requested, languageVersion, onError, shouldCreateNewSourceFile) => {
    const own = files.get(requested);
    if (own !== undefined) return ts.createSourceFile(requested, own, languageVersion, true);
    if (libraryFiles.has(requested)) return libraryFiles.get(requested);
    const parsed = originalGetSourceFile(requested, languageVersion, onError, shouldCreateNewSourceFile);
    libraryFiles.set(requested, parsed);
    return parsed;
  };
  host.readFile = (requested) => files.get(requested) ?? ts.sys.readFile(requested);
  host.fileExists = (requested) => files.has(requested) || ts.sys.fileExists(requested);

  // Generated relative specifiers resolve against the in-memory output set.
  host.resolveModuleNameLiterals = (literals, containingFile, redirected, compilerOptions) =>
    literals.map((literal) => {
      const sibling = literal.text.replace(/^\.\//u, "");
      if (files.has(sibling)) {
        return { resolvedModule: { resolvedFileName: sibling, extension: ts.Extension.Ts } };
      }
      return ts.resolveModuleName(literal.text, containingFile, compilerOptions, host, undefined, redirected);
    });
  const program = ts.createProgram([...files.keys()], options, host);

  return [...files.keys()]
    .map((name) => program.getSourceFile(name))
    .flatMap((file) => [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)])
    .map((diagnostic) => {
      const file = diagnostic.file;
      if (file === undefined || diagnostic.start === undefined)
        return ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
      const position = file.getLineAndCharacterOfPosition(diagnostic.start);
      return `${file.fileName} ${position.line + 1}:${position.character + 1} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
    });
}
