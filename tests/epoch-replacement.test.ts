/**
 * §3.18. What the client does once the replacement-epoch snapshot is admitted.
 *
 * The world model reaches this path, but it reaches it with the writer already
 * unusable, so nothing there distinguishes "keeps authoring under the invalid
 * writer" from "opens a replacement". These build the state that does.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  ackSeqOf,
  createClientProtocol,
  type ClientDurableState,
  type ClientState,
  type PendingTransaction,
} from "../packages/weftdb/src/core/client/index.ts";

import type {
  AttemptNo,
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  LocalTxnRecordId,
  LogicalIntentId,
  RelaySeq,
  RequestId,
  RelayEnvelope,
  SemanticAttemptBody,
  SessionId,
  TombstoneSeq,
  TxnId,
  WriterFence,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  attemptHashOf,
  canonical,
  demoAuthoringConfig,
  initialDurableState,
  INITIAL_EPOCH,
  INITIAL_SCHEMA_GENERATION,
  INITIAL_SCHEMA_HASH,
  LWW_FIELDS,
  encodeRowUid,
  SCOPE_ID,
  TABLE,
} from "./world/world.fixtures.ts";
import { fieldKey } from "./world/world.ts";

const CLIENT = "c1" as ClientId;
const WRITER = "w-c1" as WriterId;
const REPLACEMENT_EPOCH = "E2" as Epoch;
const SESSION = "s1" as SessionId;
const REQUEST = "req:1" as RequestId;
const ROW = encodeRowUid(WRITER, 1 as CreatorRowSeq);

const clientCore = createClientProtocol({ authoring: demoAuthoringConfig });

function bodyAt(epoch: Epoch, seq: number): SemanticAttemptBody {
  return {
    protocolVersion: 1,
    writerId: WRITER,
    deviceTxnSeq: seq as DeviceTxnSeq,
    txnId: `txn:${seq}` as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: epoch,
    authoredSchemaGeneration: INITIAL_SCHEMA_GENERATION,
    kind: "mutation",
    ops: [
      {
        kind: "set",
        mode: "lww",
        table: TABLE,
        rowUid: ROW,
        field: LWW_FIELDS[0],
        value: canonical(`v${seq}`),
        hlc: { wallMs: 2_000 + seq, logicalCounter: 0, writerId: WRITER },
      },
    ],
  };
}

function unresolvedAt(epoch: Epoch, seq: number): PendingTransaction {
  const body = bodyAt(epoch, seq);
  return {
    localTxnRecordId: `L-${seq}` as LocalTxnRecordId,
    logicalIntentId: `G-${seq}` as LogicalIntentId,
    writerId: WRITER,
    deviceTxnSeq: seq as DeviceTxnSeq,
    txnId: body.txnId,
    attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: body, attemptHash: attemptHashOf(body) }],
    slotState: { kind: "unprocessed", currentAttemptNo: 0 as AttemptNo, latestEvaluatedAttemptNo: null },
    opMetadata: [{ opIndex: 0, baseValue: null, baseSource: { kind: "relay" } }],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: null,
    explicitlyRecovered: false,
    withdrawnTo: null,
  };
}

/**
 * A device whose shadow is at the abandoned epoch, holding one unsent slot
 * stamped there and one stamped in the replacement epoch, which is what a
 * mutation accepted between the `epoch_changed` handshake and this snapshot
 * looks like.
 */
function beforeSnapshot(): ClientState {
  const durable: ClientDurableState = {
    ...initialDurableState(CLIENT),
    writerFence: 7 as WriterFence,
    nextDeviceTxnSeq: 3 as DeviceTxnSeq,
    nextCreatorRowSeq: 4 as CreatorRowSeq,
    receiptAckSeqs: {},
    lastRelaySeq: 9 as RelaySeq,
    overlay: {
      fields: {
        [fieldKey({ table: TABLE, rowUid: ROW, field: LWW_FIELDS[0] })]: {
          table: TABLE,
          rowUid: ROW,
          field: LWW_FIELDS[0],
          value: canonical("v2"),
        },
      },
      rows: {},
    },
    pendingTransactions: {
      "L-1": unresolvedAt(INITIAL_EPOCH, 1),
      "L-2": unresolvedAt(REPLACEMENT_EPOCH, 2),
    },
    resyncRequired: true,
  };
  return {
    durable,
    ephemeral: {
      ...clientCore.hydrate(durable).ephemeral,
      sessionId: SESSION,
      serverEpoch: REPLACEMENT_EPOCH,
      carriers: {
        snapshot: {
          kind: "snapshot",
          requestId: REQUEST,
          openedAtMs: 0,
          targetEpoch: REPLACEMENT_EPOCH,
          targetSchemaGeneration: INITIAL_SCHEMA_GENERATION,
        },
      },
    },
  };
}

const snapshotEnvelope: RelayEnvelope = {
  kind: "session_envelope",
  scopeId: SCOPE_ID,
  sessionId: SESSION,
  requestId: REQUEST,
  body: {
    kind: "snapshot",
    epoch: REPLACEMENT_EPOCH,
    schemaGeneration: INITIAL_SCHEMA_GENERATION,
    schemaHash: INITIAL_SCHEMA_HASH,
    throughSeq: 40 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    fields: [],
    rows: [],
  },
};

function afterSnapshot(): ClientDurableState {
  return clientCore.step(beforeSnapshot(), { kind: "receive", envelope: snapshotEnvelope, nowMs: 1_000 }).state.durable;
}

/**
 * The same device inside a §3.13 fenced scan, reading the status of its one
 * unsent slot after the relay's epoch was replaced under it.
 */
function duringStatusScan(): ClientState {
  const before = beforeSnapshot();
  const durable: ClientDurableState = {
    ...before.durable,
    pendingTransactions: { "L-1": unresolvedAt(INITIAL_EPOCH, 1) },
    nextDeviceTxnSeq: 2 as DeviceTxnSeq,
    resyncRequired: false,
  };
  return {
    durable,
    ephemeral: {
      ...before.ephemeral,
      statusScan: { pending: ["L-1"], fence: 7 as WriterFence },
      carriers: {
        txn_status: {
          kind: "txn_status",
          requestId: REQUEST,
          openedAtMs: 0,
          writerId: WRITER,
          deviceTxnSeq: 1 as DeviceTxnSeq,
        },
      },
    },
  };
}

describe("§3.13 a status read that reports an epoch reset", () => {
  test("leaves the slot in place, because nothing can terminalize it", () => {
    const after = clientCore.step(duringStatusScan(), {
      kind: "receive",
      nowMs: 1_000,
      envelope: {
        kind: "session_envelope",
        scopeId: SCOPE_ID,
        sessionId: SESSION,
        requestId: REQUEST,
        body: {
          kind: "txn_status",
          disposition: "unknown_after_epoch_reset",
          writerId: WRITER,
          deviceTxnSeq: 1 as DeviceTxnSeq,
        },
      },
    }).state.durable;

    assert.ok(
      after.pendingTransactions["L-1"] !== undefined,
      "§2.3: slot 1 is consumed and the relay has not terminalized it, so every later slot of w-c1 is refused missing_predecessor",
    );
    assert.strictEqual(after.quarantine["L-1"], undefined);
    assert.strictEqual(
      after.writerId,
      WRITER,
      "§3.18 supplies the replacement epoch with the snapshot, and a status read names no epoch",
    );
  });

  test("the replacement snapshot is what disposes of it", () => {
    const scanned = clientCore.step(duringStatusScan(), {
      kind: "receive",
      nowMs: 1_000,
      envelope: {
        kind: "session_envelope",
        scopeId: SCOPE_ID,
        sessionId: SESSION,
        requestId: REQUEST,
        body: {
          kind: "txn_status",
          disposition: "unknown_after_epoch_reset",
          writerId: WRITER,
          deviceTxnSeq: 1 as DeviceTxnSeq,
        },
      },
    }).state;
    const withCarrier: ClientState = {
      durable: scanned.durable,
      ephemeral: {
        ...scanned.ephemeral,
        sessionId: SESSION,
        statusScan: null,
        carriers: {
          snapshot: {
            kind: "snapshot",
            requestId: REQUEST,
            openedAtMs: 0,
            targetEpoch: REPLACEMENT_EPOCH,
            targetSchemaGeneration: INITIAL_SCHEMA_GENERATION,
          },
        },
      },
    };
    const after = clientCore.step(withCarrier, { kind: "receive", envelope: snapshotEnvelope, nowMs: 2_000 }).state
      .durable;

    assert.deepEqual(Object.keys(after.pendingTransactions), []);
    assert.strictEqual(after.quarantine["L-1"].reason, "lineage_uncertain");
    assert.notStrictEqual(after.writerId, WRITER);
  });
});

describe("§3.18 the client creates a fresh writer", () => {
  test("the replacement writer is a new identity whose sequence restarts at 1", () => {
    const durable = afterSnapshot();

    assert.notStrictEqual(
      durable.writerId,
      WRITER,
      "§3.18 step 3: the old writer is automatically invalid in the new epoch and may never author again",
    );
    assert.strictEqual(Number(durable.nextDeviceTxnSeq), 1, "§2.1 begins a new writer's sequence at 1");
    assert.strictEqual(Number(durable.nextCreatorRowSeq), 1, "§2.6 draws uids from the replacement's own namespace");
    assert.strictEqual(
      Number(ackSeqOf(durable, durable.writerId)),
      0,
      "§3.11 is per writer, and the relay knows this one at 0",
    );
    assert.deepEqual(
      Object.keys(durable.receiptAckSeqs),
      [String(durable.writerId)],
      "§5.17 leaves the abandoned writer's receipts as retained history, so its watermark has nowhere to go",
    );
    assert.strictEqual(durable.writerFence, null);
  });

  test("the replacement authors in the epoch the snapshot installed", () => {
    const durable = afterSnapshot();
    assert.strictEqual(
      durable.writerEpoch,
      REPLACEMENT_EPOCH,
      "§2.1: §3.18 supplies the new epoch, and an attempt stamped with the abandoned one is refused for its whole life",
    );
    assert.strictEqual(durable.shadowEpoch, REPLACEMENT_EPOCH);
  });

  test("no slot of the abandoned writer is left holding a sequence number", () => {
    const durable = afterSnapshot();
    for (const [id, txn] of Object.entries(durable.pendingTransactions)) {
      assert.fail(`record ${id} still holds slot ${String(txn.deviceTxnSeq)} of ${String(txn.writerId)}`);
    }
    // §3.18 step 2. The old-epoch slot reaches the inbox because nothing can
    // answer for it, and the replacement-epoch one because its writer can
    // never present it.
    assert.deepEqual(Object.keys(durable.quarantine).sort(), ["L-1", "L-2"]);
    assert.strictEqual(durable.quarantine["L-1"].reason, "lineage_uncertain");
    assert.strictEqual(durable.quarantine["L-2"].reason, "inbox");
  });

  test("the overlay entries that intent was holding are released (§8.21)", () => {
    const durable = afterSnapshot();
    assert.deepEqual(durable.overlay.fields, {}, "the snapshot holds no such field, so the optimistic value must go");
  });

  test("a mutation accepted after the replacement is authored under it", () => {
    const after = clientCore.step(beforeSnapshot(), {
      kind: "receive",
      envelope: snapshotEnvelope,
      nowMs: 1_000,
    }).state;
    const authored = clientCore.step(after, {
      kind: "local_mutation",
      nowMs: 2_000,
      intent: {
        ops: [{ kind: "create", table: TABLE }],
      },
    });
    const commit = authored.mutationCommit;
    assert.ok(commit !== undefined && commit.incarnation !== null, "the replacement writer could not author");
    assert.strictEqual(commit.incarnation.writerId, after.durable.writerId);
    assert.strictEqual(Number(commit.incarnation.deviceTxnSeq), 1);

    const record = authored.state.durable.pendingTransactions[String(commit.localTxnRecordId)];
    assert.ok(record !== undefined);
    assert.strictEqual(
      record.attempts[0].semanticBody.authoredEpoch,
      REPLACEMENT_EPOCH,
      "an attempt stamped with the abandoned epoch is refused for ever, and §2.3 refuses every slot behind it",
    );
  });
});
