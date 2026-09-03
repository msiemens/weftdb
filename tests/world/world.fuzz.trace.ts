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
 * Re-derived (seed 1, a custom `searchToward` target matching this shape,
 * shrunk from 421 draws) after §5.6's closing pull gained the clause that
 * fires it for a slot held out of the push phase. Every change to what a
 * client sends shifts which command each `pick` in an already-committed
 * trace selects, so the previous 162-draw trace stopped reaching this shape.
 */
const DUPLICATE_AFTER_MIGRATION: readonly DrawTuple[] = [
  [874, 55, 63, 6],
  [421, 44, 21, 19],
  [95, 19, 35, 7],
  [623, 46, 35, 20],
  [228, 40, 10, 28],
  [336, 6, 38, 41],
  [90, 15, 6, 35],
  [748, 25, 32, 31],
  [640, 28, 4, 32],
  [699, 9, 53, 48],
  [955, 40, 54, 34],
  [574, 36, 33, 32],
  [218, 27, 46, 27],
  [767, 14, 20, 53],
  [352, 57, 39, 40],
  [877, 14, 15, 1],
  [354, 20, 22, 0],
  [187, 10, 21, 41],
  [120, 50, 29, 40],
  [125, 48, 23, 18],
  [521, 7, 23, 4],
  [322, 20, 38, 3],
  [746, 30, 54, 30],
  [272, 47, 46, 35],
  [518, 31, 17, 11],
  [928, 33, 15, 23],
  [677, 38, 16, 57],
  [213, 3, 38, 0],
  [649, 23, 3, 17],
  [95, 13, 4, 10],
  [460, 9, 46, 4],
  [369, 8, 32, 58],
  [517, 16, 12, 47],
  [787, 45, 41, 31],
  [57, 41, 22, 18],
  [789, 18, 30, 16],
  [672, 46, 45, 14],
  [630, 7, 7, 32],
  [358, 26, 61, 4],
  [786, 42, 2, 59],
  [663, 16, 29, 24],
  [814, 16, 63, 0],
  [193, 46, 44, 34],
  [348, 0, 58, 21],
  [765, 48, 41, 61],
  [767, 52, 39, 12],
  [772, 22, 8, 4],
  [340, 45, 10, 3],
  [368, 31, 20, 61],
  [941, 54, 3, 11],
  [525, 42, 42, 53],
  [490, 58, 12, 0],
  [97, 20, 57, 22],
  [63, 24, 32, 4],
  [611, 22, 21, 48],
  [78, 1, 3, 15],
  [83, 55, 46, 31],
  [89, 57, 32, 12],
  [943, 0, 48, 9],
  [431, 63, 20, 32],
  [467, 33, 23, 34],
  [99, 1, 22, 26],
  [738, 61, 18, 62],
  [730, 56, 1, 34],
  [309, 63, 9, 57],
  [182, 47, 38, 60],
  [336, 41, 53, 1],
  [498, 59, 23, 44],
  [773, 47, 20, 53],
  [593, 52, 17, 60],
  [838, 40, 9, 5],
  [287, 48, 17, 26],
  [182, 46, 53, 13],
  [263, 37, 17, 47],
  [992, 16, 18, 21],
  [752, 47, 30, 36],
  [764, 58, 60, 55],
  [777, 17, 32, 39],
  [90, 54, 49, 59],
  [389, 48, 30, 21],
  [592, 8, 53, 43],
  [188, 15, 15, 19],
  [367, 24, 22, 57],
  [517, 15, 33, 5],
  [235, 45, 34, 6],
  [216, 24, 60, 51],
  [569, 15, 8, 8],
  [276, 18, 40, 46],
  [600, 33, 16, 30],
  [174, 17, 20, 33],
  [644, 19, 47, 23],
  [44, 59, 53, 44],
  [389, 35, 31, 7],
];

export const DUPLICATE_AFTER_MIGRATION_TRACE: readonly Draw[] = DUPLICATE_AFTER_MIGRATION.map(([pick, a, b, c]) => ({
  pick,
  a,
  b,
  c,
}));

/**
 * §3.20. Shrunk from a `searchToward w_quarantine_retry_exhausted` hit:
 * 141 draws → 75, replay verified. Client retry limit 2, relay R 3.
 *
 * Re-derived (seed 1, `pnpm run search w_quarantine_retry_exhausted 180`)
 * after §2.13's exact-base ancestor comparison stopped naming RELAY
 * wherever the shadow merely held the field, comparing it against every
 * still-unresolved local `set` of the same field by HLC instead: the
 * previous 272-draw trace authored different ops against the corrected
 * ancestor and stopped reaching this target.
 */
const RETRY_EXHAUSTED: readonly DrawTuple[] = [
  [874, 55, 63, 6],
  [95, 19, 35, 7],
  [551, 39, 37, 28],
  [598, 28, 30, 46],
  [170, 29, 31, 14],
  [918, 51, 3, 2],
  [3, 56, 43, 12],
  [505, 63, 39, 46],
  [179, 20, 41, 22],
  [957, 14, 24, 3],
  [580, 53, 56, 25],
  [332, 4, 43, 9],
  [616, 36, 25, 50],
  [92, 16, 21, 38],
  [787, 21, 3, 2],
  [175, 7, 20, 12],
  [86, 16, 0, 37],
  [883, 27, 0, 16],
  [347, 42, 34, 28],
  [47, 51, 25, 16],
  [370, 13, 3, 57],
  [493, 59, 58, 2],
  [616, 13, 38, 13],
  [235, 2, 36, 15],
  [796, 42, 14, 32],
  [503, 4, 60, 13],
  [773, 13, 50, 14],
  [512, 41, 2, 59],
  [654, 37, 19, 39],
  [456, 10, 20, 13],
  [632, 3, 62, 38],
  [403, 47, 24, 26],
  [160, 35, 33, 42],
  [901, 55, 38, 45],
  [500, 20, 21, 26],
  [602, 44, 57, 55],
  [367, 18, 50, 41],
  [333, 30, 14, 38],
  [227, 49, 36, 46],
  [58, 57, 52, 31],
  [53, 18, 61, 8],
  [175, 59, 34, 15],
  [965, 35, 50, 23],
  [941, 46, 31, 26],
  [360, 37, 0, 30],
  [632, 53, 4, 27],
  [103, 54, 61, 31],
  [223, 47, 14, 26],
  [578, 3, 25, 22],
  [289, 11, 38, 58],
  [885, 48, 23, 55],
  [366, 48, 3, 61],
  [842, 26, 23, 1],
  [904, 19, 60, 2],
  [819, 51, 37, 13],
  [450, 58, 20, 42],
  [366, 19, 46, 32],
  [756, 19, 11, 54],
  [832, 42, 21, 1],
  [382, 36, 59, 56],
  [951, 27, 27, 45],
  [879, 3, 25, 12],
  [653, 17, 8, 31],
  [627, 29, 13, 43],
  [70, 55, 34, 9],
  [729, 25, 52, 24],
  [994, 53, 13, 47],
  [341, 58, 30, 25],
  [726, 10, 42, 56],
  [302, 13, 48, 35],
  [747, 2, 16, 9],
  [444, 53, 4, 21],
  [941, 26, 32, 58],
  [93, 59, 7, 6],
  [605, 34, 63, 29],
];

export const RETRY_EXHAUSTED_TRACE: readonly Draw[] = RETRY_EXHAUSTED.map(([pick, a, b, c]) => ({ pick, a, b, c }));
