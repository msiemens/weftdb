/**
 * §2.12 / §3.17 / §7.5. A held `create` accepted while a §3.17 migration is
 * warranted can stay unreserved past that migration's own completion when a
 * second, independent §2.12 pause (here, a §7.5 schema refusal) is already
 * active. Row identity for such a create is allocated only at authoring
 * time (§2.12's writer-migration exception), and authoring waits on every
 * pause clearing together (`authoringPaused`), a broader condition than
 * §3.17 alone.
 *
 * `world.search.ts`'s `w_quarantine_retry_exhausted` target and
 * `pnpm --filter weftdb fuzz --campaign broad` both reach this combination:
 * a client mid-§3.17-recovery also holding a schema refusal from an earlier
 * handshake. `DRAWS` below is the 74-draw trace `fuzz --campaign broad`
 * (seed 1) shrinks that reproduction to.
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
  type LocalMutationIntent,
  type PendingTransaction,
} from "../packages/weftdb/src/core/client/index.ts";
import type {
  DeviceTxnSeq,
  LocalTxnRecordId,
  LogicalIntentId,
  TxnId,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import { committedInitialWorld, committedInvariants, committedModel } from "./world/world.harness.ts";
import { runDraws } from "./world/world.run.ts";
import { formatRun } from "./world/world.run.ts";
import type { Draw } from "./world/world.arbitraries.ts";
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
    authoredSchemaGeneration: durable.schemaGeneration!,
    ops: [],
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

describe("§2.12/§3.17/§7.5 a held create outlives its migration under a second pause", () => {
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

  test("it stays unreserved once §3.17 resolves, if a §7.5 refusal is also active", () => {
    const durable = withDivergedWriter(initialDurableState(CLIENT));
    const held = clientCore.step(clientCore.hydrate(durable), {
      kind: "local_mutation",
      intent,
      nowMs: NOW_MS,
    }).state.durable;

    // §3.17 steps 6/8, by hand. The old writer retires, its recoverable set
    // leaves `pendingTransactions`, and a replacement writer starts at
    // sequence 1, while a §7.5 refusal from an earlier handshake is still
    // on record, independently of the migration this client also ran.
    const migrated: ClientDurableState = {
      ...held,
      writerId: "w-c1-next" as WriterId,
      nextDeviceTxnSeq: 1 as DeviceTxnSeq,
      pendingTransactions: {},
      schemaRefusal: "schema_mismatch",
    };
    assert.ok(!migrationWarranted(migrated), "the replacement writer carries no diverged record of its own");

    const migratedState = clientCore.hydrate(migrated);
    assert.ok(authoringPaused(migratedState), "§7.5's refusal keeps authoring paused after §3.17 itself has finished");

    const woken = clientCore.step(migratedState, { kind: "wake_sync", nowMs: NOW_MS });
    assert.strictEqual(
      Object.keys(woken.state.durable.pendingTransactions).length,
      0,
      "authoring may not run while any §2.12 pause remains, migration included",
    );
    assert.strictEqual(
      Object.keys(woken.state.durable.heldIntents).length,
      1,
      "the create is still held, and still unreserved: it was never authored",
    );

    // The refusal clears (a later handshake grants this build a generation
    // again); nothing else about the migration needs to happen twice.
    const cleared = clientCore.hydrate({ ...woken.state.durable, schemaRefusal: null });
    assert.ok(!authoringPaused(cleared), "no pause remains once the refusal is gone");

    const drained = clientCore.step(cleared, { kind: "wake_sync", nowMs: NOW_MS });
    assert.deepEqual(
      Object.keys(drained.state.durable.heldIntents),
      [],
      "§2.12 drains the queue once every pause clears",
    );
    assert.strictEqual(
      Object.keys(drained.state.durable.pendingTransactions).length,
      1,
      "the held create is now authored",
    );
    const authored = Object.values(drained.state.durable.pendingTransactions)[0];
    const authoredBody = authored.attempts[0].semanticBody;
    assert.strictEqual(authoredBody.kind, "mutation");
    assert.ok(authoredBody.kind === "mutation");
    const createdOp = authoredBody.ops[0];
    assert.strictEqual(createdOp.kind, "create");
    assert.ok(
      String(createdOp.kind === "create" ? createdOp.rowUid : "").startsWith("w-c1-next"),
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

/**
 * Pinned regression. `pnpm --filter weftdb fuzz 5 --campaign broad` (seed 1)
 * found a client mid-§3.17-recovery that also held a §7.5 refusal; its
 * `retire_writer` admission rotated the writer while the refusal was still
 * on record. `inv_held_intent_is_visible`'s reservation check excused only
 * an in-progress §3.17 migration, so it failed on the resulting held,
 * unreserved create even though nothing was lost. Shrunk from 134 to 74
 * draws; replay verified against `runDraws`.
 */
const DRAWS: readonly Draw[] = (
  [
    [964, 8, 4, 6],
    [322, 42, 49, 46],
    [70, 34, 43, 62],
    [895, 50, 23, 36],
    [185, 55, 43, 47],
    [167, 47, 16, 39],
    [879, 33, 9, 44],
    [677, 16, 32, 61],
    [962, 2, 55, 19],
    [49, 49, 9, 11],
    [122, 40, 39, 61],
    [786, 8, 0, 22],
    [981, 30, 38, 35],
    [9, 8, 44, 38],
    [731, 23, 40, 34],
    [616, 21, 8, 36],
    [39, 41, 29, 8],
    [705, 26, 58, 25],
    [525, 38, 49, 16],
    [227, 53, 16, 28],
    [309, 35, 39, 60],
    [868, 50, 52, 44],
    [64, 27, 5, 28],
    [885, 28, 37, 42],
    [118, 29, 27, 37],
    [234, 19, 55, 3],
    [322, 39, 7, 56],
    [856, 13, 49, 50],
    [259, 16, 15, 1],
    [464, 45, 10, 4],
    [713, 15, 20, 48],
    [69, 13, 6, 16],
    [730, 26, 12, 52],
    [993, 16, 37, 37],
    [856, 29, 2, 24],
    [149, 58, 3, 58],
    [583, 23, 3, 22],
    [336, 17, 23, 13],
    [797, 32, 22, 16],
    [31, 46, 55, 32],
    [91, 30, 3, 1],
    [387, 43, 47, 5],
    [74, 43, 56, 29],
    [856, 58, 59, 36],
    [882, 14, 7, 21],
    [569, 61, 2, 2],
    [219, 16, 18, 55],
    [493, 15, 21, 33],
    [498, 58, 7, 50],
    [363, 49, 26, 31],
    [200, 58, 15, 42],
    [341, 3, 34, 23],
    [630, 36, 41, 61],
    [889, 37, 16, 24],
    [687, 55, 25, 22],
    [931, 32, 61, 49],
    [354, 4, 59, 51],
    [961, 38, 54, 13],
    [348, 8, 15, 16],
    [220, 44, 2, 46],
    [868, 2, 60, 51],
    [871, 11, 14, 11],
    [206, 39, 35, 19],
    [597, 39, 54, 55],
    [590, 16, 62, 57],
    [585, 50, 13, 13],
    [327, 27, 30, 26],
    [466, 53, 20, 62],
    [802, 37, 18, 34],
    [371, 54, 19, 37],
    [632, 26, 31, 35],
    [8, 32, 38, 20],
    [507, 49, 43, 55],
    [501, 38, 4, 8],
  ] as const
).map(([pick, a, b, c]) => ({ pick, a, b, c }));

describe("§8 pinned regression: inv_held_intent_is_visible under migration + refusal", () => {
  test("the 74-draw fuzz witness raises no invariant or trace-theorem failure", () => {
    const result = runDraws(committedModel, committedInvariants, committedInitialWorld(), DRAWS);
    assert.strictEqual(result.firstFailureAt, -1, `expected no failure, got:\n${formatRun(result)}`);
  });
});
