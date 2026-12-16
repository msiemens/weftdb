/**
 * §2.8 writer stamp order. The relay's `writer_hlc_high_water` and the
 * `stamp_too_low` refusal that enforces it.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import { relayHandshake, relayPush, writerKey } from "../packages/weftdb/src/core/relay/index.ts";
import type { RelayState, ScopeState } from "../packages/weftdb/src/core/relay/index.ts";

import type {
  AttemptNo,
  AttemptOutcome,
  CreatorRowSeq,
  DeviceTxnSeq,
  Hlc,
  InstallationId,
  MutationOp,
  PushResponse,
  SessionId,
  TxnId,
  WriterFence,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  canonical,
  craftPush,
  DEFAULT_WORLD_CONFIG,
  encodeRowUid,
  initialRelayState,
  INITIAL_EPOCH,
  LWW_FIELDS,
  relayConfigFrom,
  SCOPE_ID,
  scopeOf,
  TABLE,
} from "./world/world.fixtures.ts";

const NOW_MS = 10_000;
const CONFIG = relayConfigFrom(DEFAULT_WORLD_CONFIG);
const A = "w-a" as WriterId;
const B = "w-b" as WriterId;

const hlc = (wallMs: number, logicalCounter: number, writerId: WriterId): Hlc => ({ wallMs, logicalCounter, writerId });

function scopeIn(state: RelayState): ScopeState {
  const scope = scopeOf(state);
  assert.ok(scope !== null && scope !== undefined, "the fixture built no scope");
  return scope;
}

function register(state: RelayState, writerId: WriterId): { state: RelayState; fence: WriterFence } {
  const opened = relayHandshake(
    state,
    scopeIn(state),
    {
      kind: "handshake",
      scopeId: SCOPE_ID,
      installationId: `inst-${writerId}` as InstallationId,
      cursorEpoch: null,
      lastRelaySeq: null,
      acquireWriterFence: true,
      writer: {
        writerId,
        writerEpoch: INITIAL_EPOCH,
        nextDeviceTxnSeq: 1 as DeviceTxnSeq,
        receiptAckSeq: 0 as DeviceTxnSeq,
      },
      retiredWriter: null,
    },
    "sess" as SessionId,
    NOW_MS,
  );
  assert.ok(opened.response.writer !== null);
  return { state: opened.state, fence: opened.response.writer.writerFence };
}

interface Slot {
  readonly writerId: WriterId;
  readonly fence: WriterFence;
  readonly seq: number;
  readonly attemptNo?: number;
}

function push(state: RelayState, slot: Slot, ops: readonly MutationOp[]) {
  const request = craftPush({
    writerId: slot.writerId,
    writerFence: slot.fence,
    receiptAckSeq: (slot.seq - 1) as DeviceTxnSeq,
    deviceTxnSeq: slot.seq as DeviceTxnSeq,
    txnId: `txn:${slot.writerId}:${slot.seq}` as TxnId,
    attemptNo: (slot.attemptNo ?? 0) as AttemptNo,
    authoredEpoch: INITIAL_EPOCH,
    ops,
  });
  const out = relayPush(state, scopeIn(state), request, CONFIG, NOW_MS);
  return { ...out, request };
}

function outcomeOf(response: PushResponse): AttemptOutcome {
  assert.strictEqual(response.kind === "push_protocol_error" ? response.disposition : response.kind, "push_receipt");
  assert.ok(response.kind === "push_receipt");
  return response.receipt.outcome;
}

function create(writerId: WriterId, creatorRowSeq: number, at: Hlc): MutationOp {
  return {
    kind: "create",
    table: TABLE,
    rowUid: encodeRowUid(writerId, creatorRowSeq as CreatorRowSeq),
    creatorRowSeq: creatorRowSeq as CreatorRowSeq,
    hlc: at,
  };
}

function set(rowOwner: WriterId, creatorRowSeq: number, at: Hlc, value = "v"): MutationOp {
  return {
    kind: "set",
    mode: "lww",
    table: TABLE,
    rowUid: encodeRowUid(rowOwner, creatorRowSeq as CreatorRowSeq),
    field: LWW_FIELDS[0],
    value: canonical(value),
    hlc: at,
  };
}

function highWater(state: RelayState, writerId: WriterId): Hlc | null {
  const writer = state.writers[writerKey(SCOPE_ID, writerId)];
  assert.ok(writer !== undefined);
  return writer.writerHlcHighWater;
}

function committedWriter(): { state: RelayState; fence: WriterFence } {
  const registered = register(initialRelayState(NOW_MS), A);
  const first = push(registered.state, { writerId: A, fence: registered.fence, seq: 1 }, [
    create(A, 1, hlc(100, 0, A)),
    set(A, 1, hlc(100, 1, A)),
  ]);
  assert.strictEqual(outcomeOf(first.response).kind, "committed");
  return { state: first.state, fence: registered.fence };
}

describe("§2.8 writer stamp order", () => {
  test("a writer's record starts with no high water", () => {
    const registered = register(initialRelayState(NOW_MS), A);
    assert.strictEqual(highWater(registered.state, A), null);
  });

  test("a committed transaction raises the high water to its last op's HLC", () => {
    const { state } = committedWriter();
    assert.deepStrictEqual(highWater(state, A), hlc(100, 1, A));
  });

  test("an op at the high water is refused with the high water as the minimum", () => {
    const { state, fence } = committedWriter();
    const out = push(state, { writerId: A, fence, seq: 2 }, [set(A, 1, hlc(100, 1, A), "w")]);
    assert.deepStrictEqual(outcomeOf(out.response), {
      kind: "stamp_too_low",
      opIndex: 0,
      minimumExclusiveHlc: hlc(100, 1, A),
    });
  });

  test("an op below the high water is refused, and the refusal leaves the high water alone", () => {
    const { state, fence } = committedWriter();
    const out = push(state, { writerId: A, fence, seq: 2 }, [set(A, 1, hlc(50, 0, A), "w")]);
    assert.strictEqual(outcomeOf(out.response).kind, "stamp_too_low");
    assert.deepStrictEqual(highWater(out.state, A), hlc(100, 1, A));
    assert.strictEqual(out.state.writers[writerKey(SCOPE_ID, A)]?.processedTxnSeq, 1);
  });

  test("a body whose stamps do not strictly increase is malformed at the first bad op", () => {
    const { state, fence } = committedWriter();
    const out = push(state, { writerId: A, fence, seq: 2 }, [
      set(A, 1, hlc(100, 2, A), "w"),
      set(A, 1, hlc(100, 2, A), "x"),
    ]);
    const outcome = outcomeOf(out.response);
    assert.ok(outcome.kind === "rejected");
    assert.deepStrictEqual(
      [outcome.disposition, outcome.failedOpIndex, outcome.detail],
      ["malformed_op", 1, "hlc_not_increasing"],
    );
    assert.deepStrictEqual(highWater(out.state, A), hlc(100, 1, A));
  });

  test("an op stamped with another writer's id is malformed, whatever its HLC", () => {
    const registered = register(initialRelayState(NOW_MS), A);
    const out = push(registered.state, { writerId: A, fence: registered.fence, seq: 1 }, [
      create(A, 1, hlc(200, 0, A)),
      set(A, 1, hlc(300, 0, "w-b" as WriterId)),
    ]);
    const outcome = outcomeOf(out.response);
    assert.ok(outcome.kind === "rejected");
    assert.deepStrictEqual(
      [outcome.disposition, outcome.failedOpIndex, outcome.detail],
      ["malformed_op", 1, "hlc_writer_mismatch"],
    );
    assert.strictEqual(highWater(out.state, A), null);
  });

  test("an op that loses LWW still raises the high water", () => {
    const { state, fence } = committedWriter();
    const other = register(state, B);
    const winner = push(other.state, { writerId: B, fence: other.fence, seq: 1 }, [
      set(A, 1, hlc(500, 0, B), "winner"),
    ]);
    assert.strictEqual(outcomeOf(winner.response).kind, "committed");

    const loser = push(winner.state, { writerId: A, fence, seq: 2 }, [set(A, 1, hlc(200, 0, A), "loser")]);
    const outcome = outcomeOf(loser.response);
    assert.ok(outcome.kind === "committed");
    assert.deepStrictEqual(outcome.opDispositions, [{ kind: "lww_lost", opIndex: 0 }]);
    assert.deepStrictEqual(highWater(loser.state, A), hlc(200, 0, A));

    const below = push(loser.state, { writerId: A, fence, seq: 3 }, [set(A, 1, hlc(150, 0, A), "again")]);
    assert.deepStrictEqual(outcomeOf(below.response), {
      kind: "stamp_too_low",
      opIndex: 0,
      minimumExclusiveHlc: hlc(200, 0, A),
    });
  });

  test("a retransmitted attempt returns its stored receipt even though its ops are now below the high water", () => {
    const registered = register(initialRelayState(NOW_MS), A);
    const slot = { writerId: A, fence: registered.fence, seq: 1 };
    const first = push(registered.state, slot, [create(A, 1, hlc(100, 0, A))]);
    assert.strictEqual(outcomeOf(first.response).kind, "committed");

    const again = relayPush(first.state, scopeIn(first.state), first.request, CONFIG, NOW_MS);
    assert.deepStrictEqual(again.response, first.response);
    assert.strictEqual(again.state, first.state);
  });

  test("a retransmitted stamp_too_low attempt returns its stored receipt", () => {
    const { state, fence } = committedWriter();
    const refused = push(state, { writerId: A, fence, seq: 2 }, [set(A, 1, hlc(50, 0, A))]);
    assert.strictEqual(outcomeOf(refused.response).kind, "stamp_too_low");
    const again = relayPush(refused.state, scopeIn(refused.state), refused.request, CONFIG, NOW_MS);
    assert.deepStrictEqual(again.response, refused.response);
  });

  test("stamp_too_low counts toward the retryable ceiling like any other retryable outcome", () => {
    const { state: start, fence } = committedWriter();
    const cap = CONFIG.limits.maxRetryableReceiptsPerSlot;
    let state = start;
    for (let attemptNo = 0; attemptNo < cap; attemptNo += 1) {
      const out = push(state, { writerId: A, fence, seq: 2, attemptNo }, [set(A, 1, hlc(50, attemptNo, A))]);
      const outcome = outcomeOf(out.response);
      assert.strictEqual(outcome.kind, "stamp_too_low");
      state = out.state;
    }
    const last = push(state, { writerId: A, fence, seq: 2, attemptNo: cap }, [set(A, 1, hlc(50, cap, A))]);
    assert.deepStrictEqual(outcomeOf(last.response), {
      kind: "rejected",
      disposition: "protocol_retry_cap_exceeded",
      failedOpIndex: null,
      detail: null,
    });
  });

  test("a rejected transaction does not raise the high water", () => {
    const { state, fence } = committedWriter();
    const out = push(state, { writerId: A, fence, seq: 2 }, [set(A, 9, hlc(400, 0, A))]);
    assert.strictEqual(outcomeOf(out.response).kind, "rejected");
    assert.deepStrictEqual(highWater(out.state, A), hlc(100, 1, A));
  });
});
