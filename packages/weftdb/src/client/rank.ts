/**
 * Fractional-index keys for an `S.rank()` field.
 *
 * A rank field is a plain `lww` string. Two concurrent inserts at one slot
 * pick different keys because `tieBreak` differs between them, and two
 * concurrent moves of the same row are resolved by clock like any other
 * `lww` write. `rebalanceRanks` rewrites only the run of keys that has grown
 * past `limit`.
 */

export const RANK_TIE_BREAK_SEPARATOR = ":";

/** How long a key's core may get before `rebalanceRanks` rewrites it. */
export const RANK_CORE_LIMIT = 32;

// Alphabet characters must sort above the tie-break separator, or a prefix
// core (e.g. "a:x" vs "aB:x") would compare incorrectly.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const FIRST = ALPHABET[0] ?? "A";
const SECOND = ALPHABET[1] ?? "B";
const LAST = ALPHABET[ALPHABET.length - 1] ?? "z";
const DEFAULT_TIE_BREAK = "tie";

/** Lowest ASCII character a rank may use, leaving room for midpoint interpolation. */
const LOWEST_RANK_CHAR = 0x21;
const MID_RANK_CHAR = "m";

export function rankBetween(left?: string | null, right?: string | null, tieBreak: string = DEFAULT_TIE_BREAK): string {
  const leftCore = stripRankSuffix(left);
  const rightCore = stripRankSuffix(right);
  if (left != null && right != null && leftCore === rightCore) {
    return betweenRanks(left, right);
  }
  const core = coreBetween(leftCore, rightCore);
  return `${core}${RANK_TIE_BREAK_SEPARATOR}${tieBreak}`;
}

/** The core of a key between two bounds, where an empty string is an open one. */
function coreBetween(left: string, right: string): string {
  if (left === "" && right === "") return midpoint("", "");
  if (right === "") return coreAfter(left);
  if (left === "") return coreBefore(right);
  return midpoint(left, right);
}

function coreAfter(core: string): string {
  const at = core.length - 1;
  const index = ALPHABET.indexOf(core[at] ?? FIRST);
  if (index >= 0 && index < ALPHABET.length - 1) return core.slice(0, at) + (ALPHABET[index + 1] ?? LAST);
  return core + SECOND;
}

function coreBefore(core: string): string {
  const at = core.length - 1;
  const index = ALPHABET.indexOf(core[at] ?? FIRST);
  if (index > 1) return core.slice(0, at) + (ALPHABET[index - 1] ?? FIRST);
  if (index === 1) return core.slice(0, at) + FIRST + LAST;
  return midpoint("", core);
}

/** Lexicographic midpoint between two bounds, including tie-break suffixes. */
function betweenRanks(left: string, right: string): string {
  if (left >= right) throw new Error(`rank bounds out of order: ${left} >= ${right}`);
  let shared = 0;
  while (shared < left.length && shared < right.length && left[shared] === right[shared]) shared += 1;
  const prefix = left.slice(0, shared);
  const rightCode = shared < right.length ? right.charCodeAt(shared) : Number.POSITIVE_INFINITY;

  if (shared === left.length) {
    const between = Math.floor((LOWEST_RANK_CHAR - 1 + rightCode) / 2);
    if (between >= LOWEST_RANK_CHAR && between < rightCode) return `${prefix}${String.fromCharCode(between)}`;
    return `${left}${MID_RANK_CHAR}`;
  }

  const leftCode = left.charCodeAt(shared);
  if (rightCode - leftCode > 1) {
    return `${prefix}${String.fromCharCode(Math.floor((leftCode + rightCode) / 2))}`;
  }
  return `${left}${MID_RANK_CHAR}`;
}

function stripRankSuffix(value?: string | null): string {
  return value?.split(RANK_TIE_BREAK_SEPARATOR)[0] ?? "";
}

function midpoint(left: string, right: string): string {
  if (right !== "" && left >= right) throw new Error(`rank bounds out of order: ${left} >= ${right}`);
  if (right !== "") {
    let shared = 0;
    while ((left[shared] ?? FIRST) === right[shared]) shared += 1;
    if (shared > 0) return right.slice(0, shared) + midpoint(left.slice(shared), right.slice(shared));
  }
  const low = left === "" ? 0 : ALPHABET.indexOf(left[0] ?? FIRST);
  const high = right === "" ? ALPHABET.length : ALPHABET.indexOf(right[0] ?? FIRST);
  if (high - low > 1) return ALPHABET[Math.round((low + high) / 2)] ?? FIRST;
  if (right.length > 1) return right.slice(0, 1);
  return (left[0] ?? FIRST) + midpoint(left.slice(1), "");
}

export interface Ranked {
  readonly rank: string;
}

export type MoveDirection = "up" | "down";

/** One row's new key, addressed by its index in the list the caller passed. */
export interface RankChange {
  readonly at: number;
  readonly rank: string;
}

/**
 * A key that puts a new row after everything already in `rows`, for a
 * collection whose rows cannot be rewritten afterwards.
 */
export function rankAfterLast(rows: readonly Ranked[], tieBreak: string): string {
  return rankBetween(rows.at(-1)?.rank ?? null, null, tieBreak);
}

/** A new row's key, with the writes that make room for it. */
export interface RankInsertion {
  readonly rank: string;
  readonly changes: readonly RankChange[];
}

/**
 * A key that puts a new row after everything in `rows`, and the rewrites
 * that come with it.
 *
 * `changes` is empty until the new key would pass `limit`. `rows` must be in
 * rank order, and the caller writes the changes and the new row in one
 * transaction.
 */
export function ranksForAppend(
  rows: readonly Ranked[],
  tieBreak: string,
  limit: number = RANK_CORE_LIMIT,
): RankInsertion {
  const rank = rankAfterLast(rows, tieBreak);
  if (stripRankSuffix(rank).length <= limit) return { rank, changes: [] };

  const keys = spreadCores(rows.length + 1, "", "").map((core) => `${core}${RANK_TIE_BREAK_SEPARATOR}${tieBreak}`);
  const last = keys.at(-1);
  if (last === undefined) return { rank, changes: [] };
  return { rank: last, changes: keys.slice(0, -1).map((key, at) => ({ at, rank: key })) };
}

/**
 * New keys for every row whose core has passed `limit`, or nothing when none
 * has.
 *
 * `rows` must be in rank order. Only the run from the first long key to the
 * last is rewritten, spread evenly between the rows on either side of it and
 * widened until the spread fits within `limit`.
 */
export function rebalanceRanks(
  rows: readonly Ranked[],
  tieBreak: string,
  limit: number = RANK_CORE_LIMIT,
): readonly RankChange[] {
  const long = (index: number): boolean => stripRankSuffix(rows[index]?.rank).length > limit;
  let lo = 0;
  while (lo < rows.length && !long(lo)) lo += 1;
  if (lo === rows.length) return [];
  let hi = rows.length - 1;
  while (hi > lo && !long(hi)) hi -= 1;

  for (;;) {
    const widest = lo === 0 && hi === rows.length - 1;
    const left = lo > 0 ? stripRankSuffix(rows[lo - 1]?.rank) : "";
    const right = hi < rows.length - 1 ? stripRankSuffix(rows[hi + 1]?.rank) : "";
    if (left === "" || right === "" || left < right) {
      const cores = spreadCores(hi - lo + 1, left, right);
      if (widest || cores.every((core) => core.length <= limit)) {
        return cores.map((core, offset) => ({
          at: lo + offset,
          rank: `${core}${RANK_TIE_BREAK_SEPARATOR}${tieBreak}`,
        }));
      }
    }
    if (widest) return [];
    if (lo > 0) lo -= 1;
    if (hi < rows.length - 1) hi += 1;
  }
}

/**
 * A key at index `at` in `rows`, and the rewrites that come with it.
 *
 * `at` must be in `[0, rows.length]`; `rows` must be in rank order. Equivalent
 * to `ranksForAppend` at `at === rows.length`, generalized to any position:
 * `insertBefore`/`insertAfter`/`moveBefore`/`moveAfter` all place a row by
 * index into a neighbour list and this mints the key and rebalance for it.
 */
export function ranksForInsertion(
  rows: readonly Ranked[],
  at: number,
  tieBreak: string,
  limit: number = RANK_CORE_LIMIT,
): RankInsertion {
  const rank = rankBetween(rows[at - 1]?.rank ?? null, rows[at]?.rank ?? null, tieBreak);
  const withNew: Ranked[] = [...rows.slice(0, at), { rank }, ...rows.slice(at)];
  const rebalanced = rebalanceRanks(withNew, tieBreak, limit);
  const changes: RankChange[] = [];
  let minted = rank;
  for (const change of rebalanced) {
    if (change.at === at) {
      minted = change.rank;
      continue;
    }
    changes.push({ at: change.at < at ? change.at : change.at - 1, rank: change.rank });
  }
  return { rank: minted, changes };
}

function spreadCores(count: number, left: string, right: string): readonly string[] {
  const cores: string[] = [];
  fillCores(cores, count, left, right);
  return cores;
}

function fillCores(cores: string[], count: number, left: string, right: string): void {
  if (count <= 0) return;
  const before = count >> 1;
  const core = midpoint(left, right);
  fillCores(cores, before, left, core);
  cores.push(core);
  fillCores(cores, count - before - 1, core, right);
}

/**
 * The writes that move `rows[index]` one place in `direction`, or nothing
 * when it is already at that end.
 *
 * `rows` must be in rank order.
 */
export function ranksForMove(
  rows: readonly Ranked[],
  index: number,
  direction: MoveDirection,
  tieBreak: string,
  limit: number = RANK_CORE_LIMIT,
): readonly RankChange[] {
  return ranksForNarrowedMove(rows, rows, index, direction, tieBreak, limit);
}

/**
 * The writes that move `shown[index]` one place in `direction`, addressed by
 * index in `all`.
 *
 * `shown` is the list a filter may have narrowed; `all` is the collection
 * the keys order and what a rebalance spreads. Both lists must be in rank
 * order, and `shown` must be rows of `all`.
 */
export function ranksForNarrowedMove(
  all: readonly Ranked[],
  shown: readonly Ranked[],
  index: number,
  direction: MoveDirection,
  tieBreak: string,
  limit: number = RANK_CORE_LIMIT,
): readonly RankChange[] {
  const target = shown[index];
  const other = direction === "up" ? index - 1 : index + 1;
  const neighbour = shown[other];
  if (target === undefined || neighbour === undefined) return [];

  const at = all.findIndex((row) => row.rank === target.rank);
  const passed = all.findIndex((row) => row.rank === neighbour.rank);
  if (at < 0 || passed < 0) return [];
  const rank =
    direction === "up"
      ? rankBetween(all[passed - 1]?.rank ?? null, neighbour.rank, tieBreak)
      : rankBetween(neighbour.rank, all[passed + 1]?.rank ?? null, tieBreak);

  const moved: RankChange[] = all.map((row, position) => ({
    at: position,
    rank: position === at ? rank : row.rank,
  }));
  moved.sort((left, right) => (left.rank < right.rank ? -1 : left.rank > right.rank ? 1 : 0));

  const writes = new Map<number, string>([[at, rank]]);
  for (const change of rebalanceRanks(moved, tieBreak, limit)) {
    const source = moved[change.at];
    if (source !== undefined) writes.set(source.at, change.rank);
  }
  return [...writes].map(([position, next]) => ({ at: position, rank: next }));
}
