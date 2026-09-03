import type { PullRefusalCode, PullRequest, PullResponse } from "../protocol/index.ts";

import { entriesInScope } from "./keys.ts";
import type { RelayState, ScopeState } from "./types.ts";

// §5.7 Incremental pull from one relay read snapshot.

export function relayPull(state: RelayState, scope: ScopeState, req: PullRequest): PullResponse {
  // All four values come from the *same* read snapshot (§5.7).
  const throughSeq = scope.relaySeq;
  const tombstoneFloorSeq = scope.tombstoneFloorSeq;

  const refuse = (disposition: PullRefusalCode): PullResponse => ({
    kind: "pull",
    disposition,
    epoch: scope.epoch,
    schemaGeneration: scope.schemaGeneration,
    fromSeq: req.fromSeq,
    throughSeq,
    tombstoneFloorSeq,
    fieldChanges: [],
    rowChanges: [],
  });

  if (req.epoch !== scope.epoch) return refuse("epoch_mismatch");
  if (req.schemaGeneration !== scope.schemaGeneration) {
    return refuse("schema_generation_changed");
  }
  if (req.fromSeq > throughSeq) return refuse("cursor_ahead");
  // §5.7: from_seq >= tombstone_floor_seq, else the client missed a hard
  // purge and must take a snapshot.
  if (req.fromSeq < tombstoneFloorSeq) return refuse("cursor_below_tombstone_floor");

  // §5.4 incremental eligibility: everything the cursor has not seen, and
  // nothing else. A record at or below the cursor is already held by the
  // complete shadow; there is no point read.
  const fieldChanges = entriesInScope(state.fields, state.fieldsByScope, scope.scopeId)
    .map(([, v]) => v)
    .filter((r) => r.relaySeq > req.fromSeq);
  const rowChanges = entriesInScope(state.rows, state.rowsByScope, scope.scopeId)
    .map(([, v]) => v)
    .filter((r) => r.relaySeq > req.fromSeq);

  return {
    kind: "pull",
    disposition: null,
    epoch: scope.epoch,
    schemaGeneration: scope.schemaGeneration,
    fromSeq: req.fromSeq,
    throughSeq,
    tombstoneFloorSeq,
    fieldChanges,
    rowChanges,
  };
}
