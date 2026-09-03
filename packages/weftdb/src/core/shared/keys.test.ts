import { describe, expect, it } from "vitest";

import { assertNoKeySeparator, hasKeySeparator, joinKey, KEY_SEP } from "./keys.ts";

describe("joinKey", () => {
  it("collides two different pairs when one part embeds the separator", () => {
    // (a, b) = ("a" + SEP + "b", "c") and ("a", "b" + SEP + "c") join to the
    // same string. This is exactly the collision `assertNoKeySeparator`
    // exists to make unreachable at the identifiers' origin.
    const left = joinKey(`a${KEY_SEP}b`, "c");
    const right = joinKey("a", `b${KEY_SEP}c`);
    expect(left).toBe(right);
  });

  it("does not collide when no part contains the separator", () => {
    expect(joinKey("a", "bc")).not.toBe(joinKey("ab", "c"));
  });
});

describe("hasKeySeparator / assertNoKeySeparator", () => {
  it("detects the separator embedded in an otherwise ordinary string", () => {
    expect(hasKeySeparator(`scope${KEY_SEP}evil`)).toBe(true);
    expect(hasKeySeparator("scope-a")).toBe(false);
  });

  it("rejects an identifier containing the separator instead of silently permitting a collision", () => {
    expect(() => assertNoKeySeparator(`scope${KEY_SEP}evil`, "scopeId")).toThrow();
    expect(() => assertNoKeySeparator("scope-a", "scopeId")).not.toThrow();
  });
});
