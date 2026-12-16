/** §2.8 writer stamp order at the body constructors; §2.11 receipt HLCs entering the floor. */

import { describe, expect, it } from "vitest";

import type {
  AttemptNo,
  AttemptReceipt,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  Hlc,
  RelaySeq,
  RowUid,
  SemanticAttemptBody,
  TableName,
  TxnId,
  WriterId,
} from "../protocol/index.ts";
import { observeReceiptHlcs } from "./shadow.ts";
import { type EmittedHlc, type StampedOp, freshMutationBody } from "./stamp.ts";
import type { ClientDurableState } from "./types.ts";

const WRITER = "w1" as WriterId;
const EPOCH = "e1" as Epoch;
const hlc = (wallMs: number, logicalCounter = 0): Hlc => ({ wallMs, logicalCounter, writerId: WRITER });

const create = (at: Hlc, seq: number): StampedOp => ({
  kind: "create",
  table: "t" as TableName,
  rowUid: `r${seq}` as RowUid,
  creatorRowSeq: seq as CreatorRowSeq,
  hlc: at as EmittedHlc,
});

function bodyWith(ops: readonly StampedOp[], preceding: Hlc | null): SemanticAttemptBody {
  return freshMutationBody({
    writerId: WRITER,
    deviceTxnSeq: 2 as DeviceTxnSeq,
    txnId: "txn:2" as TxnId,
    authoredEpoch: EPOCH,
    ops,
    preceding,
  });
}

describe("§2.8 body constructors", () => {
  it("accept a strictly increasing body above the preceding op", () => {
    expect(() => bodyWith([create(hlc(10, 1), 1), create(hlc(11), 2)], hlc(10))).not.toThrow();
  });

  it("refuse an op equal to the preceding transaction's last op", () => {
    expect(() => bodyWith([create(hlc(10), 1)], hlc(10))).toThrow(/writer stamp order/);
  });

  it("refuse a body whose own ops do not increase", () => {
    expect(() => bodyWith([create(hlc(12), 1), create(hlc(11), 2)], null)).toThrow(/writer stamp order/);
  });
});

describe("§2.11 observeReceiptHlcs", () => {
  const durable = { shadowEpoch: EPOCH, observedHlcFloor: null } as unknown as ClientDurableState;
  const receipt = (outcome: AttemptReceipt["outcome"], outcomeEpoch: Epoch = EPOCH): AttemptReceipt => ({
    scopeId: "s" as AttemptReceipt["scopeId"],
    writerId: WRITER,
    deviceTxnSeq: 2 as DeviceTxnSeq,
    txnId: "txn:2" as TxnId,
    attemptNo: 0 as AttemptNo,
    attemptHash: "h" as AttemptReceipt["attemptHash"],
    outcomeEpoch,
    terminal: outcome.kind === "committed",
    outcome,
    outcomeRelaySeq: 1 as RelaySeq,
  });
  const body = bodyWith([create(hlc(10), 1), create(hlc(11), 2)], null);

  it("raises the floor to a committed transaction's last HLC", () => {
    const next = observeReceiptHlcs(
      durable,
      receipt({ kind: "committed", changedCurrentState: true, opDispositions: [] }),
      body,
    );
    expect(next.observedHlcFloor).toEqual(hlc(11));
  });

  it("raises the floor to a stamp_too_low minimum", () => {
    const next = observeReceiptHlcs(
      durable,
      receipt({ kind: "stamp_too_low", opIndex: 0, minimumExclusiveHlc: hlc(40) }),
      body,
    );
    expect(next.observedHlcFloor).toEqual(hlc(40));
  });

  it("ignores a receipt from another epoch", () => {
    const next = observeReceiptHlcs(
      durable,
      receipt({ kind: "committed", changedCurrentState: true, opDispositions: [] }, "e2" as Epoch),
      body,
    );
    expect(next.observedHlcFloor).toBeNull();
  });
});
