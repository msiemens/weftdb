/**
 * §5.6. The cycle alternates PUSH and PULL, so a slot that becomes
 * transmittable after this session's last push waits for a pull before it may
 * be sent. §4.9 repair consumes the `retryable` state that clause 1 fires on,
 * so nothing but clause 3's interval is left to issue that pull.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  emptyEphemeralState,
  planNextRequest,
  type ClientState,
  type ClientSyncConfig,
  type EphemeralState,
  type PendingTransaction,
} from "../packages/weftdb/src/core/client/index.ts";

import type {
  AttemptNo,
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  LocalTxnRecordId,
  LogicalIntentId,
  RelaySeq,
  RequestId,
  SemanticAttemptBody,
  SessionId,
  TxnId,
  WriterFence,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  attemptHashOf,
  canonical,
  encodeRowUid,
  genesisDurableState,
  initialDurableState,
  INITIAL_EPOCH,
  LWW_FIELDS,
  SCOPE_ID,
  TABLE,
} from "./world/world.fixtures.ts";

const CLIENT = "c1" as ClientId;
const WRITER = "w-c1" as WriterId;
const NOW_MS = 100_000;
const POLL_MS = 30_000;
const REQUEST = "r-1" as RequestId;

const config: ClientSyncConfig = {
  requestTimeoutMs: 120_000,
  pollIntervalMs: POLL_MS,
  maxClockSkewMs: 60_000,
};

function repairedBody(): SemanticAttemptBody {
  const durable = initialDurableState(CLIENT);
  return {
    protocolVersion: 1,
    writerId: WRITER,
    deviceTxnSeq: 1 as DeviceTxnSeq,
    txnId: "txn:1" as TxnId,
    // §6.4: the repair authored a fresh attempt on the slot the relay evaluated.
    attemptNo: 1 as AttemptNo,
    authoredEpoch: durable.writerEpoch as NonNullable<typeof durable.writerEpoch>,
    authoredSchemaGeneration: durable.schemaGeneration as NonNullable<typeof durable.schemaGeneration>,
    kind: "mutation",
    ops: [
      {
        kind: "set",
        mode: "lww",
        table: TABLE,
        rowUid: encodeRowUid(WRITER, 1 as CreatorRowSeq),
        field: LWW_FIELDS[0],
        value: canonical("v1"),
        hlc: { wallMs: 2_001, logicalCounter: 0, writerId: WRITER },
      },
    ],
  };
}

/** The slot `repairClockSkew` leaves behind, unprocessed again on a new attempt. */
function repairedSlot(): PendingTransaction {
  const body = repairedBody();
  return {
    localTxnRecordId: "L-1" as LocalTxnRecordId,
    logicalIntentId: "G-1" as LogicalIntentId,
    writerId: WRITER,
    deviceTxnSeq: 1 as DeviceTxnSeq,
    txnId: body.txnId,
    attempts: [{ attemptNo: body.attemptNo, semanticBody: body, attemptHash: attemptHashOf(body) }],
    slotState: { kind: "unprocessed", currentAttemptNo: body.attemptNo, latestEvaluatedAttemptNo: 0 as AttemptNo },
    opMetadata: [{ opIndex: 0, baseValue: null, baseSource: { kind: "relay" } }],
    rebaseAttempts: 0,
    skewAttempts: 1,
    recoveryClassification: null,
    explicitlyRecovered: false,
    withdrawnTo: null,
  };
}

/**
 * The state one tick after a `clock_skew` receipt admitted and §4.9 repaired
 * the slot. Level with the head, nothing awaiting a cursor, no slot still
 * `retryable`, and the last request of the session a push.
 */
function afterRepair(overrides: Partial<EphemeralState> = {}): ClientState {
  const durable = {
    ...initialDurableState(CLIENT),
    writerFence: 1 as WriterFence,
    lastRelaySeq: 7 as RelaySeq,
    nextDeviceTxnSeq: 2 as DeviceTxnSeq,
    pendingTransactions: { "L-1": repairedSlot() },
  };
  const ephemeral: EphemeralState = {
    ...emptyEphemeralState(),
    online: true,
    sessionId: "s-1" as SessionId,
    knownRelayHead: 7 as RelaySeq,
    lastPullAtMs: NOW_MS - 1_000,
    lastRequestKind: "push",
    ...overrides,
  };
  return { durable, ephemeral };
}

describe("§5.6 a repaired attempt waiting on the push phase", () => {
  test("plans the closing pull that returns the cycle to the push phase", () => {
    const decision = planNextRequest(afterRepair(), NOW_MS, REQUEST, config);

    assert.strictEqual(decision.kind, "request", "a repaired attempt must not wait out the poll interval");
    assert.strictEqual(decision.kind === "request" ? decision.carrier.kind : null, "pull");
  });

  test("pushes the repaired attempt once that pull has been admitted", () => {
    const decision = planNextRequest(afterRepair({ lastRequestKind: "pull" }), NOW_MS, REQUEST, config);

    assert.strictEqual(decision.kind, "request");
    assert.strictEqual(decision.kind === "request" ? decision.carrier.kind : null, "push");
  });

  test("plans nothing while the push it would unblock is already outstanding", () => {
    const outstanding = afterRepair({
      carriers: {
        push: {
          kind: "push",
          requestId: "r-0" as RequestId,
          openedAtMs: NOW_MS - 1_000,
          writerId: WRITER,
          deviceTxnSeq: 1 as DeviceTxnSeq,
          attemptNo: 1 as AttemptNo,
        },
      },
    });

    const decision = planNextRequest(outstanding, NOW_MS, REQUEST, config);

    assert.strictEqual(decision.kind, "idle", "the outstanding push is what the pull would have been for");
  });

  test("plans nothing with no slot left to transmit", () => {
    const settled = afterRepair();
    const state: ClientState = {
      durable: { ...settled.durable, pendingTransactions: {} },
      ephemeral: settled.ephemeral,
    };

    const decision = planNextRequest(state, NOW_MS, REQUEST, config);

    assert.strictEqual(decision.kind, "idle", "clause 3's interval governs an idle client");
  });
});

/**
 * A client level with the head it last learned, holding nothing pending, that
 * pulled one second ago. Every §5.6 evidence clause is false and the poll
 * clause has 29 seconds to run.
 */
function caughtUp(): ClientState {
  const durable = {
    ...genesisDurableState(CLIENT),
    scopeId: SCOPE_ID,
    shadowEpoch: INITIAL_EPOCH,
    writerEpoch: INITIAL_EPOCH,
    lastRelaySeq: 7 as RelaySeq,
    pendingTransactions: {},
  };
  const ephemeral: EphemeralState = {
    ...emptyEphemeralState(),
    online: true,
    sessionId: "s-1" as SessionId,
    knownRelayHead: 7 as RelaySeq,
    lastPullAtMs: NOW_MS - 1_000,
  };
  return { durable, ephemeral };
}

/**
 * `knownRelayHead` moves on an admitted handshake or pull, and the client does
 * not handshake periodically. On a transport without §5.22 a peer's write is
 * invisible until the poll interval elapses, so an explicit request to sync
 * marks a pull due.
 */
describe("§5.6 an explicit sync request", () => {
  test("plans no pull while the client believes it is level", () => {
    const decision = planNextRequest(caughtUp(), NOW_MS, REQUEST, config);

    assert.strictEqual(decision.kind, "idle", "the gate's evidence clauses are all false and the poll is not due");
  });

  test("plans a pull once a caller has asked to sync now", () => {
    const state = caughtUp();
    const asked: ClientState = {
      ...state,
      ephemeral: { ...state.ephemeral, pullRequested: true },
    };

    const decision = planNextRequest(asked, NOW_MS, REQUEST, config);

    assert.strictEqual(decision.kind, "request", "an explicit request must reach the relay, not wait for the poll");
    assert.strictEqual(decision.kind === "request" ? decision.carrier.kind : null, "pull");
  });

  test("stays idle when the request has been discharged", () => {
    const state = caughtUp();
    const discharged: ClientState = {
      ...state,
      ephemeral: { ...state.ephemeral, pullRequested: false },
    };

    const decision = planNextRequest(discharged, NOW_MS, REQUEST, config);

    assert.strictEqual(decision.kind, "idle", "the flag is one-shot, so a discharged request plans nothing");
  });
});
