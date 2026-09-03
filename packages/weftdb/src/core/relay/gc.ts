import type { TombstoneSeq } from "../protocol/index.ts";
import { without } from "../shared/index.ts";

import { entriesInScope, indexRemove, rowKey, scopeKey } from "./keys.ts";
import { asRelaySeq, asTombstoneSeq } from "./sequences.ts";
import type { RelayState, ScopeState } from "./types.ts";

// §6.8 Tombstone GC is a prefix sweep.

/** Greatest eligible current tombstone generation, or null if none. */
export function gcCutoff(state: RelayState, scope: ScopeState, ttlMs: number): TombstoneSeq | null {
  let cutoff: number | null = null;
  for (const [, row] of entriesInScope(state.rows, state.rowsByScope, scope.scopeId)) {
    if (row.liveness.state !== "deleted") continue;
    if (row.liveness.tombstonedAtRelayMs + ttlMs > scope.safeRelayTimeMs) continue;
    if (cutoff === null || row.liveness.tombstoneSeq > cutoff) cutoff = row.liveness.tombstoneSeq;
  }
  return cutoff === null ? null : asTombstoneSeq(cutoff);
}

export function gcDoomed(state: RelayState, scope: ScopeState, ttlMs: number): ReadonlySet<string> {
  const cutoff = gcCutoff(state, scope, ttlMs);
  // §6.6 an implausible forward clock discontinuity pauses hard deletion
  // rather than making tombstones prematurely eligible.
  if (scope.gcClockStatus !== "ok" || cutoff === null) return new Set();
  return new Set(
    entriesInScope(state.rows, state.rowsByScope, scope.scopeId)
      .filter(([, r]) => r.liveness.state === "deleted" && r.liveness.tombstoneSeq <= cutoff)
      .map(([k]) => k),
  );
}

export function relayGc(state: RelayState, scope: ScopeState, ttlMs: number): RelayState {
  const cutoff = gcCutoff(state, scope, ttlMs);
  if (scope.gcClockStatus !== "ok" || cutoff === null) return state;

  const doomedRows = gcDoomed(state, scope, ttlMs);
  const sk = scopeKey(scope.scopeId);
  if (doomedRows.size === 0) {
    // The floor still advances: the generation is eligible and nothing is
    // left to purge, so a cursor at or above it is still correct. Identity
    // is preserved once it has caught up, so a repeat tick reports no change.
    if (scope.tombstoneFloorSeq === cutoff) return state;
    return {
      ...state,
      scopes: { ...state.scopes, [sk]: { ...scope, tombstoneFloorSeq: cutoff } },
    };
  }

  // Purge current tombstones with tombstone_seq <= cutoff, and their fields.
  const doomedFields = new Set(
    entriesInScope(state.fields, state.fieldsByScope, scope.scopeId)
      .filter(([, f]) => doomedRows.has(rowKey(scope.scopeId, f)))
      .map(([k]) => k),
  );
  return {
    ...state,
    // §4.2 a GC transaction that purges advances the relay sequence once,
    // like any other step that changes the authoritative set.
    scopes: {
      ...state.scopes,
      [sk]: {
        ...scope,
        relaySeq: asRelaySeq(scope.relaySeq + 1),
        tombstoneFloorSeq: cutoff,
      },
    },
    rows: without(state.rows, doomedRows),
    fields: without(state.fields, doomedFields),
    rowsByScope: indexRemove(state.rowsByScope, scope.scopeId, doomedRows),
    fieldsByScope: indexRemove(state.fieldsByScope, scope.scopeId, doomedFields),
  };
}
