/**
 * `evalAttempt` against a structurally invalid op: §3.21 requires the relay
 * to reject with `malformed_op` at the first invalid op, never to throw.
 */
import { describe, expect, it } from "vitest";
import { digestCanonicalBytes } from "../../shared/codec/digest.ts";
import { parseRowUid } from "../../shared/codec/row-uid.ts";
import type {
  CreatorRowSeq,
  Epoch,
  Hlc,
  MutationOp,
  RelaySeq,
  RowUid,
  SchemaGeneration,
  SchemaHash,
  SchemaVersion,
  TableName,
  TombstoneSeq,
  WriterId,
} from "../protocol/index.ts";
import { evalAttempt } from "./attempt.ts";
import { DEFAULT_RELAY_LIMITS, type RelayConfig, type RelayState, type ScopeState } from "./types.ts";

const SCOPE = "scope-a" as import("../protocol/index.ts").ScopeId;
const WRITER = "w:writer-1" as WriterId;
const TABLE = "items" as TableName;
const ROW_UID = "w:writer-1#1" as RowUid;

const CONFIG: RelayConfig = {
  limits: DEFAULT_RELAY_LIMITS,
  digest: digestCanonicalBytes,
  parseRowUid,
  mintEpoch: () => "epoch:test" as Epoch,
};

function scopeState(): ScopeState {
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
    safeRelayTimeMs: 0,
    gcClockStatus: "ok",
  };
}

function emptyState(): RelayState {
  return { scopes: {}, writers: {}, receipts: {}, fields: {}, rows: {} };
}

const hlc: Hlc = { wallMs: 0, logicalCounter: 0, writerId: WRITER };

function validCreateOp(): MutationOp {
  return { kind: "create", table: TABLE, rowUid: ROW_UID, creatorRowSeq: 1 as CreatorRowSeq, hlc };
}

describe("evalAttempt against a structurally invalid op", () => {
  it("rejects with malformed_op instead of throwing when a required field has the wrong type", () => {
    const badOp = { kind: "set", table: 123, rowUid: null } as unknown as MutationOp;
    const staged = evalAttempt(emptyState(), scopeState(), [badOp], WRITER, 0 as CreatorRowSeq, CONFIG);
    expect(staged.failure).toEqual({
      kind: "rejected",
      disposition: "malformed_op",
      failedOpIndex: 0,
      detail: "invalid_op_shape",
    });
  });

  it("identifies the first invalid op by index when earlier ops are well-formed", () => {
    const badOp = { kind: "set", table: TABLE, rowUid: ROW_UID, field: "x", mode: "lww" } as unknown as MutationOp;
    const staged = evalAttempt(
      emptyState(),
      scopeState(),
      [validCreateOp(), badOp],
      WRITER,
      0 as CreatorRowSeq,
      CONFIG,
    );
    expect(staged.failure).toMatchObject({ kind: "rejected", disposition: "malformed_op", failedOpIndex: 1 });
  });

  it("rejects an unrecognized op kind the same way", () => {
    const badOp = { kind: "wipe", table: TABLE, rowUid: ROW_UID } as unknown as MutationOp;
    const staged = evalAttempt(emptyState(), scopeState(), [badOp], WRITER, 0 as CreatorRowSeq, CONFIG);
    expect(staged.failure).toMatchObject({ kind: "rejected", disposition: "malformed_op", failedOpIndex: 0 });
  });

  it("still applies a well-formed attempt normally", () => {
    const staged = evalAttempt(emptyState(), scopeState(), [validCreateOp()], WRITER, 0 as CreatorRowSeq, CONFIG);
    expect(staged.failure).toBeNull();
    expect(staged.dispositions).toEqual([{ kind: "applied", opIndex: 0 }]);
  });
});
