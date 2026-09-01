/**
 * Properties a fractional index has to hold for an ordered list to work.
 *
 * Ordering is application-level (`rank.ts`), so nothing in the protocol checks
 * these. The field merges last-writer-wins like any other, which means the
 * keys themselves have to do the work: a key between two neighbours must sort
 * between them, two devices inserting at one slot must pick different keys,
 * and repeated insertion must not grow a key without bound.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RANK_CORE_LIMIT, rankBetween, ranksForMove, rebalanceRanks } from "weftdb-demo-shared/rank";

const DEVICE = "dev1";
const OTHER = "dev2";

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

function appended(count: number, device: string = DEVICE): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < count; i += 1) {
    rows.push({ name: `r${String(i)}`, rank: rankBetween(rows.at(-1)?.rank ?? null, null, device) });
  }
  return rows;
}

/**
 * A list of ten rows with one of the first five nudged down `moves` times,
 * which is the worst thing the arrow buttons can do to a key. Every list here
 * is in rank order, which is what `rebalanceRanks` and `ranksForMove` both
 * require of their caller.
 */
function churned(moves: number, spots = 5): Row[] {
  let rows = appended(10);
  for (let i = 0; i < moves; i += 1) {
    rows = ordered(rows);
    const at = i % spots;
    const below = rows[at + 1];
    const beyond = rows[at + 2];
    const target = rows[at];
    if (below === undefined || target === undefined) break;
    rows[at] = { name: target.name, rank: rankBetween(below.rank, beyond?.rank ?? null, DEVICE) };
  }
  return ordered(rows);
}

/** The list `device` sees after moving `rows[at]` one place, minting in the old key space. */
function afterMove(rows: readonly Row[], at: number, direction: "up" | "down", device: string): Row[] {
  const other = direction === "up" ? at - 1 : at + 1;
  const neighbour = rows[other];
  const target = rows[at];
  if (neighbour === undefined || target === undefined) throw new Error(`no room to move ${String(at)}`);
  const rank =
    direction === "up"
      ? rankBetween(rows[at - 2]?.rank ?? null, neighbour.rank, device)
      : rankBetween(neighbour.rank, rows[at + 2]?.rank ?? null, device);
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
    const first = rankBetween(null, null, DEVICE);
    const second = rankBetween(first, null, DEVICE);
    const third = rankBetween(second, null, DEVICE);
    expect(first < second).toBe(true);
    expect(second < third).toBe(true);
  });

  it("puts a key before everything when only a right bound is given", () => {
    const last = rankBetween(null, null, DEVICE);
    const before = rankBetween(null, last, DEVICE);
    expect(before < last).toBe(true);
  });

  it("sorts strictly between two neighbours", () => {
    const a = rankBetween(null, null, DEVICE);
    const c = rankBetween(a, null, DEVICE);
    const b = rankBetween(a, c, DEVICE);
    expect(a < b).toBe(true);
    expect(b < c).toBe(true);
  });

  /**
   * The device suffix is the tie-break. Without it two devices inserting at
   * one slot while apart would mint the same key, and the list order would
   * then depend on which row the reader happened to compare first.
   */
  it("gives two devices inserting at one slot different keys", () => {
    const left = rankBetween(null, null, DEVICE);
    const right = rankBetween(left, null, DEVICE);
    const mine = rankBetween(left, right, DEVICE);
    const theirs = rankBetween(left, right, OTHER);

    expect(mine).not.toBe(theirs);
    for (const key of [mine, theirs]) {
      expect(left < key).toBe(true);
      expect(key < right).toBe(true);
    }
  });

  it("keeps both concurrent keys between the neighbours after they merge", () => {
    const left = rankBetween(null, null, DEVICE);
    const right = rankBetween(left, null, DEVICE);
    const merged = [rankBetween(left, right, DEVICE), rankBetween(left, right, OTHER)].sort();
    expect(left < merged[0]).toBe(true);
    expect(merged[0] < merged[1]).toBe(true);
    expect(merged[1] < right).toBe(true);
  });

  /**
   * Repeatedly inserting at the head is the worst case for key length: each
   * key has to sit before the last, and there is no lower bound to divide
   * toward. A list is only usable if that grows slowly.
   */
  it("grows a key slowly under repeated insertion at one position", () => {
    let head = rankBetween(null, null, DEVICE);
    const lengths: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const next = rankBetween(null, head, DEVICE);
      expect(next < head).toBe(true);
      head = next;
      lengths.push(head.length);
    }
    // Linear growth would be 200 characters plus the suffix. An open bound
    // steps one place along the alphabet, so 200 measures 5 characters of core.
    expect(head.length).toBeLessThan(16);
  });

  it("grows a key slowly under repeated insertion between one pair", () => {
    const left = rankBetween(null, null, DEVICE);
    let right = rankBetween(left, null, DEVICE);
    for (let i = 0; i < 200; i += 1) {
      const next = rankBetween(left, right, DEVICE);
      expect(left < next).toBe(true);
      expect(next < right).toBe(true);
      right = next;
    }
    // Measured at ~35 for 200 inserts. A bounded gap has to be divided, which
    // is linear in the number of inserts at one position, around one character
    // per six, and `rebalanceRanks` is what reclaims it.
    expect(right.length).toBeLessThan(60);
  });

  /**
   * A list built by inserting at arbitrary positions stays in the order the
   * inserts asked for. This is the property the demos depend on, and the one
   * a plain lexicographic string field cannot give on its own.
   */
  it("holds an arbitrary sequence of insertions in order", () => {
    fc.assert(
      fc.property(
        fc.array(fc.nat({ max: 40 }), { minLength: 1, maxLength: 40 }),
        fc.array(fc.constantFrom(DEVICE, OTHER), { minLength: 40, maxLength: 40 }),
        (positions, devices) => {
          const keys: string[] = [];
          positions.forEach((raw, step) => {
            const at = Math.min(raw, keys.length);
            const left = at === 0 ? null : keys[at - 1];
            const right = at === keys.length ? null : keys[at];
            const key = rankBetween(left, right, devices[step] ?? DEVICE);
            keys.splice(at, 0, key);
          });
          // The list the caller built and the list sorted by key agree.
          expect([...keys].sort()).toEqual(keys);
        },
      ),
      { numRuns: 200 },
    );
  });

  /**
   * Adding rows is what a demo does most, and an open right bound has no gap
   * to divide. Stepping one place along the alphabet spends a character every
   * fifty rows, where dividing the alphabet spent one every five.
   */
  it("keeps a thousand appended rows under the rebalance limit", () => {
    const rows = appended(1000);
    const longest = Math.max(...rows.map((row) => core(row.rank).length));
    expect(longest).toBeLessThan(24);
    expect(names(rows)).toEqual(rows.map((row) => row.name));
    expect(rebalanceRanks(rows, DEVICE)).toEqual([]);
  });
});

describe("rebalanceRanks", () => {
  it("leaves a list alone while every key is short", () => {
    expect(rebalanceRanks(appended(40), DEVICE)).toEqual([]);
    expect(rebalanceRanks(churned(100), DEVICE)).toEqual([]);
  });

  it("brings every key back under the limit and holds the order", () => {
    const start = churned(1000);
    expect(Math.max(...start.map((row) => core(row.rank).length))).toBeGreaterThan(RANK_CORE_LIMIT);

    const after = applied(start, rebalanceRanks(start, DEVICE));
    expect(names(after)).toEqual(names(start));
    expect(Math.max(...after.map((row) => core(row.rank).length))).toBeLessThanOrEqual(RANK_CORE_LIMIT);
    expect(new Set(after.map((row) => row.rank)).size).toBe(after.length);
  });

  /**
   * Only the run from the first long key to the last is rewritten, so a row
   * whose key never grew keeps it and a concurrent move among such rows has
   * nothing to race.
   */
  it("rewrites only the run of rows whose keys grew", () => {
    const start = churned(1000);
    const changes = rebalanceRanks(start, DEVICE);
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
        const after = applied(start, rebalanceRanks(start, DEVICE));
        expect(names(after)).toEqual(names(start));
        expect(new Set(after.map((row) => row.rank)).size).toBe(after.length);
        expect(Math.max(...after.map((row) => core(row.rank).length))).toBeLessThanOrEqual(RANK_CORE_LIMIT);
      }),
      { numRuns: 40 },
    );
  });

  /**
   * The cores a rebalance assigns come from the list alone, so two devices
   * given the same list differ only in the suffix. Whichever write wins each
   * field, the order the merge sorts to is the one both devices computed.
   */
  it("agrees with another device rebalancing the same list", () => {
    const start = churned(1000);
    const mine = applied(start, rebalanceRanks(start, DEVICE));
    const theirs = applied(start, rebalanceRanks(start, OTHER));
    expect(names(mine)).toEqual(names(theirs));

    for (const bits of [0b010101, 0b110010, 0b001101, 0b111111, 0b000000]) {
      const merged = start.map((row, index) =>
        ((bits >> index) & 1) === 1 ? rowAt(theirs, index) : rowAt(mine, index),
      );
      expect(names(merged)).toEqual(names(mine));
      expect(new Set(merged.map((row) => row.rank)).size).toBe(merged.length);
    }
  });

  /**
   * The race the design cannot close. A move minted while the mover had the
   * old keys resolves against the rewrite by clock, one field at a time, and
   * the row keeps a key from a space no other row is in any more. Every
   * destination inside the rewritten run collapses to the one position that
   * old space falls in, which is where the run ends here.
   */
  it("puts a concurrent move inside the rewritten run at one position, whatever it asked for", () => {
    const start = churned(1000);
    const changes = rebalanceRanks(start, DEVICE);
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
        const moved = afterMove(start, index, direction, OTHER);
        // Every rank but the moved row's takes the rebalance, which is what a
        // later clock on that one field leaves.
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
    const changes = rebalanceRanks(start, DEVICE);
    const hi = changes.at(-1)?.at ?? 0;
    expect(hi).toBeLessThan(start.length - 2);

    const rebalanced = applied(start, changes);
    for (let index = hi + 1; index < start.length - 1; index += 1) {
      const moved = afterMove(start, index, "down", OTHER);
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
      const changes = ranksForMove(rows, i % 5, "down", DEVICE);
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
    expect(ranksForMove(rows, 0, "up", DEVICE)).toEqual([]);
    expect(ranksForMove(rows, 3, "down", DEVICE)).toEqual([]);
  });

  it("moves the row one place and holds every other row where it was", () => {
    const rows = appended(5);
    const after = ordered(applied(rows, ranksForMove(rows, 1, "down", DEVICE)));
    expect(names(after)).toEqual(["r0", "r2", "r1", "r3", "r4"]);
    const back = ordered(applied(after, ranksForMove(after, 1, "up", DEVICE)));
    expect(names(back)).toEqual(["r2", "r0", "r1", "r3", "r4"]);
  });
});
