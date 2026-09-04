/** §6.6 `gcClockStatus`: an implausible forward clock discontinuity pauses hard deletion. */
import { describe, expect, it } from "vitest";
import { digestCanonicalBytes } from "../../shared/codec/digest.ts";
import { parseRowUid } from "../../shared/codec/row-uid.ts";
import type {
  Epoch,
  RelaySeq,
  RowUid,
  SchemaGeneration,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  TableName,
  TombstoneSeq,
  WriterId,
} from "../protocol/index.ts";
import type { RowRecord } from "../protocol/index.ts";
import { createRelayProtocol } from "./driver.ts";
import { deriveScopeIndex, rowKey } from "./keys.ts";
import { DEFAULT_RELAY_LIMITS, type RelayConfig, type RelayLimits, type RelayState, type ScopeState } from "./types.ts";

const SCOPE = "scope-a" as ScopeId;
const TABLE = "items" as TableName;
const ROW_UID = "w:writer-1#1" as RowUid;
const WRITER = "w:writer-1" as WriterId;

function config(overrides: Partial<RelayLimits>): RelayConfig {
  return {
    limits: { ...DEFAULT_RELAY_LIMITS, ...overrides },
    digest: digestCanonicalBytes,
    parseRowUid,
    mintEpoch: () => "epoch:test" as Epoch,
  };
}

function scopeAt(safeRelayTimeMs: number): ScopeState {
  return {
    scopeId: SCOPE,
    epoch: "epoch:test" as Epoch,
    relaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    schemaVersion: 0 as SchemaVersion,
    schemaHash: "" as SchemaHash,
    schemaGeneration: 0 as SchemaGeneration,
    schemaRegistry: {},
    schemaPinned: false,
    pinnedVersion: null,
    safeRelayTimeMs,
    gcClockStatus: "ok",
  };
}

function stateWithTombstone(scope: ScopeState, tombstonedAtRelayMs: number): RelayState {
  const row: RowRecord = {
    scopeId: SCOPE,
    table: TABLE,
    rowUid: ROW_UID,
    relaySeq: 1 as RelaySeq,
    liveness: {
      state: "deleted",
      hlc: { wallMs: 0, logicalCounter: 0, writerId: WRITER },
      tombstoneSeq: 1 as TombstoneSeq,
      tombstonedAtRelayMs,
    },
  };
  const rows = { [rowKey(SCOPE, row)]: row };
  return {
    scopes: { [scope.scopeId]: scope },
    writers: {},
    receipts: {},
    fields: {},
    rows,
    fieldsByScope: {},
    rowsByScope: deriveScopeIndex(rows),
  };
}

describe("gcClockStatus", () => {
  it("pauses GC on an implausible forward jump and resumes once the clock looks sane again", () => {
    const protocol = createRelayProtocol(config({ tombstoneTtlMs: 1_000, maxRelayClockJumpMs: 10_000 }));
    const state = stateWithTombstone(scopeAt(0), 0);

    // Far beyond maxRelayClockJumpMs, and far past the tombstone's TTL, so an
    // un-gated GC would purge it.
    const jumped = protocol.step(state, { kind: "gc", scopeId: SCOPE, nowMs: 1_000_000 });
    expect(jumped.state.scopes[SCOPE]?.gcClockStatus).toBe("paused_clock_anomaly");
    expect(jumped.state.scopes[SCOPE]?.safeRelayTimeMs).toBe(0);
    expect(Object.keys(jumped.state.rows)).toHaveLength(1);

    // A plausible increment from the frozen safe time clears the anomaly.
    const recovered = protocol.step(jumped.state, { kind: "gc", scopeId: SCOPE, nowMs: 2_000 });
    expect(recovered.state.scopes[SCOPE]?.gcClockStatus).toBe("ok");
    expect(Object.keys(recovered.state.rows)).toHaveLength(0);
  });

  it("does not pause GC for a plausible gap, which purges the tombstone normally", () => {
    const protocol = createRelayProtocol(config({ tombstoneTtlMs: 1_000, maxRelayClockJumpMs: 10_000 }));
    const state = stateWithTombstone(scopeAt(0), 0);

    const next = protocol.step(state, { kind: "gc", scopeId: SCOPE, nowMs: 2_000 });
    expect(next.state.scopes[SCOPE]?.gcClockStatus).toBe("ok");
    expect(Object.keys(next.state.rows)).toHaveLength(0);
  });
});
