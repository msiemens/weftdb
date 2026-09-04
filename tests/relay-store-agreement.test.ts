/**
 * `SqliteRelayStore` must agree with `InMemoryLinearizableStore` after any
 * sequence of `writeSerialized` transitions, and a store constructed fresh over
 * the same file must agree with both.
 *
 * One randomised sequence of transitions runs against each store. It starts
 * from a `RelayState` a real relay produced for a real device, then walks scope
 * creation and removal, epoch changes, schema-version registration, pinning and
 * unpinning, the tombstone floor advancing under GC, field writes and
 * overwrites and removals, row liveness moving between live and deleted and
 * back, writers created and fenced and retired and removed, open slots bound
 * and cleared, receipts of every outcome kind, and the acknowledgement
 * watermark dropping them. Transitions that change nothing and transitions that
 * rebuild every record as a fresh object are mixed in.
 *
 * The SQLite store is restarted mid-sequence, both on the connection it was
 * already using and on one opened after the old connection closed.
 *
 * Properties of `LinearizableStore` itself follow. Overlapping
 * `writeSerialized` calls each see every predecessor's result. A transition
 * that fails leaves the cached state and the file where they were. A write
 * acknowledged before the process is killed is still there when the file is
 * reopened.
 */

import { afterAll, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  benchToken,
  readyClient,
  seedInOneTransaction,
  startInProcessRelay,
  tempDirectory,
  todoFields,
  waitForSettled,
  TODOS,
  type TempDirectory,
} from "../bench/fixtures.ts";
import { fieldKey, receiptKey, rowKey, scopeKey, writerKey } from "../packages/weftdb/src/core/relay/index.ts";
import type { OpenSlotBinding, RelayState, ScopeState, WriterState } from "../packages/weftdb/src/core/relay/index.ts";
import type {
  AttemptHash,
  AttemptNo,
  AttemptOutcome,
  AttemptReceipt,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  FieldName,
  FieldRecord,
  Hlc,
  InstallationId,
  RelaySeq,
  RowRecord,
  RowUid,
  SchemaGeneration,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  StringKeyed,
  TableName,
  TombstoneSeq,
  TxnId,
  WriterFence,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";
import type { LinearizableStore } from "../packages/weftdb/src/relay/persistence/index.ts";
import { InMemoryLinearizableStore } from "../packages/weftdb/src/relay/persistence/in-memory.ts";
import {
  installRelaySchema,
  loadRelayState,
  SqliteRelayStore,
} from "../packages/weftdb/src/relay/persistence/sqlite.ts";
import { openSqliteExecutor, type SqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import type { SqlExecutor, SqlStatement } from "../packages/weftdb/src/shared/sql/executor.ts";

const STEPS = 240;
const SEED = 0x5eed_7a11;
const SEED_ROWS = 8;
const CREATE_STEPS = 3;
const FIELDS: readonly string[] = ["title", "notes", "done", "rank", "due_at", "auto_delete_days"];
const TABLES: readonly string[] = [TODOS, "notes", "attachments"];
const GENERATED_SCOPE_PREFIX = "gen-scope-";

const directories: TempDirectory[] = [];

afterAll(() => {
  for (const directory of directories.splice(0)) directory[Symbol.dispose]();
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomBytes(rng: () => number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) out[index] = Math.floor(rng() * 256);
  return out;
}

function choose<Value>(rng: () => number, values: readonly Value[]): Value {
  const value = values[Math.floor(rng() * values.length)];
  if (value === undefined) throw new Error("the generator drew from an empty list");
  return value;
}

/**
 * Sorted, so a store that reloaded from disk and a store that never did pick
 * the same key from equal states.
 */
function pickKey<Value>(map: StringKeyed<Value>, fraction: number): string | null {
  const keys = Object.keys(map).sort();
  if (keys.length === 0) return null;
  return keys[Math.floor(fraction * keys.length)] ?? null;
}

function without<Value>(map: StringKeyed<Value>, keys: ReadonlySet<string>): Record<string, Value> {
  const out: Record<string, Value> = {};
  for (const [key, value] of Object.entries(map)) {
    if (!keys.has(key)) out[key] = value;
  }
  return out;
}

/** Every row across every scope, merged by its already scope-prefixed key. */
function allRows(state: RelayState): Record<string, RowRecord> {
  const out: Record<string, RowRecord> = {};
  for (const scope of Object.values(state.scopes)) Object.assign(out, scope.rows);
  return out;
}

/** Every field across every scope, merged by its already scope-prefixed key. */
function allFields(state: RelayState): Record<string, FieldRecord> {
  const out: Record<string, FieldRecord> = {};
  for (const scope of Object.values(state.scopes)) Object.assign(out, scope.fields);
  return out;
}

/** A `RelayState` a real relay produced for a real device, seeded and settled. */
async function capturedBaseState(directory: TempDirectory): Promise<RelayState> {
  const relay = startInProcessRelay(1);
  const client = await readyClient({
    file: directory.next("device"),
    namespace: "relay-store-differential",
    relay: relay.transport(benchToken(0)),
    token: benchToken(0),
  });
  try {
    await seedInOneTransaction(client.db, SEED_ROWS);
    await waitForSettled(client.db);
    for (let step = 0; step < CREATE_STEPS; step += 1) {
      await client.db.create(TODOS, todoFields(2_000_000 + step));
    }
    await waitForSettled(client.db);
    return await relay.store.readSnapshot((state) => state);
  } finally {
    await client.close();
  }
}

interface Operation {
  readonly name: string;
  readonly apply: (state: RelayState) => RelayState;
}

interface Step {
  readonly operations: readonly Operation[];
  readonly isNoOp: boolean;
}

function hlcOf(rng: () => number, writerId: WriterId): Hlc {
  return {
    wallMs: 1_700_000_000_000 + Math.floor(rng() * 1_000_000),
    logicalCounter: Math.floor(rng() * 8),
    writerId,
  };
}

function outcomeOf(rng: () => number, writerId: WriterId, scopeId: ScopeId): AttemptOutcome {
  const kind = Math.floor(rng() * 7);
  if (kind === 0) {
    return {
      kind: "committed",
      changedCurrentState: rng() < 0.7,
      opDispositions: [
        { kind: "applied", opIndex: 0 },
        { kind: "lww_lost", opIndex: 1 },
        { kind: "duplicate", opIndex: 2 },
      ],
    };
  }
  if (kind === 1) return { kind: "rejected", disposition: "missing_row", failedOpIndex: 1, detail: "no such row" };
  if (kind === 2) {
    return { kind: "rejected", disposition: "protocol_retry_cap_exceeded", failedOpIndex: null, detail: null };
  }
  if (kind === 3) return { kind: "aborted", reason: `abandoned-${Math.floor(rng() * 1000)}` };
  if (kind === 4) {
    return {
      kind: "merge_required",
      conflicts: [
        {
          opIndex: 0,
          current: {
            kind: "present",
            record: {
              scopeId,
              table: choose(rng, TABLES) as TableName,
              rowUid: `gen-row-${Math.floor(rng() * 50)}` as RowUid,
              field: choose(rng, FIELDS) as FieldName,
              value: randomBytes(rng, 1 + Math.floor(rng() * 40)),
              hlc: hlcOf(rng, writerId),
              relaySeq: Math.floor(rng() * 500) as RelaySeq,
            },
          },
        },
        {
          opIndex: 1,
          current: {
            kind: "absent",
            address: {
              table: choose(rng, TABLES) as TableName,
              rowUid: `gen-row-${Math.floor(rng() * 50)}` as RowUid,
              field: choose(rng, FIELDS) as FieldName,
            },
          },
        },
      ],
    };
  }
  if (kind === 5) {
    return {
      kind: "clock_skew",
      relayNowMs: 1_700_000_000_000 + Math.floor(rng() * 1000),
      maximumAcceptedWallMs: 1_700_000_100_000 + Math.floor(rng() * 1000),
      offendingOpIndexes: [0, 2],
    };
  }
  return { kind: "stamp_too_low", opIndex: 0, minimumExclusiveHlc: hlcOf(rng, writerId) };
}

function rebuildOutcome(outcome: AttemptOutcome): AttemptOutcome {
  if (outcome.kind === "committed") {
    return { ...outcome, opDispositions: outcome.opDispositions.map((disposition) => ({ ...disposition })) };
  }
  if (outcome.kind === "merge_required") {
    return {
      ...outcome,
      conflicts: outcome.conflicts.map((conflict) => ({
        opIndex: conflict.opIndex,
        current:
          conflict.current.kind === "present"
            ? {
                kind: "present",
                record: {
                  ...conflict.current.record,
                  value: new Uint8Array(conflict.current.record.value),
                  hlc: { ...conflict.current.record.hlc },
                },
              }
            : { kind: "absent", address: { ...conflict.current.address } },
      })),
    };
  }
  if (outcome.kind === "clock_skew") return { ...outcome, offendingOpIndexes: [...outcome.offendingOpIndexes] };
  return { ...outcome };
}

/** Every record replaced by an equal one, so the identity diff rewrites the whole store. */
function rebuildState(state: RelayState): RelayState {
  const scopes: Record<string, ScopeState> = {};
  for (const [key, scope] of Object.entries(state.scopes)) {
    const registry: Record<string, { hash: SchemaHash; firstGeneration: SchemaGeneration }> = {};
    for (const [version, entry] of Object.entries(scope.schemaRegistry)) registry[version] = { ...entry };
    const fields: Record<string, FieldRecord> = {};
    for (const [fkey, field] of Object.entries(scope.fields)) {
      fields[fkey] = { ...field, value: new Uint8Array(field.value), hlc: { ...field.hlc } };
    }
    const rows: Record<string, RowRecord> = {};
    for (const [rkey, row] of Object.entries(scope.rows)) {
      rows[rkey] = { ...row, liveness: { ...row.liveness, hlc: { ...row.liveness.hlc } } };
    }
    scopes[key] = { ...scope, schemaRegistry: registry, fields, rows };
  }
  const writers: Record<string, WriterState> = {};
  for (const [key, writer] of Object.entries(state.writers)) {
    writers[key] = { ...writer, openSlot: writer.openSlot === null ? null : { ...writer.openSlot } };
  }
  const receipts: Record<string, AttemptReceipt> = {};
  for (const [key, receipt] of Object.entries(state.receipts)) {
    receipts[key] = { ...receipt, outcome: rebuildOutcome(receipt.outcome) };
  }
  return { scopes, writers, receipts };
}

function withScope(state: RelayState, key: string, scope: ScopeState): RelayState {
  return { ...state, scopes: { ...state.scopes, [key]: scope } };
}

interface Counters {
  next: () => number;
}

function operationFor(rng: () => number, counters: Counters): Operation {
  const kind = choose(rng, WEIGHTED);
  const fraction = rng();
  const second = rng();

  if (kind === "create-scope") {
    const serial = counters.next();
    const scopeId = `${GENERATED_SCOPE_PREFIX}${serial}` as ScopeId;
    const hash = `hash-${serial}-1` as SchemaHash;
    const scope: ScopeState = {
      scopeId,
      epoch: `epoch-${serial}` as Epoch,
      relaySeq: Math.floor(fraction * 20) as RelaySeq,
      tombstoneFloorSeq: 0 as TombstoneSeq,
      schemaVersion: 1 as SchemaVersion,
      schemaHash: hash,
      schemaGeneration: 1 as SchemaGeneration,
      schemaRegistry: { "1": { hash, firstGeneration: 1 as SchemaGeneration } },
      schemaPinned: false,
      pinnedVersion: null,
      safeRelayTimeMs: 1_700_000_000_000 + Math.floor(second * 100_000),
      gcClockStatus: "ok",
      fields: {},
      rows: {},
    };
    return {
      name: kind,
      apply: (state) => withScope(state, scopeKey(scopeId), scope),
    };
  }

  if (kind === "touch-scope") {
    const paused = rng() < 0.3;
    return {
      name: kind,
      apply: (state) => {
        const key = pickKey(state.scopes, fraction);
        if (key === null) return state;
        const scope = state.scopes[key];
        return withScope(state, key, {
          ...scope,
          relaySeq: (scope.relaySeq + 1 + Math.floor(second * 4)) as RelaySeq,
          safeRelayTimeMs: scope.safeRelayTimeMs + 1 + Math.floor(second * 5_000),
          gcClockStatus: paused ? "paused_clock_anomaly" : "ok",
        });
      },
    };
  }

  if (kind === "change-epoch") {
    const serial = counters.next();
    return {
      name: kind,
      apply: (state) => {
        const key = pickKey(state.scopes, fraction);
        if (key === null) return state;
        const scope = state.scopes[key];
        const epoch = `epoch-${serial}` as Epoch;
        const writers: Record<string, WriterState> = { ...state.writers };
        for (const [writerKeyText, writer] of Object.entries(state.writers)) {
          if (writer.scopeId === scope.scopeId) writers[writerKeyText] = { ...writer, epoch };
        }
        return { ...withScope(state, key, { ...scope, epoch }), writers };
      },
    };
  }

  if (kind === "register-schema-version") {
    return {
      name: kind,
      apply: (state) => {
        const key = pickKey(state.scopes, fraction);
        if (key === null) return state;
        const scope = state.scopes[key];
        // §7.5 forbids reusing a version this scope has already registered.
        const version = Math.max(scope.schemaVersion, ...Object.keys(scope.schemaRegistry).map(Number)) + 1;
        const hash = `hash-${scope.scopeId}-${version}` as SchemaHash;
        const generation = (scope.schemaGeneration + 1) as SchemaGeneration;
        return withScope(state, key, {
          ...scope,
          schemaVersion: version as SchemaVersion,
          schemaHash: hash,
          schemaGeneration: generation,
          schemaRegistry: { ...scope.schemaRegistry, [String(version)]: { hash, firstGeneration: generation } },
        });
      },
    };
  }

  if (kind === "pin-schema") {
    return {
      name: kind,
      apply: (state) => {
        const key = pickKey(state.scopes, fraction);
        if (key === null) return state;
        const scope = state.scopes[key];
        const versions = Object.keys(scope.schemaRegistry)
          .map(Number)
          .sort((left, right) => left - right);
        const version = versions[Math.floor(second * versions.length)];
        if (version === undefined) return state;
        const entry = scope.schemaRegistry[String(version)];
        if (entry === undefined) return state;
        if (scope.schemaPinned && scope.pinnedVersion === version) return state;
        return withScope(state, key, {
          ...scope,
          schemaPinned: true,
          pinnedVersion: version as SchemaVersion,
          schemaVersion: version as SchemaVersion,
          schemaHash: entry.hash,
        });
      },
    };
  }

  if (kind === "unpin-schema") {
    return {
      name: kind,
      apply: (state) => {
        const key = pickKey(state.scopes, fraction);
        if (key === null) return state;
        const scope = state.scopes[key];
        if (!scope.schemaPinned && scope.pinnedVersion === null) return state;
        return withScope(state, key, { ...scope, schemaPinned: false, pinnedVersion: null });
      },
    };
  }

  if (kind === "advance-tombstone-floor") {
    return {
      name: kind,
      apply: (state) => {
        const key = pickKey(state.scopes, fraction);
        if (key === null) return state;
        const scope = state.scopes[key];
        const seqs = Object.values(scope.rows)
          .filter((row) => row.liveness.state === "deleted")
          .map((row) => (row.liveness.state === "deleted" ? row.liveness.tombstoneSeq : 0))
          .sort((left, right) => left - right);
        const chosen = seqs[Math.floor(second * seqs.length)] ?? scope.tombstoneFloorSeq;
        const floor = Math.max(scope.tombstoneFloorSeq, chosen) as TombstoneSeq;
        const doomedRows = new Set<string>();
        for (const [rowKeyText, row] of Object.entries(scope.rows)) {
          if (row.liveness.state !== "deleted") continue;
          if (row.liveness.tombstoneSeq <= floor) doomedRows.add(rowKeyText);
        }
        const doomedFields = new Set<string>();
        for (const [fieldKeyText, field] of Object.entries(scope.fields)) {
          if (doomedRows.has(rowKey(field.scopeId, field))) doomedFields.add(fieldKeyText);
        }
        if (doomedRows.size === 0 && floor === scope.tombstoneFloorSeq) return state;
        return withScope(state, key, {
          ...scope,
          tombstoneFloorSeq: floor,
          rows: without(scope.rows, doomedRows),
          fields: without(scope.fields, doomedFields),
        });
      },
    };
  }

  if (kind === "remove-scope") {
    return {
      name: kind,
      apply: (state) => {
        const removable = Object.fromEntries(
          Object.entries(state.scopes).filter(([, scope]) => scope.scopeId.startsWith(GENERATED_SCOPE_PREFIX)),
        );
        const key = pickKey(removable, fraction);
        if (key === null) return state;
        const scope = removable[key];
        if (scope === undefined) return state;
        const belongs = <Value extends { readonly scopeId: ScopeId }>(map: StringKeyed<Value>): Set<string> => {
          const out = new Set<string>();
          for (const [entryKey, value] of Object.entries(map)) {
            if (value.scopeId === scope.scopeId) out.add(entryKey);
          }
          return out;
        };
        const scopes = { ...state.scopes };
        delete scopes[key];
        return {
          scopes,
          writers: without(state.writers, belongs(state.writers)),
          receipts: without(state.receipts, belongs(state.receipts)),
        };
      },
    };
  }

  if (kind === "create-row") {
    const serial = counters.next();
    const table = choose(rng, TABLES) as TableName;
    const rowUid = `gen-row-${serial}` as RowUid;
    return {
      name: kind,
      apply: (state) => {
        const scopeKeyText = pickKey(state.scopes, fraction);
        if (scopeKeyText === null) return state;
        const scope = state.scopes[scopeKeyText];
        const record: RowRecord = {
          scopeId: scope.scopeId,
          table,
          rowUid,
          liveness: {
            state: "live",
            hlc: {
              wallMs: 1_700_000_000_000 + serial,
              logicalCounter: 0,
              writerId: `gen-writer-${serial}` as WriterId,
            },
          },
          relaySeq: (scope.relaySeq + 1) as RelaySeq,
        };
        return withScope(state, scopeKeyText, {
          ...scope,
          rows: { ...scope.rows, [rowKey(scope.scopeId, record)]: record },
        });
      },
    };
  }

  if (kind === "flip-row-liveness") {
    const serial = counters.next();
    return {
      name: kind,
      apply: (state) => {
        const merged = allRows(state);
        const key = pickKey(merged, fraction);
        if (key === null) return state;
        const row = merged[key];
        const scope = state.scopes[scopeKey(row.scopeId)];
        if (scope === undefined) return state;
        const hlc: Hlc = {
          wallMs: row.liveness.hlc.wallMs + 1 + Math.floor(second * 1000),
          logicalCounter: Math.floor(second * 8),
          writerId: row.liveness.hlc.writerId,
        };
        const liveness: RowRecord["liveness"] =
          row.liveness.state === "live"
            ? {
                state: "deleted",
                hlc,
                tombstoneSeq: serial as TombstoneSeq,
                tombstonedAtRelayMs: 1_700_000_000_000 + serial,
              }
            : { state: "live", hlc };
        return withScope(state, scopeKey(row.scopeId), {
          ...scope,
          rows: { ...scope.rows, [key]: { ...row, liveness, relaySeq: (row.relaySeq + 1) as RelaySeq } },
        });
      },
    };
  }

  if (kind === "remove-row") {
    return {
      name: kind,
      apply: (state) => {
        const merged = allRows(state);
        const key = pickKey(merged, fraction);
        if (key === null) return state;
        const row = merged[key];
        const scope = state.scopes[scopeKey(row.scopeId)];
        if (scope === undefined) return state;
        const doomedFields = new Set<string>();
        for (const [fieldKeyText, field] of Object.entries(scope.fields)) {
          if (rowKey(field.scopeId, field) === key) doomedFields.add(fieldKeyText);
        }
        const rows = { ...scope.rows };
        delete rows[key];
        return withScope(state, scopeKey(row.scopeId), {
          ...scope,
          rows,
          fields: without(scope.fields, doomedFields),
        });
      },
    };
  }

  if (kind === "write-field") {
    const field = choose(rng, FIELDS) as FieldName;
    const value = randomBytes(rng, 1 + Math.floor(rng() * 64));
    const serial = counters.next();
    return {
      name: kind,
      apply: (state) => {
        const merged = allRows(state);
        const key = pickKey(merged, fraction);
        if (key === null) return state;
        const row = merged[key];
        const scope = state.scopes[scopeKey(row.scopeId)];
        if (scope === undefined) return state;
        const record: FieldRecord = {
          scopeId: row.scopeId,
          table: row.table,
          rowUid: row.rowUid,
          field,
          value,
          hlc: { wallMs: 1_700_000_000_000 + serial, logicalCounter: serial % 8, writerId: row.liveness.hlc.writerId },
          relaySeq: (row.relaySeq + 1) as RelaySeq,
        };
        return withScope(state, scopeKey(row.scopeId), {
          ...scope,
          fields: { ...scope.fields, [fieldKey(row.scopeId, record)]: record },
        });
      },
    };
  }

  if (kind === "overwrite-field") {
    const value = randomBytes(rng, 1 + Math.floor(rng() * 64));
    const serial = counters.next();
    return {
      name: kind,
      apply: (state) => {
        const merged = allFields(state);
        const key = pickKey(merged, fraction);
        if (key === null) return state;
        const record = merged[key];
        const scope = state.scopes[scopeKey(record.scopeId)];
        if (scope === undefined) return state;
        return withScope(state, scopeKey(record.scopeId), {
          ...scope,
          fields: {
            ...scope.fields,
            [key]: {
              ...record,
              value,
              hlc: { ...record.hlc, wallMs: record.hlc.wallMs + 1 + serial, logicalCounter: serial % 8 },
              relaySeq: (record.relaySeq + 1) as RelaySeq,
            },
          },
        });
      },
    };
  }

  if (kind === "remove-field") {
    return {
      name: kind,
      apply: (state) => {
        const merged = allFields(state);
        const key = pickKey(merged, fraction);
        if (key === null) return state;
        const record = merged[key];
        const scope = state.scopes[scopeKey(record.scopeId)];
        if (scope === undefined) return state;
        const fields = { ...scope.fields };
        delete fields[key];
        return withScope(state, scopeKey(record.scopeId), { ...scope, fields });
      },
    };
  }

  if (kind === "create-writer") {
    const serial = counters.next();
    return {
      name: kind,
      apply: (state) => {
        const scopeKeyText = pickKey(state.scopes, fraction);
        if (scopeKeyText === null) return state;
        const scope = state.scopes[scopeKeyText];
        const writer: WriterState = {
          scopeId: scope.scopeId,
          writerId: `gen-writer-${serial}` as WriterId,
          installationId: `gen-install-${serial}` as InstallationId,
          epoch: scope.epoch,
          processedTxnSeq: 0 as DeviceTxnSeq,
          acknowledgedReceiptSeq: 0 as DeviceTxnSeq,
          maxCreatedRowSeq: 0 as CreatorRowSeq,
          fence: 1 as WriterFence,
          status: "active",
          lastSeenRelayMs: 1_700_000_000_000 + serial,
          openSlot: null,
        };
        return { ...state, writers: { ...state.writers, [writerKey(scope.scopeId, writer.writerId)]: writer } };
      },
    };
  }

  if (kind === "bind-open-slot") {
    const serial = counters.next();
    return {
      name: kind,
      apply: (state) => {
        const key = pickKey(state.writers, fraction);
        if (key === null) return state;
        const writer = state.writers[key];
        const openSlot: OpenSlotBinding = {
          txnId: `txn-${serial}` as TxnId,
          attemptNo: Math.floor(second * 4) as AttemptNo,
          attemptHash: `attempt-hash-${serial}` as AttemptHash,
          retryableCount: Math.floor(second * 3),
        };
        return { ...state, writers: { ...state.writers, [key]: { ...writer, openSlot } } };
      },
    };
  }

  if (kind === "clear-open-slot") {
    return {
      name: kind,
      apply: (state) => {
        const key = pickKey(state.writers, fraction);
        if (key === null) return state;
        const writer = state.writers[key];
        if (writer.openSlot === null) return state;
        return {
          ...state,
          writers: {
            ...state.writers,
            [key]: {
              ...writer,
              openSlot: null,
              processedTxnSeq: (writer.processedTxnSeq + 1) as DeviceTxnSeq,
            },
          },
        };
      },
    };
  }

  if (kind === "fence-writer") {
    const serial = counters.next();
    return {
      name: kind,
      apply: (state) => {
        const key = pickKey(state.writers, fraction);
        if (key === null) return state;
        const writer = state.writers[key];
        return {
          ...state,
          writers: {
            ...state.writers,
            [key]: {
              ...writer,
              fence: (writer.fence + 1) as WriterFence,
              installationId: `gen-install-${serial}` as InstallationId,
              lastSeenRelayMs: writer.lastSeenRelayMs + 1 + Math.floor(second * 10_000),
              maxCreatedRowSeq: (writer.maxCreatedRowSeq + 1 + Math.floor(second * 5)) as CreatorRowSeq,
            },
          },
        };
      },
    };
  }

  if (kind === "retire-writer") {
    return {
      name: kind,
      apply: (state) => {
        const key = pickKey(state.writers, fraction);
        if (key === null) return state;
        const writer = state.writers[key];
        if (writer.status === "retired") return state;
        return { ...state, writers: { ...state.writers, [key]: { ...writer, status: "retired", openSlot: null } } };
      },
    };
  }

  if (kind === "remove-writer") {
    return {
      name: kind,
      apply: (state) => {
        const retired = Object.fromEntries(Object.entries(state.writers).filter(([, w]) => w.status === "retired"));
        const key = pickKey(retired, fraction);
        if (key === null) return state;
        const writer = retired[key];
        if (writer === undefined) return state;
        const doomedReceipts = new Set<string>();
        for (const [receiptKeyText, receipt] of Object.entries(state.receipts)) {
          if (receipt.scopeId === writer.scopeId && receipt.writerId === writer.writerId) {
            doomedReceipts.add(receiptKeyText);
          }
        }
        const writers = { ...state.writers };
        delete writers[key];
        return { ...state, writers, receipts: without(state.receipts, doomedReceipts) };
      },
    };
  }

  if (kind === "add-receipt") {
    const serial = counters.next();
    const attemptNo = Math.floor(second * 3) as AttemptNo;
    const terminal = rng() < 0.6;
    const offset = Math.floor(rng() * 4);
    const outcomeSeed = Math.floor(rng() * 0xffff_ffff);
    return {
      name: kind,
      apply: (state) => {
        const key = pickKey(state.writers, fraction);
        if (key === null) return state;
        const writer = state.writers[key];
        const drawOutcome = mulberry32(outcomeSeed);
        const deviceTxnSeq = (writer.processedTxnSeq + 1 + offset) as DeviceTxnSeq;
        const receipt: AttemptReceipt = {
          scopeId: writer.scopeId,
          writerId: writer.writerId,
          deviceTxnSeq,
          txnId: `txn-${serial}` as TxnId,
          attemptNo,
          attemptHash: `attempt-hash-${serial}` as AttemptHash,
          outcomeEpoch: writer.epoch,
          terminal,
          outcome: outcomeOf(drawOutcome, writer.writerId, writer.scopeId),
          outcomeRelaySeq: (serial + 1) as RelaySeq,
        };
        return {
          ...state,
          receipts: {
            ...state.receipts,
            [receiptKey(writer.scopeId, writer.writerId, deviceTxnSeq, attemptNo)]: receipt,
          },
        };
      },
    };
  }

  return {
    name: "acknowledge-receipts",
    apply: (state) => {
      const key = pickKey(state.writers, fraction);
      if (key === null) return state;
      const writer = state.writers[key];
      const seqs = Object.values(state.receipts)
        .filter((receipt) => receipt.scopeId === writer.scopeId && receipt.writerId === writer.writerId)
        .map((receipt) => receipt.deviceTxnSeq)
        .sort((left, right) => left - right);
      const chosen = seqs[Math.floor(second * seqs.length)] ?? writer.acknowledgedReceiptSeq;
      const watermark = Math.max(writer.acknowledgedReceiptSeq, chosen) as DeviceTxnSeq;
      const doomed = new Set<string>();
      for (const [receiptKeyText, receipt] of Object.entries(state.receipts)) {
        if (receipt.scopeId !== writer.scopeId || receipt.writerId !== writer.writerId) continue;
        if (receipt.deviceTxnSeq <= watermark) doomed.add(receiptKeyText);
      }
      if (doomed.size === 0 && watermark === writer.acknowledgedReceiptSeq) return state;
      return {
        ...state,
        writers: { ...state.writers, [key]: { ...writer, acknowledgedReceiptSeq: watermark } },
        receipts: without(state.receipts, doomed),
      };
    },
  };
}

const WEIGHTED: readonly string[] = [
  ...repeat("create-scope", 2),
  ...repeat("touch-scope", 6),
  ...repeat("change-epoch", 3),
  ...repeat("register-schema-version", 4),
  ...repeat("pin-schema", 3),
  ...repeat("unpin-schema", 3),
  ...repeat("advance-tombstone-floor", 4),
  ...repeat("remove-scope", 1),
  ...repeat("create-row", 10),
  ...repeat("flip-row-liveness", 10),
  ...repeat("remove-row", 4),
  ...repeat("write-field", 12),
  ...repeat("overwrite-field", 10),
  ...repeat("remove-field", 6),
  ...repeat("create-writer", 6),
  ...repeat("bind-open-slot", 6),
  ...repeat("clear-open-slot", 5),
  ...repeat("fence-writer", 5),
  ...repeat("retire-writer", 3),
  ...repeat("remove-writer", 2),
  ...repeat("add-receipt", 10),
  ...repeat("acknowledge-receipts", 5),
];

function repeat(name: string, times: number): readonly string[] {
  return Array.from({ length: times }, () => name);
}

const OPERATION_NAMES: readonly string[] = [...new Set(WEIGHTED)];

function generate(steps: number, rng: () => number): readonly Step[] {
  let serial = 0;
  const counters: Counters = {
    next: () => {
      serial += 1;
      return serial;
    },
  };
  const out: Step[] = [];
  for (let step = 0; step < steps; step += 1) {
    const shape = rng();
    if (shape < 0.06) {
      out.push({ operations: [{ name: "no-op", apply: (state) => state }], isNoOp: true });
      continue;
    }
    if (shape < 0.11) {
      out.push({ operations: [{ name: "rebuild-top", apply: (state) => ({ ...state }) }], isNoOp: false });
      continue;
    }
    if (shape < 0.17) {
      out.push({ operations: [{ name: "rebuild-all", apply: rebuildState }], isNoOp: false });
      continue;
    }
    const count = 1 + Math.floor(rng() * 4);
    const operations: Operation[] = [];
    for (let index = 0; index < count; index += 1) operations.push(operationFor(rng, counters));
    out.push({ operations, isNoOp: false });
  }
  return out;
}

function runStep(step: Step, state: RelayState, tally: Map<string, number> | null): RelayState {
  let current = state;
  for (const operation of step.operations) {
    const next = operation.apply(current);
    if (tally !== null && next !== current) tally.set(operation.name, (tally.get(operation.name) ?? 0) + 1);
    current = next;
  }
  return current;
}

async function checkpoint(
  sqliteStore: SqliteRelayStore,
  memoryStore: InMemoryLinearizableStore,
  path: string,
  label: string,
): Promise<void> {
  const oracle = await memoryStore.readSnapshot((state) => state);
  const hot = await sqliteStore.readSnapshot((state) => state);
  expect(hot, `cached state at ${label}`).toStrictEqual(oracle);
  const cold = openSqliteExecutor(path);
  try {
    const reloaded = await new SqliteRelayStore(cold).readSnapshot((state) => state);
    expect(reloaded, `reloaded state at ${label}`).toStrictEqual(oracle);
  } finally {
    cold.close();
  }
}

it("agrees with the in-memory store across a randomised transition sequence, hot and reloaded", async () => {
  const directory = tempDirectory();
  directories.push(directory);
  const base = await capturedBaseState(directory);
  expect(Object.keys(base.scopes).length).toBeGreaterThan(0);
  expect(Object.keys(allFields(base)).length).toBeGreaterThan(0);
  expect(Object.keys(allRows(base)).length).toBeGreaterThan(0);
  expect(Object.keys(base.writers).length).toBeGreaterThan(0);

  const steps = generate(STEPS, mulberry32(SEED));
  const path = directory.file("relay-differential.sqlite");
  const tally = new Map<string, number>();
  let noOpSteps = 0;
  let warmRestarts = 0;
  let coldRestarts = 0;

  let executor: SqliteExecutor = openSqliteExecutor(path);
  try {
    installRelaySchema(executor);
    let sqliteStore = new SqliteRelayStore(executor);
    const memoryStore = new InMemoryLinearizableStore({
      scopes: {},
      writers: {},
      receipts: {},
    });

    await sqliteStore.writeSerialized(() => ({ nextState: base, result: undefined }));
    await memoryStore.writeSerialized(() => ({ nextState: base, result: undefined }));
    await checkpoint(sqliteStore, memoryStore, path, "the captured base state");

    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      if (step.isNoOp) noOpSteps += 1;
      const sqliteMarker = await sqliteStore.writeSerialized((state) => ({
        nextState: runStep(step, state, null),
        result: index,
      }));
      const memoryMarker = await memoryStore.writeSerialized((state) => ({
        nextState: runStep(step, state, tally),
        result: index,
      }));
      expect(sqliteMarker).toBe(memoryMarker);

      if (index % 5 === 0) await checkpoint(sqliteStore, memoryStore, path, `step ${index}`);

      if (index % 37 === 0 && index > 0) {
        sqliteStore = new SqliteRelayStore(executor);
        warmRestarts += 1;
      } else if (index % 53 === 0 && index > 0) {
        executor.close();
        executor = openSqliteExecutor(path);
        sqliteStore = new SqliteRelayStore(executor);
        coldRestarts += 1;
      }
    }

    await checkpoint(sqliteStore, memoryStore, path, "the end of the sequence");

    const final = await memoryStore.readSnapshot((state) => state);
    expect(Object.keys(final.scopes).length).toBeGreaterThan(0);
    expect(Object.keys(final.receipts).length).toBeGreaterThan(0);

    const missing = OPERATION_NAMES.filter((name) => (tally.get(name) ?? 0) === 0);
    expect(missing, "every generated transition kind must change the state at least once").toStrictEqual([]);
    expect(tally.get("rebuild-all") ?? 0).toBeGreaterThan(0);
    expect(tally.get("rebuild-top") ?? 0).toBeGreaterThan(0);
    expect(noOpSteps).toBeGreaterThan(0);
    expect(warmRestarts).toBeGreaterThan(0);
    expect(coldRestarts).toBeGreaterThan(0);
  } finally {
    executor.close();
  }
}, 300_000);

const RACE_SCOPE = "race-scope" as ScopeId;
const RACE_WRITER = "race-writer" as WriterId;
const RACE_TABLE = "race-table" as TableName;
const RACE_ROUNDS = 40;

function raceScope(counter: number): ScopeState {
  return {
    scopeId: RACE_SCOPE,
    epoch: "E1" as Epoch,
    relaySeq: counter as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    schemaVersion: 1 as SchemaVersion,
    schemaHash: "race-hash-1" as SchemaHash,
    schemaGeneration: 1 as SchemaGeneration,
    schemaRegistry: { "1": { hash: "race-hash-1" as SchemaHash, firstGeneration: 1 as SchemaGeneration } },
    schemaPinned: false,
    pinnedVersion: null,
    safeRelayTimeMs: 1_700_000_000_000,
    gcClockStatus: "ok",
    fields: {},
    rows: {},
  };
}

function raceState(counter: number): RelayState {
  return {
    scopes: { [scopeKey(RACE_SCOPE)]: raceScope(counter) },
    writers: {},
    receipts: {},
  };
}

function counterOf(state: RelayState): number {
  const scope = state.scopes[scopeKey(RACE_SCOPE)];
  if (scope === undefined) throw new Error("the race scope is missing");
  return scope.relaySeq;
}

/**
 * Fires `RACE_ROUNDS` overlapping `writeSerialized` calls without awaiting any
 * of them, and reports the counter each `fn` was handed.
 */
async function raceCounter(store: LinearizableStore): Promise<readonly number[]> {
  const observed: number[] = [];
  const pending: Promise<number>[] = [];
  for (let round = 0; round < RACE_ROUNDS; round += 1) {
    pending.push(
      store.writeSerialized((state) => {
        const seen = counterOf(state);
        observed.push(seen);
        return { nextState: raceState(seen + 1), result: seen };
      }),
    );
  }
  await Promise.all(pending);
  return observed;
}

it("runs overlapping writeSerialized calls one after another, losing no increment", async () => {
  const directory = tempDirectory();
  directories.push(directory);
  const executor = openSqliteExecutor(directory.file("race.sqlite"));
  const expected = Array.from({ length: RACE_ROUNDS }, (_unused, index) => index);
  try {
    installRelaySchema(executor);
    const sqliteStore = new SqliteRelayStore(executor);
    await sqliteStore.writeSerialized(() => ({ nextState: raceState(0), result: undefined }));
    expect(await raceCounter(sqliteStore)).toStrictEqual(expected);
    expect(await sqliteStore.readSnapshot(counterOf)).toBe(RACE_ROUNDS);
    expect(loadRelayState(executor).scopes[scopeKey(RACE_SCOPE)]?.relaySeq).toBe(RACE_ROUNDS);

    const memoryStore = new InMemoryLinearizableStore(raceState(0));
    expect(await raceCounter(memoryStore)).toStrictEqual(expected);
    expect(await memoryStore.readSnapshot(counterOf)).toBe(RACE_ROUNDS);
  } finally {
    executor.close();
  }
});

interface ArmedExecutor extends SqlExecutor {
  /** The next `run` after this many succeed throws, once. */
  arm(after: number): void;
  runs(): number;
}

function armedExecutor(inner: SqlExecutor): ArmedExecutor {
  let remaining: number | null = null;
  let count = 0;
  return {
    all<Decoded>(statement: SqlStatement<Decoded>): readonly Decoded[] {
      return inner.all(statement);
    },
    get<Decoded>(statement: SqlStatement<Decoded>): Decoded | undefined {
      return inner.get(statement);
    },
    run(statement: {
      readonly sql: string;
      readonly parameters: readonly (string | number | bigint | Uint8Array<ArrayBuffer> | null)[];
    }): void {
      count += 1;
      if (remaining !== null) {
        if (remaining === 0) {
          remaining = null;
          throw new Error("the disk refused the write");
        }
        remaining -= 1;
      }
      inner.run(statement);
    },
    transaction<Result>(body: () => Result): Result {
      return inner.transaction(body);
    },
    arm(after: number): void {
      remaining = after;
    },
    runs(): number {
      return count;
    },
  };
}

/** A scope, a writer, a receipt, two rows, and two fields, all in one scope. */
function crowdedState(counter: number): RelayState {
  const hlc: Hlc = { wallMs: 1_700_000_000_000 + counter, logicalCounter: 0, writerId: RACE_WRITER };
  const rows: Record<string, RowRecord> = {};
  const fields: Record<string, FieldRecord> = {};
  for (const suffix of ["a", "b"]) {
    const row: RowRecord = {
      scopeId: RACE_SCOPE,
      table: RACE_TABLE,
      rowUid: `row-${suffix}` as RowUid,
      liveness:
        counter % 2 === 0
          ? { state: "live", hlc }
          : { state: "deleted", hlc, tombstoneSeq: counter as TombstoneSeq, tombstonedAtRelayMs: 1_700_000_000_000 },
      relaySeq: counter as RelaySeq,
    };
    rows[rowKey(RACE_SCOPE, row)] = row;
    const field: FieldRecord = {
      scopeId: RACE_SCOPE,
      table: RACE_TABLE,
      rowUid: row.rowUid,
      field: "title" as FieldName,
      value: new Uint8Array([counter % 256, suffix.charCodeAt(0)]),
      hlc,
      relaySeq: counter as RelaySeq,
    };
    fields[fieldKey(RACE_SCOPE, field)] = field;
  }
  const writer: WriterState = {
    scopeId: RACE_SCOPE,
    writerId: RACE_WRITER,
    installationId: `install-${counter}` as InstallationId,
    epoch: "E1" as Epoch,
    processedTxnSeq: counter as DeviceTxnSeq,
    acknowledgedReceiptSeq: 0 as DeviceTxnSeq,
    maxCreatedRowSeq: 2 as CreatorRowSeq,
    fence: 1 as WriterFence,
    status: "active",
    lastSeenRelayMs: 1_700_000_000_000 + counter,
    openSlot:
      counter % 2 === 0
        ? null
        : {
            txnId: `txn-${counter}` as TxnId,
            attemptNo: 0 as AttemptNo,
            attemptHash: `hash-${counter}` as AttemptHash,
            retryableCount: 1,
          },
  };
  const receipt: AttemptReceipt = {
    scopeId: RACE_SCOPE,
    writerId: RACE_WRITER,
    deviceTxnSeq: 1 as DeviceTxnSeq,
    txnId: `txn-${counter}` as TxnId,
    attemptNo: 0 as AttemptNo,
    attemptHash: `hash-${counter}` as AttemptHash,
    outcomeEpoch: "E1" as Epoch,
    terminal: true,
    outcome: { kind: "aborted", reason: `abandoned-${counter}` },
    outcomeRelaySeq: counter as RelaySeq,
  };
  return {
    scopes: { [scopeKey(RACE_SCOPE)]: { ...raceScope(counter), fields, rows } },
    writers: { [writerKey(RACE_SCOPE, RACE_WRITER)]: writer },
    receipts: { [receiptKey(RACE_SCOPE, RACE_WRITER, 1 as DeviceTxnSeq, 0 as AttemptNo)]: receipt },
  };
}

it("leaves the cached state and the file untouched when a transition fails", async () => {
  const directory = tempDirectory();
  directories.push(directory);
  const path = directory.file("atomicity.sqlite");
  const inner = openSqliteExecutor(path);
  try {
    installRelaySchema(inner);
    const executor = armedExecutor(inner);
    const store = new SqliteRelayStore(executor);
    await store.writeSerialized(() => ({ nextState: crowdedState(2), result: undefined }));
    const before = await store.readSnapshot((state) => state);

    await expect(
      store.writeSerialized(() => {
        throw new Error("the transition gave up");
      }),
    ).rejects.toThrow("the transition gave up");
    expect(await store.readSnapshot((state) => state)).toStrictEqual(before);
    expect(loadRelayState(inner)).toStrictEqual(before);

    // The write itself fails, after `fn` has already produced a next state.
    const statements = executor.runs();
    executor.arm(2);
    await expect(store.writeSerialized(() => ({ nextState: crowdedState(3), result: undefined }))).rejects.toThrow(
      "the disk refused the write",
    );
    expect(executor.runs()).toBeGreaterThan(statements + 2);
    expect(await store.readSnapshot((state) => state)).toStrictEqual(before);
    expect(loadRelayState(inner)).toStrictEqual(before);

    const cold = openSqliteExecutor(path);
    try {
      expect(await new SqliteRelayStore(cold).readSnapshot((state) => state)).toStrictEqual(before);
    } finally {
      cold.close();
    }

    // The store still accepts work after both failures.
    const after = crowdedState(4);
    await store.writeSerialized(() => ({ nextState: after, result: undefined }));
    expect(await store.readSnapshot((state) => state)).toStrictEqual(after);
    expect(loadRelayState(inner)).toStrictEqual(after);
  } finally {
    inner.close();
  }
});

it("keeps a rejected transition from stopping the in-memory store's queue", async () => {
  const store = new InMemoryLinearizableStore(raceState(0));
  await expect(
    store.writeSerialized(() => {
      throw new Error("the transition gave up");
    }),
  ).rejects.toThrow("the transition gave up");
  expect(await store.readSnapshot(counterOf)).toBe(0);
  await store.writeSerialized((state) => ({ nextState: raceState(counterOf(state) + 1), result: undefined }));
  expect(await store.readSnapshot(counterOf)).toBe(1);
});

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX = fileURLToPath(import.meta.resolve("tsx/cli"));
const SQLITE_MODULE = pathToFileURL(join(ROOT, "packages/weftdb/src/relay/persistence/sqlite.ts")).href;
const EXECUTOR_MODULE = pathToFileURL(join(ROOT, "packages/weftdb/src/relay/storage/node-sqlite.ts")).href;
const KEYS_MODULE = pathToFileURL(join(ROOT, "packages/weftdb/src/core/relay/index.ts")).href;

/**
 * Appends one field, one row and one receipt per round, and moves the scope's
 * `relaySeq` to the round number, so a recovered file is consistent only if the
 * count of each matches that number.
 */
const KILL_CHILD = `
import { installRelaySchema, SqliteRelayStore } from ${JSON.stringify(SQLITE_MODULE)};
import { openSqliteExecutor } from ${JSON.stringify(EXECUTOR_MODULE)};
import { fieldKey, receiptKey, rowKey, scopeKey } from ${JSON.stringify(KEYS_MODULE)};

const path = process.argv[2];
const executor = openSqliteExecutor(path);
installRelaySchema(executor);
const store = new SqliteRelayStore(executor);

const scope = (round) => ({
  scopeId: "kill-scope",
  epoch: "E1",
  relaySeq: round,
  tombstoneFloorSeq: 0,
  schemaVersion: 1,
  schemaHash: "kill-hash-1",
  schemaGeneration: 1,
  schemaRegistry: { "1": { hash: "kill-hash-1", firstGeneration: 1 } },
  schemaPinned: false,
  pinnedVersion: null,
  safeRelayTimeMs: 1700000000000,
  gcClockStatus: "ok",
});
const hlc = { wallMs: 1700000000000, logicalCounter: 0, writerId: "kill-writer" };

// This file is transformed without a package manifest, so no top-level await.
void (async () => {
for (let round = 1; round < 100000; round += 1) {
  const receipt = {
    scopeId: "kill-scope",
    writerId: "kill-writer",
    deviceTxnSeq: round,
    txnId: "txn-" + round,
    attemptNo: 0,
    attemptHash: "hash-" + round,
    outcomeEpoch: "E1",
    terminal: true,
    outcome: { kind: "aborted", reason: "round-" + round },
    outcomeRelaySeq: round,
  };
  const field = {
    scopeId: "kill-scope",
    table: "kill-table",
    rowUid: "row-" + round,
    field: "title",
    value: new Uint8Array([round % 256]),
    hlc,
    relaySeq: round,
  };
  const row = {
    scopeId: "kill-scope",
    table: "kill-table",
    rowUid: "row-" + round,
    liveness: { state: "live", hlc },
    relaySeq: round,
  };
  await store.writeSerialized((state) => {
    const prior = state.scopes[scopeKey("kill-scope")];
    const priorFields = prior === undefined ? {} : prior.fields;
    const priorRows = prior === undefined ? {} : prior.rows;
    return {
      nextState: {
        scopes: {
          [scopeKey("kill-scope")]: {
            ...scope(round),
            fields: { ...priorFields, [fieldKey("kill-scope", field)]: field },
            rows: { ...priorRows, [rowKey("kill-scope", row)]: row },
          },
        },
        writers: {},
        receipts: { ...state.receipts, [receiptKey("kill-scope", "kill-writer", round, 0)]: receipt },
      },
      result: undefined,
    };
  });
  process.stdout.write("ack " + round + "\\n");
}
})();
`;

const ACKS_BEFORE_KILL = 15;

/**
 * `tsx` runs the script in a grandchild, so signalling the process it spawned
 * leaves the writer alive and still committing. `detached` puts the pair in
 * their own group and the negative pid signals both at once.
 */
function killAfterAcks(script: string, databasePath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TSX, script, databasePath], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let seen = 0;
    let buffer = "";
    let stderr = "";
    let killed = false;
    const group = (): void => {
      if (killed || child.pid === undefined) return;
      killed = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      group();
      reject(new Error(`the writer never reached ${String(ACKS_BEFORE_KILL)} acknowledgements: ${stderr}`));
    }, 60_000);
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (const line of buffer.split("\n")) {
        const match = /^ack (\d+)$/u.exec(line);
        if (match?.[1] !== undefined) seen = Math.max(seen, Number(match[1]));
      }
      buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
      if (seen >= ACKS_BEFORE_KILL) group();
    });
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(timer);
      if (!killed) reject(new Error(`the writer stopped by itself after ${String(seen)}: ${stderr}`));
      else if (seen === 0) reject(new Error(`the writer acknowledged nothing: ${stderr}`));
      else resolve(seen);
    });
  });
}

it("keeps every acknowledged write after the writing process is killed", async () => {
  const directory = tempDirectory();
  directories.push(directory);
  const script = directory.file("kill-writer.ts");
  writeFileSync(script, KILL_CHILD);
  const databasePath = directory.file("kill.sqlite");

  const acknowledged = await killAfterAcks(script, databasePath);
  expect(acknowledged).toBeGreaterThanOrEqual(ACKS_BEFORE_KILL);

  const executor = openSqliteExecutor(databasePath);
  try {
    const recovered = loadRelayState(executor);
    const scope = recovered.scopes[scopeKey("kill-scope" as ScopeId)];
    if (scope === undefined) throw new Error("the killed writer left no scope behind");
    // No transaction the writer acknowledged may be missing.
    expect(scope.relaySeq).toBeGreaterThanOrEqual(acknowledged);
    // And the file holds a whole number of rounds, never a torn one.
    const rounds = scope.relaySeq;
    const expected = Array.from({ length: rounds }, (_unused, index) => `row-${index + 1}`).sort();
    expect(
      Object.values(scope.rows)
        .map((row) => String(row.rowUid))
        .sort(),
    ).toStrictEqual(expected);
    expect(
      Object.values(scope.fields)
        .map((field) => String(field.rowUid))
        .sort(),
    ).toStrictEqual(expected);
    expect(
      Object.values(recovered.receipts)
        .map((receipt) => Number(receipt.deviceTxnSeq))
        .sort((a, b) => a - b),
    ).toStrictEqual(Array.from({ length: rounds }, (_unused, index) => index + 1));
  } finally {
    executor.close();
  }
}, 120_000);
