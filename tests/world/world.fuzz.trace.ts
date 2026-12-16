/**
 * Pinned regression traces. `DUPLICATE_AFTER_MIGRATION_TRACE` was found
 * by the walk that is now `world.search.ts`; keep whatever finder produced
 * a shape the theorems must keep accepting.
 *
 * `DUPLICATE_AFTER_MIGRATION_TRACE` scoped
 * `hist_only_current_writer_transmits` to client emissions: after §3.17
 * retirement, a §1.4 network `duplicate` of the retired writer's still-in-flight
 * push is not a client transmission. §3.17 promises the copy cannot execute,
 * not that it vanishes.
 *
 * `RETRY_EXHAUSTED_TRACE` is §3.20's client-side end of the retry ladder:
 * `abortSlot` authored `client_retry_limit_exhausted`, the abort receipt
 * landed, and §5.5 quarantined `retry_exhausted`. Not the relay ceiling.
 *
 * `EMISSION_FLOOR_AFTER_RETIREMENT_TRACE` reaches `hist_client_emission_above_floor`
 * against the fix for `inboxRecoverableSet` nulling `lastEmittedHlc` on a
 * §3.17 same-epoch writer retirement. A held intent authored under the
 * replacement writer, in the same step that admitted the `retire_writer`
 * response, stamped an HLC below one this client had already emitted under
 * the retired writer.
 */

import type { Draw } from "./world.arbitraries.ts";

/** `[pick, a, b, c]`, matching `drawArbitrary`'s ranges. */
type DrawTuple = readonly [number, number, number, number];

/**
 * After §3.17 retirement, a §1.4 `duplicate` of the retired writer's
 * still-in-flight push is legal: replay stays valid and reaches that shape.
 * Delivery of the copy is refused `writer_retired` (§3.7) with no state
 * change. See `hist_only_current_writer_transmits` in `world.history.ts`.
 *
 * Trace derived from seed 2.
 */
const DUPLICATE_AFTER_MIGRATION: readonly DrawTuple[] = [
  [237, 43, 54, 60],
  [246, 3, 5, 45],
  [316, 45, 20, 62],
  [985, 16, 37, 4],
  [685, 35, 38, 61],
  [312, 20, 38, 22],
  [270, 32, 1, 59],
  [444, 22, 40, 34],
  [115, 1, 63, 62],
  [248, 54, 36, 44],
  [384, 61, 46, 11],
  [306, 7, 44, 54],
  [880, 22, 63, 22],
  [617, 22, 39, 38],
  [351, 23, 59, 0],
  [47, 3, 49, 57],
  [78, 25, 54, 23],
  [216, 56, 46, 39],
  [996, 43, 15, 22],
  [81, 15, 48, 53],
  [269, 57, 36, 56],
  [75, 53, 33, 54],
  [139, 39, 47, 3],
  [368, 44, 59, 25],
  [88, 62, 3, 27],
  [760, 63, 50, 18],
  [903, 43, 57, 51],
  [56, 58, 35, 23],
  [277, 32, 1, 28],
  [560, 6, 16, 46],
  [912, 31, 9, 31],
  [464, 51, 23, 42],
  [808, 25, 9, 39],
  [307, 39, 53, 30],
  [999, 7, 9, 29],
  [778, 32, 21, 35],
  [993, 41, 58, 30],
  [389, 7, 20, 0],
  [251, 12, 49, 34],
  [308, 26, 57, 1],
  [708, 62, 17, 47],
  [869, 53, 17, 48],
  [623, 17, 14, 8],
  [497, 43, 62, 63],
  [64, 15, 42, 2],
  [494, 26, 20, 44],
  [192, 19, 21, 0],
  [848, 48, 22, 12],
  [167, 54, 3, 58],
  [98, 32, 17, 52],
  [260, 4, 47, 7],
  [366, 60, 54, 29],
  [342, 58, 45, 43],
  [608, 47, 15, 41],
  [84, 23, 14, 62],
  [425, 51, 56, 23],
  [955, 43, 52, 7],
];

export const DUPLICATE_AFTER_MIGRATION_TRACE: readonly Draw[] = DUPLICATE_AFTER_MIGRATION.map(([pick, a, b, c]) => ({
  pick,
  a,
  b,
  c,
}));

/**
 * §3.20. Shrunk from a `searchToward w_quarantine_retry_exhausted` hit:
 * 170 draws → 103, replay verified. Client retry limit 2, relay R 3.
 */
const RETRY_EXHAUSTED: readonly DrawTuple[] = [
  [937, 25, 49, 24],
  [306, 13, 16, 24],
  [976, 33, 28, 49],
  [170, 29, 31, 14],
  [247, 7, 58, 36],
  [563, 23, 24, 41],
  [298, 20, 25, 23],
  [988, 59, 43, 29],
  [961, 40, 2, 63],
  [925, 32, 60, 29],
  [599, 57, 14, 5],
  [940, 62, 1, 54],
  [153, 61, 38, 32],
  [736, 21, 0, 61],
  [93, 3, 0, 51],
  [353, 50, 54, 59],
  [759, 0, 35, 45],
  [60, 15, 62, 60],
  [48, 58, 57, 46],
  [554, 20, 45, 40],
  [561, 36, 32, 59],
  [594, 44, 52, 4],
  [580, 42, 16, 56],
  [690, 29, 38, 12],
  [359, 41, 2, 5],
  [599, 46, 63, 15],
  [359, 51, 3, 19],
  [91, 53, 53, 51],
  [204, 53, 29, 56],
  [58, 18, 57, 9],
  [12, 30, 13, 52],
  [719, 8, 60, 3],
  [559, 10, 15, 14],
  [761, 31, 14, 41],
  [354, 54, 23, 33],
  [632, 19, 44, 57],
  [494, 22, 48, 11],
  [50, 9, 20, 33],
  [318, 39, 2, 56],
  [182, 12, 24, 11],
  [734, 42, 13, 19],
  [401, 26, 51, 34],
  [134, 0, 25, 47],
  [622, 59, 35, 16],
  [854, 17, 30, 52],
  [73, 20, 20, 8],
  [552, 11, 48, 55],
  [898, 25, 21, 15],
  [328, 24, 60, 12],
  [481, 59, 9, 58],
  [191, 47, 19, 29],
  [477, 26, 6, 41],
  [698, 14, 50, 30],
  [684, 59, 18, 44],
  [729, 63, 27, 61],
  [622, 40, 3, 61],
  [132, 13, 25, 15],
  [459, 38, 54, 55],
  [462, 29, 36, 5],
  [356, 2, 50, 59],
  [282, 55, 57, 63],
  [574, 61, 51, 16],
  [358, 63, 7, 32],
  [443, 36, 63, 25],
  [100, 45, 62, 31],
  [432, 21, 61, 27],
  [144, 5, 55, 16],
  [606, 0, 12, 34],
  [981, 41, 47, 24],
  [318, 62, 28, 54],
  [722, 36, 10, 55],
  [214, 16, 56, 15],
  [628, 11, 50, 0],
  [444, 19, 29, 35],
  [871, 3, 42, 35],
  [162, 52, 32, 19],
  [693, 21, 18, 5],
  [566, 49, 59, 51],
  [927, 40, 59, 42],
  [909, 61, 23, 5],
  [718, 5, 13, 18],
  [338, 48, 35, 28],
  [172, 60, 1, 21],
  [574, 43, 49, 55],
  [877, 48, 37, 36],
  [47, 54, 62, 56],
  [587, 42, 30, 36],
  [167, 0, 8, 30],
  [459, 20, 47, 19],
  [694, 36, 15, 36],
  [188, 39, 47, 15],
  [195, 53, 34, 28],
  [639, 16, 30, 11],
  [705, 8, 37, 39],
  [72, 31, 1, 19],
  [622, 59, 9, 22],
  [77, 52, 8, 6],
  [594, 61, 43, 28],
  [205, 2, 26, 23],
  [356, 44, 53, 40],
  [497, 16, 53, 50],
  [361, 61, 12, 34],
  [878, 17, 15, 38],
];

export const RETRY_EXHAUSTED_TRACE: readonly Draw[] = RETRY_EXHAUSTED.map(([pick, a, b, c]) => ({ pick, a, b, c }));

/**
 * §2.8 / §2.11. Client c2 wakes and handshakes; c3 wakes, handshakes and
 * pulls; c2 authors a local mutation (create, `tag` field) while authoring is
 * paused, so it holds; c2 restarts, rehydrating from durable state with
 * ephemeral state and timers lost but in-flight responses retained (§8.11);
 * c2's original handshake response and c3's arrive, draining the held intent;
 * c2's restart handshake response arrives and it issues a `txn_status`
 * request; the `txn_status` response arrives and, in the same step, the
 * client issues both a `retire_writer` request and a `pull` request; a second
 * local mutation (create, `body` field, `exact_base` mode) holds under the
 * pending migration; the `retire_writer` request reaches the relay; its
 * response reaches the client, rotating the writer and draining the held
 * `body` intent in the same step.
 */
const EMISSION_FLOOR_AFTER_RETIREMENT: readonly DrawTuple[] = [
  [851, 61, 60, 10],
  [368, 18, 20, 20],
  [574, 2, 20, 63],
  [350, 27, 59, 20],
  [19, 40, 1, 25],
  [932, 40, 51, 22],
  [637, 46, 57, 49],
  [875, 27, 20, 56],
  [993, 3, 11, 19],
  [489, 10, 1, 29],
  [70, 42, 9, 29],
  [739, 40, 48, 38],
  [775, 39, 53, 51],
  [325, 53, 8, 1],
  [149, 16, 44, 45],
  [458, 41, 4, 23],
  [467, 44, 27, 31],
];

export const EMISSION_FLOOR_AFTER_RETIREMENT_TRACE: readonly Draw[] = EMISSION_FLOOR_AFTER_RETIREMENT.map(
  ([pick, a, b, c]) => ({ pick, a, b, c }),
);

/**
 * §2.8 / §4.7. A three-op body whose second op takes `stamp_too_low`: the
 * restamp must carry the third op, which names no predecessor, above it.
 */
const STAMP_TOO_LOW_CASCADE: readonly (readonly [number, number, number, number, number, number])[] = [
  [999, 61, 57, 21, 40, 4],
  [698, 7, 58, 14, 15, 34],
  [175, 60, 53, 31, 51, 15],
  [608, 13, 56, 63, 49, 46],
  [61, 40, 58, 4, 29, 60],
  [871, 17, 12, 6, 38, 35],
  [13, 53, 27, 53, 49, 2],
  [436, 1, 60, 63, 1, 21],
  [486, 1, 16, 5, 54, 2],
  [656, 1, 31, 20, 52, 0],
  [1, 49, 34, 1, 14, 51],
  [186, 23, 59, 56, 27, 36],
  [1, 62, 11, 57, 40, 0],
  [7, 19, 57, 1, 24, 5],
  [626, 15, 60, 31, 50, 3],
  [785, 50, 47, 13, 18, 4],
  [955, 27, 52, 63, 27, 62],
  [4, 0, 21, 45, 20, 33],
  [78, 10, 58, 43, 3, 0],
  [993, 57, 4, 35, 17, 37],
  [565, 2, 21, 21, 50, 59],
  [258, 62, 26, 57, 30, 45],
  [697, 59, 1, 31, 18, 29],
  [108, 3, 36, 42, 9, 44],
  [673, 1, 48, 3, 39, 21],
  [120, 43, 5, 43, 28, 2],
  [596, 17, 27, 18, 3, 40],
  [636, 23, 0, 12, 61, 4],
  [481, 1, 53, 28, 3, 7],
  [719, 49, 21, 26, 5, 34],
  [749, 3, 46, 38, 28, 43],
  [691, 52, 47, 36, 26, 11],
  [935, 7, 53, 39, 12, 36],
  [1, 2, 11, 45, 34, 20],
  [422, 31, 32, 47, 35, 0],
  [720, 45, 11, 6, 48, 22],
  [240, 48, 2, 42, 21, 54],
  [958, 19, 57, 22, 23, 1],
  [9, 5, 19, 1, 36, 39],
  [527, 2, 23, 35, 24, 30],
  [466, 23, 1, 20, 16, 41],
  [898, 61, 39, 61, 5, 62],
  [326, 8, 62, 61, 5, 49],
  [995, 38, 0, 63, 2, 3],
  [19, 14, 19, 61, 1, 63],
  [590, 41, 17, 43, 2, 60],
  [316, 4, 4, 18, 63, 1],
  [595, 41, 52, 50, 30, 46],
];

export const STAMP_TOO_LOW_CASCADE_TRACE: readonly Draw[] = STAMP_TOO_LOW_CASCADE.map(([pick, a, b, c, d, e]) => ({
  pick,
  a,
  b,
  c,
  d,
  e,
}));

/**
 * §2.8 / §6.2 / §6.4. Found by `WEFT_SEED=13 WEFT_SOAK_DEPTH=1000`, shrunk to
 * 15 commands. c1's transaction 1 commits at `{1000,0}`, `{1000,1}` and awaits
 * the cursor. The relay clock regresses and transaction 2 takes `clock_skew`;
 * its repair has to stamp above the committed transaction's ops, which only
 * the previous-op bound gives it.
 */
const SKEW_AFTER_COMMITTED: readonly (readonly [number, number, number, number, number, number])[] = [
  [125, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0],
  [104, 0, 0, 2, 0, 0],
  [887, 0, 0, 0, 0, 0],
  [429, 0, 0, 0, 0, 0],
  [167, 0, 51, 0, 0, 0],
  [36, 0, 1, 0, 0, 0],
  [306, 0, 41, 0, 0, 0],
  [759, 1, 0, 18, 0, 0],
  [265, 0, 0, 0, 0, 4],
  [0, 0, 0, 0, 0, 0],
  [427, 0, 4, 0, 0, 0],
  [441, 0, 54, 0, 0, 0],
  [167, 28, 27, 0, 0, 0],
  [0, 0, 0, 0, 0, 0],
];

export const SKEW_AFTER_COMMITTED_TRACE: readonly Draw[] = SKEW_AFTER_COMMITTED.map(([pick, a, b, c, d, e]) => ({
  pick,
  a,
  b,
  c,
  d,
  e,
}));
