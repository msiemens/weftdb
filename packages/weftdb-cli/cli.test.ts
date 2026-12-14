/**
 * The `weft` CLI: what it accepts as a schema, what it refuses to generate
 * from, what `generate` leaves on disk, and what `rehydrate` emits.
 *
 * Commands run as a child process under plain Node, which is how a user runs
 * them, so the exit code and the two streams are part of what is asserted.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test, type TestContext } from "vitest";
import { encodeSnapshotNdjson, loadSchema, rehydrateSnapshotNdjson, validateSchema } from "weftdb-cli";
import { generate } from "weftdb/codegen/generate";
import {
  relayHandshake,
  relayPush,
  relaySnapshot,
  type RelayState,
  type ScopeState,
} from "../weftdb/src/core/relay/index.ts";
import type {
  AttemptNo,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  HandshakeRequest,
  InstallationId,
  PushRequest,
  RelaySeq,
  SemanticAttemptBody,
  SessionId,
  TombstoneSeq,
  TxnId,
  WriterId,
} from "../weftdb/src/core/protocol/index.ts";
import {
  attemptHashOf,
  canonical,
  DEFAULT_WORLD_CONFIG,
  encodeRowUid,
  LWW_FIELDS,
  relayConfigFrom,
  TABLE,
} from "../../tests/world/world.fixtures.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(ROOT, "packages", "weftdb-cli", "src", "index.ts");
const execFileAsync = promisify(execFile);
const TODO_SCHEMA = join(ROOT, "demos", "todo-list", "src", "schema.ts");

const BASE_FIELDS = {
  id: { type: "string", merge: "immutable", nullable: false },
  scope_id: { type: "string", merge: "immutable", nullable: false },
  created: { type: "date", merge: "immutable", nullable: false },
};

test("a JSON schema loads with its collections", async (t) => {
  const path = await schemaFile(t, {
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
});

test("loading reports a missing schema instead of throwing", async () => {
  const missing = await loadSchema(join(tmpdir(), "weft-does-not-exist.json"));
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.errors.join(), /schema file not found/u);
});

test("a JSON schema is checked field by field, because it never went through the DSL", async (t) => {
  const path = await schemaFile(t, {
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
  assert.equal(loaded.ok, false, "a schema with four distinct faults was accepted");
  assert.match(errors.join("\n"), /tasks\.title\.type must be one of/u);
  assert.match(errors.join("\n"), /tasks\.notes\.merge must be one of/u);
  assert.match(errors.join("\n"), /tasks\._weft_row_uid uses the reserved _weft_ prefix/u);
  assert.match(errors.join("\n"), /tasks\.status\.values contains duplicates/u);
  assert.match(errors.join("\n"), /tasks\.payload\.jsonType is only valid on a json field/u);
});

test("a JSON schema missing kind or relationships is rejected instead of crashing codegen", () => {
  const loaded = validateSchema({
    collections: {
      tasks: { fields: BASE_FIELDS },
    },
  });

  assert.equal(loaded.ok, false, "a collection with neither kind nor relationships was accepted");
  const errors = loaded.ok ? [] : loaded.errors;
  assert.match(errors.join("\n"), /tasks\.kind must be one of collection, log/u);
  assert.match(errors.join("\n"), /tasks\.relationships must be an object/u);
});

test("a JSON schema with a malformed relationship is rejected", () => {
  const loaded = validateSchema({
    collections: {
      tasks: {
        kind: "widget",
        fields: BASE_FIELDS,
        relationships: {
          owner: { table: "users", localField: "owner_id" },
        },
      },
    },
  });

  assert.equal(loaded.ok, false, "an invalid kind and an incomplete relationship were accepted");
  const errors = loaded.ok ? [] : loaded.errors;
  assert.match(errors.join("\n"), /tasks\.kind must be one of collection, log/u);
  assert.match(errors.join("\n"), /tasks\.owner\.foreignField must be a non-empty string/u);
  assert.match(errors.join("\n"), /tasks\.owner\.many must be a boolean/u);
});

test("an enum field keeps the values it declares", () => {
  const loaded = validateSchema({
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

test("a JSON schema with a wire override containing the identity separator is refused", () => {
  const loaded = validateSchema({
    collections: {
      tasks: {
        kind: "collection",
        relationships: {},
        fields: { ...BASE_FIELDS, title: { type: "string", merge: "lww", nullable: false, wire: "head~ing" } },
      },
    },
  });

  assert.equal(loaded.ok, false, "a wire override with a reserved separator was accepted");
  const errors = loaded.ok ? [] : loaded.errors;
  assert.match(errors.join("\n"), /tasks\.title\.wire contains "~"/u);
});

test("generate writes the files the codegen names and claims each one", async (t) => {
  const outDir = join(await workDirectory(t), "generated");

  const run = await weft(["generate", "--schema", TODO_SCHEMA, "--out", outDir]);
  assert.equal(run.code, 0, run.stderr);

  const loaded = await loadSchema(TODO_SCHEMA);
  assert.equal(loaded.ok, true, loaded.ok ? "" : loaded.errors.join());
  if (!loaded.ok) throw new Error("unreachable");
  const expected = [
    ...Object.keys(
      generate(loaded.schema, {
        clientModule: "weftdb/client",
        queryModule: "weftdb/client/query",
        runtimeModule: "weftdb/schema",
        schemaModule: "./schema.ts",
      }),
    ),
    "client.sql",
  ].sort();

  assert.deepEqual((await readdir(outDir)).sort(), expected);
  assert.deepEqual(claimed(run.stdout, outDir).sort(), expected, "generate wrote a file it did not report");
  assert.match(await readFile(join(outDir, "client.sql"), "utf8"), /CREATE TABLE IF NOT EXISTS "todos"/u);
  assert.match(await readFile(join(outDir, "mutators.ts"), "utf8"), /export function createTodos/u);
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

test("doctor reports a join a JSON schema declares against a field or table that is absent", async (t) => {
  const directory = await workDirectory(t);
  const schemaPath = join(directory, "schema.json");
  await writeFile(
    schemaPath,
    JSON.stringify({
      collections: {
        projects: {
          kind: "collection",
          fields: BASE_FIELDS,
          relationships: {
            absent: { table: "nowhere", localField: "id", foreignField: "project_id", many: true },
            local: { table: "issues", localField: "idd", foreignField: "project_id", many: true },
            foreign: { table: "issues", localField: "id", foreignField: "projct_id", many: true },
            fine: { table: "issues", localField: "id", foreignField: "project_id", many: true },
            fromRowUid: { table: "issues", localField: "_weft_row_uid", foreignField: "project_id", many: true },
            toRowUid: { table: "issues", localField: "id", foreignField: "_weft_row_uid", many: false },
            defaulted: { table: "issues", localField: "id", foreignField: "owner_id", many: true },
          },
        },
        issues: {
          kind: "collection",
          fields: {
            ...BASE_FIELDS,
            project_id: { type: "string", merge: "lww", nullable: false },
            owner_id: { type: "string", merge: "lww", nullable: false, default: "" },
          },
          relationships: {},
        },
      },
    }),
  );

  const run = await weft(["doctor", "--schema", schemaPath]);

  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(
    run.stdout.split("\n").filter((line) => line.includes("warning")),
    [
      "weft doctor: warning: projects.absent references missing table nowhere",
      "weft doctor: warning: projects.local references missing field projects.idd",
      "weft doctor: warning: projects.foreign references missing field issues.projct_id",
      "weft doctor: warning: projects.defaulted joins on issues.owner_id, which declares a default",
    ],
  );
  assert.ok(!run.stdout.includes("weft doctor: ok"), run.stdout);
});

test("doctor reports ok only for a schema with nothing to report", async () => {
  const run = await weft(["doctor", "--schema", TODO_SCHEMA, "--against", TODO_SCHEMA]);

  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trimEnd().split("\n").at(-1), "weft doctor: ok");
});

test("doctor --against <schema module> lints the two schemas for additive evolution", async (t) => {
  const directory = await workDirectory(t);
  const baselinePath = join(directory, "baseline.json");
  await writeFile(
    baselinePath,
    JSON.stringify({
      collections: {
        tasks: {
          kind: "collection",
          fields: { title: { type: "string", merge: "lww", nullable: false } },
          relationships: {},
        },
      },
    }),
  );
  const currentPath = await schemaFile(t, {
    collections: {
      tasks: {
        kind: "collection",
        fields: { title: { type: "string", merge: "diff3", nullable: false } },
        relationships: {},
      },
    },
  });

  const run = await weft(["doctor", "--schema", currentPath, "--against", baselinePath]);

  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(
    run.stdout.split("\n").filter((line) => line.includes("evolution:")),
    ["weft doctor: evolution: tasks.title: merge changed from lww to diff3; older versions still merge it as lww"],
  );
});

test("doctor --against <git ref>:<path> loads the baseline from git history", async (t) => {
  const directory = await workDirectory(t);
  const run = async (...args: readonly string[]): Promise<void> => {
    await execFileAsync("git", args, { cwd: directory });
  };
  await run("init", "-q");
  await run("config", "user.email", "test@example.com");
  await run("config", "user.name", "Test");
  const schemaPath = join(directory, "schema.json");
  await writeFile(
    schemaPath,
    JSON.stringify({
      collections: {
        tasks: {
          kind: "collection",
          fields: { title: { type: "string", merge: "lww", nullable: false } },
          relationships: {},
        },
      },
    }),
  );
  await run("add", "schema.json");
  await run("-c", "commit.gpgsign=false", "commit", "-q", "-m", "baseline");

  await writeFile(
    schemaPath,
    JSON.stringify({
      collections: {
        tasks: {
          kind: "collection",
          fields: { body: { type: "string", merge: "lww", nullable: false } },
          relationships: {},
        },
      },
    }),
  );

  const doctorRun = await weftAt(CLI, ["doctor", "--schema", schemaPath, "--against", "HEAD:schema.json"], directory);

  assert.equal(doctorRun.code, 0, doctorRun.stderr);
  assert.deepEqual(
    doctorRun.stdout.split("\n").filter((line) => line.includes("evolution:")),
    [
      "weft doctor: evolution: tasks.body: new field is non-nullable with no default; existing rows are hidden until they get a value for it",
    ],
  );
  assert.ok(!doctorRun.stdout.includes("weft doctor: ok"), doctorRun.stdout);
});

test("doctor --against <git ref>:<path> resolves a .ts baseline's imports from beside the current schema", async (t) => {
  const directory = await projectScratchDirectory(t);
  const run = async (...args: readonly string[]): Promise<void> => {
    await execFileAsync("git", args, { cwd: directory });
  };
  await run("init", "-q");
  await run("config", "user.email", "test@example.com");
  await run("config", "user.name", "Test");
  const schemaPath = join(directory, "schema.ts");
  await writeFile(
    schemaPath,
    [
      'import { S, defineSchema } from "weftdb/schema";',
      "export const schema = defineSchema({",
      "  tasks: S.collection({ title: S.string() }),",
      "});",
    ].join("\n"),
  );
  await run("add", "schema.ts");
  await run("-c", "commit.gpgsign=false", "commit", "-q", "-m", "baseline");

  await writeFile(
    schemaPath,
    [
      'import { S, defineSchema } from "weftdb/schema";',
      "export const schema = defineSchema({",
      '  tasks: S.collection({ title: S.string({ merge: "diff3" }) }),',
      "});",
    ].join("\n"),
  );

  const doctorRun = await weftAt(CLI, ["doctor", "--schema", schemaPath, "--against", "HEAD:schema.ts"], directory);

  assert.equal(doctorRun.code, 0, doctorRun.stderr);
  assert.deepEqual(
    doctorRun.stdout.split("\n").filter((line) => line.includes("evolution:")),
    ["weft doctor: evolution: tasks.title: merge changed from lww to diff3; older versions still merge it as lww"],
  );
});

test("rehydrate materializes snapshot fields into one insert per row", () => {
  const sql = rehydrateSnapshotNdjson(
    [
      JSON.stringify({ type: "header", serverSeq: 1, tombstoneFloorSeq: 0 }),
      JSON.stringify({
        type: "field",
        table: "tasks",
        rowUid: "task-1",
        field: "title~string",
        value: JSON.stringify("it's"),
      }),
      JSON.stringify({
        type: "field",
        table: "tasks",
        rowUid: "task-1",
        field: "done~boolean",
        value: JSON.stringify(false),
      }),
      JSON.stringify({
        type: "field",
        table: "tasks",
        rowUid: "task-1",
        field: "created~date",
        value: "2024-01-01T00:00:00Z",
      }),
    ].join("\n"),
  );

  assert.deepEqual(statements(sql), [
    `INSERT INTO "tasks" ("_weft_liveness_state", "_weft_row_uid", "created", "done", "title") ` +
      `VALUES ('live', 'task-1', '2024-01-01T00:00:00Z', 0, 'it''s');`,
  ]);
});

test("rehydrate keeps a deleted row and says the liveness register buried it", () => {
  const sql = rehydrateSnapshotNdjson(
    [
      JSON.stringify({
        type: "field",
        table: "tasks",
        rowUid: "live-1",
        field: "title~string",
        value: JSON.stringify("kept"),
      }),
      JSON.stringify({
        type: "field",
        table: "tasks",
        rowUid: "gone-1",
        field: "title~string",
        value: JSON.stringify("buried"),
      }),
      JSON.stringify({ type: "row", table: "tasks", rowUid: "live-1", liveness: "live" }),
      JSON.stringify({ type: "row", table: "tasks", rowUid: "gone-1", liveness: "deleted" }),
    ].join("\n"),
  );

  assert.deepEqual(statements(sql), [
    `INSERT INTO "tasks" ("_weft_liveness_state", "_weft_row_uid", "title") VALUES ('live', 'live-1', 'kept');`,
    `INSERT INTO "tasks" ("_weft_liveness_state", "_weft_row_uid", "title") VALUES ('deleted', 'gone-1', 'buried');`,
  ]);
});

test("export -> rehydrate round-trips a scope built through the normal relay path", () => {
  const CONFIG = relayConfigFrom(DEFAULT_WORLD_CONFIG);
  const EPOCH = "E1" as Epoch;
  const WRITER = "w1" as WriterId;
  const FIELD = LWW_FIELDS[0];
  let clockMs = 1_000;
  const tick = (): number => (clockMs += 1);

  const scope: ScopeState = {
    scopeId: "roundtrip-scope" as ScopeState["scopeId"],
    epoch: EPOCH,
    relaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    safeRelayTimeMs: 1_000,
    gcClockStatus: "ok",
    fields: {},
    rows: {},
  };
  const empty: RelayState = {
    scopes: { [String(scope.scopeId)]: scope },
    writers: {},
    receipts: {},
  };

  const handshakeReq: HandshakeRequest = {
    kind: "handshake",
    scopeId: scope.scopeId,
    installationId: "inst-w1" as InstallationId,
    cursorEpoch: null,
    lastRelaySeq: null,
    acquireWriterFence: true,
    writer: {
      writerId: WRITER,
      writerEpoch: null,
      nextDeviceTxnSeq: 1 as DeviceTxnSeq,
      receiptAckSeq: 0 as DeviceTxnSeq,
    },
    retiredWriter: null,
  };
  const handshaked = relayHandshake(empty, scope, handshakeReq, "sess-w1" as SessionId, tick());
  assert.ok(handshaked.response.writer !== null, "setup handshake must acquire a writer");
  const fence = handshaked.response.writer.writerFence;

  function push(deviceTxnSeq: number, ops: SemanticAttemptBody & { readonly kind: "mutation" }): RelayState {
    const req: PushRequest = {
      kind: "push",
      writerId: WRITER,
      writerFence: fence,
      // §3.11: acknowledge every receipt before this one so the unacked
      // terminal-slot window this setup opens never fills.
      receiptAckSeq: Math.max(0, deviceTxnSeq - 1) as DeviceTxnSeq,
      attempt: ops,
      attemptHash: attemptHashOf(ops),
    };
    const outcome = relayPush(state, state.scopes[String(scope.scopeId)], req, CONFIG, tick());
    assert.strictEqual(outcome.response.kind, "push_receipt", `push ${deviceTxnSeq} must commit`);
    return outcome.state;
  }

  let state = handshaked.state;
  const liveRowUid = encodeRowUid(WRITER, 1 as CreatorRowSeq);
  state = push(1, {
    protocolVersion: 1,
    writerId: WRITER,
    deviceTxnSeq: 1 as DeviceTxnSeq,
    txnId: "txn:w1:1" as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: EPOCH,
    kind: "mutation",
    ops: [
      {
        kind: "create",
        table: TABLE,
        rowUid: liveRowUid,
        creatorRowSeq: 1 as CreatorRowSeq,
        hlc: { wallMs: tick(), logicalCounter: 0, writerId: WRITER },
      },
      {
        kind: "set",
        mode: "lww",
        table: TABLE,
        rowUid: liveRowUid,
        field: FIELD,
        value: canonical("kept"),
        hlc: { wallMs: clockMs, logicalCounter: 1, writerId: WRITER },
      },
    ],
  });

  const deletedRowUid = encodeRowUid(WRITER, 2 as CreatorRowSeq);
  state = push(2, {
    protocolVersion: 1,
    writerId: WRITER,
    deviceTxnSeq: 2 as DeviceTxnSeq,
    txnId: "txn:w1:2" as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: EPOCH,
    kind: "mutation",
    ops: [
      {
        kind: "create",
        table: TABLE,
        rowUid: deletedRowUid,
        creatorRowSeq: 2 as CreatorRowSeq,
        hlc: { wallMs: tick(), logicalCounter: 0, writerId: WRITER },
      },
      {
        kind: "set",
        mode: "lww",
        table: TABLE,
        rowUid: deletedRowUid,
        field: FIELD,
        value: canonical("buried"),
        hlc: { wallMs: clockMs, logicalCounter: 1, writerId: WRITER },
      },
    ],
  });
  state = push(3, {
    protocolVersion: 1,
    writerId: WRITER,
    deviceTxnSeq: 3 as DeviceTxnSeq,
    txnId: "txn:w1:3" as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: EPOCH,
    kind: "mutation",
    ops: [
      {
        kind: "delete",
        table: TABLE,
        rowUid: deletedRowUid,
        hlc: { wallMs: tick(), logicalCounter: 0, writerId: WRITER },
      },
    ],
  });

  const snapshot = relaySnapshot(state, state.scopes[String(scope.scopeId)]);
  const ndjson = encodeSnapshotNdjson(snapshot);
  const sql = statements(rehydrateSnapshotNdjson(ndjson));

  assert.deepEqual(
    new Set(sql),
    new Set([
      `INSERT INTO "notes" ("_weft_liveness_state", "_weft_row_uid", "title") VALUES ('live', '${String(liveRowUid)}', 'kept');`,
      `INSERT INTO "notes" ("_weft_liveness_state", "_weft_row_uid", "title") VALUES ('deleted', '${String(deletedRowUid)}', 'buried');`,
    ]),
  );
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

/** Like `weft`, entered through `entry` (a link to CLI). `cwd` defaults to repository root. */
function weftAt(entry: string, args: readonly string[], cwd: string = ROOT): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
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

async function workDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "weftdb-cli-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/**
 * Scratch directory under repository root, letting `.ts` schemas inside resolve
 * `weftdb/schema` as in real projects. `.gitignore`'s `.weftdb-cli-test-*` covers it.
 */
async function projectScratchDirectory(t: TestContext): Promise<string> {
  const directory = join(ROOT, `.weftdb-cli-test-${randomUUID()}`);
  await mkdir(directory, { recursive: true });
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function schemaFile(t: TestContext, schema: unknown): Promise<string> {
  const path = join(await workDirectory(t), "schema.json");
  await writeFile(path, JSON.stringify(schema));
  return path;
}
