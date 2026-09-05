/**
 * Properties a fractional index has to hold for `S.rank()` to order a list:
 * a key between two neighbours sorts between them, two tie-breaks inserting
 * at one slot pick different keys, and repeated insertion does not grow a
 * key without bound.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  RANK_CORE_LIMIT,
  rankBetween,
  ranksForAppend,
  ranksForInsertion,
  ranksForMove,
  rebalanceRanks,
} from "./rank.ts";

const MINE = "mine";
const THEIRS = "theirs";

interface Row {
  readonly name: string;
  readonly rank: string;
}

function core(rank: string): string {
  return rank.split(":")[0] ?? "";
}

function ordered(rows: readonly Row[]): Row[] {
  return [...rows].sort((left, right) => (left.rank < right.rank ? -1 : 1));
}

function names(rows: readonly Row[]): string[] {
  return ordered(rows).map((row) => row.name);
}

function rowAt(rows: readonly Row[], index: number): Row {
  const found = rows[index];
  if (found === undefined) throw new Error(`no row at ${String(index)}`);
  return found;
}

function appended(count: number, tieBreak: string = MINE): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < count; i += 1) {
    rows.push({ name: `r${String(i)}`, rank: rankBetween(rows.at(-1)?.rank ?? null, null, tieBreak) });
  }
  return rows;
}

function churned(moves: number, spots = 5): Row[] {
  let rows = appended(10);
  for (let i = 0; i < moves; i += 1) {
    rows = ordered(rows);
    const at = i % spots;
    const below = rows[at + 1];
    const beyond = rows[at + 2];
    const target = rows[at];
    if (below === undefined || target === undefined) break;
    rows[at] = { name: target.name, rank: rankBetween(below.rank, beyond?.rank ?? null, MINE) };
  }
  return ordered(rows);
}

function afterMove(rows: readonly Row[], at: number, direction: "up" | "down", tieBreak: string): Row[] {
  const other = direction === "up" ? at - 1 : at + 1;
  const neighbour = rows[other];
  const target = rows[at];
  if (neighbour === undefined || target === undefined) throw new Error(`no room to move ${String(at)}`);
  const rank =
    direction === "up"
      ? rankBetween(rows[at - 2]?.rank ?? null, neighbour.rank, tieBreak)
      : rankBetween(neighbour.rank, rows[at + 2]?.rank ?? null, tieBreak);
  return rows.map((row, index) => (index === at ? { name: row.name, rank } : row));
}

function applied(rows: readonly Row[], changes: readonly { readonly at: number; readonly rank: string }[]): Row[] {
  const next = [...rows];
  for (const change of changes) {
    const row = next[change.at];
    if (row !== undefined) next[change.at] = { name: row.name, rank: change.rank };
  }
  return next;
}

describe("rankBetween", () => {
  it("puts a key after everything when only a left bound is given", () => {
    const first = rankBetween(null, null, MINE);
    const second = rankBetween(first, null, MINE);
    const third = rankBetween(second, null, MINE);
    expect(first < second).toBe(true);
    expect(second < third).toBe(true);
  });

  it("puts a key before everything when only a right bound is given", () => {
    const last = rankBetween(null, null, MINE);
    const before = rankBetween(null, last, MINE);
    expect(before < last).toBe(true);
  });

  it("sorts strictly between two neighbours", () => {
    const a = rankBetween(null, null, MINE);
    const c = rankBetween(a, null, MINE);
    const b = rankBetween(a, c, MINE);
    expect(a < b).toBe(true);
    expect(b < c).toBe(true);
  });

  it("gives two tie-breaks inserting at one slot different keys", () => {
    const left = rankBetween(null, null, MINE);
    const right = rankBetween(left, null, MINE);
    const mine = rankBetween(left, right, MINE);
    const theirs = rankBetween(left, right, THEIRS);

    expect(mine).not.toBe(theirs);
    for (const key of [mine, theirs]) {
      expect(left < key).toBe(true);
      expect(key < right).toBe(true);
    }
  });

  it("keeps both concurrent keys between the neighbours after they merge", () => {
    const left = rankBetween(null, null, MINE);
    const right = rankBetween(left, null, MINE);
    const merged = [rankBetween(left, right, MINE), rankBetween(left, right, THEIRS)].sort();
    expect(left < merged[0]).toBe(true);
    expect(merged[0] < merged[1]).toBe(true);
    expect(merged[1] < right).toBe(true);
  });

  it("grows a key slowly under repeated insertion at one position", () => {
    let head = rankBetween(null, null, MINE);
    for (let i = 0; i < 200; i += 1) {
      const next = rankBetween(null, head, MINE);
      expect(next < head).toBe(true);
      head = next;
    }
    expect(head.length).toBeLessThan(16);
  });

  it("grows a key slowly under repeated insertion between one pair", () => {
    const left = rankBetween(null, null, MINE);
    let right = rankBetween(left, null, MINE);
    for (let i = 0; i < 200; i += 1) {
      const next = rankBetween(left, right, MINE);
      expect(left < next).toBe(true);
      expect(next < right).toBe(true);
      right = next;
    }
    expect(right.length).toBeLessThan(60);
  });

  it("holds an arbitrary sequence of insertions in order", () => {
    fc.assert(
      fc.property(
        fc.array(fc.nat({ max: 40 }), { minLength: 1, maxLength: 40 }),
        fc.array(fc.constantFrom(MINE, THEIRS), { minLength: 40, maxLength: 40 }),
        (positions, tieBreaks) => {
          const keys: string[] = [];
          positions.forEach((raw, step) => {
            const at = Math.min(raw, keys.length);
            const left = at === 0 ? null : keys[at - 1];
            const right = at === keys.length ? null : keys[at];
            const key = rankBetween(left, right, tieBreaks[step] ?? MINE);
            keys.splice(at, 0, key);
          });
          expect([...keys].sort()).toEqual(keys);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("keeps a thousand appended rows under the rebalance limit", () => {
    const rows = appended(1000);
    const longest = Math.max(...rows.map((row) => core(row.rank).length));
    expect(longest).toBeLessThan(24);
    expect(names(rows)).toEqual(rows.map((row) => row.name));
    expect(rebalanceRanks(rows, MINE)).toEqual([]);
  });
});

describe("rebalanceRanks", () => {
  it("leaves a list alone while every key is short", () => {
    expect(rebalanceRanks(appended(40), MINE)).toEqual([]);
    expect(rebalanceRanks(churned(100), MINE)).toEqual([]);
  });

  it("brings every key back under the limit and holds the order", () => {
    const start = churned(1000);
    expect(Math.max(...start.map((row) => core(row.rank).length))).toBeGreaterThan(RANK_CORE_LIMIT);

    const after = applied(start, rebalanceRanks(start, MINE));
    expect(names(after)).toEqual(names(start));
    expect(Math.max(...after.map((row) => core(row.rank).length))).toBeLessThanOrEqual(RANK_CORE_LIMIT);
    expect(new Set(after.map((row) => row.rank)).size).toBe(after.length);
  });

  /**
   * Only the run from the first long key to the last is rewritten, so a row
   * whose key never grew keeps it. Breaking the local-range search into a
   * full-scope rewrite (asserted below) turns this red.
   */
  it("rewrites only the run of rows whose keys grew", () => {
    const start = churned(1000);
    const changes = rebalanceRanks(start, MINE);
    const rewritten = new Set(changes.map((change) => change.at));

    expect(rewritten.size).toBeLessThan(start.length);
    for (const [at, row] of start.entries()) {
      if (core(row.rank).length > RANK_CORE_LIMIT) expect(rewritten.has(at)).toBe(true);
      if (!rewritten.has(at)) expect(applied(start, changes)[at]?.rank).toBe(row.rank);
    }
  });

  it("holds the order and the limit for any run of moves", () => {
    fc.assert(
      fc.property(fc.integer({ min: 300, max: 1400 }), fc.integer({ min: 1, max: 8 }), (moves, spots) => {
        const start = churned(moves, spots);
        const after = applied(start, rebalanceRanks(start, MINE));
        expect(names(after)).toEqual(names(start));
        expect(new Set(after.map((row) => row.rank)).size).toBe(after.length);
        expect(Math.max(...after.map((row) => core(row.rank).length))).toBeLessThanOrEqual(RANK_CORE_LIMIT);
      }),
      { numRuns: 40 },
    );
  });

  it("agrees with another tie-break rebalancing the same list", () => {
    const start = churned(1000);
    const mine = applied(start, rebalanceRanks(start, MINE));
    const theirs = applied(start, rebalanceRanks(start, THEIRS));
    expect(names(mine)).toEqual(names(theirs));

    for (const bits of [0b010101, 0b110010, 0b001101, 0b111111, 0b000000]) {
      const merged = start.map((row, index) =>
        ((bits >> index) & 1) === 1 ? rowAt(theirs, index) : rowAt(mine, index),
      );
      expect(names(merged)).toEqual(names(mine));
      expect(new Set(merged.map((row) => row.rank)).size).toBe(merged.length);
    }
  });

  it("puts a concurrent move inside the rewritten run at one position, whatever it asked for", () => {
    const start = churned(1000);
    const changes = rebalanceRanks(start, MINE);
    const lo = changes[0]?.at ?? 0;
    const hi = changes.at(-1)?.at ?? 0;
    expect(hi - lo).toBeGreaterThan(2);

    const rebalanced = applied(start, changes);
    const landings = new Set<number>();
    let disagreements = 0;
    for (let index = lo; index <= hi; index += 1) {
      for (const direction of ["up", "down"] as const) {
        const other = direction === "up" ? index - 1 : index + 1;
        if (other < lo || other > hi) continue;
        const moved = afterMove(start, index, direction, THEIRS);
        const merged = moved.map((entry, position) => (position === index ? entry : rowAt(rebalanced, position)));

        expect(new Set(merged.map((entry) => entry.rank)).size).toBe(merged.length);
        expect([...names(merged)].sort()).toEqual([...names(start)].sort());
        landings.add(names(merged).indexOf(rowAt(start, index).name));
        if (names(merged).join(" ") !== names(moved).join(" ")) disagreements += 1;
      }
    }
    expect(landings).toEqual(new Set([hi]));
    expect(disagreements).toBeGreaterThan(0);
  });

  it("leaves a concurrent move outside the rewritten run where the mover put it", () => {
    const start = churned(1000);
    const changes = rebalanceRanks(start, MINE);
    const hi = changes.at(-1)?.at ?? 0;
    expect(hi).toBeLessThan(start.length - 2);

    const rebalanced = applied(start, changes);
    for (let index = hi + 1; index < start.length - 1; index += 1) {
      const moved = afterMove(start, index, "down", THEIRS);
      const merged = moved.map((entry, position) => (position === index ? entry : rowAt(rebalanced, position)));
      expect(names(merged)).toEqual(names(moved));
    }
  });
});

describe("ranksForMove", () => {
  it("writes one field until a key passes the limit", () => {
    let rows = appended(10);
    let rebalances = 0;
    let longest = 0;
    for (let i = 0; i < 2000; i += 1) {
      const changes = ranksForMove(rows, i % 5, "down", MINE);
      expect(changes.length).toBeGreaterThan(0);
      if (changes.length > 1) rebalances += 1;
      rows = ordered(applied(rows, changes));
      longest = Math.max(longest, ...rows.map((entry) => core(entry.rank).length));
    }
    expect(longest).toBeLessThanOrEqual(RANK_CORE_LIMIT);
    expect(rebalances).toBeGreaterThan(0);
    expect(rebalances).toBeLessThan(20);
  });

  it("has nothing to write at either end of the list", () => {
    const rows = appended(4);
    expect(ranksForMove(rows, 0, "up", MINE)).toEqual([]);
    expect(ranksForMove(rows, 3, "down", MINE)).toEqual([]);
  });

  it("moves the row one place and holds every other row where it was", () => {
    const rows = appended(5);
    const after = ordered(applied(rows, ranksForMove(rows, 1, "down", MINE)));
    expect(names(after)).toEqual(["r0", "r2", "r1", "r3", "r4"]);
    const back = ordered(applied(after, ranksForMove(after, 1, "up", MINE)));
    expect(names(back)).toEqual(["r2", "r0", "r1", "r3", "r4"]);
  });
});

describe("ranksForInsertion", () => {
  function withInserted(rows: readonly Row[], at: number, name: string, tieBreak: string): Row[] {
    const { rank, changes } = ranksForInsertion(rows, at, tieBreak);
    const next = applied(rows, changes);
    next.splice(at, 0, { name, rank });
    return next;
  }

  it("places a new row at the requested index", () => {
    const rows = appended(5);
    expect(names(ordered(withInserted(rows, 0, "new", MINE)))).toEqual(["new", "r0", "r1", "r2", "r3", "r4"]);
    expect(names(ordered(withInserted(rows, 5, "new", MINE)))).toEqual(["r0", "r1", "r2", "r3", "r4", "new"]);
    expect(names(ordered(withInserted(rows, 2, "new", MINE)))).toEqual(["r0", "r1", "new", "r2", "r3", "r4"]);
  });

  it("agrees with ranksForAppend at the end of the list", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 40 }), (count) => {
        const rows = appended(count);
        expect(ranksForInsertion(rows, rows.length, MINE)).toEqual(ranksForAppend(rows, MINE));
      }),
      { numRuns: 50 },
    );
  });

  /**
   * An eager full-list rebalance would also hold the order and the limit, so
   * it passes the property test above. This asserts the count of rows left
   * untouched, which an eager rebalance fails.
   */
  it("touches only the rows near the inserted key, once one respacing is needed", () => {
    const rows = churned(1000);
    const { changes } = ranksForInsertion(rows, 4, MINE);
    expect(changes.length).toBeLessThan(rows.length);
  });

  it("keeps every key at or under the limit and the order intact", () => {
    fc.assert(
      fc.property(fc.integer({ min: 300, max: 1200 }), fc.integer({ min: 0, max: 15 }), (count, at) => {
        const rows = churned(count);
        const index = Math.min(at, rows.length);
        const after = ordered(withInserted(rows, index, "new", MINE));
        expect(new Set(after.map((row) => row.rank)).size).toBe(after.length);
        expect(Math.max(...after.map((row) => core(row.rank).length))).toBeLessThanOrEqual(RANK_CORE_LIMIT);
      }),
      { numRuns: 40 },
    );
  });
});
