import { rowId, tableName } from "weftdb/core";
import type { FieldName, HlcString, RowId, ScopeId, TableName, WireValue } from "weftdb/core";

/**
 * What the relay last said about a row, and nothing else. Written only where a relay record is
 * applied (`applyBatch`, `applySnapshot`, `applyAcks`), so it says nothing about any write this
 * device has queued or had set aside.
 *
 * A reader wanting the row the person is looking at wants `LocalRow` itself. Reading the relay's
 * copy where the visible one was meant is how a device came to set a delete of its own aside as
 * `row_absent` against a row the scope was holding live (§5.5).
 */
export interface RelayRow {
  fields: Map<FieldName, WireValue>;
  hlc: Map<FieldName, HlcString>;
  /**
   * The row-level liveness register (§5.9). Null is live, an HLC is the stamp of the delete that
   * holds it.
   */
  deletedHlc: HlcString | null;
  /**
   * The highest stamp the relay's register has taken, from a delete or from a restore. A register
   * op this device authors has to outrank it for the relay to carry it out, and the relay carries
   * out a losing one by doing nothing (§5.9). A restore leaves `deletedHlc` null while moving the
   * register, so the stamp cannot be read back off `deletedHlc`.
   */
  registerHlc: HlcString | null;
  /**
   * The sequence the relay's row record carried when this device last read it, and null for a row
   * the relay has never named. It is what the tombstone floor is compared against to decide the
   * relay has purged this row (§5.9), so a row without one is local work the floor says nothing
   * about.
   */
  serverSeq: number | null;
  firstSeenAt: number | null;
}

export interface LocalRowInternals {
  _weft_rev: number;
  _weft_dirty: number;
}

/**
 * A row as this device shows it. Every member outside `relay` is the relay's record with this
 * device's unacknowledged work replayed over it, which is the equivalence §9.5 states, and
 * `replayRow` is what recomputes them.
 */
export interface LocalRow {
  id: RowId;
  scopeId: ScopeId;
  /**
   * The collection this row belongs to. A row id is unique within its table and nowhere else,
   * so anything that keys rows by id alone (a query's result set, an identity cache) conflates
   * two collections that happen to share one.
   */
  tableName: TableName;
  created: string;
  fields: Map<FieldName, WireValue>;
  hlc: Map<FieldName, HlcString>;
  /** The liveness register this device shows (§5.9), which every read has to filter on (§4.1). */
  deletedHlc: HlcString | null;
  relay: RelayRow;
  internals: LocalRowInternals;
}

export function localKey(tableName: TableName, rowId: RowId): string {
  return `${tableName}\0${rowId}`;
}

export function parseLocalKey(key: string): { readonly tableName: TableName; readonly rowId: RowId } {
  const [tableNamePart, rowIdPart] = key.split("\0");
  if (tableNamePart === undefined || rowIdPart === undefined) throw new Error(`invalid local row key: ${key}`);
  return { tableName: tableName(tableNamePart), rowId: rowId(rowIdPart) };
}

/** A row the relay has said nothing about, whose whole visible state comes from `replayRow`. */
export function emptyRow(id: RowId, scope: ScopeId, table: TableName, rev: number): LocalRow {
  return {
    id,
    scopeId: scope,
    tableName: table,
    created: "",
    fields: new Map<FieldName, WireValue>(),
    hlc: new Map<FieldName, HlcString>(),
    deletedHlc: null,
    relay: {
      fields: new Map<FieldName, WireValue>(),
      hlc: new Map<FieldName, HlcString>(),
      deletedHlc: null,
      registerHlc: null,
      serverSeq: null,
      firstSeenAt: null,
    },
    internals: { _weft_rev: rev, _weft_dirty: 0 },
  };
}

/** Whether the liveness register this device shows is clear (§5.9). */
export function isShownLive(row: LocalRow): boolean {
  return row.deletedHlc === null;
}

/** Whether the register the relay last reported is clear, which is what the floor speaks to (§5.9). */
export function isLiveAtRelay(row: LocalRow): boolean {
  return row.relay.deletedHlc === null;
}

export type MaterializedRow = {
  readonly id: RowId;
  readonly scope_id: ScopeId;
  readonly created: string;
  readonly fields: ReadonlyMap<FieldName, WireValue>;
};

export function materializeRow(row: LocalRow): MaterializedRow {
  return Object.freeze({
    id: row.id,
    scope_id: row.scopeId,
    created: row.created,
    fields: new Map(row.fields),
  });
}
