import { describe, expect, it } from "vitest";

import { stableStringify, type WireValue } from "./json-value.ts";

describe("stableStringify", () => {
  it("rejects a top-level undefined", () => {
    expect(() => stableStringify(undefined as unknown as WireValue)).toThrow();
  });

  it("rejects undefined inside an array", () => {
    expect(() => stableStringify([1, undefined] as unknown as WireValue)).toThrow();
  });

  it("rejects an undefined object property instead of coercing it to null", () => {
    expect(() => stableStringify({ a: undefined } as unknown as WireValue)).toThrow();
  });

  it("still stringifies an explicit null object property", () => {
    expect(stableStringify({ a: null })).toBe('{"a":null}');
  });

  it("sorts object keys for order-independent stringification", () => {
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 }));
  });
});
