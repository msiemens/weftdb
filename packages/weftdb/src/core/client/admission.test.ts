/** §3.9 / §3.17 step 3: a status-scan receipt for this transaction naming an attempt this copy never prepared. */

import { describe, expect, it } from "vitest";

import { attemptHashOf } from "../../shared/codec/attempt-hash.ts";
import type {
  AttemptHash,
  AttemptNo,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  RelaySeq,
  RequestId,
  SchemaGeneration,
  SessionId,
  TombstoneSeq,
  TxnId,
  WriterFence,
  WriterId,
} from "../protocol/index.ts";
import { receiveEnvelope } from "./admission.ts";
import { freshAttempts, freshMutationBody } from "./records.ts";
import type { ClientDurableState, ClientState, PendingTransaction } from "./types.ts";
import { emptyEphemeralState } from "./types.ts";

const WRITER = "w1" as WriterId;
const TXN = "txn:1" as TxnId;
const REQUEST = "req1" as RequestId;
const SESSION = "session1" as SessionId;
const EPOCH = "e1" as Epoch;

function baseDurable(txn: PendingTransaction): ClientDurableState {
  return {
    revision: 0 as ClientDurableState["revision"],
    clientId: "c1" as ClientDurableState["clientId"],
    scopeId: "scope1" as ClientDurableState["scopeId"],
    installationId: "inst1" as ClientDurableState["installationId"],
    writerId: WRITER,
    writerEpoch: EPOCH,
    writerFence: 3 as ClientDurableState["writerFence"],
    nextDeviceTxnSeq: 6 as DeviceTxnSeq,
    nextCreatorRowSeq: 1 as CreatorRowSeq,
    receiptAckSeqs: {},
    shadowEpoch: EPOCH,
    lastRelaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    schemaGeneration: 1 as SchemaGeneration,
    schemaRefusal: null,
    schemaVersion: 1 as ClientDurableState["schemaVersion"],
    schemaHash: "hash1" as ClientDurableState["schemaHash"],
    observedHlcFloor: { wallMs: 100, logicalCounter: 0, writerId: "relay" as WriterId },
    lastEmittedHlc: { wallMs: 500, logicalCounter: 0, writerId: WRITER },
    blockedClock: false,
    shadow: { epoch: EPOCH, fields: {}, rows: {} },
    overlay: { fields: {}, rows: {} },
    pendingTransactions: { t1: txn },
    heldIntents: {},
    quarantine: {},
    resyncRequired: false,
  };
}

function pendingTxn(): PendingTransaction {
  const body = freshMutationBody({
    writerId: WRITER,
    deviceTxnSeq: 5 as DeviceTxnSeq,
    txnId: TXN,
    authoredEpoch: EPOCH,
    authoredSchemaGeneration: 1 as SchemaGeneration,
    ops: [],
  });
  return {
    localTxnRecordId: "t1" as PendingTransaction["localTxnRecordId"],
    logicalIntentId: "li:1" as PendingTransaction["logicalIntentId"],
    writerId: WRITER,
    deviceTxnSeq: 5 as DeviceTxnSeq,
    txnId: TXN,
    attempts: freshAttempts(body, { attemptHash: attemptHashOf }),
    slotState: { kind: "diverged", reason: "test" },
    opMetadata: [],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: null,
    explicitlyRecovered: false,
    withdrawnTo: null,
  };
}

function stateWithScan(txn: PendingTransaction): ClientState {
  return {
    durable: baseDurable(txn),
    ephemeral: {
      ...emptyEphemeralState(),
      sessionId: SESSION,
      serverEpoch: EPOCH,
      statusScan: { pending: ["t1"], fence: 3 as WriterFence },
      carriers: {
        txn_status: {
          kind: "txn_status",
          requestId: REQUEST,
          openedAtMs: 0,
          writerId: WRITER,
          deviceTxnSeq: 5 as DeviceTxnSeq,
        },
      },
    },
  };
}

describe("admitTxnStatus: receipt for an attempt this copy never prepared", () => {
  it("quarantines a retryable receipt for its own txnId as writer_diverged, rather than leaving the slot diverged forever", () => {
    const state = stateWithScan(pendingTxn());
    const result = receiveEnvelope(
      state,
      {
        kind: "session_envelope",
        scopeId: "scope1" as ClientState["durable"]["scopeId"],
        sessionId: SESSION,
        requestId: REQUEST,
        body: {
          kind: "txn_status",
          disposition: "retryable_receipt",
          receipt: {
            scopeId: "scope1" as ClientState["durable"]["scopeId"],
            writerId: WRITER,
            deviceTxnSeq: 5 as DeviceTxnSeq,
            txnId: TXN,
            attemptNo: 7 as AttemptNo,
            attemptHash: "unknown-hash" as AttemptHash,
            outcomeEpoch: EPOCH,
            terminal: false,
            outcome: { kind: "merge_required", conflicts: [] },
            outcomeRelaySeq: 0 as RelaySeq,
          },
        },
      },
      { authoring: undefined, nowMs: 0 },
    );

    expect(result.state.durable.pendingTransactions["t1"]).toBeUndefined();
    expect(result.state.durable.quarantine["t1"]?.reason).toBe("writer_diverged");
  });

  it("reconciles a terminal receipt for its own txnId directly, rather than leaving the slot diverged forever", () => {
    const state = stateWithScan(pendingTxn());
    const result = receiveEnvelope(
      state,
      {
        kind: "session_envelope",
        scopeId: "scope1" as ClientState["durable"]["scopeId"],
        sessionId: SESSION,
        requestId: REQUEST,
        body: {
          kind: "txn_status",
          disposition: "terminal_receipt",
          receipt: {
            scopeId: "scope1" as ClientState["durable"]["scopeId"],
            writerId: WRITER,
            deviceTxnSeq: 5 as DeviceTxnSeq,
            txnId: TXN,
            attemptNo: 7 as AttemptNo,
            attemptHash: "unknown-hash" as AttemptHash,
            outcomeEpoch: EPOCH,
            terminal: true,
            outcome: { kind: "committed", changedCurrentState: true, opDispositions: [] },
            outcomeRelaySeq: 0 as RelaySeq,
          },
        },
      },
      { authoring: undefined, nowMs: 0 },
    );

    const settled = result.state.durable.pendingTransactions["t1"];
    expect(settled?.slotState.kind).toBe("terminal_finalized");
    expect(result.state.durable.quarantine["t1"]).toBeUndefined();
  });
});
