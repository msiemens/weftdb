/**
 * §3.11's acknowledgement watermark carried by a handshake.
 *
 * §3.2's fused form rides on a push, so a client that finalizes its work and
 * stops mutating has no push left to carry its last watermark, and §3.11's
 * rotation case has no push at all: §2.12 forbids transmitting an old
 * writer's records.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import { relayHandshake, relayPush, relayRetireWriter, writerKey } from "../packages/weftdb/src/core/relay/index.ts";
import type { RelayState, ScopeState, WriterState } from "../packages/weftdb/src/core/relay/index.ts";

import type {
  AttemptNo,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  HandshakeRequest,
  InstallationId,
  PushRequest,
  SemanticAttemptBody,
  SessionId,
  TxnId,
  WriterFence,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  attemptHashOf,
  canonical,
  DEFAULT_WORLD_CONFIG,
  initialRelayState,
  INITIAL_EPOCH,
  INITIAL_SCHEMA_GENERATION,
  INITIAL_SCHEMA_HASH,
  INITIAL_SCHEMA_VERSION,
  LWW_FIELDS,
  encodeRowUid,
  relayConfigFrom,
  SCOPE_ID,
  scopeOf,
  TABLE,
} from "./world/world.fixtures.ts";

const NOW_MS = 10_000;
const WRITER = "w-ack" as WriterId;
/** §2.1 / §2.7. The writer §3.17 mints when `WRITER` is retired. */
const REPLACEMENT = "w-ack-next" as WriterId;
const CONFIG = relayConfigFrom(DEFAULT_WORLD_CONFIG);
const WK = writerKey(SCOPE_ID, WRITER);

function handshakeRequest(
  acquire: boolean,
  receiptAckSeq: number,
  retiredWriter: HandshakeRequest["retiredWriter"] = null,
): HandshakeRequest {
  return {
    kind: "handshake",
    scopeId: SCOPE_ID,
    installationId: "inst-ack" as InstallationId,
    schemaVersion: INITIAL_SCHEMA_VERSION,
    schemaHash: INITIAL_SCHEMA_HASH,
    cursorEpoch: null,
    lastRelaySeq: null,
    acquireWriterFence: acquire,
    writer: {
      writerId: WRITER,
      writerEpoch: INITIAL_EPOCH,
      nextDeviceTxnSeq: 1 as DeviceTxnSeq,
      receiptAckSeq: receiptAckSeq as DeviceTxnSeq,
    },
    retiredWriter,
  };
}

/**
 * The handshake a client sends after §3.17 has rotated it onto `REPLACEMENT`.
 * `writer` names the replacement, which is the only writer it may push under.
 */
function rotatedRequest(): HandshakeRequest {
  return {
    ...handshakeRequest(true, 0),
    writer: {
      writerId: REPLACEMENT,
      writerEpoch: INITIAL_EPOCH,
      nextDeviceTxnSeq: 1 as DeviceTxnSeq,
      receiptAckSeq: 0 as DeviceTxnSeq,
    },
  };
}

function scopeIn(state: RelayState): ScopeState {
  const scope = scopeOf(state);
  assert.ok(scope !== null && scope !== undefined, "the fixture built no scope");
  return scope;
}

function shake(state: RelayState, acquire: boolean, receiptAckSeq: number) {
  return relayHandshake(state, scopeIn(state), handshakeRequest(acquire, receiptAckSeq), "sess" as SessionId, NOW_MS);
}

function mutationBody(seq: number): SemanticAttemptBody {
  const rowUid = encodeRowUid(WRITER, seq as CreatorRowSeq);
  return {
    protocolVersion: 1,
    writerId: WRITER,
    deviceTxnSeq: seq as DeviceTxnSeq,
    txnId: `txn:${seq}` as TxnId,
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
        hlc: { wallMs: NOW_MS, logicalCounter: seq * 2, writerId: WRITER },
      },
      {
        kind: "set",
        mode: "lww",
        table: TABLE,
        rowUid,
        field: LWW_FIELDS[0],
        value: canonical(`v${seq}`),
        hlc: { wallMs: NOW_MS, logicalCounter: seq * 2 + 1, writerId: WRITER },
      },
    ],
  };
}

function pushRequest(seq: number, fence: WriterFence, receiptAckSeq: number): PushRequest {
  const attempt = mutationBody(seq);
  return {
    kind: "push",
    writerId: WRITER,
    writerFence: fence,
    receiptAckSeq: receiptAckSeq as DeviceTxnSeq,
    attempt,
    attemptHash: attemptHashOf(attempt),
  };
}

function push(state: RelayState, seq: number, fence: WriterFence, receiptAckSeq: number) {
  return relayPush(state, scopeIn(state), pushRequest(seq, fence, receiptAckSeq), CONFIG, NOW_MS);
}

function writerIn(state: RelayState): WriterState {
  const writer = state.writers[WK];
  assert.ok(writer !== undefined, "the relay holds no record for this writer");
  return writer;
}

function receiptCount(state: RelayState): number {
  return Object.keys(state.receipts).length;
}

/** A registered writer with slots 1 and 2 terminal and nothing acknowledged. */
function twoTerminalSlots(): { readonly state: RelayState; readonly fence: WriterFence } {
  const opened = shake(initialRelayState(NOW_MS), true, 0);
  assert.ok(opened.response.writer !== null);
  const fence = opened.response.writer.writerFence;
  const first = push(opened.state, 1, fence, 0);
  assert.strictEqual(first.response.kind, "push_receipt");
  const second = push(first.state, 2, fence, 0);
  assert.strictEqual(second.response.kind, "push_receipt");

  const writer = writerIn(second.state);
  assert.strictEqual(Number(writer.processedTxnSeq), 2);
  assert.strictEqual(Number(writer.acknowledgedReceiptSeq), 0);
  assert.strictEqual(receiptCount(second.state), 2);
  return { state: second.state, fence };
}

describe("§3.11 acknowledgement carried by a handshake", () => {
  test("advances the watermark and drops the receipts under it", () => {
    const { state } = twoTerminalSlots();
    const after = shake(state, true, 2);

    const writer = writerIn(after.state);
    assert.strictEqual(Number(writer.acknowledgedReceiptSeq), 2, "the handshake did not deliver the watermark");
    assert.strictEqual(receiptCount(after.state), 0, "§3.11 GC did not drop the acknowledged receipts");
    assert.ok(after.response.writer !== null);
    assert.strictEqual(
      Number(after.response.writer.acknowledgedReceiptSeq),
      2,
      "the response reported a writer record the acknowledgement had not been folded into",
    );
    assert.strictEqual(
      Number(after.response.writer.writerFence),
      2,
      "the fence advance and the acknowledgement did not land on one record",
    );
  });

  test("a claim above `processed_txn_seq` is refused", () => {
    const { state } = twoTerminalSlots();
    const after = shake(state, true, 3);

    assert.strictEqual(Number(writerIn(after.state).acknowledgedReceiptSeq), 0);
    assert.strictEqual(receiptCount(after.state), 2, "receipts for slots the relay has not terminalized were dropped");
  });

  test("a claim at or below the stored watermark leaves it where it is", () => {
    const { state } = twoTerminalSlots();
    const acknowledged = shake(state, true, 2).state;
    const replayed = shake(acknowledged, true, 1);

    assert.strictEqual(Number(writerIn(replayed.state).acknowledgedReceiptSeq), 2, "§3.11's watermark moved backward");
  });

  test("a handshake that acquires no authority does not acknowledge for an active writer", () => {
    const { state } = twoTerminalSlots();
    const after = shake(state, false, 2);

    assert.strictEqual(
      Number(writerIn(after.state).acknowledgedReceiptSeq),
      0,
      "a connection holding no mutation authority dropped receipts a healthy copy may not have finalized",
    );
    assert.strictEqual(receiptCount(after.state), 2);
  });

  test("a retired writer's watermark still advances (§3.11 rotation)", () => {
    const { state, fence } = twoTerminalSlots();
    const retired = relayRetireWriter(
      state,
      scopeIn(state),
      { kind: "retire_writer", writerId: WRITER, writerFence: fence },
      NOW_MS,
    );
    assert.strictEqual(retired.response.disposition, "retired");

    // §3.7 refuses this writer another fence, so acquisition cannot be the
    // carrier here and the push path is closed to it entirely (§2.12).
    const after = shake(retired.state, false, 2);
    assert.strictEqual(
      Number(writerIn(after.state).acknowledgedReceiptSeq),
      2,
      "§3.11 has the old writer's receipts acknowledged during rotation",
    );
    assert.strictEqual(receiptCount(after.state), 0);
  });

  test("a writer invalid in this epoch does not acknowledge (§5.17)", () => {
    const { state } = twoTerminalSlots();
    const scope = scopeIn(state);
    const replaced: RelayState = {
      ...state,
      scopes: { ...state.scopes, [String(SCOPE_ID)]: { ...scope, epoch: "E2" as Epoch } },
    };

    const after = shake(replaced, true, 2);
    assert.strictEqual(Number(writerIn(after.state).acknowledgedReceiptSeq), 0);
    assert.strictEqual(receiptCount(after.state), 2, "old-epoch receipts are retained history");
  });

  test("a retired writer's watermark rides beside the replacement's (§3.11 rotation)", () => {
    const { state, fence } = twoTerminalSlots();
    const retired = relayRetireWriter(
      state,
      scopeIn(state),
      { kind: "retire_writer", writerId: WRITER, writerFence: fence },
      NOW_MS,
    );
    assert.strictEqual(retired.response.disposition, "retired");

    // The client has rotated, so its handshake names the replacement as its
    // writer. §2.12 forbids a push under the old one, so `retiredWriter` is
    // the only carrier its watermark has.
    const after = relayHandshake(
      retired.state,
      scopeIn(retired.state),
      { ...rotatedRequest(), retiredWriter: { writerId: WRITER, receiptAckSeq: 2 as DeviceTxnSeq } },
      "sess-rotated" as SessionId,
      NOW_MS,
    );

    assert.strictEqual(
      Number(writerIn(after.state).acknowledgedReceiptSeq),
      2,
      "§3.11 has the old writer's terminal receipts acknowledged while the replacement is already executing",
    );
    assert.strictEqual(receiptCount(after.state), 0, "the acknowledgement did not reach §3.11's GC");
    assert.ok(
      after.state.writers[writerKey(SCOPE_ID, REPLACEMENT)] !== undefined,
      "the replacement was not registered",
    );
  });

  test("a `retiredWriter` claim for a writer the relay still counts active is refused", () => {
    const { state } = twoTerminalSlots();
    const after = relayHandshake(
      state,
      scopeIn(state),
      { ...rotatedRequest(), retiredWriter: { writerId: WRITER, receiptAckSeq: 2 as DeviceTxnSeq } },
      "sess-active" as SessionId,
      NOW_MS,
    );

    assert.strictEqual(
      Number(writerIn(after.state).acknowledgedReceiptSeq),
      0,
      "a connection that has moved off a writer holds no authority over one the relay still counts active",
    );
    assert.strictEqual(receiptCount(after.state), 2);
  });

  test("a `retiredWriter` claim above `processed_txn_seq` is refused", () => {
    const { state, fence } = twoTerminalSlots();
    const retired = relayRetireWriter(
      state,
      scopeIn(state),
      { kind: "retire_writer", writerId: WRITER, writerFence: fence },
      NOW_MS,
    );
    const after = relayHandshake(
      retired.state,
      scopeIn(retired.state),
      { ...rotatedRequest(), retiredWriter: { writerId: WRITER, receiptAckSeq: 3 as DeviceTxnSeq } },
      "sess-over" as SessionId,
      NOW_MS,
    );

    assert.strictEqual(Number(writerIn(after.state).acknowledgedReceiptSeq), 0);
    assert.strictEqual(receiptCount(after.state), 2, "receipts for slots the relay has not terminalized were dropped");
  });

  test("the acknowledged prefix reopens the §3.11 receipt window", () => {
    const { state, fence } = twoTerminalSlots();
    assert.strictEqual(DEFAULT_WORLD_CONFIG.maxUnackedTerminalSlotsPerWriter, 2, "this case needs a full window");

    const blocked = push(state, 3, fence, 0);
    assert.strictEqual(blocked.response.kind, "push_protocol_error");
    assert.ok(
      blocked.response.kind === "push_protocol_error" && blocked.response.disposition === "receipt_window_full",
    );

    const acknowledged = shake(state, true, 2);
    assert.ok(acknowledged.response.writer !== null);
    const admitted = push(acknowledged.state, 3, acknowledged.response.writer.writerFence, 0);
    assert.strictEqual(admitted.response.kind, "push_receipt", "the window did not reopen on the delivered watermark");
  });
});
