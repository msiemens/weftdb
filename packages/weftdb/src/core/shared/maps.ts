/**
 * Immutable helpers over the `StringKeyed` maps that stand in for stored
 * tables.
 */

import type { StringKeyed } from "../protocol/index.ts";

/**
 * Returns `map` unchanged when `drop` hits nothing, so callers can detect
 * a no-op by reference identity.
 */
export function without<T>(map: StringKeyed<T>, drop: ReadonlySet<string>): StringKeyed<T> {
  if (drop.size === 0) return map;
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(map)) if (!drop.has(k)) next[k] = v;
  return next;
}
