/** §3.15 / §5.16 / §5.17: the `holdsCommitted` exemption in `applyClassification` and `reclassifyForEpoch`. */

import { describe, expect, it } from "vitest";

import { attemptHashOf } from "../../shared/codec/attempt-hash.ts";
import type {
  AttemptNo,
  AttemptReceipt,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  RelaySeq,
  SchemaGeneration,
  TxnId,
  WriterId,
} from "../protocol/index.ts";
import { applyClassification, reclassifyForEpoch } from "./classification.ts";
import { freshAttempts, freshMutationBody } from "./records.ts";
import type { ClientDurableState, PendingTransaction, SlotState } from "./types.ts";

const WRITER = "w1" as WriterId;
const TXN = "txn:1" as TxnId;
const E1 = "e1" as Epoch;
const E2 = "e2" as Epoch;

function committedReceipt(outcomeRelaySeq: number): AttemptReceipt {
  return {
    scopeId: "scope1" as AttemptReceipt["scopeId"],
    writerId: WRITER,
    deviceTxnSeq: 5 as DeviceTxnSeq,
    txnId: TXN,
    attemptNo: 0 as AttemptNo,
    attemptHash: "sha256:stub" as AttemptReceipt["attemptHash"],
    outcomeEpoch: E1,
    terminal: true,
    outcome: { kind: "committed", changedCurrentState: true, opDispositions: [] },
    outcomeRelaySeq: outcomeRelaySeq as RelaySeq,
  };
}

function txnAt(authoredEpoch: Epoch, slotState: SlotState): PendingTransaction {
  const body = freshMutationBody({
    writerId: WRITER,
    deviceTxnSeq: 5 as DeviceTxnSeq,
    txnId: TXN,
    authoredEpoch,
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
    slotState,
    opMetadata: [],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: null,
    explicitlyRecovered: false,
    withdrawnTo: null,
  };
}

function awaitingCursor(receipt: AttemptReceipt): SlotState {
  return { kind: "terminal_awaiting_cursor", terminalAttemptNo: 0 as AttemptNo, receipt };
}

describe("applyClassification: §3.15 historically_ambiguous, no held receipt", () => {
  it("quarantines lineage_uncertain", () => {
    const txn = txnAt(E1, { kind: "unprocessed", currentAttemptNo: 0 as AttemptNo, latestEvaluatedAttemptNo: null });
    const effect = applyClassification(txn, "historically_ambiguous", E1);
    expect(effect.kind).toBe("quarantined");
    if (effect.kind === "quarantined") expect(effect.intent.reason).toBe("lineage_uncertain");
  });
});

describe("applyClassification: §5.17 a held committed receipt, same epoch as current", () => {
  it("stays pending, slot unchanged (§5.5's cursor-advancing pull still owns finalization)", () => {
    const txn = txnAt(E1, awaitingCursor(committedReceipt(10)));
    const effect = applyClassification(txn, "historically_ambiguous", E1);
    expect(effect.kind).toBe("pending");
    if (effect.kind === "pending") expect(effect.transaction.slotState.kind).toBe("terminal_awaiting_cursor");
  });
});

describe("applyClassification: §5.17 a held committed receipt authored in an abandoned epoch", () => {
  it("finalizes directly instead of waiting on a cursor the new epoch cannot supply", () => {
    const txn = txnAt(E1, awaitingCursor(committedReceipt(10)));
    const effect = applyClassification(txn, "historically_ambiguous", E2);
    expect(effect.kind).toBe("pending");
    if (effect.kind === "pending") {
      expect(effect.transaction.slotState.kind).toBe("terminal_finalized");
    }
  });

  it("leaves an already-finalized slot alone", () => {
    const finalized: SlotState = {
      kind: "terminal_finalized",
      terminalAttemptNo: 0 as AttemptNo,
      receipt: committedReceipt(10),
    };
    const txn = txnAt(E1, finalized);
    const effect = applyClassification(txn, "historically_ambiguous", E2);
    expect(effect.kind).toBe("pending");
    if (effect.kind === "pending") expect(effect.transaction).toBe(txn);
  });
});

function baseDurable(txn: PendingTransaction): ClientDurableState {
  return {
    revision: 0 as ClientDurableState["revision"],
    clientId: "c1" as ClientDurableState["clientId"],
    scopeId: "scope1" as ClientDurableState["scopeId"],
    installationId: "inst1" as ClientDurableState["installationId"],
    writerId: WRITER,
    writerEpoch: E2,
    writerFence: null,
    nextDeviceTxnSeq: 6 as DeviceTxnSeq,
    nextCreatorRowSeq: 1 as CreatorRowSeq,
    receiptAckSeqs: {},
    shadowEpoch: E2,
    lastRelaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as ClientDurableState["tombstoneFloorSeq"],
    schemaGeneration: 1 as SchemaGeneration,
    schemaRefusal: null,
    schemaVersion: 1 as ClientDurableState["schemaVersion"],
    schemaHash: "hash1" as ClientDurableState["schemaHash"],
    observedHlcFloor: { wallMs: 100, logicalCounter: 0, writerId: "relay" as WriterId },
    lastEmittedHlc: null,
    blockedClock: false,
    shadow: { epoch: E2, fields: {}, rows: {} },
    overlay: { fields: {}, rows: {} },
    pendingTransactions: { t1: txn },
    heldIntents: {},
    quarantine: {},
    resyncRequired: false,
  };
}

describe("reclassifyForEpoch: §5.16/§5.17 epoch replacement over a held committed receipt", () => {
  it("keeps the record out of quarantine and settles it", () => {
    const txn = txnAt(E1, awaitingCursor(committedReceipt(10)));
    const durable = reclassifyForEpoch(baseDurable(txn), E2, () => "historically_ambiguous");
    expect(durable.quarantine["t1"]).toBeUndefined();
    expect(durable.pendingTransactions["t1"]?.slotState.kind).toBe("terminal_finalized");
  });

  it("still quarantines lineage_uncertain intent that never got a committed receipt", () => {
    const txn = txnAt(E1, { kind: "unprocessed", currentAttemptNo: 0 as AttemptNo, latestEvaluatedAttemptNo: null });
    const durable = reclassifyForEpoch(baseDurable(txn), E2, () => "historically_ambiguous");
    expect(durable.pendingTransactions["t1"]).toBeUndefined();
    expect(durable.quarantine["t1"]?.reason).toBe("lineage_uncertain");
  });
});
