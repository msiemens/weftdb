/**
 * §5.13 / §7.1. One line of `weft export`'s NDJSON, shared by
 * `exportSnapshotNdjson` (encode) and `rehydrateSnapshotNdjson` (decode) so a
 * field renamed on one side is a compile error on the other, not two shapes
 * silently drifting apart.
 */

import type { FieldRecord, RowRecord } from "weftdb/core/protocol";

export interface FieldSnapshotLine {
  readonly type: "field";
  readonly table: string;
  readonly rowUid: string;
  readonly field: string;
  readonly value: string;
}

export interface RowSnapshotLine {
  readonly type: "row";
  readonly table: string;
  readonly rowUid: string;
  readonly liveness: "live" | "deleted";
}

export type SnapshotLine = FieldSnapshotLine | RowSnapshotLine;

/**
 * §7.1 keeps the relay schema-blind, so `CanonicalBytes` carries no field
 * type. UTF-8 text is what every codec produces (raw text for diff3, JSON
 * text otherwise), so decoding it that way is lossless for both without
 * needing the application schema this CLI never loads for `export`.
 */
function decodeCanonicalText(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

export function encodeFieldLine(record: FieldRecord): FieldSnapshotLine {
  return {
    type: "field",
    table: String(record.table),
    rowUid: String(record.rowUid),
    field: String(record.field),
    value: decodeCanonicalText(record.value),
  };
}

export function encodeRowLine(record: RowRecord): RowSnapshotLine {
  return {
    type: "row",
    table: String(record.table),
    rowUid: String(record.rowUid),
    liveness: record.liveness.state,
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(line: Readonly<Record<string, unknown>>, key: string): string {
  const value = line[key];
  if (typeof value !== "string") throw new Error(`snapshot line ${key} must be a string`);
  return value;
}

/** Null for a line this format does not recognize: forward-compatible, never thrown on. */
export function decodeSnapshotLine(line: string): SnapshotLine | null {
  const parsed: unknown = JSON.parse(line);
  if (!isRecord(parsed)) return null;
  if (parsed["type"] === "field") {
    return {
      type: "field",
      table: requiredString(parsed, "table"),
      rowUid: requiredString(parsed, "rowUid"),
      field: requiredString(parsed, "field"),
      value: requiredString(parsed, "value"),
    };
  }
  if (parsed["type"] === "row") {
    const liveness = parsed["liveness"];
    if (liveness !== "live" && liveness !== "deleted") {
      throw new Error(`snapshot line liveness must be "live" or "deleted"`);
    }
    return {
      type: "row",
      table: requiredString(parsed, "table"),
      rowUid: requiredString(parsed, "rowUid"),
      liveness,
    };
  }
  return null;
}
