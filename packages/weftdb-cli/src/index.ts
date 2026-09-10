#!/usr/bin/env node
/**
 * `weft` CLI. Generates artifacts, checks a schema, and converts snapshots.
 */
import { realpathSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Temporal } from "@js-temporal/polyfill";
import { generateClientDdl, generateClientIndexDdl, lintAdditiveEvolution, quoteIdent } from "weftdb/codegen";
import { generate } from "weftdb/codegen/generate";
import {
  assertSchemaDefinition,
  parseIdentity,
  type CollectionDefinition,
  type SchemaDefinition,
} from "weftdb/codegen/dsl";
import { generateRelayDdl } from "weftdb/relay/persistence/ddl";
import { codecForToken } from "weftdb/schema";
import type { SnapshotResponse } from "weftdb/core/protocol";
import { decodeSnapshotLine, encodeFieldLine, encodeRowLine } from "./snapshot-line.ts";

const MERGE_MODES = ["lww", "diff3", "immutable"] as const;
const FIELD_TYPES = ["string", "number", "boolean", "json", "date", "enum"] as const;
const COLLECTION_KINDS = ["collection", "log"] as const;

const USAGE = `usage: weft <command> [options]

  generate   --schema <file> [--out <dir>]      write client artifacts
  doctor     [--schema <file>] [--against <schema module | git ref:path>]   validate a schema
  client-ddl --schema <file> [--out <file>]     print the client DDL
  server-ddl [--out <file>]                     print the relay DDL
  serve      [...]                              run the relay
  export     --db <file> --scope <id> [--out <file>]   scope state -> snapshot NDJSON
  rehydrate  --snapshot <file> [--out <file>]   snapshot NDJSON -> INSERTs (reporting database)
`;

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case "server-ddl":
        return await emit(args, generateRelayDdl());
      case "serve": {
        // Lazy: pulls the server and its SQLite binding.
        const { main: serve } = await import("weftdb/relay/http/serve");
        return await serve(process.env, args);
      }
      case "client-ddl":
        return await emit(args, fullClientDdl(await mustLoadSchema(args)));
      case "generate":
        return await runGenerate(args);
      case "doctor":
        return await runDoctor(args);
      case "export":
        return await emit(args, await exportSnapshotNdjson(requiredArg(args, "--db"), requiredArg(args, "--scope")));
      case "rehydrate":
        return await emit(args, rehydrateSnapshotNdjson(await readFile(requiredArg(args, "--snapshot"), "utf8")));
      default:
        process.stderr.write(USAGE);
        process.exitCode = 1;
        return;
    }
  } catch (error) {
    process.stderr.write(`weft ${command ?? ""}: ${message(error)}\n`);
    process.exitCode = 1;
  }
}

// ===========================================================================
// generate
// ===========================================================================

async function runGenerate(args: readonly string[]): Promise<void> {
  const schemaPath = requiredArg(args, "--schema");
  const outDir = optionalArg(args, "--out") ?? "weft-generated";
  const schema = await mustLoadSchema(args);

  const files = generate(schema, {
    clientModule: "weftdb/client",
    queryModule: "weftdb/client/query",
    runtimeModule: "weftdb/schema",
    // Import path is relative to the output directory, where the binding lives.
    schemaModule: optionalArg(args, "--schema-module") ?? relativeSchemaModule(outDir, schemaPath),
  });
  for (const [name, contents] of Object.entries(files)) {
    await write(resolve(outDir, name), contents);
  }
  await write(resolve(outDir, "client.sql"), fullClientDdl(schema));
}

/**
 * Combines `generateClientDdl` CREATE TABLE statements with `generateClientIndexDdl`
 * indexes, separated so migrations can add columns before indexing them.
 */
function fullClientDdl(schema: SchemaDefinition): string {
  return `${generateClientDdl(schema)}\n${generateClientIndexDdl(schema)}`;
}

async function write(path: string, contents: string): Promise<void> {
  await writeOutput(path, contents);
  process.stdout.write(`weft generate: ${path}\n`);
}

/**
 * Schema import path relative to the generated output directory.
 *
 * The extension is kept, because NodeNext resolution requires one and a
 * bundler accepts it either way.
 */
function relativeSchemaModule(outDir: string, schemaPath: string): string {
  const from = resolve(outDir)
    .split("/")
    .filter((part) => part.length > 0);
  const to = resolve(schemaPath)
    .split("/")
    .filter((part) => part.length > 0);
  let shared = 0;
  while (shared < from.length && shared < to.length && from[shared] === to[shared]) shared += 1;
  const up = Array.from({ length: from.length - shared }, () => "..");
  const joined = [...up, ...to.slice(shared)].join("/");
  return joined.startsWith(".") ? joined : `./${joined}`;
}

// ===========================================================================
// doctor
// ===========================================================================

async function runDoctor(args: readonly string[]): Promise<void> {
  const schemaPath = optionalArg(args, "--schema") ?? (await findDefaultSchema());
  if (schemaPath === undefined) {
    process.stderr.write("weft doctor: no schema found; pass --schema or create weft.schema.ts\n");
    process.exitCode = 1;
    return;
  }
  const schema = await loadSchemaOrThrow(schemaPath);
  const say = (line: string): void => void process.stdout.write(`weft doctor: ${line}\n`);

  say(`schema ${schemaPath}`);
  say(`collections ${String(Object.keys(schema.collections).length)}`);

  for (const warning of relationshipWarnings(schema)) say(`warning: ${warning}`);

  const against = optionalArg(args, "--against");
  if (against !== undefined) {
    const baseline = await loadAgainstSchema(against, schemaPath);
    for (const finding of lintAdditiveEvolution(baseline, schema)) say(`evolution: ${finding}`);
  }

  say("ok");
}

/**
 * Loads `--against` baseline from a schema module, `.json` file, or `<git ref>:<path>`
 * via `git show`. Per `loadSchema` rules, a `.ts` baseline importing `weftdb/schema`
 * resolves from the developer's schema location. Never gates `runDoctor`, which
 * always exits 0.
 */
async function loadAgainstSchema(spec: string, besideSchemaPath: string): Promise<SchemaDefinition> {
  const at = spec.indexOf(":");
  if (at < 0) return loadSchemaOrThrow(spec);
  const ref = spec.slice(0, at);
  const path = spec.slice(at + 1);
  const content = await gitShow(ref, path);
  const scratch = join(dirname(besideSchemaPath), `.weft-doctor-against-${randomUUID()}${extname(path)}`);
  await writeFile(scratch, content);
  try {
    return await loadSchemaOrThrow(scratch);
  } finally {
    await rm(scratch, { force: true });
  }
}

function gitShow(ref: string, path: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile("git", ["show", `${ref}:${path}`], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git show ${ref}:${path} failed: ${stderr.trim() || error.message}`));
      else resolvePromise(stdout);
    });
  });
}

/** Structural relationship checks for `.json` schemas that bypass the DSL types. */
function relationshipWarnings(schema: SchemaDefinition): readonly string[] {
  const warnings: string[] = [];
  for (const [name, collection] of Object.entries(schema.collections)) {
    for (const [relationshipName, relationship] of Object.entries(collection.relationships)) {
      const path = `${name}.${relationshipName}`;
      const target = schema.collections[relationship.table];
      if (target === undefined) {
        warnings.push(`${path} references missing table ${relationship.table}`);
        continue;
      }
      if (!Object.hasOwn(collection.fields, relationship.localField)) {
        warnings.push(`${path} references missing field ${name}.${relationship.localField}`);
      }
      if (!Object.hasOwn(target.fields, relationship.foreignField)) {
        warnings.push(`${path} references missing field ${relationship.table}.${relationship.foreignField}`);
      }
    }
  }
  return warnings;
}

// ===========================================================================
// Loading and validating a schema
// ===========================================================================

export type LoadedSchema =
  { readonly ok: true; readonly schema: SchemaDefinition } | { readonly ok: false; readonly errors: readonly string[] };

export async function loadSchema(path: string): Promise<LoadedSchema> {
  const resolved = resolve(path);
  if (!(await exists(resolved))) return { ok: false, errors: [`schema file not found: ${path}`] };
  try {
    const value = resolved.endsWith(".json")
      ? (JSON.parse(await readFile(resolved, "utf8")) as unknown)
      : await importSchemaModule(resolved);
    return validateSchema(value);
  } catch (error) {
    return { ok: false, errors: [`could not load ${path}: ${message(error)}`] };
  }
}

async function importSchemaModule(resolved: string): Promise<unknown> {
  const module = (await import(pathToFileURL(resolved).href)) as Readonly<Record<string, unknown>>;
  return module["schema"] ?? module["default"] ?? Object.values(module).find(isSchemaLike);
}

function isSchemaLike(value: unknown): boolean {
  return isRecord(value) && isRecord(value["collections"]);
}

/**
 * Structural checks a `.json` schema never got from the DSL: field types,
 * merge modes, enum values, `jsonType`, the reserved `_weft_` prefix, the
 * `kind` discriminant, and relationship shape. No base fields are required;
 * a collection may declare only what it uses. `relationshipWarnings` checks
 * relationship resolvability (a joined table or field that does not exist)
 * separately, as `doctor` warnings.
 */
export function validateSchema(value: unknown): LoadedSchema {
  const errors: string[] = [];
  if (!isRecord(value)) return { ok: false, errors: ["schema must be an object"] };
  const retired = value["retired"];
  if (retired !== undefined && (!Array.isArray(retired) || retired.some((v) => typeof v !== "string"))) {
    errors.push("retired must be an array of strings");
  }
  const collections = value["collections"];
  if (!isRecord(collections)) return { ok: false, errors: [...errors, "collections must be an object"] };

  const validatedCollections: Record<string, CollectionDefinition> = {};
  for (const [name, collection] of Object.entries(collections)) {
    if (!isRecord(collection)) {
      errors.push(`${name} must be a collection object`);
      continue;
    }
    if (!COLLECTION_KINDS.includes(collection["kind"] as (typeof COLLECTION_KINDS)[number])) {
      errors.push(`${name}.kind must be one of ${COLLECTION_KINDS.join(", ")}`);
    }
    const fields = collection["fields"];
    if (!isRecord(fields)) {
      errors.push(`${name}.fields must be an object`);
      continue;
    }
    if (Object.keys(fields).length === 0) errors.push(`${name} declares no fields`);
    for (const [fieldName, field] of Object.entries(fields)) {
      errors.push(...fieldErrors(`${name}.${fieldName}`, fieldName, field));
    }
    const relationships = collection["relationships"];
    if (!isRecord(relationships)) {
      errors.push(`${name}.relationships must be an object`);
      continue;
    }
    for (const [relationshipName, relationship] of Object.entries(relationships)) {
      errors.push(...relationshipErrors(`${name}.${relationshipName}`, relationship));
    }
    const collectionRetired = collection["retired"];
    if (
      collectionRetired !== undefined &&
      (!Array.isArray(collectionRetired) || collectionRetired.some((v) => typeof v !== "string"))
    ) {
      errors.push(`${name}.retired must be an array of strings`);
    }
    validatedCollections[name] = {
      ...(collection as unknown as CollectionDefinition),
      retired: Array.isArray(collectionRetired) ? (collectionRetired as readonly string[]) : [],
    };
  }
  if (errors.length > 0) return { ok: false, errors };
  const validated: SchemaDefinition = {
    collections: validatedCollections,
    retired: Array.isArray(retired) ? (retired as readonly string[]) : [],
  };
  try {
    assertSchemaDefinition(validated);
  } catch (error) {
    return { ok: false, errors: [message(error)] };
  }
  return { ok: true, schema: validated };
}

function relationshipErrors(path: string, relationship: unknown): readonly string[] {
  if (!isRecord(relationship)) return [`${path} must be a relationship object`];
  const errors: string[] = [];
  if (typeof relationship["table"] !== "string" || relationship["table"].length === 0) {
    errors.push(`${path}.table must be a non-empty string`);
  }
  if (typeof relationship["localField"] !== "string" || relationship["localField"].length === 0) {
    errors.push(`${path}.localField must be a non-empty string`);
  }
  if (typeof relationship["foreignField"] !== "string" || relationship["foreignField"].length === 0) {
    errors.push(`${path}.foreignField must be a non-empty string`);
  }
  if (typeof relationship["many"] !== "boolean") {
    errors.push(`${path}.many must be a boolean`);
  }
  return errors;
}

function fieldErrors(path: string, fieldName: string, field: unknown): readonly string[] {
  const errors: string[] = [];
  if (fieldName.startsWith("_weft_")) errors.push(`${path} uses the reserved _weft_ prefix`);
  if (!isRecord(field)) return [...errors, `${path} must be a field object`];

  const type = String(field["type"]);
  if (!FIELD_TYPES.includes(type as (typeof FIELD_TYPES)[number])) {
    errors.push(`${path}.type must be one of ${FIELD_TYPES.join(", ")}`);
  }
  const merge = field["merge"];
  if (merge !== undefined && !MERGE_MODES.includes(merge as (typeof MERGE_MODES)[number])) {
    errors.push(`${path}.merge must be one of ${MERGE_MODES.join(", ")}`);
  }
  if (field["nullable"] !== undefined && typeof field["nullable"] !== "boolean") {
    errors.push(`${path}.nullable must be a boolean`);
  }
  if (field["wire"] !== undefined && typeof field["wire"] !== "string") {
    errors.push(`${path}.wire must be a string`);
  }

  const values = field["values"];
  if (values !== undefined) {
    if (!Array.isArray(values) || values.length === 0 || values.some((v) => typeof v !== "string")) {
      errors.push(`${path}.values must be a non-empty array of strings`);
    } else if (new Set(values as readonly string[]).size !== values.length) {
      errors.push(`${path}.values contains duplicates`);
    }
  }

  const jsonType = field["jsonType"];
  if (jsonType !== undefined) {
    if (type !== "json") errors.push(`${path}.jsonType is only valid on a json field`);
    else if (!isRecord(jsonType) || typeof jsonType["as"] !== "string" || jsonType["as"].trim().length === 0) {
      errors.push(`${path}.jsonType.as must be a non-empty string`);
    }
  }
  return errors;
}

async function mustLoadSchema(args: readonly string[]): Promise<SchemaDefinition> {
  return loadSchemaOrThrow(requiredArg(args, "--schema"));
}

async function loadSchemaOrThrow(path: string): Promise<SchemaDefinition> {
  const loaded = await loadSchema(path);
  if (!loaded.ok) throw new Error(loaded.errors.join("\n  "));
  return loaded.schema;
}

// ===========================================================================
// export
// ===========================================================================

/**
 * A scope's authoritative state as snapshot NDJSON for `rehydrate`.
 * Uses `relaySnapshot` so the export matches what §5.13 would serve a client.
 */
export async function exportSnapshotNdjson(databasePath: string, scopeId: string): Promise<string> {
  const [{ openSqliteExecutor }, { loadRelayState }, { relaySnapshot }] = await Promise.all([
    import("weftdb/relay/storage/node-sqlite"),
    import("weftdb/relay/persistence/sqlite"),
    import("weftdb/core/relay"),
  ]);
  const raw = openSqliteExecutor(databasePath);
  try {
    const state = loadRelayState(raw);
    const scope = Object.values(state.scopes).find((s) => String(s.scopeId) === scopeId);
    if (scope === undefined) throw new Error(`scope ${scopeId} is not in ${databasePath}`);
    return encodeSnapshotNdjson(relaySnapshot(state, scope));
  } finally {
    raw.close();
  }
}

/** The NDJSON-encoding half of `exportSnapshotNdjson`, split out so it is testable without a database. */
export function encodeSnapshotNdjson(snapshot: Pick<SnapshotResponse, "rows" | "fields">): string {
  const lines = [
    ...snapshot.rows.map((record) => JSON.stringify(encodeRowLine(record))),
    ...snapshot.fields.map((record) => JSON.stringify(encodeFieldLine(record))),
  ];
  return `${lines.join("\n")}\n`;
}

// ===========================================================================
// rehydrate
// ===========================================================================

/**
 * Snapshot NDJSON to INSERTs for a reporting database. Loading this into
 * the relay or a client would invent rows the protocol does not consider
 * to exist, because §7.1 keeps the relay schema-blind and a client row is
 * keyed on `_weft_row_uid` (§2.6) with `_weft_*` shadow columns.
 * `_weft_row_uid` and visible liveness are emitted so the projection is
 * addressable; it cannot reconstruct a protocol database.
 */
export function rehydrateSnapshotNdjson(input: string): string {
  /** Nested so no key separator can collide. */
  const byTable = new Map<string, Map<string, Map<string, unknown>>>();
  const deleted = new Map<string, Set<string>>();
  const rowsOf = (table: string): Map<string, Map<string, unknown>> => {
    const existing = byTable.get(table);
    if (existing !== undefined) return existing;
    const created = new Map<string, Map<string, unknown>>();
    byTable.set(table, created);
    return created;
  };

  for (const line of input.split("\n")) {
    if (line.trim().length === 0) continue;
    const decoded = decodeSnapshotLine(line);
    if (decoded === null) continue;

    if (decoded.type === "row") {
      if (decoded.liveness === "deleted") {
        const set = deleted.get(decoded.table) ?? new Set<string>();
        set.add(decoded.rowUid);
        deleted.set(decoded.table, set);
      }
      continue;
    }
    const rows = rowsOf(decoded.table);
    const row = rows.get(decoded.rowUid) ?? new Map<string, unknown>([["_weft_row_uid", decoded.rowUid]]);
    // Per §7.3, the codec suffix of the wire identity names the column and
    // directs decoding of the UTF-8 text `decodeCanonicalText` produces.
    // A value that fails to decode is kept as raw text.
    const parsed = parseIdentity(decoded.field);
    let value: unknown;
    try {
      value = codecForToken(parsed?.codec ?? "json").decode(new TextEncoder().encode(decoded.value));
    } catch {
      value = decoded.value;
    }
    row.set(parsed?.wire ?? decoded.field, value);
    rows.set(decoded.rowUid, row);
  }

  const statements = ["-- rehydrated from a weft snapshot; see cli.ts for what this is and is not"];
  for (const [table, rows] of byTable) {
    if (table.length === 0) continue;
    const tombstoned = deleted.get(table) ?? new Set<string>();
    for (const [rowUid, row] of rows) {
      // Emit tombstones with their liveness: §2.10 makes "deleted" a readable state.
      row.set("_weft_liveness_state", tombstoned.has(rowUid) ? "deleted" : "live");
      const columns = [...row.keys()].sort();
      statements.push(
        `INSERT INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(", ")}) ` +
          `VALUES (${columns.map((column) => sqlLiteral(row.get(column))).join(", ")});`,
      );
    }
  }
  return `${statements.join("\n")}\n`;
}

// ===========================================================================
// Small helpers
// ===========================================================================

async function emit(args: readonly string[], output: string): Promise<void> {
  const out = optionalArg(args, "--out");
  if (out === undefined) process.stdout.write(output);
  else await writeOutput(resolve(out), output);
}

async function writeOutput(path: string, output: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, output);
}

async function findDefaultSchema(): Promise<string | undefined> {
  for (const candidate of ["weft.schema.ts", "schema.ts", "weft.schema.json", "schema.json"]) {
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

function requiredArg(args: readonly string[], name: string): string {
  const index = args.indexOf(name);
  const value = index === -1 ? undefined : args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`missing ${name}`);
  return value;
}

function optionalArg(args: readonly string[], name: string): string | undefined {
  return args.includes(name) ? requiredArg(args, name) : undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  // `Temporal.Instant`'s `toJSON` yields quoted `toString()` text. Render
  // the text directly to avoid double-quoting in JSON output.
  const text =
    typeof value === "string" ? value : value instanceof Temporal.Instant ? value.toString() : JSON.stringify(value);
  return `'${text.replaceAll("'", "''")}'`;
}

function isEntryPoint(entry: string | undefined, moduleUrl: string): boolean {
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

// Direct invocation only, so the exports stay importable from tests.
if (isEntryPoint(process.argv[1], import.meta.url)) {
  await main();
}
