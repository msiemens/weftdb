import { describe, expect, it } from "vitest";

import { sameSyncStatus, type SyncStatus } from "./api.ts";

function baseStatus(): SyncStatus {
  return {
    started: true,
    online: true,
    sessionEstablished: false,
    outstandingPhases: ["pull"] as never,
    pendingIntentCount: 0,
    heldIntentCount: 0,
    heldIntentBytes: 0,
    heldIntentLimitBytes: 1_000_000,
    heldIntentAtLimit: false,
    awaitingVisibilityCount: 0,
    resyncRequired: false,
    blockedClock: false,
    writerPaused: false,
    clientTransactionOpen: false,
    writesWaitingOnClientTransaction: false,
    quarantinedCount: 0,
    cursor: 0 as never,
    epoch: "epoch-1" as never,
    schemaGeneration: 0 as never,
    schemaRefusal: null,
    writerId: "writer-1" as never,
  };
}

const fieldOverrides: Record<keyof SyncStatus, Partial<SyncStatus>> = {
  started: { started: false },
  online: { online: false },
  sessionEstablished: { sessionEstablished: true },
  outstandingPhases: { outstandingPhases: ["push"] as never },
  pendingIntentCount: { pendingIntentCount: 1 },
  heldIntentCount: { heldIntentCount: 1 },
  heldIntentBytes: { heldIntentBytes: 1 },
  heldIntentLimitBytes: { heldIntentLimitBytes: 2 },
  heldIntentAtLimit: { heldIntentAtLimit: true },
  awaitingVisibilityCount: { awaitingVisibilityCount: 1 },
  resyncRequired: { resyncRequired: true },
  blockedClock: { blockedClock: true },
  writerPaused: { writerPaused: true },
  clientTransactionOpen: { clientTransactionOpen: true },
  writesWaitingOnClientTransaction: { writesWaitingOnClientTransaction: true },
  quarantinedCount: { quarantinedCount: 1 },
  cursor: { cursor: 1 as never },
  epoch: { epoch: "epoch-2" as never },
  schemaGeneration: { schemaGeneration: 1 as never },
  schemaRefusal: { schemaRefusal: "schema_upgrade_blocked" },
  writerId: { writerId: "writer-2" as never },
};

describe("sameSyncStatus", () => {
  it("reports no change for two equal snapshots", () => {
    expect(sameSyncStatus(baseStatus(), baseStatus())).toBe(true);
  });

  for (const field of Object.keys(fieldOverrides) as (keyof SyncStatus)[]) {
    it(`detects a change to ${field}`, () => {
      const previous = baseStatus();
      const next = { ...baseStatus(), ...fieldOverrides[field] };
      expect(sameSyncStatus(previous, next)).toBe(false);
    });
  }

  it("compares outstandingPhases by content, not identity", () => {
    const previous = { ...baseStatus(), outstandingPhases: ["pull"] as never };
    const next = { ...baseStatus(), outstandingPhases: ["pull"] as never };
    expect(sameSyncStatus(previous, next)).toBe(true);
  });
});
