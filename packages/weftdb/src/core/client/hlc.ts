/**
 * §2.8 / §2.11 client HLC emission. Comparison lives in `core/protocol/hlc.ts`.
 *
 * Stamps are not universally unique: clones share `lastEmittedHlc` (§1.4,
 * §2.1), rollback can restore an older floor, and §6.3 re-stamps below
 * rejected provisional futures. Contradictory duplicates are refused by the
 * relay's `hlc_reuse` (§2.8, §4.6, §4.11).
 */

import { hlcMaxNullable } from "../protocol/index.ts";
import type { Hlc, WriterId } from "../protocol/index.ts";

import type { ClientDurableState } from "./types.ts";

/**
 * §2.11. Greater of last emission and `observed_hlc_floor` (current-epoch
 * authoritative HLCs only). Either may be unset, as with a fresh writer, or after
 * epoch replacement retires the abandoned lineage instead of keeping it.
 */
export function emissionFloor(durable: ClientDurableState): Hlc | null {
  return hlcMaxNullable(durable.observedHlcFloor, durable.lastEmittedHlc);
}

function above(base: Hlc | null, wallMs: number, writerId: WriterId): Hlc {
  if (base === null || wallMs > base.wallMs) {
    return { wallMs, logicalCounter: 0, writerId };
  }
  // Wall has not moved: advance the logical counter so the stamp stays ordered.
  return { wallMs: base.wallMs, logicalCounter: base.logicalCounter + 1, writerId };
}

/**
 * §6.3. Stamp after `clock_skew`: above `observed_hlc_floor` and relay time,
 * but not above rejected provisional futures, which are the magnitudes the
 * relay refused. `previous` keeps a multi-op/multi-txn repair ordered (§6.4).
 */
export function emitCorrectedHlc(durable: ClientDurableState, previous: Hlc | null, relayNowMs: number): Hlc {
  const base = hlcMaxNullable(durable.observedHlcFloor, previous);
  return above(base, relayNowMs, durable.writerId);
}

/** `count` strictly increasing stamps, each above the previous and the floor. */
export function emitHlcRun(durable: ClientDurableState, wallMs: number, count: number): readonly Hlc[] {
  const out: Hlc[] = [];
  const floor = durable.observedHlcFloor;
  let last = durable.lastEmittedHlc;
  for (let i = 0; i < count; i += 1) {
    const next = above(hlcMaxNullable(floor, last), wallMs, durable.writerId);
    out.push(next);
    last = next;
  }
  return out;
}
