#!/usr/bin/env node
/**
 * `weft` CLI: generate artifacts, lint additive evolution, and convert snapshots.
 *
 * `weft.lock.json` records the schema last generated so `doctor` can lint
 * against it and `generate` can refuse a non-additive change before writing.
 * §7.5 makes a released `(version, hash)` pair protocol history once artifacts
 * ship. There is no `set-schema-hash`: a selection is established by handshake
 * (§3.6), and writing one without registering the pair would reopen §7.5.
 */
import { realpathSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  generateClientDdl,
  generateClientIndexDdl,
  lintAdditiveEvolution,
  quoteIdent,
  type SchemaEvolutionIssue,
} from "weftdb/codegen";
import { generate } from "weftdb/codegen/generate";
import { schemaHash, type SchemaDefinition } from "weftdb/codegen/dsl";
import { generateRelayDdl } from "weftdb/relay/persistence/ddl";
import type { SnapshotResponse } from "weftdb/core/protocol";
import { decodeSnapshotLine, encodeFieldLine, encodeRowLine } from "./snapshot-line.ts";

const LOCK_FILE = "weft.lock.json";
const MERGE_MODES = ["lww", "diff3", "immutable"] as const;
const FIELD_TYPES = ["string", "number", "boolean", "json", "date", "enum"] as const;
const COLLECTION_KINDS = ["collection", "eventLog"] as const;

const USAGE = `usage: weft <command> [options]

  generate   --schema <file> [--out <dir>]      write client artifacts, refresh ${LOCK_FILE}
  doctor     [--schema <file>] [--out <dir>]    validate, and check evolution against ${LOCK_FILE}
  hash       --schema <file> [--out <file>]     print the schema hash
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
      case "hash":
        return await emit(args, `${String(schemaHash(await mustLoadSchema(args)))}\n`);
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

  // Refuse before writing: §7.5 makes a released artifact shape protocol history.
  const previous = await readLock(outDir);
  if (previous !== null) {
    const issues = lintAdditiveEvolution(previous, schema);
    if (issues.length > 0) {
      throw new Error(
        `schema evolution is not additive; nothing written\n${formatIssues(issues)}\n` +
          `  (${LOCK_FILE} records the schema these artifacts were last generated from)`,
      );
    }
  }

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
  await write(
    resolve(outDir, "client.sql"),
    `-- weft schema ${String(schema.schemaVersion)} ${String(schemaHash(schema))}\n${fullClientDdl(schema)}`,
  );
  await write(resolve(outDir, LOCK_FILE), `${JSON.stringify(schema, null, 2)}\n`);
}

/**
 * `generateClientDdl`'s CREATE TABLE statements plus `generateClientIndexDdl`'s
 * indexes. `installClientSchema` runs the two as separate phases so a
 * migration can add a column before indexing it; a one-shot dump for a
 * reader or a fresh `client.sql` has no such ordering to preserve.
 */
function fullClientDdl(schema: SchemaDefinition): string {
  return `${generateClientDdl(schema)}\n${generateClientIndexDdl(schema)}`;
}

async function write(path: string, contents: string): Promise<void> {
  await writeOutput(path, contents);
  process.stdout.write(`weft generate: ${path}\n`);
}

async function readLock(outDir: string): Promise<SchemaDefinition | null> {
  const path = resolve(outDir, LOCK_FILE);
  if (!(await exists(path))) return null;
  const validated = validateSchema(JSON.parse(await readFile(path, "utf8")) as unknown);
  if (!validated.ok) {
    throw new Error(`${LOCK_FILE} is not a valid schema:\n  ${validated.errors.join("\n  ")}`);
  }
  return validated.schema;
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
  say(`version ${String(schema.schemaVersion)}`);
  say(`hash ${String(schemaHash(schema))}`);
  say(`collections ${String(Object.keys(schema.collections).length)}`);

  // A non-nullable field added now is §2.10-absent on existing rows; without a
  // read default the generated decoder throws at render time, not at generate.
  const outDir = optionalArg(args, "--out") ?? "weft-generated";
  const previous = await readLock(outDir);
  if (previous === null) {
    say(`no ${LOCK_FILE} in ${outDir}; evolution not checked (run generate first)`);
  } else {
    const issues = lintAdditiveEvolution(previous, schema);
    if (issues.length > 0) {
      process.stderr.write(`weft doctor: schema evolution is not additive\n${formatIssues(issues)}\n`);
      process.exitCode = 1;
      return;
    }
    say(`evolution from ${LOCK_FILE} is additive`);
  }

  for (const warning of relationshipWarnings(schema)) say(`warning: ${warning}`);
  say("ok");
}

function formatIssues(issues: readonly SchemaEvolutionIssue[]): string {
  return issues.map((issue) => `  ${issue.path}: ${issue.message} [${issue.code}]`).join("\n");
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
  return isRecord(value) && isRecord(value["collections"]) && typeof value["schemaVersion"] === "number";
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
  if (!Number.isInteger(value["schemaVersion"]) || Number(value["schemaVersion"]) < 1) {
    errors.push("schemaVersion must be a positive integer");
  }
  const collections = value["collections"];
  if (!isRecord(collections)) return { ok: false, errors: [...errors, "collections must be an object"] };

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
  }
  return errors.length === 0 ? { ok: true, schema: value as unknown as SchemaDefinition } : { ok: false, errors };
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
    row.set(decoded.field, decoded.value);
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
  const text = typeof value === "string" ? value : JSON.stringify(value);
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
