/**
 * Diffs previous against next durable state into a change set when
 * `notify_local_observers` fires.
 */

import type { ClientState } from "../core/client/index.ts";
import { KEY_SEP } from "../core/shared/index.ts";
import type { FieldName, RowUid, TableName } from "../core/protocol/index.ts";
import type { LocalChangeNotice } from "./runtime.ts";
import { fieldIndex, type SchemaDescriptor } from "./schema.ts";

const diffCache = new WeakMap<LocalChangeNotice, import("./api.ts").ChangeSet>();

/**
 * Diffs previous against next when `notify_local_observers` fires.
 * Exported for connectors; not part of the application surface.
 *
 * §8.21: a pull under an owning overlay changes `_weft_relay_*` and not the
 * domain column. Ordinary queries must not invalidate; a conflict view must.
 */
export function diffChanges(notice: LocalChangeNotice, schema: SchemaDescriptor): import("./api.ts").ChangeSet {
  const cached = diffCache.get(notice);
  if (cached !== undefined) return cached;
  const computed = computeChangeSet(notice.previous, notice.next, notice.event, notice.revision, schema);
  diffCache.set(notice, computed);
  return computed;
}

function computeChangeSet(
  previous: ClientState["durable"],
  next: ClientState["durable"],
  event: { readonly kind: string },
  revision: ChangeSetRevision,
  schema: SchemaDescriptor,
): import("./api.ts").ChangeSet {
  const cause = causeOf(event.kind);

  // §5.14 set replacement: a row-by-row diff is enormous and misleading
  // (omitted rows are gone, §5.15).
  if (cause === "snapshot") {
    return { revision, cause, resetAll: true, rows: [], tables: [] };
  }

  const findField = fieldIndex(schema.tables);
  const localFieldOf = (table: TableName, identity: FieldName): FieldName | null => {
    const declared = findField(table, identity);
    return declared === undefined ? null : (declared.column as FieldName);
  };

  const rows = new Map<string, import("./api.ts").ChangedRow>();
  const touch = (table: TableName, rowUid: RowUid): import("./api.ts").ChangedRow => {
    const key = `${String(table)}${KEY_SEP}${String(rowUid)}`;
    const existing = rows.get(key);
    if (existing !== undefined) return existing;
    const fresh = {
      address: { table, rowUid },
      visibleFields: [] as FieldName[],
      shadowOnlyFields: [] as FieldName[],
      livenessChanged: false,
      purged: false,
    };
    rows.set(key, fresh);
    return fresh;
  };

  // Visible liveness is the overlay's when unsettled local intent owns the
  // row. A `delete`/`restore` is overlay-only at commit, so reading liveness
  // from the shadow alone reported no change and archived rows stayed on screen.
  const livenessBefore = previous.overlay.rows;
  const livenessAfter = next.overlay.rows;
  for (const key of unionKeys(livenessBefore, livenessAfter)) {
    if (livenessBefore[key] === livenessAfter[key]) continue;
    const parsed = parseRowKey(key);
    if (parsed === null) continue;
    const row = touch(parsed.table, parsed.rowUid);
    (row as { livenessChanged: boolean }).livenessChanged = true;
  }

  const overlayBefore = previous.overlay.fields;
  const overlayAfter = next.overlay.fields;
  for (const key of unionKeys(overlayBefore, overlayAfter)) {
    if (overlayBefore[key] === overlayAfter[key]) continue;
    const parsed = parseFieldKey(key);
    if (parsed === null) continue;
    const local = localFieldOf(parsed.table, parsed.field);
    if (local === null) continue;
    const row = touch(parsed.table, parsed.rowUid);
    (row.visibleFields as FieldName[]).push(local);
  }

  const shadowBefore = previous.shadow.fields;
  const shadowAfter = next.shadow.fields;
  for (const key of unionKeys(shadowBefore, shadowAfter)) {
    if (shadowBefore[key] === shadowAfter[key]) continue;
    const parsed = parseFieldKey(key);
    if (parsed === null) continue;
    const local = localFieldOf(parsed.table, parsed.field);
    if (local === null) continue;
    const row = touch(parsed.table, parsed.rowUid);
    if (!row.visibleFields.includes(local)) {
      (row.shadowOnlyFields as FieldName[]).push(local);
    }
  }

  const rowsBefore = previous.shadow.rows;
  const rowsAfter = next.shadow.rows;
  for (const key of unionKeys(rowsBefore, rowsAfter)) {
    const before = rowsBefore[key];
    const after = rowsAfter[key];
    if (before === after) continue;
    const parsed = parseRowKey(key);
    if (parsed === null) continue;
    const row = touch(parsed.table, parsed.rowUid);
    if (after === undefined) {
      (row as { purged: boolean }).purged = true;
    } else if (before?.liveness.state !== after.liveness.state) {
      (row as { livenessChanged: boolean }).livenessChanged = true;
    }
  }

  const list = [...rows.values()];
  const tables = [...new Set(list.map((r) => r.address.table))];
  return { revision, cause, resetAll: false, rows: list, tables };
}

type ChangeSetRevision = import("./api.ts").ChangeSet["revision"];

function causeOf(eventKind: string): import("./api.ts").ChangeCause {
  switch (eventKind) {
    case "local_mutation":
      return "local_mutation";
    case "resolve_quarantined":
      return "quarantine";
    case "migrate_writer":
      return "migration";
    default:
      return "pull";
  }
}

function unionKeys(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>) {
  return new Set([...Object.keys(a), ...Object.keys(b)]);
}

/** `table\0rowUid\0field`: the shadow's key shape. */
function parseFieldKey(key: string): { table: TableName; rowUid: RowUid; field: FieldName } | null {
  const parts = key.split(KEY_SEP);
  if (parts.length < 3) return null;
  return {
    table: parts[0] as TableName,
    rowUid: parts[1] as RowUid,
    field: parts[2] as FieldName,
  };
}

function parseRowKey(key: string): { table: TableName; rowUid: RowUid } | null {
  const parts = key.split(KEY_SEP);
  if (parts.length < 2) return null;
  return { table: parts[0] as TableName, rowUid: parts[1] as RowUid };
}
