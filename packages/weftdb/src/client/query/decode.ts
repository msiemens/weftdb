/**
 * Decoder the generated row types call.
 *
 * `MaterializedRow.fields` is `ReadonlyMap<FieldName, unknown>`; casting those
 * entries to a generated `Row` would assert what nothing checked. The schema
 * knows the declared type, so the call site passes it and this reports the
 * table, field and value on a mismatch.
 */

import type { MaterializedRow } from "./subscriptions.ts";
import type { FieldName } from "../../core/protocol/index.ts";

export type WeftFieldKind = "string" | "number" | "boolean" | "json" | "date" | "enum";

export function weftDecodeError(table: string, field: string, expected: string, value: unknown): never {
  const got = value === null ? `null` : typeof value;
  throw new TypeError(`${table}.${field}: schema declares ${expected}, stored value is ${got} (${String(value)})`);
}

/**
 * Convert a stored column value to its declared type.
 *
 * SQLite has no boolean and stores json as text, so a cast would hand back the
 * storage type.
 */
export function weftField(
  row: MaterializedRow,
  table: string,
  field: string,
  kind: WeftFieldKind,
  nullable: boolean,
  allowed: readonly unknown[] | null,
  fallback: unknown,
): unknown {
  const present = row.fields.has(field as FieldName);
  const value = row.fields.get(field as FieldName) ?? null;
  if (!present) {
    // §2.10 absence: the read-time default, else undefined when nullable.
    if (fallback !== undefined) return fallback;
    if (nullable) return undefined;
    weftDecodeError(table, field, kind, value);
  }
  if (value === null) {
    // §2.10 a stored null is a value rather than absence, so the read-time
    // default does not apply to it.
    if (nullable) return null;
    weftDecodeError(table, field, kind, value);
  }
  if (kind === "boolean") {
    if (typeof value === "boolean") return value;
    if (value === 0 || value === 1) return value === 1;
    weftDecodeError(table, field, "boolean (0/1)", value);
  }
  if (kind === "json") {
    if (typeof value !== "string") weftDecodeError(table, field, "json text", value);
    try {
      return JSON.parse(value);
    } catch {
      weftDecodeError(table, field, "parseable json text", value);
    }
  }
  const expected = kind === "number" ? "number" : "string";
  if (typeof value !== expected) weftDecodeError(table, field, expected, value);
  if (allowed !== null && !allowed.includes(value)) {
    weftDecodeError(table, field, `one of ${JSON.stringify(allowed)}`, value);
  }
  return value;
}
