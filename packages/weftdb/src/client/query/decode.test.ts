/**
 * `weftField`'s per-`WeftFieldKind` conversion from a stored column value to
 * its declared type. `date` is the only kind whose decoded value is not the
 * storage type itself (`codegen/runtime.ts`'s `temporalInstantFieldCodec`).
 */
import { describe, expect, it } from "vitest";
import { Temporal } from "@js-temporal/polyfill";

import { weftDecodeError, weftField } from "./decode.ts";
import type { MaterializedRow } from "./subscriptions.ts";
import type { FieldName, RowUid } from "../../core/protocol/index.ts";

function rowWith(fields: Readonly<Record<string, unknown>>): MaterializedRow {
  return {
    rowUid: "r1" as RowUid,
    fields: new Map(Object.entries(fields).map(([key, value]) => [key as FieldName, value])),
  };
}

describe("weftField date kind", () => {
  it("converts stored ISO text into a Temporal.Instant", () => {
    const row = rowWith({ archivedAt: "2024-01-01T00:00:00Z" });
    const value = weftField(row, "notes", "archivedAt", "date", true, null, undefined);
    expect(value).toBeInstanceOf(Temporal.Instant);
    expect((value as Temporal.Instant).equals(Temporal.Instant.from("2024-01-01T00:00:00Z"))).toBe(true);
  });

  it("keeps a stored null as null rather than parsing it", () => {
    const row = rowWith({ archivedAt: null });
    expect(weftField(row, "notes", "archivedAt", "date", true, null, undefined)).toBeNull();
  });

  it("reports absence the same way every other kind does", () => {
    const row = rowWith({});
    expect(weftField(row, "notes", "archivedAt", "date", true, null, undefined)).toBeUndefined();
  });

  it("raises weftDecodeError for unparseable stored text", () => {
    const row = rowWith({ archivedAt: "not a date" });
    expect(() => weftField(row, "notes", "archivedAt", "date", true, null, undefined)).toThrow(TypeError);
  });

  it("raises weftDecodeError for a non-string stored value", () => {
    const row = rowWith({ archivedAt: 12345 });
    expect(() => weftField(row, "notes", "archivedAt", "date", true, null, undefined)).toThrow(TypeError);
  });

  it("converts a read-time default into a Temporal.Instant on an absent field", () => {
    const row = rowWith({});
    const value = weftField(row, "notes", "archivedAt", "date", true, null, "2024-01-01T00:00:00Z");
    expect(value).toBeInstanceOf(Temporal.Instant);
    expect((value as Temporal.Instant).equals(Temporal.Instant.from("2024-01-01T00:00:00Z"))).toBe(true);
  });

  it("raises weftDecodeError for an unparseable read-time default", () => {
    const row = rowWith({});
    expect(() => weftField(row, "notes", "archivedAt", "date", true, null, "not a date")).toThrow(TypeError);
  });
});

describe("weftDecodeError", () => {
  it("names the table, field, and expected type", () => {
    expect(() => weftDecodeError("notes", "archivedAt", "date text", 1)).toThrow(/notes\.archivedAt/);
  });
});
