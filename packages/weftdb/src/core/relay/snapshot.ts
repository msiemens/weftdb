import type { SnapshotResponse } from "../protocol/index.ts";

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
    fields: Object.values(scope.fields),
    rows: Object.values(scope.rows),
  };
}
