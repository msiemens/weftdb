/**
 * SQLite `LinearizableStore`. The caller supplies the `SqlExecutor`; this
 * file never imports a driver.
 *
 * Holds the full `RelayState` in memory and writes only the diff. Core
 * transitions replace map entries by spreading, so reference inequality is
 * an exact dirty check.
 *
 * `fn` always runs against this store's only copy, which is never re-read
 * from disk. That satisfies `writeSerialized` as long as one
 * `SqliteRelayStore` is the only writer (true for `node:sqlite` `DatabaseSync`).
 */

import { generateRelayDdl } from "./ddl.ts";
import { splitSql } from "../../shared/sql/ddl.ts";
import { fromWireJson, toWireJson } from "../../shared/codec/envelope-json.ts";
import { decodeHlc, encodeHlc } from "../../shared/codec/hlc.ts";
import { fieldKey, receiptKey, rowKey, scopeKey, writerKey } from "../../core/relay/index.ts";
import type { LinearizableStore } from "./index.ts";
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
  InstallationId,
  LivenessRegister,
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
import type { OpenSlotBinding, RelayState, ScopeState, WriterState } from "../../core/relay/index.ts";
import type { SqlExecutor, SqlRow } from "../../shared/sql/executor.ts";

function column(row: SqlRow, name: string): SqlRow[string] {
  const value = row[name];
  if (value === undefined) throw new Error(`missing SQL column: ${name}`);
  return value;
}

function requiredString(value: SqlRow[string]): string {
  if (typeof value !== "string") throw new Error("expected SQL string");
  return value;
}

function nullableString(value: SqlRow[string]): string | null {
  return value === null ? null : requiredString(value);
}

function requiredNumber(value: SqlRow[string]): number {
  if (typeof value !== "number") throw new Error("expected SQL number");
  return value;
}

function nullableNumber(value: SqlRow[string]): number | null {
  return value === null ? null : requiredNumber(value);
}

function requiredBytes(value: SqlRow[string]): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("expected SQL blob");
  return value;
}

/**
 * `AttemptOutcome` as text. `MergeRequiredOutcome.conflicts[].current` can
 * hold `CanonicalBytes`, so this uses the same base64-marker walk as transport.
 */
function encodeOutcome(outcome: AttemptOutcome): string {
  return JSON.stringify(toWireJson(outcome));
}

function decodeOutcome(text: string): AttemptOutcome {
  return fromWireJson(JSON.parse(text)) as AttemptOutcome;
}

/** Idempotent DDL install. The relay schema is fixed, so no ALTER-diffing is needed. */
export function installRelaySchema(executor: SqlExecutor): void {
  executor.transaction(() => {
    for (const sql of splitSql(generateRelayDdl())) {
      executor.run({ sql, parameters: [] });
    }
  });
}

function decodeField(row: SqlRow): FieldRecord {
  return {
    scopeId: requiredString(column(row, "scope_id")) as ScopeId,
    table: requiredString(column(row, "table_name")) as TableName,
    rowUid: requiredString(column(row, "row_uid")) as RowUid,
    field: requiredString(column(row, "field")) as FieldName,
    value: requiredBytes(column(row, "value")),
    hlc: decodeHlc(requiredString(column(row, "hlc"))),
    relaySeq: requiredNumber(column(row, "relay_seq")) as RelaySeq,
  };
}

function decodeLivenessRegister(row: SqlRow): LivenessRegister {
  const state = requiredString(column(row, "liveness_state"));
  const hlc = decodeHlc(requiredString(column(row, "liveness_hlc")));
  if (state === "live") return { state: "live", hlc };
  if (state !== "deleted") throw new Error(`invalid liveness state: ${state}`);
  return {
    state: "deleted",
    hlc,
    tombstoneSeq: requiredNumber(column(row, "tombstone_seq")) as TombstoneSeq,
    tombstonedAtRelayMs: requiredNumber(column(row, "tombstoned_at_server_ms")),
  };
}

function decodeRow(row: SqlRow): RowRecord {
  return {
    scopeId: requiredString(column(row, "scope_id")) as ScopeId,
    table: requiredString(column(row, "table_name")) as TableName,
    rowUid: requiredString(column(row, "row_uid")) as RowUid,
    liveness: decodeLivenessRegister(row),
    relaySeq: requiredNumber(column(row, "relay_seq")) as RelaySeq,
  };
}

function decodeGcClockStatus(value: string): ScopeState["gcClockStatus"] {
  if (value !== "ok" && value !== "paused_clock_anomaly") throw new Error(`invalid gc clock status: ${value}`);
  return value;
}

/** `ScopeState` without `schemaRegistry`/`fields`/`rows`, which separate queries supply. */
function decodeScopeWithoutRegistry(row: SqlRow): Omit<ScopeState, "schemaRegistry" | "fields" | "rows"> {
  return {
    scopeId: requiredString(column(row, "scope_id")) as ScopeId,
    epoch: requiredString(column(row, "epoch")) as Epoch,
    relaySeq: requiredNumber(column(row, "relay_seq")) as RelaySeq,
    tombstoneFloorSeq: requiredNumber(column(row, "tombstone_floor_seq")) as TombstoneSeq,
    schemaVersion: requiredNumber(column(row, "schema_version")) as SchemaVersion,
    schemaHash: requiredString(column(row, "schema_hash")) as SchemaHash,
    schemaGeneration: requiredNumber(column(row, "schema_generation")) as SchemaGeneration,
    schemaPinned: requiredNumber(column(row, "schema_pinned")) !== 0,
    pinnedVersion: nullableNumber(column(row, "pinned_version")) as SchemaVersion | null,
    safeRelayTimeMs: requiredNumber(column(row, "safe_relay_time_ms")),
    gcClockStatus: decodeGcClockStatus(requiredString(column(row, "gc_clock_status"))),
  };
}

function decodeOpenSlot(row: SqlRow): OpenSlotBinding | null {
  const txnId = nullableString(column(row, "open_txn_id"));
  if (txnId === null) return null;
  return {
    txnId: txnId as TxnId,
    attemptNo: requiredNumber(column(row, "open_attempt_no")) as AttemptNo,
    attemptHash: requiredString(column(row, "open_attempt_hash")) as AttemptHash,
    retryableCount: requiredNumber(column(row, "open_retryable_count")),
  };
}

function decodeWriter(row: SqlRow): WriterState {
  const status = requiredString(column(row, "status"));
  if (status !== "active" && status !== "retired") throw new Error(`invalid writer status: ${status}`);
  return {
    scopeId: requiredString(column(row, "scope_id")) as ScopeId,
    writerId: requiredString(column(row, "writer_id")) as WriterId,
    installationId: requiredString(column(row, "installation_id")) as InstallationId,
    epoch: requiredString(column(row, "epoch")) as Epoch,
    processedTxnSeq: requiredNumber(column(row, "processed_txn_seq")) as DeviceTxnSeq,
    acknowledgedReceiptSeq: requiredNumber(column(row, "acknowledged_receipt_seq")) as DeviceTxnSeq,
    maxCreatedRowSeq: requiredNumber(column(row, "max_created_row_seq")) as CreatorRowSeq,
    fence: requiredNumber(column(row, "fence")) as WriterFence,
    status,
    lastSeenRelayMs: requiredNumber(column(row, "last_seen_relay_ms")),
    openSlot: decodeOpenSlot(row),
  };
}

function decodeReceipt(row: SqlRow): AttemptReceipt {
  return {
    scopeId: requiredString(column(row, "scope_id")) as ScopeId,
    writerId: requiredString(column(row, "writer_id")) as WriterId,
    deviceTxnSeq: requiredNumber(column(row, "device_txn_seq")) as DeviceTxnSeq,
    txnId: requiredString(column(row, "txn_id")) as TxnId,
    attemptNo: requiredNumber(column(row, "attempt_no")) as AttemptNo,
    attemptHash: requiredString(column(row, "attempt_hash")) as AttemptHash,
    outcomeEpoch: requiredString(column(row, "outcome_epoch")) as Epoch,
    terminal: requiredNumber(column(row, "terminal")) !== 0,
    outcome: decodeOutcome(requiredString(column(row, "outcome_blob"))),
    outcomeRelaySeq: requiredNumber(column(row, "outcome_relay_seq")) as RelaySeq,
  };
}

export function loadRelayState(executor: SqlExecutor): RelayState {
  const registryByScope = new Map<string, Record<string, { hash: SchemaHash; firstGeneration: SchemaGeneration }>>();
  for (const row of executor.all({
    sql: "SELECT scope_id, schema_version, schema_hash, first_generation FROM schema_versions",
    parameters: [],
    decode: (row: SqlRow) => ({
      scopeId: requiredString(column(row, "scope_id")),
      version: requiredNumber(column(row, "schema_version")),
      hash: requiredString(column(row, "schema_hash")) as SchemaHash,
      firstGeneration: requiredNumber(column(row, "first_generation")) as SchemaGeneration,
    }),
  })) {
    const registry = registryByScope.get(row.scopeId) ?? {};
    registry[String(row.version)] = { hash: row.hash, firstGeneration: row.firstGeneration };
    registryByScope.set(row.scopeId, registry);
  }

  const fieldsByScope = new Map<string, Record<string, FieldRecord>>();
  for (const row of executor.all({
    sql: "SELECT scope_id, table_name, row_uid, field, value, hlc, relay_seq FROM fields",
    parameters: [],
    decode: decodeField,
  })) {
    const bucket = fieldsByScope.get(row.scopeId) ?? {};
    bucket[fieldKey(row.scopeId, row)] = row;
    fieldsByScope.set(row.scopeId, bucket);
  }

  const rowsByScope = new Map<string, Record<string, RowRecord>>();
  for (const row of executor.all({
    sql:
      "SELECT scope_id, table_name, row_uid, liveness_state, liveness_hlc, tombstone_seq, " +
      "tombstoned_at_server_ms, relay_seq FROM rows",
    parameters: [],
    decode: decodeRow,
  })) {
    const bucket = rowsByScope.get(row.scopeId) ?? {};
    bucket[rowKey(row.scopeId, row)] = row;
    rowsByScope.set(row.scopeId, bucket);
  }

  const scopes: Record<string, ScopeState> = {};
  for (const row of executor.all({
    sql:
      "SELECT scope_id, epoch, relay_seq, tombstone_floor_seq, schema_version, schema_hash, schema_generation, " +
      "schema_pinned, pinned_version, safe_relay_time_ms, gc_clock_status FROM scope_state",
    parameters: [],
    decode: decodeScopeWithoutRegistry,
  })) {
    scopes[scopeKey(row.scopeId)] = {
      ...row,
      schemaRegistry: registryByScope.get(row.scopeId) ?? {},
      fields: fieldsByScope.get(row.scopeId) ?? {},
      rows: rowsByScope.get(row.scopeId) ?? {},
    };
  }

  const writers: Record<string, WriterState> = {};
  for (const row of executor.all({
    sql:
      "SELECT scope_id, writer_id, installation_id, epoch, processed_txn_seq, acknowledged_receipt_seq, " +
      "max_created_row_seq, fence, status, last_seen_relay_ms, open_txn_id, open_attempt_no, open_attempt_hash, " +
      "open_retryable_count FROM writers",
    parameters: [],
    decode: decodeWriter,
  })) {
    writers[writerKey(row.scopeId, row.writerId)] = row;
  }

  const receipts: Record<string, AttemptReceipt> = {};
  for (const row of executor.all({
    sql:
      "SELECT scope_id, writer_id, device_txn_seq, attempt_no, txn_id, attempt_hash, outcome_epoch, terminal, " +
      "outcome_blob, outcome_relay_seq FROM txn_attempt_receipts",
    parameters: [],
    decode: decodeReceipt,
  })) {
    receipts[receiptKey(row.scopeId, row.writerId, row.deviceTxnSeq, row.attemptNo)] = row;
  }

  return { scopes, writers, receipts };
}

/** By-reference dirty check, plus removed values so they can be deleted. */
function diffRecord<T>(
  previous: Readonly<Record<string, T>>,
  next: Readonly<Record<string, T>>,
): { readonly changed: readonly T[]; readonly removed: readonly T[] } {
  const changed: T[] = [];
  for (const [key, value] of Object.entries(next)) {
    if (previous[key] !== value) changed.push(value);
  }
  const removed: T[] = [];
  for (const [key, value] of Object.entries(previous)) {
    if (!Object.hasOwn(next, key)) removed.push(value);
  }
  return { changed, removed };
}

function persistField(executor: SqlExecutor, field: FieldRecord): void {
  executor.run({
    sql: `INSERT INTO fields (scope_id, table_name, row_uid, field, value, hlc, relay_seq)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (scope_id, table_name, row_uid, field) DO UPDATE SET
  value = excluded.value, hlc = excluded.hlc, relay_seq = excluded.relay_seq`,
    parameters: [
      field.scopeId,
      field.table,
      field.rowUid,
      field.field,
      new Uint8Array(field.value),
      encodeHlc(field.hlc),
      field.relaySeq,
    ],
  });
}

function deleteField(executor: SqlExecutor, field: FieldRecord): void {
  executor.run({
    sql: "DELETE FROM fields WHERE scope_id = ? AND table_name = ? AND row_uid = ? AND field = ?",
    parameters: [field.scopeId, field.table, field.rowUid, field.field],
  });
}

function persistRow(executor: SqlExecutor, row: RowRecord): void {
  const deleted = row.liveness.state === "deleted";
  executor.run({
    sql: `INSERT INTO rows (scope_id, table_name, row_uid, liveness_state, liveness_hlc, tombstone_seq, tombstoned_at_server_ms, relay_seq)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (scope_id, table_name, row_uid) DO UPDATE SET
  liveness_state = excluded.liveness_state, liveness_hlc = excluded.liveness_hlc,
  tombstone_seq = excluded.tombstone_seq, tombstoned_at_server_ms = excluded.tombstoned_at_server_ms,
  relay_seq = excluded.relay_seq`,
    parameters: [
      row.scopeId,
      row.table,
      row.rowUid,
      row.liveness.state,
      encodeHlc(row.liveness.hlc),
      deleted ? row.liveness.tombstoneSeq : null,
      deleted ? row.liveness.tombstonedAtRelayMs : null,
      row.relaySeq,
    ],
  });
}

function deleteRow(executor: SqlExecutor, row: RowRecord): void {
  executor.run({
    sql: "DELETE FROM rows WHERE scope_id = ? AND table_name = ? AND row_uid = ?",
    parameters: [row.scopeId, row.table, row.rowUid],
  });
}

function persistWriter(executor: SqlExecutor, writer: WriterState): void {
  executor.run({
    sql: `INSERT INTO writers (scope_id, writer_id, installation_id, epoch, processed_txn_seq, acknowledged_receipt_seq, max_created_row_seq, fence, status, last_seen_relay_ms, open_txn_id, open_attempt_no, open_attempt_hash, open_retryable_count)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (scope_id, writer_id) DO UPDATE SET
  installation_id = excluded.installation_id, epoch = excluded.epoch, processed_txn_seq = excluded.processed_txn_seq,
  acknowledged_receipt_seq = excluded.acknowledged_receipt_seq, max_created_row_seq = excluded.max_created_row_seq,
  fence = excluded.fence, status = excluded.status, last_seen_relay_ms = excluded.last_seen_relay_ms,
  open_txn_id = excluded.open_txn_id, open_attempt_no = excluded.open_attempt_no,
  open_attempt_hash = excluded.open_attempt_hash, open_retryable_count = excluded.open_retryable_count`,
    parameters: [
      writer.scopeId,
      writer.writerId,
      writer.installationId,
      writer.epoch,
      writer.processedTxnSeq,
      writer.acknowledgedReceiptSeq,
      writer.maxCreatedRowSeq,
      writer.fence,
      writer.status,
      writer.lastSeenRelayMs,
      writer.openSlot?.txnId ?? null,
      writer.openSlot?.attemptNo ?? null,
      writer.openSlot?.attemptHash ?? null,
      writer.openSlot?.retryableCount ?? null,
    ],
  });
}

function deleteWriter(executor: SqlExecutor, writer: WriterState): void {
  executor.run({
    sql: "DELETE FROM writers WHERE scope_id = ? AND writer_id = ?",
    parameters: [writer.scopeId, writer.writerId],
  });
}

function persistReceipt(executor: SqlExecutor, receipt: AttemptReceipt): void {
  executor.run({
    sql: `INSERT INTO txn_attempt_receipts (scope_id, writer_id, device_txn_seq, attempt_no, txn_id, attempt_hash, outcome_class, terminal, outcome_epoch, outcome_blob, outcome_relay_seq)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (scope_id, writer_id, device_txn_seq, attempt_no) DO UPDATE SET
  txn_id = excluded.txn_id, attempt_hash = excluded.attempt_hash, outcome_class = excluded.outcome_class,
  terminal = excluded.terminal, outcome_epoch = excluded.outcome_epoch, outcome_blob = excluded.outcome_blob,
  outcome_relay_seq = excluded.outcome_relay_seq`,
    parameters: [
      receipt.scopeId,
      receipt.writerId,
      receipt.deviceTxnSeq,
      receipt.attemptNo,
      receipt.txnId,
      receipt.attemptHash,
      receipt.outcome.kind,
      receipt.terminal ? 1 : 0,
      receipt.outcomeEpoch,
      encodeOutcome(receipt.outcome),
      receipt.outcomeRelaySeq,
    ],
  });
}

function deleteReceipt(executor: SqlExecutor, receipt: AttemptReceipt): void {
  executor.run({
    sql: "DELETE FROM txn_attempt_receipts WHERE scope_id = ? AND writer_id = ? AND device_txn_seq = ? AND attempt_no = ?",
    parameters: [receipt.scopeId, receipt.writerId, receipt.deviceTxnSeq, receipt.attemptNo],
  });
}

function persistScope(executor: SqlExecutor, scope: ScopeState, previousRegistry: ScopeState["schemaRegistry"]): void {
  executor.run({
    sql: `INSERT INTO scope_state (scope_id, epoch, relay_seq, tombstone_floor_seq, schema_version, schema_hash, schema_generation, schema_pinned, pinned_version, safe_relay_time_ms, gc_clock_status)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (scope_id) DO UPDATE SET
  epoch = excluded.epoch, relay_seq = excluded.relay_seq, tombstone_floor_seq = excluded.tombstone_floor_seq,
  schema_version = excluded.schema_version, schema_hash = excluded.schema_hash,
  schema_generation = excluded.schema_generation, schema_pinned = excluded.schema_pinned,
  pinned_version = excluded.pinned_version, safe_relay_time_ms = excluded.safe_relay_time_ms,
  gc_clock_status = excluded.gc_clock_status`,
    parameters: [
      scope.scopeId,
      scope.epoch,
      scope.relaySeq,
      scope.tombstoneFloorSeq,
      scope.schemaVersion,
      scope.schemaHash,
      scope.schemaGeneration,
      scope.schemaPinned ? 1 : 0,
      scope.pinnedVersion,
      scope.safeRelayTimeMs,
      scope.gcClockStatus,
    ],
  });
  // Append-only (§7.5): INSERT a version this scope has not registered; never UPDATE or DELETE.
  // A rewrite is refused. Skipping it would leave memory holding the rewrite and the file
  // holding the original, and a reload would silently revert it.
  for (const [version, entry] of Object.entries(scope.schemaRegistry)) {
    const previous = previousRegistry[version];
    if (previous !== undefined) {
      if (previous.hash === entry.hash && previous.firstGeneration === entry.firstGeneration) continue;
      throw new Error(
        `scope ${String(scope.scopeId)} rewrote registered schema version ${version}, which §7.5 forbids`,
      );
    }
    executor.run({
      sql: "INSERT OR IGNORE INTO schema_versions (scope_id, schema_version, schema_hash, first_generation) VALUES (?, ?, ?, ?)",
      parameters: [scope.scopeId, Number(version), entry.hash, entry.firstGeneration],
    });
  }
}

function deleteScope(executor: SqlExecutor, scope: ScopeState): void {
  for (const table of ["scope_state", "schema_versions", "writers", "txn_attempt_receipts", "fields", "rows"]) {
    executor.run({ sql: `DELETE FROM ${table} WHERE scope_id = ?`, parameters: [scope.scopeId] });
  }
}

/** Write only the diff. Caller runs this inside `executor.transaction`. */
export function persistRelayStateDiff(executor: SqlExecutor, previous: RelayState, next: RelayState): void {
  const scopeDiff = diffRecord(previous.scopes, next.scopes);
  for (const scope of scopeDiff.changed) {
    const previousScope = previous.scopes[scopeKey(scope.scopeId)];
    persistScope(executor, scope, previousScope?.schemaRegistry ?? {});

    const fieldDiff = diffRecord(previousScope?.fields ?? {}, scope.fields);
    for (const field of fieldDiff.changed) persistField(executor, field);
    for (const field of fieldDiff.removed) deleteField(executor, field);

    const rowDiff = diffRecord(previousScope?.rows ?? {}, scope.rows);
    for (const row of rowDiff.changed) persistRow(executor, row);
    for (const row of rowDiff.removed) deleteRow(executor, row);
  }
  for (const scope of scopeDiff.removed) deleteScope(executor, scope);

  const writerDiff = diffRecord(previous.writers, next.writers);
  for (const writer of writerDiff.changed) persistWriter(executor, writer);
  for (const writer of writerDiff.removed) deleteWriter(executor, writer);

  const receiptDiff = diffRecord(previous.receipts, next.receipts);
  for (const receipt of receiptDiff.changed) persistReceipt(executor, receipt);
  for (const receipt of receiptDiff.removed) deleteReceipt(executor, receipt);
}

/** In-memory `RelayState` over one SQLite connection; `writeSerialized` persists only the diff. */
export class SqliteRelayStore implements LinearizableStore {
  private state: RelayState;
  private readonly executor: SqlExecutor;

  constructor(executor: SqlExecutor) {
    this.executor = executor;
    this.state = loadRelayState(executor);
  }

  async readSnapshot<T>(fn: (state: Readonly<RelayState>) => T): Promise<T> {
    return fn(this.state);
  }

  async writeSerialized<T>(
    fn: (state: Readonly<RelayState>) => { readonly nextState: RelayState; readonly result: T },
  ): Promise<T> {
    const { nextState, result } = fn(this.state);
    if (nextState !== this.state) {
      const previous = this.state;
      this.executor.transaction(() => {
        persistRelayStateDiff(this.executor, previous, nextState);
      });
      this.state = nextState;
    }
    return result;
  }
}
