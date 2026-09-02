/**
 * §2.10: ABSENT and PRESENT(NULL) must decode differently, and only running
 * the decoder proves it.
 */
import { describe, expect, it } from "vitest";

import { weftField } from "../client/query/index.ts";
import type { MaterializedRow } from "../client/query/index.ts";

function rowWith(entries: readonly (readonly [string, unknown])[]): MaterializedRow {
  return { rowUid: "r1", fields: new Map(entries) } as unknown as MaterializedRow;
}

describe("the weftField decoder", () => {
  it("returns the fallback for an ABSENT field with a declared default", () => {
    expect(weftField(rowWith([]), "t", "f", "string", true, null, "default")).toBe("default");
  });

  it("returns undefined for an ABSENT nullable field with no default", () => {
    expect(weftField(rowWith([]), "t", "f", "string", true, null, undefined)).toBeUndefined();
  });

  it("throws for an ABSENT non-nullable field with no default", () => {
    expect(() => weftField(rowWith([]), "t", "f", "string", false, null, undefined)).toThrow(TypeError);
  });

  it("returns null for a PRESENT(null) nullable field, ignoring any declared default", () => {
    expect(weftField(rowWith([["f", null]]), "t", "f", "string", true, null, "default")).toBeNull();
  });

  it("throws for a PRESENT(null) non-nullable field rather than applying a default", () => {
    expect(() => weftField(rowWith([["f", null]]), "t", "f", "string", false, null, "default")).toThrow(TypeError);
  });

  it("returns the stored value for a PRESENT field, not the default", () => {
    expect(weftField(rowWith([["f", "stored"]]), "t", "f", "string", true, null, "default")).toBe("stored");
  });
});
