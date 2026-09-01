/**
 * Moving a row in a manually ordered list.
 *
 * `rankBetween` mints a key between two neighbours, so moving one row is one
 * field write and the rows after it keep the keys they had. The field is
 * declared `S.string({ index: true })` and merges last-writer-wins like any
 * other, which is all the ordering needs: two devices inserting concurrently
 * pick different keys because the device id is the tie-break, and two devices
 * moving the same row to different places is a genuine disagreement that one
 * of them wins.
 *
 * The tie-break is the tab's device id from `identity.ts`. A `writerId` would
 * be wrong, because §2.1 replaces it on epoch change and writer migration, and
 * keys minted either side of one would come from different namespaces for what
 * the visitor sees as one device.
 *
 * Keys grow, because a key between two neighbours is longer than at least one
 * of them. Appending and prepending step one place along the alphabet, so a
 * list built by adding rows spends a character every fifty rows. Moving one row
 * back and forth at one position divides a shrinking gap instead, which spends
 * a character every six moves and nothing but a rewrite reclaims it.
 * `rebalanceRanks` rewrites the run of rows whose keys have passed
 * `RANK_CORE_LIMIT`, spreading them evenly and widening the run until short
 * keys fit between the neighbours on either side of it.
 *
 * That answers a run in the middle of a list. A run at the end of one has an
 * open bound beyond it, and a spread toward an open bound climbs toward the top
 * of the alphabet, so the widening stops at a fit with no room left above it and
 * the next append is over the limit again. `ranksForAppend` spreads the whole
 * list and the new row instead, which puts a thousand rows on two-character
 * cores and leaves around fifteen hundred appends of room above the last of
 * them. A list reaches that first at about sixteen hundred rows.
 *
 * A rebalance rewrites several rows at once, and a rank is an ordinary `lww`
 * field, so a move another device made while apart resolves against it by
 * clock. That device minted its key in the old space, and the row lands where
 * that key falls among the rewritten ones, which is one position for every
 * destination the mover could have picked. Rows outside the rewritten run keep
 * their keys, and a move between two of those merges the way it was made. The
 * spread an append makes leaves no row outside it, so at those sixteen hundred
 * rows every concurrent move resolves that way.
 */

export const RANK_DEVICE_SEPARATOR = ":";

/** How long a key's core may get before `rebalanceRanks` rewrites it. */
export const RANK_CORE_LIMIT = 32;

// Alphabet characters must sort above the device separator, or a prefix core
// (e.g. "a:dev" vs "aB:dev") would compare incorrectly.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const FIRST = ALPHABET[0] ?? "A";
const SECOND = ALPHABET[1] ?? "B";
const LAST = ALPHABET[ALPHABET.length - 1] ?? "z";
const DEFAULT_RANK_DEVICE = "device";

/** Lowest ASCII character a rank may use, leaving room for midpoint interpolation. */
const LOWEST_RANK_CHAR = 0x21;
const MID_RANK_CHAR = "m";

export function rankBetween(
  left?: string | null,
  right?: string | null,
  deviceId: string = DEFAULT_RANK_DEVICE,
): string {
  const leftCore = stripRankSuffix(left);
  const rightCore = stripRankSuffix(right);
  // Shared cores come from concurrent inserts at the same index, distinguished
  // only by device-id suffixes. Interpolate the full strings.
  if (left != null && right != null && leftCore === rightCore) {
    return betweenRanks(left, right);
  }
  const core = coreBetween(leftCore, rightCore);
  return `${core}${RANK_DEVICE_SEPARATOR}${deviceId}`;
}

/**
 * The core of a key between two bounds, where an empty string is an open one.
 *
 * An open bound has no row beyond it, so the answer steps one place along the
 * alphabet from the bound it does have and extends only once that runs out.
 * Dividing the whole alphabet there instead would spend a character every five
 * rows appended, and `midpoint` is what a bounded gap needs.
 */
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

/** Lexicographic midpoint between two bounds, including device-id suffixes. */
function betweenRanks(left: string, right: string): string {
  if (left >= right) throw new Error(`rank bounds out of order: ${left} >= ${right}`);
  let shared = 0;
  while (shared < left.length && shared < right.length && left[shared] === right[shared]) shared += 1;
  const prefix = left.slice(0, shared);
  const rightCode = shared < right.length ? right.charCodeAt(shared) : Number.POSITIVE_INFINITY;

  if (shared === left.length) {
    // Left is a prefix of right. Interpolate between the lowest char and the
    // first differing right character.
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
  return value?.split(RANK_DEVICE_SEPARATOR)[0] ?? "";
}

function midpoint(left: string, right: string): string {
  // Empty strings are open bounds. Cores never end in the first alphabet
  // character, so there is always room to divide further.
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
 *
 * An append-class row (§4.4) is written once, so its key is what it will always
 * be and no respacing can reach it. Every other collection adds through
 * `ranksForAppend`.
 */
export function rankAfterLast(rows: readonly Ranked[], deviceId: string): string {
  return rankBetween(rows.at(-1)?.rank ?? null, null, deviceId);
}

/** A new row's key, with the writes that make room for it. */
export interface RankInsertion {
  readonly rank: string;
  readonly changes: readonly RankChange[];
}

/**
 * A key that puts a new row after everything in `rows`, and the rewrites that
 * come with it.
 *
 * `changes` is empty until the new key would pass `limit`. At that point the
 * whole list and the new row are spread evenly between open bounds, because the
 * room above the last key is what ran out and only the whole list has enough of
 * it to take a spread. `rows` must be in rank order, and the caller writes the
 * changes and the new row in one transaction.
 */
export function ranksForAppend(
  rows: readonly Ranked[],
  deviceId: string,
  limit: number = RANK_CORE_LIMIT,
): RankInsertion {
  const rank = rankAfterLast(rows, deviceId);
  if (stripRankSuffix(rank).length <= limit) return { rank, changes: [] };

  const keys = spreadCores(rows.length + 1, "", "").map((core) => `${core}${RANK_DEVICE_SEPARATOR}${deviceId}`);
  const last = keys.at(-1);
  if (last === undefined) return { rank, changes: [] };
  return { rank: last, changes: keys.slice(0, -1).map((key, at) => ({ at, rank: key })) };
}

/**
 * New keys for every row whose core has passed `limit`, or nothing when none
 * has.
 *
 * `rows` must be in rank order. The run from the first long key to the last is
 * spread evenly between the rows on either side of it, and widens by a row on
 * each side until the spread fits within `limit`, which the whole list always
 * does because its bounds are open. Only the run is rewritten, so a row with a
 * short key keeps it and a move that lands between two such rows survives the
 * rebalance.
 *
 * Two devices given the same list produce the same cores and differ only in
 * the suffix, so whichever writes each field wins, the visible order is the
 * same. Two devices given different lists produce different cores, and the
 * order after the merge is neither device's.
 */
export function rebalanceRanks(
  rows: readonly Ranked[],
  deviceId: string,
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
          rank: `${core}${RANK_DEVICE_SEPARATOR}${deviceId}`,
        }));
      }
    }
    if (widest) return [];
    if (lo > 0) lo -= 1;
    if (hi < rows.length - 1) hi += 1;
  }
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
 * The writes that move `rows[index]` one place in `direction`, or nothing when
 * it is already at that end.
 *
 * `rows` must be in rank order, which is the order the list renders in. The
 * move itself is one key, minted between the neighbour being passed and the
 * row beyond it. A rebalance of the list the move leaves behind adds the rest,
 * and there is nothing to add until some key has passed `limit`.
 */
export function ranksForMove(
  rows: readonly Ranked[],
  index: number,
  direction: MoveDirection,
  deviceId: string,
  limit: number = RANK_CORE_LIMIT,
): readonly RankChange[] {
  return ranksForNarrowedMove(rows, rows, index, direction, deviceId, limit);
}

/**
 * The writes that move `shown[index]` one place in `direction`, addressed by
 * index in `all`.
 *
 * `shown` is the list the page renders, which a filter may have narrowed, and
 * it says which neighbour the row passes, because the arrows move a row past
 * the one the reader can see. `all` is the collection the keys order. It bounds
 * the new key, which puts the row next to that neighbour in the whole list and
 * not past whatever the filter hid behind it, and it is what the rebalance
 * spreads. Respacing the rows on screen alone would hold their order and the
 * order of the rows filtered out of them, and let the two interleave
 * differently.
 *
 * Both lists must be in rank order, and `shown` must be rows of `all`.
 */
export function ranksForNarrowedMove(
  all: readonly Ranked[],
  shown: readonly Ranked[],
  index: number,
  direction: MoveDirection,
  deviceId: string,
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
      ? rankBetween(all[passed - 1]?.rank ?? null, neighbour.rank, deviceId)
      : rankBetween(neighbour.rank, all[passed + 1]?.rank ?? null, deviceId);

  const moved: RankChange[] = all.map((row, position) => ({
    at: position,
    rank: position === at ? rank : row.rank,
  }));
  moved.sort((left, right) => (left.rank < right.rank ? -1 : left.rank > right.rank ? 1 : 0));

  const writes = new Map<number, string>([[at, rank]]);
  for (const change of rebalanceRanks(moved, deviceId, limit)) {
    const source = moved[change.at];
    if (source !== undefined) writes.set(source.at, change.rank);
  }
  return [...writes].map(([position, next]) => ({ at: position, rank: next }));
}
