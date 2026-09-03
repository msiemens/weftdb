/**
 * `SqliteRelayStore`: schema install, in-memory cache, write-behind diff, and
 * reload from a real on-disk file (`:memory:` cannot be reopened as a second
 * connection).
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteExecutor, type SqliteExecutor } from "../storage/node-sqlite.ts";
import { installRelaySchema, loadRelayState, SqliteRelayStore } from "./sqlite.ts";
import { deriveScopeIndex, fieldKey, rowKey, scopeKey, writerKey, receiptKey } from "../../core/relay/index.ts";
import type { RelayState, ScopeState, WriterState } from "../../core/relay/index.ts";
import type {
  AttemptHash,
  AttemptNo,
  AttemptReceipt,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  FieldName,
  FieldRecord,
  InstallationId,
  RelaySeq,
  RowRecord,
  RowUid,
  SchemaGeneration,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  TableName,
  TombstoneSeq,
  TxnId,
  WriterFence,
  WriterId,
} from "../../core/protocol/index.ts";
import type { SqlExecutor } from "../../shared/sql/executor.ts";
import { canonical } from "../../../../../tests/world/world.fixtures.ts";

const SCOPE = "scope-1" as ScopeId;
const WRITER = "writer-1" as WriterId;
const TABLE = "notes" as TableName;
const ROW_UID = "writer-1#1" as RowUid;

function scopeState(): ScopeState {
  return {
    scopeId: SCOPE,
    epoch: "E1" as Epoch,
    relaySeq: 5 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    schemaVersion: 1 as SchemaVersion,
    schemaHash: "sha-v1" as SchemaHash,
    schemaGeneration: 1 as SchemaGeneration,
    schemaRegistry: { "1": { hash: "sha-v1" as SchemaHash, firstGeneration: 1 as SchemaGeneration } },
    schemaPinned: false,
    pinnedVersion: null,
    safeRelayTimeMs: 1_000,
    gcClockStatus: "ok",
  };
}

function writerState(): WriterState {
  return {
    scopeId: SCOPE,
    writerId: WRITER,
    installationId: "inst-1" as InstallationId,
    epoch: "E1" as Epoch,
    processedTxnSeq: 0 as DeviceTxnSeq,
    acknowledgedReceiptSeq: 0 as DeviceTxnSeq,
    maxCreatedRowSeq: 1 as CreatorRowSeq,
    fence: 1 as WriterFence,
    status: "active",
    lastSeenRelayMs: 1_000,
    openSlot: null,
  };
}

function fieldRecord(): FieldRecord {
  return {
    scopeId: SCOPE,
    table: TABLE,
    rowUid: ROW_UID,
    field: "title" as FieldName,
    value: canonical("hello"),
    hlc: { wallMs: 1, logicalCounter: 0, writerId: WRITER },
    relaySeq: 1 as RelaySeq,
  };
}

function rowRecord(): RowRecord {
  return {
    scopeId: SCOPE,
    table: TABLE,
    rowUid: ROW_UID,
    liveness: { state: "live", hlc: { wallMs: 1, logicalCounter: 0, writerId: WRITER } },
    relaySeq: 1 as RelaySeq,
  };
}

function receipt(): AttemptReceipt {
  return {
    scopeId: SCOPE,
    writerId: WRITER,
    deviceTxnSeq: 1 as DeviceTxnSeq,
    txnId: "txn-1" as TxnId,
    attemptNo: 0 as AttemptNo,
    attemptHash: "h1" as AttemptHash,
    outcomeEpoch: "E1" as Epoch,
    terminal: true,
    outcome: { kind: "committed", changedCurrentState: true, opDispositions: [{ kind: "applied", opIndex: 0 }] },
    outcomeRelaySeq: 1 as RelaySeq,
  };
}

function fullState(): RelayState {
  const fields = { [fieldKey(SCOPE, fieldRecord())]: fieldRecord() };
  const rows = { [rowKey(SCOPE, rowRecord())]: rowRecord() };
  return {
    scopes: { [scopeKey(SCOPE)]: scopeState() },
    writers: { [writerKey(SCOPE, WRITER)]: writerState() },
    receipts: { [receiptKey(SCOPE, WRITER, 1 as DeviceTxnSeq, 0 as AttemptNo)]: receipt() },
    fields,
    rows,
    fieldsByScope: deriveScopeIndex(fields),
    rowsByScope: deriveScopeIndex(rows),
  };
}

let dir: string | undefined;

function tempDbPath(): string {
  dir = mkdtempSync(join(tmpdir(), "weft-relay-sqlite-test-"));
  return join(dir, "relay.sqlite");
}

afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function open(path: string): SqliteExecutor {
  return openSqliteExecutor(path);
}

describe("SqliteRelayStore", () => {
  it("loadRelayState on a freshly installed schema is empty", () => {
    const executor = open(tempDbPath());
    installRelaySchema(executor);
    expect(loadRelayState(executor)).toEqual({
      scopes: {},
      writers: {},
      receipts: {},
      fields: {},
      rows: {},
      fieldsByScope: {},
      rowsByScope: {},
    });
    executor.close();
  });

  it("readSnapshot sees exactly what writeSerialized wrote", async () => {
    const executor = open(tempDbPath());
    installRelaySchema(executor);
    const store = new SqliteRelayStore(executor);

    const next = fullState();
    await store.writeSerialized((_state) => ({ nextState: next, result: undefined }));

    const snapshot = await store.readSnapshot((state) => state);
    expect(snapshot).toEqual(next);
    executor.close();
  });

  it("persists across a reload from a real on-disk database", async () => {
    const path = tempDbPath();
    const executor1 = open(path);
    installRelaySchema(executor1);
    const store1 = new SqliteRelayStore(executor1);

    const next = fullState();
    await store1.writeSerialized(() => ({ nextState: next, result: undefined }));
    executor1.close();

    const executor2 = open(path);
    const store2 = new SqliteRelayStore(executor2);
    const reloaded = await store2.readSnapshot((state) => state);
    expect(reloaded).toEqual(next);
    executor2.close();
  });

  it("writeSerialized deletions remove rows from SQLite, not only from memory", async () => {
    const path = tempDbPath();
    const executor1 = open(path);
    installRelaySchema(executor1);
    const store1 = new SqliteRelayStore(executor1);

    const withEverything = fullState();
    await store1.writeSerialized(() => ({ nextState: withEverything, result: undefined }));

    const withoutReceipt: RelayState = { ...withEverything, receipts: {} };
    await store1.writeSerialized((state) => ({ nextState: { ...state, receipts: {} }, result: undefined }));
    executor1.close();

    const executor2 = open(path);
    const reloaded = loadRelayState(executor2);
    expect(reloaded).toEqual(withoutReceipt);
    const rows = executor2.all({
      sql: "SELECT COUNT(*) AS n FROM txn_attempt_receipts",
      parameters: [],
      decode: (row) => Number(row["n"]),
    });
    expect(rows[0]).toBe(0);
    executor2.close();
  });

  it("schema-version registry is append-only: an existing version is never rewritten", async () => {
    const path = tempDbPath();
    const executor1 = open(path);
    installRelaySchema(executor1);
    const store1 = new SqliteRelayStore(executor1);

    const withV1 = fullState();
    await store1.writeSerialized(() => ({ nextState: withV1, result: undefined }));

    const withV2: RelayState = {
      ...withV1,
      scopes: {
        [scopeKey(SCOPE)]: {
          ...withV1.scopes[scopeKey(SCOPE)],
          schemaVersion: 2 as SchemaVersion,
          schemaHash: "sha-v2" as SchemaHash,
          schemaRegistry: {
            ...withV1.scopes[scopeKey(SCOPE)].schemaRegistry,
            "2": { hash: "sha-v2" as SchemaHash, firstGeneration: 2 as SchemaGeneration },
          },
        },
      },
    };
    await store1.writeSerialized(() => ({ nextState: withV2, result: undefined }));

    // §7.5 forbids rebinding a registered version. A skipped rewrite would leave memory and
    // the file disagreeing.
    const rebound: RelayState = {
      ...withV2,
      scopes: {
        [scopeKey(SCOPE)]: {
          ...withV2.scopes[scopeKey(SCOPE)],
          schemaRegistry: {
            ...withV2.scopes[scopeKey(SCOPE)].schemaRegistry,
            "1": { hash: "sha-v1-replaced" as SchemaHash, firstGeneration: 9 as SchemaGeneration },
          },
        },
      },
    };
    await expect(store1.writeSerialized(() => ({ nextState: rebound, result: undefined }))).rejects.toThrow(
      /rewrote registered schema version 1/u,
    );
    await expect(store1.readSnapshot((s) => s.scopes[scopeKey(SCOPE)]?.schemaRegistry)).resolves.toEqual({
      "1": { hash: "sha-v1", firstGeneration: 1 },
      "2": { hash: "sha-v2", firstGeneration: 2 },
    });
    executor1.close();

    const executor2 = open(path);
    const reloaded = loadRelayState(executor2);
    expect(reloaded.scopes[scopeKey(SCOPE)]?.schemaRegistry).toEqual({
      "1": { hash: "sha-v1", firstGeneration: 1 },
      "2": { hash: "sha-v2", firstGeneration: 2 },
    });
    executor2.close();
  });

  it("no-op writeSerialized (same state reference) performs no writes", async () => {
    const executor = open(tempDbPath());
    installRelaySchema(executor);
    let statements = 0;
    let transactions = 0;
    const counted: SqlExecutor = {
      all: (statement) => executor.all(statement),
      get: (statement) => executor.get(statement),
      run: (statement) => {
        statements += 1;
        executor.run(statement);
      },
      transaction: (body) => {
        transactions += 1;
        return executor.transaction(body);
      },
    };
    const store = new SqliteRelayStore(counted);

    const next = fullState();
    await store.writeSerialized(() => ({ nextState: next, result: undefined }));
    expect(statements).toBeGreaterThan(0);
    expect(transactions).toBe(1);

    const written = statements;
    const result = await store.writeSerialized((state) => ({ nextState: state, result: "unchanged" }));
    expect(result).toBe("unchanged");
    expect(statements).toBe(written);
    expect(transactions).toBe(1);

    const snapshot = await store.readSnapshot((state) => state);
    expect(snapshot).toEqual(next);
    executor.close();
  });
});
