/**
 * `statementCache`: least-recently-used order, the bound, and what a caller is
 * handed back so it can dispose of a compiled statement.
 */
import { describe, expect, it } from "vitest";

import { statementCache } from "./statement-cache.ts";

describe("statementCache", () => {
  it("answers a repeated SQL text with the entry it already holds", () => {
    const cache = statementCache<string>(4);
    cache.put("SELECT 1", "compiled");
    expect(cache.take("SELECT 1")).toBe("compiled");
    expect(cache.take("SELECT 1")).toBe("compiled");
    expect(cache.take("SELECT 2")).toBeUndefined();
  });

  it("hands back the entry a put displaced once the bound is reached", () => {
    const cache = statementCache<string>(2);
    expect(cache.put("a", "A")).toBeUndefined();
    expect(cache.put("b", "B")).toBeUndefined();
    expect(cache.put("c", "C")).toBe("A");
    expect(cache.size).toBe(2);
    expect(cache.take("a")).toBeUndefined();
    expect(cache.take("b")).toBe("B");
    expect(cache.take("c")).toBe("C");
  });

  it("displaces the entry nothing has taken, not the entry that was put first", () => {
    const cache = statementCache<string>(2);
    cache.put("a", "A");
    cache.put("b", "B");
    expect(cache.take("a")).toBe("A");
    expect(cache.put("c", "C")).toBe("B");
    expect(cache.take("a")).toBe("A");
    expect(cache.take("b")).toBeUndefined();
  });

  it("keeps one entry per SQL text when the same text is put twice", () => {
    const cache = statementCache<string>(2);
    cache.put("a", "first");
    expect(cache.put("a", "second")).toBeUndefined();
    expect(cache.size).toBe(1);
    expect(cache.take("a")).toBe("second");
  });

  it("drops one text and empties on clear", () => {
    const cache = statementCache<string>(4);
    cache.put("a", "A");
    cache.put("b", "B");
    expect(cache.drop("a")).toBe("A");
    expect(cache.drop("a")).toBeUndefined();
    expect(cache.clear()).toEqual(["B"]);
    expect(cache.size).toBe(0);
    expect(cache.clear()).toEqual([]);
  });

  it("refuses a bound that is not a whole number of statements", () => {
    expect(() => statementCache<string>(0)).toThrow(/at least one/);
    expect(() => statementCache<string>(-1)).toThrow(/at least one/);
    expect(() => statementCache<string>(1.5)).toThrow(/whole number/);
  });
});
