/**
 * Per §2.12, §3.17 and §6.3, a held `create` accepted while migration is
 * warranted (§3.17) can stay unreserved past migration completion when a
 * second, independent pause (§2.12) is already active (§6.3 blocked clock
 * backed by a real clock-skew receipt). Row identity allocated only at
 * authoring time per §2.12's writer-migration exception. Authoring waits on
 * every pause clearing together per `authoringPaused`.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  authoringPaused,
  createClientProtocol,
  freshAttempts,
  freshMutationBody,
  freshSlotState,
  migrationWarranted,
  type ClientDurableState,
  type EmittedHlc,
  type LocalMutationIntent,
  type PendingTransaction,
} from "../packages/weftdb/src/core/client/index.ts";
import type {
  AttemptReceipt,
  DeviceTxnSeq,
  LocalTxnRecordId,
  LogicalIntentId,
  RelaySeq,
  RowUid,
  TxnId,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import { demoAuthoringConfig, initialDurableState, LWW_FIELDS, TABLE, canonical } from "./world/world.fixtures.ts";

const NOW_MS = 5_000;
const CLIENT = "c1" as import("../packages/weftdb/src/core/protocol/index.ts").ClientId;

const clientCore = createClientProtocol({ authoring: demoAuthoringConfig });

const intent: LocalMutationIntent = {
  ops: [
    { kind: "create", table: TABLE },
    {
      kind: "set",
      target: { kind: "created", opIndex: 0 },
      field: LWW_FIELDS[0],
      value: canonical("held-under-migration"),
      mode: "lww",
    },
  ],
};

/** A durable state carrying one unresolved record §3.17 must recover. */
function withDivergedWriter(durable: ClientDurableState): ClientDurableState {
  const body = freshMutationBody({
    writerId: durable.writerId,
    deviceTxnSeq: durable.nextDeviceTxnSeq,
    txnId: "txn:old:1" as TxnId,
    authoredEpoch: durable.writerEpoch!,
    ops: [],
    preceding: null,
  });
  const diverged: PendingTransaction = {
    localTxnRecordId: "ltr:old:1" as LocalTxnRecordId,
    logicalIntentId: "intent:old:1" as LogicalIntentId,
    writerId: durable.writerId,
    deviceTxnSeq: durable.nextDeviceTxnSeq,
    txnId: "txn:old:1" as TxnId,
    attempts: freshAttempts(body, demoAuthoringConfig),
    slotState: freshSlotState(),
    opMetadata: [],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: "proven_unprocessed",
    explicitlyRecovered: false,
    withdrawnTo: null,
  };
  return {
    ...durable,
    nextDeviceTxnSeq: ((durable.nextDeviceTxnSeq as number) + 1) as DeviceTxnSeq,
    pendingTransactions: { ...durable.pendingTransactions, [String(diverged.localTxnRecordId)]: diverged },
  };
}

describe("§2.12/§3.17/§6.3 a held create outlives its migration under a second pause", () => {
  test("the create is held with no reservation while §3.17 is warranted", () => {
    const durable = withDivergedWriter(initialDurableState(CLIENT));
    assert.ok(migrationWarranted(durable), "the fixture must actually warrant §3.17 recovery");

    const state = clientCore.hydrate(durable);
    const transition = clientCore.step(state, { kind: "local_mutation", intent, nowMs: NOW_MS });

    assert.ok(transition.mutationCommit !== undefined, "§2.12 accepts the write, never refuses it");
    assert.strictEqual(transition.mutationCommit.incarnation, null, "a held record has no protocol incarnation");
    assert.strictEqual(
      transition.mutationCommit.createdRowUids.length,
      0,
      "§3.17: the replacement writer is unminted, so no uid can be reserved yet",
    );
    assert.strictEqual(Object.keys(transition.state.durable.heldIntents).length, 1);
    assert.deepEqual(
      Object.keys(transition.state.durable.overlay.rows),
      [],
      "§3.17 exception: a create with no reservation shows nothing, unlike every other §2.12 pause",
    );
  });

  test("it stays unreserved once §3.17 resolves, if a §6.3 blocked clock is also active", () => {
    const durable = withDivergedWriter(initialDurableState(CLIENT));
    const held = clientCore.step(clientCore.hydrate(durable), {
      kind: "local_mutation",
      intent,
      nowMs: NOW_MS,
    }).state.durable;

    // §3.17 steps 6 and 8 by hand. The replacement writer holds a clock-skew
    // receipt whose repair is blocked, so `blockedClock` survives a wake.
    const REPLACEMENT = "w-c1-next" as WriterId;
    const relayNowMs = 100;
    const receipt: AttemptReceipt = {
      scopeId: held.scopeId,
      writerId: REPLACEMENT,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "txn:skewed:1" as TxnId,
      attemptNo: 0 as AttemptReceipt["attemptNo"],
      attemptHash: "hash:skewed" as AttemptReceipt["attemptHash"],
      outcomeEpoch: held.writerEpoch!,
      terminal: false,
      outcome: {
        kind: "clock_skew",
        relayNowMs,
        maximumAcceptedWallMs: relayNowMs,
        offendingOpIndexes: [0],
      },
      outcomeRelaySeq: 1 as RelaySeq,
    };
    const skewedBody = freshMutationBody({
      writerId: REPLACEMENT,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "txn:skewed:1" as TxnId,
      authoredEpoch: held.writerEpoch!,
      ops: [
        {
          kind: "set",
          mode: "lww",
          table: TABLE,
          rowUid: `${REPLACEMENT}#1` as RowUid,
          field: LWW_FIELDS[0],
          value: canonical("z"),
          hlc: { wallMs: 40, logicalCounter: 0, writerId: REPLACEMENT } as EmittedHlc,
        },
      ],
      preceding: null,
    });
    const skewed: PendingTransaction = {
      localTxnRecordId: "ltr:skewed:1" as LocalTxnRecordId,
      logicalIntentId: "intent:skewed:1" as LogicalIntentId,
      writerId: REPLACEMENT,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "txn:skewed:1" as TxnId,
      attempts: freshAttempts(skewedBody, demoAuthoringConfig),
      slotState: {
        kind: "retryable",
        currentAttemptNo: 0 as AttemptReceipt["attemptNo"],
        latestEvaluatedAttemptNo: 0 as AttemptReceipt["attemptNo"],
        receipt,
      },
      opMetadata: [{ opIndex: 0, baseValue: null, baseSource: null }],
      rebaseAttempts: 0,
      skewAttempts: 0,
      recoveryClassification: null,
      explicitlyRecovered: false,
      withdrawnTo: null,
    };

    const migrated: ClientDurableState = {
      ...held,
      writerId: REPLACEMENT,
      nextDeviceTxnSeq: 2 as DeviceTxnSeq,
      pendingTransactions: { [String(skewed.localTxnRecordId)]: skewed },
      observedHlcFloor: { wallMs: relayNowMs + 60_000 + 1, logicalCounter: 0, writerId: "relay" as WriterId },
      blockedClock: true,
    };
    assert.ok(!migrationWarranted(migrated), "the replacement writer carries no diverged record of its own");

    const migratedState = clientCore.hydrate(migrated);
    assert.ok(
      authoringPaused(migratedState),
      "§6.3's blocked clock keeps authoring paused after §3.17 itself has finished",
    );

    const woken = clientCore.step(migratedState, { kind: "wake_sync", nowMs: NOW_MS });
    assert.strictEqual(
      woken.state.durable.blockedClock,
      true,
      "the backing clock-skew receipt is still unrepaired, so the flag survives the wake's reconciliation",
    );
    assert.deepEqual(
      Object.keys(woken.state.durable.pendingTransactions),
      ["ltr:skewed:1"],
      "authoring may not run while any §2.12 pause remains, migration included",
    );
    assert.strictEqual(
      Object.keys(woken.state.durable.heldIntents).length,
      1,
      "the create is still held, and still unreserved: it was never authored",
    );

    // The clock unblocks (relay time moves forward, §6.6); nothing else
    // about the migration needs to happen twice.
    const cleared = clientCore.hydrate({
      ...woken.state.durable,
      observedHlcFloor: { wallMs: relayNowMs + 1, logicalCounter: 0, writerId: "relay" as WriterId },
    });
    assert.ok(
      authoringPaused(cleared),
      "the stored flag has not yet been re-derived, so authoring is still paused before this wake",
    );

    const drained = clientCore.step(cleared, { kind: "wake_sync", nowMs: NOW_MS });
    assert.strictEqual(drained.state.durable.blockedClock, false, "the repair clears the flag on this wake");
    assert.deepEqual(
      Object.keys(drained.state.durable.heldIntents),
      [],
      "§2.12 drains the queue once every pause clears",
    );
    assert.deepEqual(
      Object.keys(drained.state.durable.pendingTransactions).sort(),
      ["ltr:c1:hold:0", "ltr:skewed:1"],
      "the held create is now authored, beside the repaired skewed slot",
    );
    const authored = drained.state.durable.pendingTransactions["ltr:c1:hold:0"];
    const authoredBody = authored.attempts[authored.attempts.length - 1].semanticBody;
    assert.strictEqual(authoredBody.kind, "mutation");
    assert.ok(authoredBody.kind === "mutation");
    const createdOp = authoredBody.ops[0];
    assert.strictEqual(createdOp.kind, "create");
    assert.ok(
      String(createdOp.kind === "create" ? createdOp.rowUid : "").startsWith(REPLACEMENT),
      "§2.7: row identity comes from the replacement writer's namespace, minted only now",
    );
    assert.ok(
      Object.values(drained.state.durable.overlay.rows).some(
        (row) => createdOp.kind === "create" && row.rowUid === createdOp.rowUid && row.liveness === "live",
      ),
      "the row becomes visible exactly when it is authored (§2.12)",
    );
  });
});
