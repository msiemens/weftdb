/**
 * §4.6, §4.16 performance regression. A mutation attempt's cost must scale
 * with the state its own scope holds, independent of the size of any other
 * scope in the same relay process.
 */
import { describe, expect, it } from "vitest";

import { digestCanonicalBytes } from "../../shared/codec/digest.ts";
import { parseRowUid } from "../../shared/codec/row-uid.ts";
import { WEFT_PROTOCOL_VERSION } from "../protocol/index.ts";
import type {
  CreatorRowSeq,
  Epoch,
  FieldName,
  FieldRecord,
  MutationOp,
  RelaySeq,
  RowRecord,
  RowUid,
  SchemaGeneration,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  TableName,
  TombstoneSeq,
  WriterId,
} from "../protocol/index.ts";
import { evalAttempt } from "./attempt.ts";
import { fieldKey, rowKey } from "./keys.ts";
import { DEFAULT_RELAY_LIMITS, type RelayConfig, type RelayState, type ScopeState } from "./types.ts";

const CONFIG: RelayConfig = {
  limits: DEFAULT_RELAY_LIMITS,
  digest: digestCanonicalBytes,
  parseRowUid,
  mintEpoch: () => "epoch:test" as Epoch,
};

const TABLE = "items" as TableName;
const OTHER_SCOPES = 15;
const RECORDS_PER_OTHER_SCOPE = 300;
const OPS_PER_ATTEMPT = 1_500;
const TRIALS = 5;
const COST_MULTIPLE_BOUND = 8;

function emptyScope(scopeId: string): ScopeState {
  return {
    scopeId: scopeId as ScopeId,
    epoch: "epoch:test" as Epoch,
    relaySeq: 1 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    schemaVersion: 0 as SchemaVersion,
    schemaHash: "" as SchemaHash,
    schemaGeneration: 0 as SchemaGeneration,
    schemaRegistry: {},
    schemaPinned: false,
    pinnedVersion: null,
    safeRelayTimeMs: 0,
    gcClockStatus: "ok",
    fields: {},
    rows: {},
  };
}

/** `recordCount` unrelated rows, each with one field, none of them the target row. */
function crowdedScope(scopeId: string, recordCount: number): ScopeState {
  const base = emptyScope(scopeId);
  const rows: Record<string, RowRecord> = {};
  const fields: Record<string, FieldRecord> = {};
  for (let i = 0; i < recordCount; i += 1) {
    const writerId = `w:${scopeId}:${i}` as WriterId;
    const rowUid = `${String(writerId)}#1` as RowUid;
    const row: RowRecord = {
      scopeId: scopeId as ScopeId,
      table: TABLE,
      rowUid,
      liveness: { state: "live", hlc: { wallMs: 1, logicalCounter: 0, writerId } },
      relaySeq: 1 as RelaySeq,
    };
    rows[rowKey(scopeId as ScopeId, row)] = row;
    const field: FieldRecord = {
      scopeId: scopeId as ScopeId,
      table: TABLE,
      rowUid,
      field: "title" as FieldName,
      value: new Uint8Array([1, 2, 3]),
      hlc: { wallMs: 1, logicalCounter: 0, writerId },
      relaySeq: 1 as RelaySeq,
    };
    fields[fieldKey(scopeId as ScopeId, field)] = field;
  }
  return { ...base, rows, fields };
}

const TARGET_SCOPE_ID = "target-scope" as ScopeId;
const TARGET_WRITER = "w:target" as WriterId;
const TARGET_ROW_UID = `${String(TARGET_WRITER)}#1` as RowUid;
const TARGET_FIELD = "body" as FieldName;

function targetScope(): ScopeState {
  const base = emptyScope(TARGET_SCOPE_ID);
  const row: RowRecord = {
    scopeId: TARGET_SCOPE_ID,
    table: TABLE,
    rowUid: TARGET_ROW_UID,
    liveness: { state: "live", hlc: { wallMs: 1, logicalCounter: 0, writerId: TARGET_WRITER } },
    relaySeq: 1 as RelaySeq,
  };
  return { ...base, rows: { [rowKey(TARGET_SCOPE_ID, row)]: row } };
}

/** `count` accepted LWW sets on the same field, each strictly newer than the last (§4.6). */
function setOps(count: number): readonly MutationOp[] {
  const ops: MutationOp[] = [];
  for (let i = 0; i < count; i += 1) {
    ops.push({
      kind: "set",
      mode: "lww",
      table: TABLE,
      rowUid: TARGET_ROW_UID,
      field: TARGET_FIELD,
      value: new Uint8Array([i % 256]),
      hlc: { wallMs: 1_000 + i, logicalCounter: 0, writerId: TARGET_WRITER },
    });
  }
  return ops;
}

function relayStateWithOnly(scope: ScopeState): RelayState {
  return { scopes: { [String(scope.scopeId)]: scope }, writers: {}, receipts: {} };
}

function relayStateCrowded(scope: ScopeState): RelayState {
  const scopes: Record<string, ScopeState> = { [String(scope.scopeId)]: scope };
  for (let i = 0; i < OTHER_SCOPES; i += 1) {
    const other = crowdedScope(`other-scope-${i}`, RECORDS_PER_OTHER_SCOPE);
    scopes[String(other.scopeId)] = other;
  }
  return { scopes, writers: {}, receipts: {} };
}

/** Best-of-`TRIALS` wall time for one `evalAttempt` call against `scope` inside `state`. */
function timeAttempt(state: RelayState, scope: ScopeState, ops: readonly MutationOp[]): number {
  let best = Infinity;
  for (let trial = 0; trial < TRIALS; trial += 1) {
    const start = performance.now();
    const staged = evalAttempt(state, scope, ops, TARGET_WRITER, 0 as CreatorRowSeq, CONFIG, WEFT_PROTOCOL_VERSION);
    const elapsed = performance.now() - start;
    if (staged.failure !== null) throw new Error(`attempt failed unexpectedly: ${JSON.stringify(staged.failure)}`);
    best = Math.min(best, elapsed);
  }
  return best;
}

describe("evalAttempt cost is independent of other scopes' size", () => {
  it("costs no more against a crowded relay than against one holding only the target scope", () => {
    const scope = targetScope();
    const ops = setOps(OPS_PER_ATTEMPT);

    // Warm up the JIT on both shapes before the timed trials.
    timeAttempt(relayStateWithOnly(scope), scope, setOps(50));
    timeAttempt(relayStateCrowded(scope), scope, setOps(50));

    const alone = timeAttempt(relayStateWithOnly(scope), scope, ops);
    const crowded = timeAttempt(relayStateCrowded(scope), scope, ops);

    // §4.6/§4.16: `alone` never actually depends on the presence of other
    // scopes, so a floor keeps this stable when both times round to ~0ms.
    const baseline = Math.max(alone, 1);
    expect(crowded, `alone=${alone}ms crowded=${crowded}ms`).toBeLessThanOrEqual(baseline * COST_MULTIPLE_BOUND);
  });
});
