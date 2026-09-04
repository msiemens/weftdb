/** §3.9 / §3.17 step 3: a status-scan receipt for this transaction naming an attempt this copy never prepared. */

import { describe, expect, it } from "vitest";

import { attemptHashOf } from "../../shared/codec/attempt-hash.ts";
import { digestCanonicalBytes } from "../../shared/codec/digest.ts";
import { encodeRowUid } from "../../shared/codec/row-uid.ts";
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
import { emptyEphemeralState, freshAttempts, freshMutationBody } from "./records.ts";
import type {
  ClientAuthoringConfig,
  ClientDurableState,
  ClientState,
  PendingTransaction,
  PersistedAttempt,
} from "./types.ts";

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

function attemptAt(attemptNo: AttemptNo): PersistedAttempt {
  const semanticBody: PersistedAttempt["semanticBody"] = {
    ...freshMutationBody({
      writerId: WRITER,
      deviceTxnSeq: 5 as DeviceTxnSeq,
      txnId: TXN,
      authoredEpoch: EPOCH,
      authoredSchemaGeneration: 1 as SchemaGeneration,
      ops: [],
    }),
    attemptNo,
  };
  return { attemptNo, semanticBody, attemptHash: attemptHashOf(semanticBody) };
}

function unprocessedTxn(attempts: readonly PersistedAttempt[]): PendingTransaction {
  const current = attempts[attempts.length - 1];
  return {
    localTxnRecordId: "t1" as PendingTransaction["localTxnRecordId"],
    logicalIntentId: "li:1" as PendingTransaction["logicalIntentId"],
    writerId: WRITER,
    deviceTxnSeq: 5 as DeviceTxnSeq,
    txnId: TXN,
    attempts,
    slotState: { kind: "unprocessed", currentAttemptNo: current.attemptNo, latestEvaluatedAttemptNo: null },
    opMetadata: [],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: null,
    explicitlyRecovered: false,
    withdrawnTo: null,
  };
}

function stateWithPush(txn: PendingTransaction, attemptNo: AttemptNo): ClientState {
  return {
    durable: baseDurable(txn),
    ephemeral: {
      ...emptyEphemeralState(),
      sessionId: SESSION,
      serverEpoch: EPOCH,
      carriers: {
        push: {
          kind: "push",
          requestId: REQUEST,
          openedAtMs: 0,
          writerId: WRITER,
          deviceTxnSeq: 5 as DeviceTxnSeq,
          attemptNo,
        },
      },
    },
  };
}

function attemptIdentityConflict(attemptNo: AttemptNo): Parameters<typeof receiveEnvelope>[1] {
  return {
    kind: "session_envelope",
    scopeId: "scope1" as ClientState["durable"]["scopeId"],
    sessionId: SESSION,
    requestId: REQUEST,
    body: {
      kind: "attempt_identity_conflict",
      writerId: WRITER,
      deviceTxnSeq: 5 as DeviceTxnSeq,
      attemptNo,
      storedTxnId: "txn:other" as TxnId,
      storedAttemptHash: "stored-hash" as AttemptHash,
    },
  };
}

describe("admitPushResponse: attempt_identity_conflict (§3.8 / §3.9)", () => {
  it("diverges the slot when the conflict names the client's current attempt", () => {
    const txn = unprocessedTxn([attemptAt(0 as AttemptNo)]);
    const state = stateWithPush(txn, 0 as AttemptNo);
    const result = receiveEnvelope(state, attemptIdentityConflict(0 as AttemptNo), { authoring: undefined, nowMs: 0 });

    expect(result.state.durable.pendingTransactions["t1"]?.slotState.kind).toBe("diverged");
  });

  it("leaves the slot untouched when the conflict names an attempt older than the client's current one", () => {
    const txn = unprocessedTxn([attemptAt(0 as AttemptNo), attemptAt(1 as AttemptNo)]);
    const state = stateWithPush(txn, 0 as AttemptNo);
    const result = receiveEnvelope(state, attemptIdentityConflict(0 as AttemptNo), { authoring: undefined, nowMs: 0 });

    expect(result.state.durable.pendingTransactions["t1"]?.slotState).toEqual(txn.slotState);
  });

  it("diverges the slot when the conflict names an attempt above every attempt prepared locally", () => {
    const txn = unprocessedTxn([attemptAt(0 as AttemptNo)]);
    const state = stateWithPush(txn, 0 as AttemptNo);
    const result = receiveEnvelope(state, attemptIdentityConflict(5 as AttemptNo), { authoring: undefined, nowMs: 0 });

    expect(result.state.durable.pendingTransactions["t1"]?.slotState.kind).toBe("diverged");
  });
});

function writerRetired(): Parameters<typeof receiveEnvelope>[1] {
  return {
    kind: "session_envelope",
    scopeId: "scope1" as ClientState["durable"]["scopeId"],
    sessionId: SESSION,
    requestId: REQUEST,
    body: { kind: "push_protocol_error", disposition: "writer_retired", detail: null },
  };
}

describe("admitPushResponse: writer_retired (§3.7 / §3.10)", () => {
  it("diverges the slot regardless of which attempt is outstanding", () => {
    const txn = unprocessedTxn([attemptAt(0 as AttemptNo), attemptAt(1 as AttemptNo)]);
    const state = stateWithPush(txn, 1 as AttemptNo);
    const result = receiveEnvelope(state, writerRetired(), { authoring: undefined, nowMs: 0 });

    expect(result.state.durable.pendingTransactions["t1"]?.slotState.kind).toBe("diverged");
  });

  it("leaves an already-diverged slot untouched", () => {
    const txn = pendingTxn();
    const state = stateWithPush(txn, 0 as AttemptNo);
    const result = receiveEnvelope(state, writerRetired(), { authoring: undefined, nowMs: 0 });

    expect(result.state.durable.pendingTransactions["t1"]?.slotState).toEqual(txn.slotState);
  });

  it("leaves state untouched when the carrier names no pending slot", () => {
    const txn = unprocessedTxn([attemptAt(0 as AttemptNo)]);
    const state = stateWithPush(txn, 0 as AttemptNo);
    const otherWriter: ClientState = {
      durable: state.durable,
      ephemeral: {
        ...state.ephemeral,
        carriers: {
          push: {
            kind: "push",
            requestId: REQUEST,
            openedAtMs: 0,
            writerId: "w2" as WriterId,
            deviceTxnSeq: 5 as DeviceTxnSeq,
            attemptNo: 0 as AttemptNo,
          },
        },
      },
    };
    const result = receiveEnvelope(otherWriter, writerRetired(), { authoring: undefined, nowMs: 0 });

    expect(result.state.durable.pendingTransactions["t1"]?.slotState).toEqual(txn.slotState);
  });
});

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

function stateWithRetireWriter(): ClientState {
  return {
    durable: baseDurable(pendingTxn()),
    ephemeral: {
      ...emptyEphemeralState(),
      sessionId: SESSION,
      serverEpoch: EPOCH,
      carriers: {
        retire_writer: { kind: "retire_writer", requestId: REQUEST, openedAtMs: 0, writerId: WRITER },
      },
    },
  };
}

function retireWriterResponse(
  disposition: "retired" | "already_retired" | "stale_writer_fence",
): Parameters<typeof receiveEnvelope>[1] {
  return {
    kind: "session_envelope",
    scopeId: "scope1" as ClientState["durable"]["scopeId"],
    sessionId: SESSION,
    requestId: REQUEST,
    body: { kind: "retire_writer", disposition, writerId: WRITER },
  };
}

const testAuthoring: ClientAuthoringConfig = {
  clientRetryLimit: 5,
  heldIntentLimitBytes: 1_000_000,
  resolveMerge: ({ local }) => local,
  digest: digestCanonicalBytes,
  encodeRowUid,
  mintWriter: () => "w2" as WriterId,
  attemptHash: attemptHashOf,
  mintIds: (_durable, purpose) => ({
    localTxnRecordId: `ltr:${purpose}` as PendingTransaction["localTxnRecordId"],
    logicalIntentId: `li:${purpose}` as PendingTransaction["logicalIntentId"],
    txnId: `txn:${purpose}` as TxnId,
  }),
};

describe("admitRetireWriter (§3.17 / §5.6)", () => {
  it("restarts the session on stale_writer_fence, so the next handshake re-establishes it", () => {
    const state = stateWithRetireWriter();
    const result = receiveEnvelope(state, retireWriterResponse("stale_writer_fence"), {
      authoring: undefined,
      nowMs: 0,
    });

    expect(result.state.ephemeral.sessionId).toBeNull();
    expect(result.state.durable.writerFence).toBeNull();
  });

  it("restarts the session on retired, so the replacement writer's handshake acquires a fresh fence", () => {
    const state = stateWithRetireWriter();
    const result = receiveEnvelope(state, retireWriterResponse("retired"), { authoring: testAuthoring, nowMs: 0 });

    expect(result.state.ephemeral.sessionId).toBeNull();
    expect(result.state.durable.writerId).toBe("w2");
  });
});
