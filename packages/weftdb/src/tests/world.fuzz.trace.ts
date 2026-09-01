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
 */
const DUPLICATE_AFTER_MIGRATION: readonly DrawTuple[] = [
  [774, 19, 39, 5],
  [790, 10, 1, 59],
  [387, 27, 30, 33],
  [695, 17, 41, 25],
  [20, 0, 16, 36],
  [579, 29, 40, 44],
  [908, 51, 35, 10],
  [357, 45, 48, 12],
  [753, 1, 26, 8],
  [59, 24, 54, 11],
  [99, 6, 28, 53],
  [621, 9, 20, 45],
  [905, 41, 16, 28],
  [896, 58, 39, 23],
  [539, 40, 12, 62],
  [171, 37, 24, 7],
  [438, 12, 9, 26],
  [390, 36, 47, 4],
  [245, 20, 30, 28],
  [193, 3, 62, 12],
  [576, 28, 5, 63],
  [589, 33, 4, 17],
  [428, 27, 13, 29],
  [93, 14, 41, 47],
  [949, 57, 34, 29],
  [861, 10, 56, 62],
  [102, 58, 4, 22],
];

export const DUPLICATE_AFTER_MIGRATION_TRACE: readonly Draw[] = DUPLICATE_AFTER_MIGRATION.map(([pick, a, b, c]) => ({
  pick,
  a,
  b,
  c,
}));

/**
 * §3.20. Shrunk from a `searchToward w_quarantine_retry_exhausted` hit:
 * 238 draws → 105, replay verified. Client retry limit 2, relay R 3.
 */
const RETRY_EXHAUSTED: readonly DrawTuple[] = [
  [782, 18, 46, 43],
  [228, 40, 10, 28],
  [180, 35, 27, 45],
  [461, 59, 54, 47],
  [890, 8, 42, 34],
  [367, 15, 0, 0],
  [197, 39, 21, 13],
  [66, 12, 37, 59],
  [797, 0, 43, 4],
  [84, 23, 21, 37],
  [492, 23, 43, 45],
  [890, 10, 43, 50],
  [356, 30, 35, 28],
  [462, 14, 12, 59],
  [877, 1, 49, 28],
  [965, 60, 5, 43],
  [41, 63, 42, 20],
  [852, 24, 8, 51],
  [457, 15, 56, 22],
  [482, 15, 22, 46],
  [86, 38, 35, 2],
  [716, 7, 18, 43],
  [596, 42, 30, 55],
  [81, 42, 46, 6],
  [737, 47, 42, 28],
  [876, 26, 37, 58],
  [101, 9, 32, 24],
  [382, 59, 6, 23],
  [780, 12, 30, 24],
  [393, 25, 14, 34],
  [789, 18, 35, 62],
  [720, 24, 44, 21],
  [644, 5, 53, 2],
  [617, 62, 50, 32],
  [621, 32, 1, 5],
  [329, 12, 13, 46],
  [640, 26, 0, 49],
  [513, 13, 50, 28],
  [914, 39, 4, 19],
  [740, 54, 18, 36],
  [386, 56, 36, 42],
  [507, 4, 14, 52],
  [74, 33, 44, 50],
  [673, 9, 10, 12],
  [622, 32, 5, 7],
  [860, 44, 44, 14],
  [764, 13, 33, 41],
  [228, 3, 33, 51],
  [86, 5, 20, 6],
  [193, 32, 9, 28],
  [552, 33, 11, 5],
  [472, 8, 56, 36],
  [923, 44, 32, 26],
  [755, 52, 24, 36],
  [276, 10, 37, 28],
  [881, 14, 44, 58],
  [77, 11, 63, 10],
  [249, 57, 49, 21],
  [97, 50, 11, 10],
  [621, 16, 26, 27],
  [176, 14, 49, 54],
  [464, 47, 17, 43],
  [570, 63, 51, 4],
  [206, 24, 41, 58],
  [861, 27, 53, 62],
  [382, 44, 49, 61],
  [383, 1, 24, 34],
  [289, 14, 32, 15],
  [573, 36, 6, 57],
  [449, 14, 50, 25],
  [622, 6, 19, 5],
  [979, 46, 41, 57],
  [370, 24, 42, 63],
  [491, 18, 63, 50],
  [721, 13, 14, 0],
  [875, 36, 23, 3],
  [616, 63, 24, 24],
  [761, 60, 48, 25],
  [671, 22, 34, 42],
  [774, 44, 55, 7],
  [748, 42, 38, 26],
  [25, 46, 1, 39],
  [784, 19, 3, 31],
  [66, 37, 53, 45],
  [762, 63, 33, 52],
  [241, 58, 4, 42],
  [564, 30, 27, 43],
  [297, 56, 46, 9],
  [494, 47, 53, 40],
  [18, 34, 36, 14],
  [311, 1, 40, 5],
  [492, 37, 0, 48],
  [477, 34, 57, 25],
  [759, 53, 19, 32],
  [331, 39, 50, 42],
  [590, 46, 60, 23],
  [40, 15, 16, 60],
  [895, 27, 13, 40],
  [373, 18, 22, 31],
  [503, 1, 44, 49],
  [846, 63, 15, 44],
  [390, 62, 34, 17],
  [270, 39, 45, 22],
  [593, 30, 0, 17],
  [491, 9, 23, 49],
];

export const RETRY_EXHAUSTED_TRACE: readonly Draw[] = RETRY_EXHAUSTED.map(([pick, a, b, c]) => ({ pick, a, b, c }));
