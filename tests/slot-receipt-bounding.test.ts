/**
 * §3.11's acknowledgement watermark and the local record GC §2.13 bounds.
 *
 * The world model runs traces far shorter than `RETAINED_FINALIZED_SLOTS`, so
 * no trace reaches the drop. These build the states that do.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  ackCandidateFor,
  ackSeqOf,
  retiredWriterAck,
  boundFinalizedRecords,
  finalizeTerminals,
  RETAINED_FINALIZED_SLOTS,
  type ClientDurableState,
  type PendingTransaction,
} from "../packages/weftdb/src/core/client/index.ts";
import { discardQuarantined, inboxRecoverableSet } from "../packages/weftdb/src/core/client/migration.ts";

import type {
  AttemptNo,
  AttemptReceipt,
  CreatorRowSeq,
  DeviceTxnSeq,
  LocalTxnRecordId,
  LogicalIntentId,
  RelaySeq,
  RowUid,
  SemanticAttemptBody,
  TxnId,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  attemptHashOf,
  canonical,
  initialDurableState,
  INITIAL_EPOCH,
  INITIAL_SCHEMA_GENERATION,
  LWW_FIELDS,
  encodeRowUid,
  SCOPE_ID,
  TABLE,
} from "./world/world.fixtures.ts";

import type { ClientId } from "../packages/weftdb/src/core/protocol/index.ts";

const CLIENT = "c1" as ClientId;
const WRITER = "w-c1" as WriterId;

function recordId(seq: number): string {
  return `L-${seq}`;
}

function bodyFor(writerId: WriterId, seq: number): SemanticAttemptBody {
  const rowUid: RowUid = encodeRowUid(writerId, seq as CreatorRowSeq);
  return {
    protocolVersion: 1,
    writerId,
    deviceTxnSeq: seq as DeviceTxnSeq,
    txnId: `txn:${String(writerId)}:${seq}` as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: INITIAL_EPOCH,
    authoredSchemaGeneration: INITIAL_SCHEMA_GENERATION,
    kind: "mutation",
    ops: [
      {
        kind: "create",
        table: TABLE,
        rowUid,
        creatorRowSeq: seq as CreatorRowSeq,
        hlc: { wallMs: 1_000 + seq, logicalCounter: 0, writerId },
      },
      {
        kind: "set",
        mode: "lww",
        table: TABLE,
        rowUid,
        field: LWW_FIELDS[0],
        value: canonical(`v${seq}`),
        hlc: { wallMs: 1_000 + seq, logicalCounter: 1, writerId },
      },
    ],
  };
}

function committedReceipt(writerId: WriterId, seq: number, body: SemanticAttemptBody): AttemptReceipt {
  return {
    scopeId: SCOPE_ID,
    writerId,
    deviceTxnSeq: seq as DeviceTxnSeq,
    txnId: body.txnId,
    attemptNo: 0 as AttemptNo,
    attemptHash: attemptHashOf(body),
    outcomeEpoch: INITIAL_EPOCH,
    terminal: true,
    outcome: { kind: "committed", changedCurrentState: true, opDispositions: [] },
    outcomeRelaySeq: seq as RelaySeq,
  };
}

function txnAt(
  seq: number,
  slot: "terminal_finalized" | "terminal_awaiting_cursor" | "unprocessed",
  writerId: WriterId = WRITER,
): PendingTransaction {
  const body = bodyFor(writerId, seq);
  const receipt = committedReceipt(writerId, seq, body);
  return {
    localTxnRecordId: recordId(seq) as LocalTxnRecordId,
    logicalIntentId: `G-${seq}` as LogicalIntentId,
    writerId,
    deviceTxnSeq: seq as DeviceTxnSeq,
    txnId: body.txnId,
    attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: body, attemptHash: attemptHashOf(body) }],
    slotState:
      slot === "unprocessed"
        ? { kind: "unprocessed", currentAttemptNo: 0 as AttemptNo, latestEvaluatedAttemptNo: null }
        : { kind: slot, terminalAttemptNo: 0 as AttemptNo, receipt },
    opMetadata: [
      { opIndex: 0, baseValue: null, baseSource: { kind: "relay" } },
      { opIndex: 1, baseValue: null, baseSource: { kind: "relay" } },
    ],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: null,
    explicitlyRecovered: false,
    withdrawnTo: null,
  };
}

/** A client whose slots 1..count are finalized, cursor past every outcome. */
function withFinalized(count: number): ClientDurableState {
  const pendingTransactions: Record<string, PendingTransaction> = {};
  for (let seq = 1; seq <= count; seq += 1) {
    pendingTransactions[recordId(seq)] = txnAt(seq, "terminal_finalized");
  }
  return {
    ...initialDurableState(CLIENT),
    nextDeviceTxnSeq: (count + 1) as DeviceTxnSeq,
    lastRelaySeq: (count + 10) as RelaySeq,
    pendingTransactions,
  };
}

describe("§3.11 acknowledgement watermark", () => {
  test("advances to the finalized prefix and outlives the records it authorizes dropping", () => {
    const many = RETAINED_FINALIZED_SLOTS * 4;
    const bounded = boundFinalizedRecords(withFinalized(many));

    assert.equal(Number(ackSeqOf(bounded, WRITER)), many);
    assert.equal(
      Object.keys(bounded.pendingTransactions).length,
      RETAINED_FINALIZED_SLOTS,
      "a device keeps the retention window and nothing older",
    );
    // The watermark still reads back from state the records have left. A scan
    // of records alone would report the retained window's floor and stop
    // acknowledging everything under it.
    assert.equal(Number(ackCandidateFor(bounded)), many);
  });

  test("keeps the highest slots, so `IntentStatus.settled` answers for recent work", () => {
    const many = RETAINED_FINALIZED_SLOTS * 2;
    const bounded = boundFinalizedRecords(withFinalized(many));
    const kept = Object.values(bounded.pendingTransactions)
      .map((txn) => Number(txn.deviceTxnSeq))
      .sort((a, b) => a - b);

    assert.equal(kept[0], many - RETAINED_FINALIZED_SLOTS + 1);
    assert.equal(kept[kept.length - 1], many);
  });

  test("does not go back when quarantined intent is discarded (§3.16)", () => {
    const base = withFinalized(2);
    const quarantined: ClientDurableState = {
      ...base,
      pendingTransactions: { [recordId(2)]: base.pendingTransactions[recordId(2)] },
      quarantine: {
        [recordId(1)]: {
          id: recordId(1),
          logicalIntentId: "G-1" as LogicalIntentId,
          originalWriterId: WRITER,
          originalDeviceTxnSeq: 1 as DeviceTxnSeq,
          txnId: "txn:w-c1:1" as TxnId,
          reason: "missing_row",
          recoveryClassification: null,
          ops: [],
        },
      },
    };

    const acknowledged = boundFinalizedRecords(quarantined);
    assert.equal(Number(ackSeqOf(acknowledged, WRITER)), 2);

    const discarded = discardQuarantined(acknowledged, recordId(1));
    assert.ok(discarded !== null);
    assert.equal(
      Number(ackCandidateFor(discarded)),
      2,
      "slot 1 is gone from every record, and the mark already sent must not fall back below it",
    );
  });

  test("restarts at zero when §3.17 opens a replacement writer sequence", () => {
    const replacement = "w-c1-next" as WriterId;
    const rotated = inboxRecoverableSet(
      {
        ...withFinalized(5),
        receiptAckSeqs: { [String(WRITER)]: 5 as DeviceTxnSeq },
        writerId: replacement,
      },
      WRITER,
    );
    assert.equal(
      Number(ackSeqOf(rotated, replacement)),
      0,
      "§2.1 restarts the sequence at 1; the old mark would acknowledge the replacement's slots unread",
    );
  });

  test("keeps the retiring writer's mark, which is what lets the relay GC during rotation (§3.11)", () => {
    const replacement = "w-c1-next" as WriterId;
    const rotated = inboxRecoverableSet({ ...withFinalized(5), writerId: replacement }, WRITER);

    assert.equal(
      Number(ackSeqOf(rotated, WRITER)),
      5,
      "§3.11 has the old writer's terminal receipts still being acknowledged while the replacement executes",
    );
  });

  test("the retiring writer's mark is the one a handshake offers", () => {
    const replacement = "w-c1-next" as WriterId;
    const rotated = inboxRecoverableSet({ ...withFinalized(5), writerId: replacement }, WRITER);
    const offered = retiredWriterAck(rotated);

    assert.ok(offered !== null, "§2.12 forbids a push under the old writer, so nothing else can carry this");
    assert.equal(String(offered.writerId), String(WRITER));
    assert.equal(Number(offered.receiptAckSeq), 5);
  });

  test("a client that has not rotated offers nothing", () => {
    assert.strictEqual(
      retiredWriterAck(boundFinalizedRecords(withFinalized(3))),
      null,
      "the current writer's watermark rides on `writer`, and offering it twice claims a retired writer that does not exist",
    );
  });
});

describe("§2.13 local transaction-record GC", () => {
  test("retains a finalized record an unresolved transaction PENDING-names", () => {
    const many = RETAINED_FINALIZED_SLOTS * 3;
    const base = withFinalized(many);
    const dependent = txnAt(many + 1, "unprocessed");
    const durable: ClientDurableState = {
      ...base,
      pendingTransactions: {
        ...base.pendingTransactions,
        [recordId(many + 1)]: {
          ...dependent,
          opMetadata: [
            {
              opIndex: 0,
              baseValue: null,
              baseSource: { kind: "pending", localTxnRecordId: recordId(1) as LocalTxnRecordId, opIndex: 1 },
            },
          ],
        },
      },
    };

    const bounded = boundFinalizedRecords(durable);
    assert.ok(
      bounded.pendingTransactions[recordId(1)] !== undefined,
      "§6.4 suffix repair must still have the operation the dependent names",
    );
    assert.ok(bounded.pendingTransactions[recordId(2)] === undefined, "an unnamed record below the window still goes");
  });

  test("sweeps a writer the client has moved off, and keeps that writer's watermark", () => {
    const base = withFinalized(2);
    const replacement = "w-c1-next" as WriterId;
    const durable: ClientDurableState = {
      ...base,
      writerId: replacement,
      receiptAckSeqs: {},
      nextDeviceTxnSeq: 1 as DeviceTxnSeq,
    };

    const bounded = boundFinalizedRecords(durable);
    assert.deepEqual(Object.keys(bounded.pendingTransactions), []);
    assert.equal(Number(ackSeqOf(bounded, replacement)), 0, "§2.1 gives the replacement its own sequence");
    assert.equal(
      Number(ackSeqOf(bounded, WRITER)),
      2,
      "§3.11 has the retired writer's mark still advancing, and the records it was read from are now gone",
    );
  });

  test("keeps an old writer's slot whose outcome the application has not been shown yet", () => {
    const base = withFinalized(2);
    const awaiting = recordId(2);
    const durable: ClientDurableState = {
      ...base,
      writerId: "w-c1-next" as WriterId,
      receiptAckSeqs: {},
      nextDeviceTxnSeq: 1 as DeviceTxnSeq,
      lastRelaySeq: 1 as RelaySeq,
      pendingTransactions: {
        ...base.pendingTransactions,
        [awaiting]: txnAt(2, "terminal_awaiting_cursor"),
      },
    };

    const bounded = boundFinalizedRecords(durable);
    assert.ok(
      bounded.pendingTransactions[awaiting] !== undefined,
      "§5.5 has not reconciled it, so the overlay still owes the application its optimistic value",
    );
    assert.ok(bounded.pendingTransactions[recordId(1)] === undefined, "the finalized one still goes");
  });
});

describe("§2.13 what a retained finalized record keeps", () => {
  const opsOf = (txn: PendingTransaction): number => {
    const body = txn.attempts[txn.attempts.length - 1].semanticBody;
    return body.kind === "mutation" ? body.ops.length : 0;
  };

  test("a record inside the window keeps its outcome and loses its body", () => {
    const bounded = boundFinalizedRecords(withFinalized(2));
    const kept = bounded.pendingTransactions[recordId(2)];

    assert.ok(kept !== undefined, "`IntentStatus.settled` answers from records inside the window");
    assert.equal(kept.slotState.kind, "terminal_finalized");
    assert.equal(kept.logicalIntentId, "G-2", "the handle is looked up by logical intent, so it must survive");
    assert.deepEqual(
      kept.slotState.kind === "terminal_finalized" ? kept.slotState.receipt.outcome : null,
      { kind: "committed", changedCurrentState: true, opDispositions: [] },
      "the outcome is the whole of what `settled` reports",
    );
    assert.equal(opsOf(kept), 0, "the document grows with the largest transaction ever committed while these stay");
    assert.deepEqual(kept.opMetadata, [], "every index it holds names an op that is gone");
    assert.equal(
      Number(kept.attempts[0].attemptNo),
      0,
      "§3.8 binds one attempt key to one hash, so the attempt identity is not part of the body",
    );
    assert.equal(kept.attempts[0].attemptHash, txnAt(2, "terminal_finalized").attempts[0].attemptHash);
  });

  test("a record an unresolved transaction PENDING-names keeps its ops", () => {
    const base = withFinalized(1);
    const dependent = txnAt(2, "unprocessed");
    const durable: ClientDurableState = {
      ...base,
      pendingTransactions: {
        ...base.pendingTransactions,
        [recordId(2)]: {
          ...dependent,
          opMetadata: [
            {
              opIndex: 0,
              baseValue: null,
              baseSource: { kind: "pending", localTxnRecordId: recordId(1) as LocalTxnRecordId, opIndex: 1 },
            },
          ],
        },
      },
    };

    const bounded = boundFinalizedRecords(durable);
    const named = bounded.pendingTransactions[recordId(1)];
    assert.ok(named !== undefined);
    assert.equal(
      opsOf(named),
      2,
      "§2.13 retains the operation itself, and §6.4's suffix repair rewrites it, so emptying the body loses it",
    );
    assert.equal(named.opMetadata.length, 2);
  });

  test("the watermark is unchanged by what a record keeps, and the reduction settles", () => {
    const durable = withFinalized(4);
    const once = boundFinalizedRecords(durable);
    assert.equal(Number(ackCandidateFor(once)), 4, "§3.11's watermark must never read back below one already sent");

    const twice = boundFinalizedRecords(once);
    assert.strictEqual(
      twice,
      once,
      "a second pass found something to change, so every commit would rewrite the document",
    );
  });
});

describe("§5.5 finalization bounds the state it produces", () => {
  test("a pull that finalizes nothing still sweeps what earlier steps left behind", () => {
    const durable = withFinalized(RETAINED_FINALIZED_SLOTS * 2);
    const settled = finalizeTerminals(durable);
    assert.equal(Object.keys(settled.pendingTransactions).length, RETAINED_FINALIZED_SLOTS);
    assert.equal(Number(ackSeqOf(settled, WRITER)), RETAINED_FINALIZED_SLOTS * 2);
  });

  test("finalizing the next slot advances the watermark and drops the slot that falls out", () => {
    const many = RETAINED_FINALIZED_SLOTS * 2;
    const base = boundFinalizedRecords(withFinalized(many));
    const next = many + 1;
    const durable: ClientDurableState = {
      ...base,
      lastRelaySeq: (next + 10) as RelaySeq,
      pendingTransactions: {
        ...base.pendingTransactions,
        [recordId(next)]: txnAt(next, "terminal_awaiting_cursor"),
      },
    };

    const settled = finalizeTerminals(durable);
    assert.equal(Number(ackSeqOf(settled, WRITER)), next);
    assert.equal(Object.keys(settled.pendingTransactions).length, RETAINED_FINALIZED_SLOTS);
    assert.ok(settled.pendingTransactions[recordId(next)] !== undefined);
    assert.ok(settled.pendingTransactions[recordId(many - RETAINED_FINALIZED_SLOTS + 1)] === undefined);
  });
});
