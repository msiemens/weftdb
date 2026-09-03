/** §2.8 / §2.11 / §6.4 regression: retryable repairs must cascade. */

import { describe, expect, it } from "vitest";

import { attemptHashOf } from "../../shared/codec/attempt-hash.ts";
import { digestCanonicalBytes } from "../../shared/codec/digest.ts";
import { encodeRowUid } from "../../shared/codec/row-uid.ts";
import type {
  AttemptReceipt,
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
import { hlcEq, hlcLt, WEFT_PROTOCOL_VERSION } from "../protocol/index.ts";
import { repairClockSkew, retryRestamp } from "./retry.ts";
import type { ClientAuthoringConfig, ClientDurableState, PendingTransaction } from "./types.ts";

const WRITER = "w1" as WriterId;
const TABLE = "todos" as TableName;
const ROW = "w1#1" as RowUid;

function baseDurable(): ClientDurableState {
  return {
    revision: 0 as ClientDurableState["revision"],
    clientId: "c1" as ClientDurableState["clientId"],
    scopeId: "scope1" as ClientDurableState["scopeId"],
    installationId: "inst1" as ClientDurableState["installationId"],
    writerId: WRITER,
    writerEpoch: "e1" as Epoch,
    writerFence: null,
    nextDeviceTxnSeq: 6 as DeviceTxnSeq,
    nextCreatorRowSeq: 2 as ClientDurableState["nextCreatorRowSeq"],
    receiptAckSeqs: {},
    shadowEpoch: "e1" as Epoch,
    lastRelaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    schemaGeneration: 1 as SchemaGeneration,
    schemaRefusal: null,
    schemaVersion: 1 as ClientDurableState["schemaVersion"],
    schemaHash: "hash1" as ClientDurableState["schemaHash"],
    observedHlcFloor: null,
    lastEmittedHlc: null,
    blockedClock: false,
    shadow: { epoch: "e1" as Epoch, fields: {}, rows: {} },
    overlay: { fields: {}, rows: {} },
    pendingTransactions: {},
    heldIntents: {},
    quarantine: {},
    resyncRequired: false,
  };
}

function testConfig(): ClientAuthoringConfig {
  let counter = 0;
  return {
    clientRetryLimit: 5,
    heldIntentLimitBytes: 1_000_000,
    resolveMerge: ({ local }) => local,
    digest: digestCanonicalBytes,
    encodeRowUid,
    mintWriter: () => `w:${String((counter += 1))}` as WriterId,
    attemptHash: attemptHashOf,
    mintIds: (_durable, purpose) => ({
      localTxnRecordId: `ltr:${purpose}` as LocalTxnRecordId,
      logicalIntentId: `li:${purpose}` as LogicalIntentId,
      txnId: `txn:${purpose}` as TxnId,
    }),
  };
}

describe("repairClockSkew corrected base", () => {
  it("rises above observedHlcFloor without rising above the rejected provisional future", () => {
    const durable: ClientDurableState = {
      ...baseDurable(),
      observedHlcFloor: { wallMs: 100, logicalCounter: 0, writerId: "relay" as WriterId },
      // §6.3. The provisional future the relay refused for being too far ahead.
      lastEmittedHlc: { wallMs: 500, logicalCounter: 0, writerId: WRITER },
    };
    const observed = durable.observedHlcFloor as Hlc;
    const rejected = durable.lastEmittedHlc as Hlc;

    const receipt: AttemptReceipt = {
      scopeId: durable.scopeId,
      writerId: WRITER,
      deviceTxnSeq: 5 as DeviceTxnSeq,
      txnId: "txn:skewed" as TxnId,
      attemptNo: 1 as AttemptReceipt["attemptNo"],
      attemptHash: "hash:skewed" as AttemptReceipt["attemptHash"],
      outcomeEpoch: "e1" as Epoch,
      terminal: false,
      outcome: {
        kind: "clock_skew",
        relayNowMs: 150,
        maximumAcceptedWallMs: 150,
        offendingOpIndexes: [0],
      },
      outcomeRelaySeq: 1 as RelaySeq,
    };
    const txn: PendingTransaction = {
      localTxnRecordId: "ltr:skewed" as LocalTxnRecordId,
      logicalIntentId: "li:skewed" as LogicalIntentId,
      writerId: WRITER,
      deviceTxnSeq: 5 as DeviceTxnSeq,
      txnId: "txn:skewed" as TxnId,
      attempts: [
        {
          attemptNo: 1 as AttemptReceipt["attemptNo"],
          attemptHash: "hash:skewed" as AttemptReceipt["attemptHash"],
          semanticBody: {
            protocolVersion: WEFT_PROTOCOL_VERSION,
            writerId: WRITER,
            deviceTxnSeq: 5 as DeviceTxnSeq,
            txnId: "txn:skewed" as TxnId,
            attemptNo: 1 as AttemptReceipt["attemptNo"],
            authoredEpoch: "e1" as Epoch,
            authoredSchemaGeneration: 1 as SchemaGeneration,
            kind: "mutation",
            ops: [
              {
                kind: "set",
                mode: "lww",
                table: TABLE,
                rowUid: ROW,
                field: "title" as FieldName,
                value: new Uint8Array([1]),
                hlc: { wallMs: 40, logicalCounter: 0, writerId: WRITER },
              },
            ],
          },
        },
      ],
      slotState: {
        kind: "retryable",
        currentAttemptNo: 1 as AttemptReceipt["attemptNo"],
        latestEvaluatedAttemptNo: 1 as AttemptReceipt["attemptNo"],
        receipt,
      },
      opMetadata: [{ opIndex: 0, baseValue: null, baseSource: null }],
      rebaseAttempts: 0,
      skewAttempts: 0,
      recoveryClassification: null,
      explicitlyRecovered: false,
      withdrawnTo: null,
    };
    const withTxn: ClientDurableState = {
      ...durable,
      pendingTransactions: { [String(txn.localTxnRecordId)]: txn },
    };

    const result = repairClockSkew(withTxn, String(txn.localTxnRecordId), testConfig(), 10_000);
    expect(result).not.toBeNull();
    expect(result).not.toBe("blocked");
    if (result === null || result === "blocked") return;

    const repairedTxn = result.durable.pendingTransactions[String(txn.localTxnRecordId)];
    const body = repairedTxn.attempts[repairedTxn.attempts.length - 1].semanticBody;
    expect(body.kind).toBe("mutation");
    if (body.kind !== "mutation") return;
    for (const op of body.ops) {
      expect(hlcLt(op.hlc, observed)).toBe(false);
      expect(hlcLt(op.hlc, rejected)).toBe(true);
    }
    expect(hlcLt(result.durable.lastEmittedHlc as Hlc, observed)).toBe(false);
  });
});

describe("retryRestamp cascade", () => {
  it("re-emits a later same-record op's HLC when the restamp sorts at or above it", () => {
    const durable: ClientDurableState = {
      ...baseDurable(),
      lastEmittedHlc: { wallMs: 5, logicalCounter: 0, writerId: WRITER },
    };
    const digest = digestCanonicalBytes;
    const op0Value = new Uint8Array([9, 9]);

    const receipt: AttemptReceipt = {
      scopeId: durable.scopeId,
      writerId: WRITER,
      deviceTxnSeq: 5 as DeviceTxnSeq,
      txnId: "txn:low" as TxnId,
      attemptNo: 1 as AttemptReceipt["attemptNo"],
      attemptHash: "hash:low" as AttemptReceipt["attemptHash"],
      outcomeEpoch: "e1" as Epoch,
      terminal: false,
      outcome: {
        kind: "stamp_too_low",
        opIndex: 0,
        minimumExclusiveHlc: { wallMs: 25, logicalCounter: 0, writerId: "relay" as WriterId },
      },
      outcomeRelaySeq: 1 as RelaySeq,
    };
    const id = "ltr:low";
    const txn: PendingTransaction = {
      localTxnRecordId: id as LocalTxnRecordId,
      logicalIntentId: "li:low" as LogicalIntentId,
      writerId: WRITER,
      deviceTxnSeq: 5 as DeviceTxnSeq,
      txnId: "txn:low" as TxnId,
      attempts: [
        {
          attemptNo: 1 as AttemptReceipt["attemptNo"],
          attemptHash: "hash:low" as AttemptReceipt["attemptHash"],
          semanticBody: {
            protocolVersion: WEFT_PROTOCOL_VERSION,
            writerId: WRITER,
            deviceTxnSeq: 5 as DeviceTxnSeq,
            txnId: "txn:low" as TxnId,
            attemptNo: 1 as AttemptReceipt["attemptNo"],
            authoredEpoch: "e1" as Epoch,
            authoredSchemaGeneration: 1 as SchemaGeneration,
            kind: "mutation",
            ops: [
              {
                kind: "set",
                mode: "lww",
                table: TABLE,
                rowUid: ROW,
                field: "a" as FieldName,
                value: op0Value,
                hlc: { wallMs: 10, logicalCounter: 0, writerId: WRITER },
              },
              {
                kind: "set",
                mode: "exact_base",
                table: TABLE,
                rowUid: ROW,
                field: "b" as FieldName,
                value: new Uint8Array([1]),
                hlc: { wallMs: 20, logicalCounter: 0, writerId: WRITER },
                base: {
                  kind: "present",
                  hlc: { wallMs: 10, logicalCounter: 0, writerId: WRITER },
                  hash: digest(op0Value),
                },
              },
            ],
          },
        },
      ],
      slotState: {
        kind: "retryable",
        currentAttemptNo: 1 as AttemptReceipt["attemptNo"],
        latestEvaluatedAttemptNo: 1 as AttemptReceipt["attemptNo"],
        receipt,
      },
      opMetadata: [
        { opIndex: 0, baseValue: null, baseSource: { kind: "relay" } },
        {
          opIndex: 1,
          baseValue: op0Value,
          baseSource: { kind: "pending", localTxnRecordId: id as LocalTxnRecordId, opIndex: 0 },
        },
      ],
      rebaseAttempts: 0,
      skewAttempts: 0,
      recoveryClassification: null,
      explicitlyRecovered: false,
      withdrawnTo: null,
    };
    const withTxn: ClientDurableState = { ...durable, pendingTransactions: { [id]: txn } };

    const result = retryRestamp(withTxn, id, txn, testConfig());
    expect(result).not.toBeNull();
    if (result === null) return;

    const repaired = result.pendingTransactions[id];
    const body = repaired.attempts[repaired.attempts.length - 1].semanticBody;
    expect(body.kind).toBe("mutation");
    if (body.kind !== "mutation") return;

    for (let i = 1; i < body.ops.length; i += 1) {
      expect(hlcLt(body.ops[i].hlc, body.ops[i - 1].hlc)).toBe(false);
      expect(hlcEq(body.ops[i].hlc, body.ops[i - 1].hlc)).toBe(false);
    }

    const op1 = body.ops[1];
    expect(op1.kind).toBe("set");
    if (op1.kind !== "set" || op1.mode !== "exact_base") return;
    expect(hlcEq(op1.base.kind === "present" ? op1.base.hlc : op1.hlc, body.ops[0].hlc)).toBe(true);
    // §4.10: bytes did not move, so the rebuilt hash is unchanged.
    if (op1.base.kind === "present") {
      expect(String(op1.base.hash)).toBe(String(digest(op0Value)));
    }
  });
});
