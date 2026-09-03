import type { SnapshotResponse } from "../protocol/index.ts";

import { entriesInScope } from "./keys.ts";
import type { RelayState, ScopeState } from "./types.ts";

// §5.13 Snapshot carrier.

export function relaySnapshot(state: RelayState, scope: ScopeState): SnapshotResponse {
  return {
    kind: "snapshot",
    epoch: scope.epoch,
    schemaGeneration: scope.schemaGeneration,
    schemaHash: scope.schemaHash,
    throughSeq: scope.relaySeq,
    tombstoneFloorSeq: scope.tombstoneFloorSeq,
    fields: entriesInScope(state.fields, state.fieldsByScope, scope.scopeId).map(([, v]) => v),
    rows: entriesInScope(state.rows, state.rowsByScope, scope.scopeId).map(([, v]) => v),
  };
}
