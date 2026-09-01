/**
 * §2.14 relay DDL. Schema-independent: `RelayState` is fixed by the protocol,
 * not by application collections, so this takes no schema argument.
 * `--` comments must not contain `;`: `splitSql` does not skip comments.
 */

export function generateRelayDdl(): string {
  return `CREATE TABLE IF NOT EXISTS fields (
  scope_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_uid TEXT NOT NULL,
  field TEXT NOT NULL,
  value BLOB NOT NULL,
  hlc TEXT NOT NULL,
  relay_seq INTEGER NOT NULL,
  PRIMARY KEY (scope_id, table_name, row_uid, field)
);
CREATE INDEX IF NOT EXISTS fields_scope_seq ON fields (scope_id, relay_seq);

CREATE TABLE IF NOT EXISTS rows (
  scope_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_uid TEXT NOT NULL,
  liveness_state TEXT NOT NULL CHECK (liveness_state IN ('live','deleted')),
  liveness_hlc TEXT NOT NULL,
  tombstone_seq INTEGER,
  tombstoned_at_server_ms INTEGER,
  relay_seq INTEGER NOT NULL,
  PRIMARY KEY (scope_id, table_name, row_uid)
);
CREATE INDEX IF NOT EXISTS rows_scope_seq ON rows (scope_id, relay_seq);

CREATE TABLE IF NOT EXISTS scope_state (
  scope_id TEXT PRIMARY KEY,
  epoch TEXT NOT NULL,
  relay_seq INTEGER NOT NULL,
  tombstone_floor_seq INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  schema_hash TEXT NOT NULL,
  schema_generation INTEGER NOT NULL,
  schema_pinned INTEGER NOT NULL DEFAULT 0,
  pinned_version INTEGER,
  safe_relay_time_ms INTEGER NOT NULL,
  gc_clock_status TEXT NOT NULL DEFAULT 'ok' CHECK (gc_clock_status IN ('ok','paused_clock_anomaly'))
);

-- Append-only version→hash registry: a reused version must not resurrect a replaced hash.
CREATE TABLE IF NOT EXISTS schema_versions (
  scope_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  schema_hash TEXT NOT NULL,
  first_generation INTEGER NOT NULL,
  PRIMARY KEY (scope_id, schema_version)
);

-- Writer-fencing table (§2.2, §3.6).
CREATE TABLE IF NOT EXISTS writers (
  scope_id TEXT NOT NULL,
  writer_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  processed_txn_seq INTEGER NOT NULL DEFAULT 0,
  acknowledged_receipt_seq INTEGER NOT NULL DEFAULT 0,
  max_created_row_seq INTEGER NOT NULL DEFAULT 0,
  fence INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  last_seen_relay_ms INTEGER NOT NULL,
  -- Open slot binding (§3.8), null when the next slot is unbound.
  open_txn_id TEXT,
  open_attempt_no INTEGER,
  open_attempt_hash TEXT,
  open_retryable_count INTEGER,
  PRIMARY KEY (scope_id, writer_id)
);

-- Transaction-history authority (§1.5).
CREATE TABLE IF NOT EXISTS txn_attempt_receipts (
  scope_id TEXT NOT NULL,
  writer_id TEXT NOT NULL,
  device_txn_seq INTEGER NOT NULL,
  attempt_no INTEGER NOT NULL,
  txn_id TEXT NOT NULL,
  attempt_hash TEXT NOT NULL,
  outcome_class TEXT NOT NULL,
  terminal INTEGER NOT NULL,
  outcome_epoch TEXT NOT NULL,
  outcome_blob TEXT NOT NULL,
  outcome_relay_seq INTEGER NOT NULL,
  PRIMARY KEY (scope_id, writer_id, device_txn_seq, attempt_no)
);
CREATE INDEX IF NOT EXISTS receipts_by_txn ON txn_attempt_receipts (scope_id, writer_id, txn_id);
`;
}
