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
 * 272 draws → 114, replay verified. Client retry limit 2, relay R 3.
 *
 * Re-derived (seed 9, `pnpm run search w_quarantine_retry_exhausted`) after
 * `world.arbitraries.ts` gained the `batch` mutation grammar,
 * `skew_client_clock`, `regress_relay_clock`, and `inject_envelope`: each
 * addition to `enabledCommands`'s weighted table shifts which command every
 * `pick` in an already-committed trace selects, so a trace pinned before any
 * of them stops reaching the target once they join.
 *
 * Most seeds hit `inv_held_intent_is_visible` before reaching the target: a
 * held `create` op survives a §3.17 migration's completion without ever being
 * reserved, and no migration is under way by the time the invariant next
 * checks. Reproduces identically on the unmodified base commit with the same
 * search command and seed, so it predates and is unrelated to this widening;
 * it is a pre-existing `core/client` finding, not fixed here.
 */
const RETRY_EXHAUSTED: readonly DrawTuple[] = [
  [800, 34, 42, 19],
  [422, 32, 26, 36],
  [861, 32, 38, 26],
  [604, 1, 49, 2],
  [289, 20, 62, 25],
  [47, 45, 44, 15],
  [584, 63, 62, 14],
  [607, 47, 53, 48],
  [743, 8, 38, 0],
  [795, 53, 42, 4],
  [355, 33, 46, 15],
  [445, 42, 16, 11],
  [588, 43, 47, 16],
  [660, 50, 21, 62],
  [775, 32, 16, 54],
  [901, 13, 32, 28],
  [640, 17, 38, 14],
  [123, 36, 38, 27],
  [617, 30, 22, 31],
  [916, 40, 2, 24],
  [368, 27, 25, 25],
  [918, 3, 51, 43],
  [367, 16, 57, 26],
  [832, 50, 46, 50],
  [559, 52, 46, 44],
  [385, 59, 25, 16],
  [170, 23, 51, 27],
  [221, 17, 40, 54],
  [496, 44, 46, 7],
  [320, 3, 55, 42],
  [337, 34, 51, 0],
  [788, 55, 54, 7],
  [616, 30, 28, 10],
  [832, 46, 33, 35],
  [894, 4, 1, 33],
  [56, 45, 16, 40],
  [178, 9, 23, 50],
  [194, 0, 39, 58],
  [749, 21, 58, 15],
  [206, 30, 17, 61],
  [65, 25, 19, 60],
  [605, 3, 47, 0],
  [380, 27, 49, 8],
  [367, 12, 32, 15],
  [72, 32, 45, 62],
  [79, 57, 41, 9],
  [103, 48, 5, 23],
  [460, 37, 46, 58],
  [755, 15, 18, 62],
  [397, 62, 1, 30],
  [69, 25, 47, 54],
  [538, 40, 17, 11],
  [57, 18, 53, 34],
  [694, 24, 0, 50],
  [597, 14, 7, 33],
  [98, 56, 41, 14],
  [76, 55, 6, 6],
  [50, 41, 20, 46],
  [51, 36, 29, 62],
  [366, 20, 29, 13],
  [375, 3, 9, 43],
  [329, 32, 22, 9],
  [56, 35, 25, 29],
  [55, 2, 19, 8],
  [310, 30, 39, 36],
  [97, 23, 6, 37],
  [83, 16, 4, 24],
  [331, 51, 11, 34],
  [245, 2, 52, 50],
  [56, 59, 42, 9],
  [788, 25, 34, 52],
  [779, 38, 24, 48],
  [816, 1, 12, 45],
  [116, 31, 31, 40],
  [77, 32, 41, 26],
  [214, 3, 35, 22],
  [157, 54, 23, 0],
  [248, 57, 56, 26],
  [501, 40, 52, 11],
  [593, 11, 12, 54],
  [883, 21, 7, 36],
  [529, 52, 18, 59],
  [992, 3, 7, 61],
  [385, 9, 20, 63],
  [406, 53, 26, 53],
  [655, 16, 18, 43],
  [365, 8, 35, 0],
  [259, 11, 40, 36],
  [130, 16, 38, 37],
  [812, 13, 16, 50],
  [218, 63, 58, 42],
  [666, 60, 51, 14],
  [371, 45, 50, 34],
  [465, 42, 50, 55],
  [623, 6, 3, 25],
  [100, 5, 2, 34],
  [511, 41, 57, 5],
  [890, 31, 9, 28],
  [787, 58, 14, 5],
  [770, 63, 22, 56],
  [493, 44, 45, 33],
  [610, 43, 45, 39],
  [611, 51, 4, 32],
  [50, 57, 57, 18],
  [764, 23, 1, 16],
  [888, 23, 32, 14],
  [736, 62, 19, 10],
  [44, 8, 45, 5],
  [496, 50, 62, 22],
  [765, 20, 19, 61],
  [340, 29, 30, 29],
  [344, 31, 46, 35],
  [320, 1, 11, 28],
  [503, 46, 5, 32],
];

export const RETRY_EXHAUSTED_TRACE: readonly Draw[] = RETRY_EXHAUSTED.map(([pick, a, b, c]) => ({ pick, a, b, c }));
