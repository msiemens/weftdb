/**
 * §2.8 hybrid logical clock order over `(wall_ms, logical_counter, writer_id)`.
 * §8.9 requires a deterministic strict order between distinct valid candidates.
 * Relay adjudication (§4.6, §4.7, §4.11) and client carrier application (§5.11)
 * must use this same comparison: an `hlc_reuse` rejection and a client-side
 * tie are the two sides of one order.
 */

import type { Hlc } from "./types.ts";

/**
 * §2.8 comparison in (wall_ms, logical_counter, writer_id) order. Writer id
 * is the final tiebreak, so distinct HLCs always have a strict order and
 * `hlcEq` means the same version, never "incomparable".
 */
export function hlcLt(a: Hlc, b: Hlc): boolean {
  if (a.wallMs !== b.wallMs) return a.wallMs < b.wallMs;
  if (a.logicalCounter !== b.logicalCounter) return a.logicalCounter < b.logicalCounter;
  return a.writerId < b.writerId;
}

export const hlcGt = (a: Hlc, b: Hlc): boolean => hlcLt(b, a);

export const hlcEq = (a: Hlc, b: Hlc): boolean =>
  a.wallMs === b.wallMs && a.logicalCounter === b.logicalCounter && a.writerId === b.writerId;

/**
 * Null loses to any real HLC. Shared so emission floor, clock-repair base,
 * and §2.11 `observed_hlc_floor` treat a missing side the same way.
 */
export const hlcMaxNullable = (a: Hlc | null, b: Hlc | null): Hlc | null =>
  a === null ? b : b === null ? a : hlcLt(a, b) ? b : a;
