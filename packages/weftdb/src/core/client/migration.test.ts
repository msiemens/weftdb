/** §2.11 / §6.3 emission-floor regression for §3.16 recovery. */

import { describe, expect, it } from "vitest";

import { attemptHashOf } from "../../shared/codec/attempt-hash.ts";
import { digestCanonicalBytes } from "../../shared/codec/digest.ts";
import { encodeRowUid } from "../../shared/codec/row-uid.ts";
import type {
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  FieldName,
  Hlc,
  LocalTxnRecordId,
  LogicalIntentId,
  RelaySeq,
  RowUid,
  SchemaGeneration,
  TableName,
  TombstoneSeq,
  TxnId,
  WriterId,
} from "../protocol/index.ts";
import { hlcLt } from "../protocol/index.ts";
import { joinKey } from "../shared/index.ts";
import { emissionFloor } from "./hlc.ts";
import { inboxRecoverableSet, recoverAmbiguous } from "./migration.ts";
import type { ClientAuthoringConfig, ClientDurableState, QuarantinedIntent } from "./types.ts";

const WRITER = "w1" as WriterId;
const TABLE = "todos" as TableName;
const ROW = "w1#1" as RowUid;
const FIELD = "title" as FieldName;

function baseDurable(): ClientDurableState {
  return {
    revision: 0 as ClientDurableState["revision"],
    clientId: "c1" as ClientDurableState["clientId"],
    scopeId: "scope1" as ClientDurableState["scopeId"],
    installationId: "inst1" as ClientDurableState["installationId"],
    writerId: WRITER,
    writerEpoch: "e1" as Epoch,
    writerFence: null,
    nextDeviceTxnSeq: 3 as DeviceTxnSeq,
    nextCreatorRowSeq: 2 as CreatorRowSeq,
    receiptAckSeqs: {},
    shadowEpoch: "e1" as Epoch,
    lastRelaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    schemaGeneration: 1 as SchemaGeneration,
    schemaRefusal: null,
    schemaVersion: 1 as ClientDurableState["schemaVersion"],
    schemaHash: "hash1" as ClientDurableState["schemaHash"],
    observedHlcFloor: { wallMs: 100, logicalCounter: 0, writerId: "relay" as WriterId },
    lastEmittedHlc: { wallMs: 500, logicalCounter: 0, writerId: WRITER },
    blockedClock: false,
    shadow: {
      epoch: "e1" as Epoch,
      fields: {},
      rows: {
        [joinKey(TABLE, ROW)]: {
          table: TABLE,
          rowUid: ROW,
          scopeId: "scope1" as ClientDurableState["scopeId"],
          liveness: { state: "live", hlc: { wallMs: 90, logicalCounter: 0, writerId: "relay" as WriterId } },
          relaySeq: 0 as RelaySeq,
        },
      },
    },
    overlay: { fields: {}, rows: {} },
    pendingTransactions: {},
    heldIntents: {},
    quarantine: {
      q1: {
        id: "q1",
        logicalIntentId: "li:old" as LogicalIntentId,
        originalWriterId: "w0" as WriterId,
        originalDeviceTxnSeq: 1 as DeviceTxnSeq,
        txnId: "txn:old" as TxnId,
        reason: "inbox",
        recoveryClassification: null,
        ops: [
          {
            kind: "set",
            mode: "lww",
            table: TABLE,
            rowUid: ROW,
            field: FIELD,
            value: new Uint8Array([1, 2, 3]),
            hlc: { wallMs: 40, logicalCounter: 0, writerId: "w0" as WriterId },
          },
        ],
      } satisfies QuarantinedIntent,
    },
    resyncRequired: false,
  };
}

let mintCounter = 0;
function testConfig(): ClientAuthoringConfig {
  return {
    clientRetryLimit: 5,
    heldIntentLimitBytes: 1_000_000,
    resolveMerge: ({ local }) => local,
    digest: digestCanonicalBytes,
    encodeRowUid,
    mintWriter: () => `w:${String((mintCounter += 1))}` as WriterId,
    attemptHash: attemptHashOf,
    mintIds: (_durable, purpose) => ({
      localTxnRecordId: `ltr:${purpose}` as LocalTxnRecordId,
      logicalIntentId: `li:${purpose}` as LogicalIntentId,
      txnId: `txn:${purpose}` as TxnId,
    }),
  };
}

describe("inboxRecoverableSet emission floor (§2.8, §2.11, §3.17)", () => {
  it("carries lastEmittedHlc across a same-epoch writer retirement", () => {
    const durable = baseDurable();
    const emitted = durable.lastEmittedHlc;
    expect(emitted).not.toBeNull();

    const rotated: ClientDurableState = { ...durable, writerId: "w2" as WriterId };
    const inboxed = inboxRecoverableSet(rotated, WRITER);

    expect(inboxed.lastEmittedHlc).toEqual(emitted);
  });
});

describe("recoverAmbiguous emission floor", () => {
  it("stamps the recovered chain at or above emissionFloor, not observedHlcFloor alone", () => {
    const durable = baseDurable();
    const floor = emissionFloor(durable);
    expect(floor).not.toBeNull();

    const next = recoverAmbiguous(durable, "q1", testConfig(), 150);
    expect(next).not.toBeNull();
    const txn = Object.values(next!.pendingTransactions)[0];
    const body = txn.attempts[0].semanticBody;
    expect(body.kind).toBe("mutation");
    if (body.kind !== "mutation") return;
    for (const op of body.ops) {
      expect(hlcLt(op.hlc, floor as Hlc)).toBe(false);
    }
    expect(hlcLt(next!.lastEmittedHlc as Hlc, floor as Hlc)).toBe(false);
  });
});
