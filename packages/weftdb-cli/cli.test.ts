/**
 * The `weft` CLI: what it accepts as a schema, what it refuses to generate
 * from, what `generate` leaves on disk, and what `rehydrate` emits.
 *
 * Commands run as a child process under plain Node, which is how a user runs
 * them, so the exit code and the two streams are part of what is asserted.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "vitest";
import { loadSchema, rehydrateSnapshotNdjson, validateSchema } from "weftdb-cli";
import { generate } from "weftdb/codegen/generate";
import type { SchemaDefinition } from "weftdb/codegen/dsl";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(ROOT, "packages", "weftdb-cli", "src", "index.ts");
const TODO_SCHEMA = join(ROOT, "demos", "todo-list", "src", "schema.ts");

const BASE_FIELDS = {
  id: { type: "string", merge: "immutable", nullable: false },
  scope_id: { type: "string", merge: "immutable", nullable: false },
  created: { type: "date", merge: "immutable", nullable: false },
};

test("a JSON schema loads with its collections and its version", async (t) => {
  const path = await schemaFile(t, {
    schemaVersion: 3,
    collections: {
      tasks: {
        kind: "collection",
        relationships: {},
        fields: { ...BASE_FIELDS, title: { type: "string", merge: "lww", nullable: false } },
      },
    },
  });

  const loaded = await loadSchema(path);
  assert.equal(loaded.ok, true, loaded.ok ? "" : loaded.errors.join());
  assert.deepEqual(loaded.ok ? Object.keys(loaded.schema.collections) : [], ["tasks"]);
  assert.equal(loaded.ok ? loaded.schema.schemaVersion : 0, 3);
});

test("loading reports a missing schema instead of throwing", async () => {
  const missing = await loadSchema(join(tmpdir(), "weft-does-not-exist.json"));
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.errors.join(), /schema file not found/u);
});

test("a JSON schema is checked field by field, because it never went through the DSL", async (t) => {
  const path = await schemaFile(t, {
    schemaVersion: 0,
    collections: {
      tasks: {
        kind: "collection",
        relationships: {},
        fields: {
          ...BASE_FIELDS,
          title: { type: "text", merge: "lww", nullable: false },
          notes: { type: "string", merge: "crdt", nullable: false },
          _weft_row_uid: { type: "string", merge: "lww", nullable: false },
          status: { type: "enum", merge: "lww", nullable: false, values: ["open", "open"] },
          payload: { type: "string", merge: "lww", nullable: true, jsonType: { as: "Payload" } },
        },
      },
    },
  });

  const loaded = await loadSchema(path);
  const errors = loaded.ok ? [] : loaded.errors;
  assert.equal(loaded.ok, false, "a schema with five distinct faults was accepted");
  assert.match(errors.join("\n"), /schemaVersion must be a positive integer/u);
  assert.match(errors.join("\n"), /tasks\.title\.type must be one of/u);
  assert.match(errors.join("\n"), /tasks\.notes\.merge must be one of/u);
  assert.match(errors.join("\n"), /tasks\._weft_row_uid uses the reserved _weft_ prefix/u);
  assert.match(errors.join("\n"), /tasks\.status\.values contains duplicates/u);
  assert.match(errors.join("\n"), /tasks\.payload\.jsonType is only valid on a json field/u);
});

test("an enum field keeps the values it declares", () => {
  const loaded = validateSchema({
    schemaVersion: 1,
    collections: {
      tasks: {
        kind: "collection",
        relationships: {},
        fields: {
          ...BASE_FIELDS,
          status: { type: "enum", merge: "lww", nullable: false, values: ["open", "done"] },
        },
      },
    },
  });

  assert.equal(loaded.ok, true, loaded.ok ? "" : loaded.errors.join());
  assert.deepEqual(loaded.ok ? loaded.schema.collections["tasks"]?.fields["status"]?.values : [], ["open", "done"]);
});

test("generate writes the files the codegen names and claims each one", async (t) => {
  const outDir = join(await workDirectory(t), "generated");

  const run = await weft(["generate", "--schema", TODO_SCHEMA, "--out", outDir]);
  assert.equal(run.code, 0, run.stderr);

  // The lock records the schema generate ran from, so the expected set comes
  // from that same schema.
  const lock = JSON.parse(await readFile(join(outDir, "weft.lock.json"), "utf8")) as SchemaDefinition;
  const expected = [
    ...Object.keys(
      generate(lock, {
        clientModule: "weftdb/client",
        queryModule: "weftdb/client/query",
        runtimeModule: "weftdb/schema",
        schemaModule: "./schema.ts",
      }),
    ),
    "client.sql",
    "weft.lock.json",
  ].sort();

  assert.deepEqual((await readdir(outDir)).sort(), expected);
  assert.deepEqual(claimed(run.stdout, outDir).sort(), expected, "generate wrote a file it did not report");
  assert.match(await readFile(join(outDir, "client.sql"), "utf8"), /CREATE TABLE IF NOT EXISTS "todos"/u);
  assert.match(await readFile(join(outDir, "mutators.ts"), "utf8"), /export function createTodos/u);
  assert.equal(validateSchema(lock).ok, true, "the lock generate wrote is not a schema it could read back");
});

test("generate runs when the CLI is entered through a symlink, as a linked node_modules gives it", async (t) => {
  const directory = await workDirectory(t);
  const outDir = join(directory, "generated");
  const link = join(directory, "weft.ts");
  await symlink(CLI, link);

  const run = await weftAt(link, ["generate", "--schema", TODO_SCHEMA, "--out", outDir]);

  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /weft generate: /u, "the CLI exited without generating anything");
  assert.ok((await readdir(outDir)).length > 0);
});

test("generate refuses a non-additive change and leaves the output directory alone", async (t) => {
  const directory = await workDirectory(t);
  const outDir = join(directory, "generated");
  await mkdir(outDir, { recursive: true });
  await writeFile(
    join(outDir, "weft.lock.json"),
    JSON.stringify(
      collectionSchema({
        ...BASE_FIELDS,
        title: { type: "string", merge: "lww", nullable: false },
      }),
    ),
  );

  const schemaPath = join(directory, "schema.json");
  await writeFile(
    schemaPath,
    JSON.stringify(
      collectionSchema({
        ...BASE_FIELDS,
        label: { type: "string", merge: "lww", nullable: false },
      }),
    ),
  );

  const run = await weft(["generate", "--schema", schemaPath, "--out", outDir]);

  assert.equal(run.code, 1, run.stdout);
  assert.match(run.stderr, /schema evolution is not additive; nothing written/u);
  assert.match(run.stderr, /tasks\.title.*\[removed_field\]/u);
  assert.match(run.stderr, /tasks\.label.*\[required_field_without_default\]/u);
  assert.deepEqual(await readdir(outDir), ["weft.lock.json"], "artifacts were written before the check refused");
});

test("doctor reports a join a JSON schema declares against a field or table that is absent", async (t) => {
  const directory = await workDirectory(t);
  const schemaPath = join(directory, "schema.json");
  await writeFile(
    schemaPath,
    JSON.stringify({
      schemaVersion: 1,
      collections: {
        projects: {
          kind: "collection",
          fields: BASE_FIELDS,
          relationships: {
            absent: { table: "nowhere", localField: "id", foreignField: "project_id", many: true },
            local: { table: "issues", localField: "idd", foreignField: "project_id", many: true },
            foreign: { table: "issues", localField: "id", foreignField: "projct_id", many: true },
            fine: { table: "issues", localField: "id", foreignField: "project_id", many: true },
          },
        },
        issues: {
          kind: "collection",
          fields: { ...BASE_FIELDS, project_id: { type: "string", merge: "lww", nullable: false } },
          relationships: {},
        },
      },
    }),
  );

  const run = await weft(["doctor", "--schema", schemaPath, "--out", join(directory, "generated")]);

  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(
    run.stdout.split("\n").filter((line) => line.includes("warning")),
    [
      "weft doctor: warning: projects.absent references missing table nowhere",
      "weft doctor: warning: projects.local references missing field projects.idd",
      "weft doctor: warning: projects.foreign references missing field issues.projct_id",
    ],
  );
});

test("rehydrate materializes snapshot fields into one insert per row", () => {
  const sql = rehydrateSnapshotNdjson(
    [
      JSON.stringify({ type: "header", serverSeq: 1, tombstoneFloorSeq: 0, schemaHash: "hash" }),
      JSON.stringify({ type: "field", record: { tableName: "tasks", rowId: "task-1", field: "title", value: "it's" } }),
      JSON.stringify({ type: "field", record: { tableName: "tasks", rowId: "task-1", field: "done", value: null } }),
    ].join("\n"),
  );

  assert.deepEqual(statements(sql), [
    `INSERT INTO "tasks" ("_weft_liveness_state", "_weft_row_uid", "done", "title") ` +
      `VALUES ('live', 'task-1', NULL, 'it''s');`,
  ]);
});

test("rehydrate keeps a deleted row and says the liveness register buried it", () => {
  const sql = rehydrateSnapshotNdjson(
    [
      JSON.stringify({ type: "field", record: { tableName: "tasks", rowId: "live-1", field: "title", value: "kept" } }),
      JSON.stringify({
        type: "field",
        record: { tableName: "tasks", rowId: "gone-1", field: "title", value: "buried" },
      }),
      JSON.stringify({ type: "row", record: { tableName: "tasks", rowId: "live-1", deletedHlc: null } }),
      JSON.stringify({
        type: "row",
        record: { tableName: "tasks", rowId: "gone-1", deletedHlc: "0000abc0000001device" },
      }),
    ].join("\n"),
  );

  assert.deepEqual(statements(sql), [
    `INSERT INTO "tasks" ("_weft_liveness_state", "_weft_row_uid", "title") VALUES ('live', 'live-1', 'kept');`,
    `INSERT INTO "tasks" ("_weft_liveness_state", "_weft_row_uid", "title") VALUES ('deleted', 'gone-1', 'buried');`,
  ]);
});

// ===========================================================================
// Helpers
// ===========================================================================

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the CLI the way a user does, from the repository root. */
function weft(args: readonly string[]): Promise<CliRun> {
  return weftAt(CLI, args);
}

/** The same, entered through `entry`, which may be a link to the CLI. */
function weftAt(entry: string, args: readonly string[]): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** The files `generate` reported writing, as names relative to its output. */
function claimed(stdout: string, outDir: string): string[] {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("weft generate: "))
    .map((line) => line.slice("weft generate: ".length).replace(`${outDir}/`, ""));
}

/** Only the inserts, so the header comment does not have to be restated. */
function statements(sql: string): readonly string[] {
  return sql.split("\n").filter((line) => line.startsWith("INSERT"));
}

function collectionSchema(fields: Readonly<Record<string, unknown>>): unknown {
  return { schemaVersion: 1, collections: { tasks: { kind: "collection", relationships: {}, fields } } };
}

async function workDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "weftdb-cli-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function schemaFile(t: TestContext, schema: unknown): Promise<string> {
  const path = join(await workDirectory(t), "schema.json");
  await writeFile(path, JSON.stringify(schema));
  return path;
}
