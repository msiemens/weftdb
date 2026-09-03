/**
 * §2.3 / §3.19. A slot whose intent is withdrawn before the relay evaluated
 * it.
 *
 * §2.3 allocates `device_txn_seq` when the local mutation commits, so a
 * record that leaves before its slot is terminal takes a sequence number with
 * it. Nothing can fill that number, and the relay refuses every later slot
 * `missing_predecessor` for as long as the writer lives.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  ackCandidateFor,
  createClientProtocol,
  earliestTransmittableSlot,
  finalizeTerminals,
  type ClientDurableState,
  type ClientState,
  type PendingTransaction,
} from "../packages/weftdb/src/core/client/index.ts";
import { abortWithdrawnSlot } from "../packages/weftdb/src/core/client/retry.ts";
import { writerKey, type WriterState } from "../packages/weftdb/src/core/relay/index.ts";
import { INVARIANTS_FOR_TESTING } from "./world/world.invariants.ts";
import type { WorldState } from "./world/world.ts";

import type {
  AttemptNo,
  AttemptReceipt,
  CreatorRowSeq,
  DeviceTxnSeq,
  LocalTxnRecordId,
  LogicalIntentId,
  RelaySeq,
  SemanticAttemptBody,
  TxnId,
  WriterFence,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  attemptHashOf,
  canonical,
  createInitialWorld,
  demoAuthoringConfig,
  EXACT_FIELDS,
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
const ROW = encodeRowUid(WRITER, 1 as CreatorRowSeq);
const clientCore = createClientProtocol({ authoring: demoAuthoringConfig });

const recordId = (seq: number): string => `L-${seq}`;

function bodyFor(seq: number, exactBase: boolean): SemanticAttemptBody {
  const hlc = { wallMs: 2_000 + seq, logicalCounter: 0, writerId: WRITER };
  return {
    protocolVersion: 1,
    writerId: WRITER,
    deviceTxnSeq: seq as DeviceTxnSeq,
    txnId: `txn:${seq}` as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: INITIAL_EPOCH,
    authoredSchemaGeneration: INITIAL_SCHEMA_GENERATION,
    kind: "mutation",
    ops: exactBase
      ? [
          {
            kind: "set",
            mode: "exact_base",
            table: TABLE,
            rowUid: ROW,
            field: EXACT_FIELDS[0],
            value: canonical(`prose v${seq}`),
            hlc,
            base: { kind: "absent" },
          },
        ]
      : [
          {
            kind: "set",
            mode: "lww",
            table: TABLE,
            rowUid: ROW,
            field: LWW_FIELDS[0],
            value: canonical(`v${seq}`),
            hlc,
          },
        ],
  };
}

function rejectedReceipt(body: SemanticAttemptBody): AttemptReceipt {
  return {
    scopeId: SCOPE_ID,
    writerId: WRITER,
    deviceTxnSeq: body.deviceTxnSeq,
    txnId: body.txnId,
    attemptNo: 0 as AttemptNo,
    attemptHash: attemptHashOf(body),
    outcomeEpoch: INITIAL_EPOCH,
    terminal: true,
    outcome: { kind: "rejected", disposition: "missing_row", failedOpIndex: 0, detail: null },
    outcomeRelaySeq: 1 as RelaySeq,
  };
}

function abortedReceipt(body: SemanticAttemptBody, attemptNo: AttemptNo): AttemptReceipt {
  return {
    scopeId: SCOPE_ID,
    writerId: WRITER,
    deviceTxnSeq: body.deviceTxnSeq,
    txnId: body.txnId,
    attemptNo,
    attemptHash: attemptHashOf(body),
    outcomeEpoch: INITIAL_EPOCH,
    terminal: true,
    outcome: { kind: "aborted", reason: "withdrawn_intent" },
    outcomeRelaySeq: 2 as RelaySeq,
  };
}

function recordFor(
  seq: number,
  shape: { readonly rejected?: boolean; readonly dependsOn?: string },
): PendingTransaction {
  const dependsOn = shape.dependsOn ?? null;
  const body = bodyFor(seq, dependsOn !== null);
  return {
    localTxnRecordId: recordId(seq) as LocalTxnRecordId,
    logicalIntentId: `G-${seq}` as LogicalIntentId,
    writerId: WRITER,
    deviceTxnSeq: seq as DeviceTxnSeq,
    txnId: body.txnId,
    attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: body, attemptHash: attemptHashOf(body) }],
    slotState:
      shape.rejected === true
        ? { kind: "terminal_awaiting_cursor", terminalAttemptNo: 0 as AttemptNo, receipt: rejectedReceipt(body) }
        : { kind: "unprocessed", currentAttemptNo: 0 as AttemptNo, latestEvaluatedAttemptNo: null },
    opMetadata: [
      {
        opIndex: 0,
        baseValue: null,
        baseSource:
          dependsOn === null
            ? { kind: "relay" }
            : { kind: "pending", localTxnRecordId: dependsOn as LocalTxnRecordId, opIndex: 0 },
      },
    ],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: null,
    explicitlyRecovered: false,
    withdrawnTo: null,
  };
}

/**
 * Slot 1 holds a terminal rejection the cursor has reached, slot 2 is
 * authored against one of slot 1's ops (§2.13) and the relay has never seen
 * it, slot 3 is ordinary unsent work behind them.
 */
function beforeFinalize(): ClientDurableState {
  return {
    ...initialDurableState(CLIENT),
    nextDeviceTxnSeq: 4 as DeviceTxnSeq,
    lastRelaySeq: 9 as RelaySeq,
    pendingTransactions: {
      [recordId(1)]: recordFor(1, { rejected: true }),
      [recordId(2)]: recordFor(2, { dependsOn: recordId(1) }),
      [recordId(3)]: recordFor(3, {}),
    },
  };
}

function slotOf(durable: ClientDurableState, seq: number): PendingTransaction | undefined {
  return durable.pendingTransactions[recordId(seq)];
}

describe("§2.13 cascade over a slot the relay has not evaluated", () => {
  test("the dependent keeps its slot, marked for quarantine, with its PENDING base repointed", () => {
    const settled = finalizeTerminals(beforeFinalize());

    assert.ok(settled.quarantine[recordId(1)] !== undefined, "§5.19 did not quarantine the rejected transaction");
    const dependent = slotOf(settled, 2);
    assert.ok(
      dependent !== undefined,
      "the dependent left with a consumed sequence number: §2.3 refuses every later slot for ever",
    );
    assert.strictEqual(dependent.withdrawnTo, "lineage_uncertain");
    assert.strictEqual(
      dependent.opMetadata[0].baseSource?.kind,
      "relay",
      "§3.19 cannot abort a record another one PENDING-names, so the withdrawal must repoint its own bases",
    );
    assert.ok(slotOf(settled, 3) !== undefined, "later work was dropped rather than left behind the abort");
  });

  test("a chain of withdrawn slots can each be aborted", () => {
    const chained: ClientDurableState = {
      ...beforeFinalize(),
      pendingTransactions: {
        [recordId(1)]: recordFor(1, { rejected: true }),
        [recordId(2)]: recordFor(2, { dependsOn: recordId(1) }),
        [recordId(3)]: recordFor(3, { dependsOn: recordId(2) }),
      },
    };
    const settled = finalizeTerminals(chained);

    for (const seq of [2, 3]) {
      const record = slotOf(settled, seq);
      assert.ok(record !== undefined, `slot ${seq} left with its sequence number consumed`);
      assert.strictEqual(record.withdrawnTo, "lineage_uncertain");
      // §3.19 waits while a dependent names one of this record's ops. Both
      // records dropped their own references as they were withdrawn, so
      // neither is waiting on the other.
      assert.ok(
        abortWithdrawnSlot(settled, recordId(seq), record, demoAuthoringConfig) !== null,
        `slot ${seq} could not be aborted, so the writer never moves again`,
      );
    }
  });

  test("the withdrawn slot is not acknowledged before the relay has terminalized it", () => {
    const settled = finalizeTerminals(beforeFinalize());
    assert.strictEqual(
      Number(ackCandidateFor(settled)),
      1,
      "§3.11 requires receipt_ack_seq <= processed_txn_seq, and the relay has not evaluated slot 2",
    );
  });

  test("its mutation is not transmitted, and its abort is", () => {
    const settled = finalizeTerminals(beforeFinalize());
    const held = earliestTransmittableSlot(settled);
    assert.strictEqual(
      Number(held?.deviceTxnSeq ?? 0),
      3,
      "the withdrawn record's mutation was still selected for transmission",
    );

    const withAbort = abortWithdrawnSlot(
      settled,
      recordId(2),
      slotOf(settled, 2) as PendingTransaction,
      demoAuthoringConfig,
    );
    assert.ok(withAbort !== null, "no abort was authored for the withdrawn slot");
    const authored = slotOf(withAbort, 2) as PendingTransaction;
    const body = authored.attempts[authored.attempts.length - 1].semanticBody;
    assert.strictEqual(body.kind, "abort");
    assert.strictEqual(
      Number(body.attemptNo),
      1,
      "§3.19 numbers the abort from the stored slot state, and attempt 0 was already authored",
    );
    assert.strictEqual(
      Number(earliestTransmittableSlot(withAbort)?.deviceTxnSeq ?? 0),
      2,
      "the abort has to reach the relay before the slots behind it",
    );
  });

  test("the abort's receipt quarantines the intent under the reason the withdrawal recorded", () => {
    const settled = finalizeTerminals(beforeFinalize());
    const withAbort = abortWithdrawnSlot(
      settled,
      recordId(2),
      slotOf(settled, 2) as PendingTransaction,
      demoAuthoringConfig,
    ) as ClientDurableState;
    const authored = slotOf(withAbort, 2) as PendingTransaction;
    const abortBody = authored.attempts[authored.attempts.length - 1].semanticBody;

    const answered: ClientDurableState = {
      ...withAbort,
      pendingTransactions: {
        ...withAbort.pendingTransactions,
        [recordId(2)]: {
          ...authored,
          slotState: {
            kind: "terminal_awaiting_cursor",
            terminalAttemptNo: abortBody.attemptNo,
            receipt: abortedReceipt(abortBody, abortBody.attemptNo),
          },
        },
      },
    };

    const done = finalizeTerminals(answered);
    assert.strictEqual(slotOf(done, 2), undefined);
    assert.strictEqual(
      done.quarantine[recordId(2)]?.reason,
      "lineage_uncertain",
      "§3.15's reason was replaced by the reason the slot happened to close under",
    );
    assert.strictEqual(Number(ackCandidateFor(done)), 2, "the acknowledged prefix did not become dense again");
  });

  test("one wake authors the abort through the ordinary client step", () => {
    const state = clientCore.hydrate(finalizeTerminals(beforeFinalize()));
    const after = clientCore.step(state, { kind: "wake_sync", nowMs: 5_000 });
    const authored = slotOf(after.state.durable, 2) as PendingTransaction;
    assert.strictEqual(
      authored.attempts[authored.attempts.length - 1].semanticBody.kind,
      "abort",
      "a wake left the withdrawn slot open, so every later slot stays refused",
    );
  });
});

describe("inv_no_writer_sequence_hole [§2.3, §3.19]", () => {
  function worldWith(durable: ClientDurableState, processedTxnSeq: number): WorldState {
    const base = createInitialWorld((d) => clientCore.hydrate(d), [CLIENT]);
    const writer: WriterState = {
      scopeId: SCOPE_ID,
      writerId: WRITER,
      installationId: durable.installationId,
      epoch: INITIAL_EPOCH,
      processedTxnSeq: processedTxnSeq as DeviceTxnSeq,
      acknowledgedReceiptSeq: 0 as DeviceTxnSeq,
      maxCreatedRowSeq: 0 as CreatorRowSeq,
      fence: 1 as WriterFence,
      status: "active",
      lastSeenRelayMs: base.nowMs,
      openSlot: null,
    };
    const client: ClientState = { ...base.clients[String(CLIENT)], durable };
    return {
      ...base,
      clients: { ...base.clients, [String(CLIENT)]: client },
      relay: { ...base.relay, writers: { [writerKey(SCOPE_ID, WRITER)]: writer } },
    };
  }

  test("fires on a slot consumed by a record that left, with later work behind it", () => {
    const settled = finalizeTerminals(beforeFinalize());
    const dropped: ClientDurableState = {
      ...settled,
      pendingTransactions: { [recordId(3)]: slotOf(settled, 3) as PendingTransaction },
    };
    const failure = INVARIANTS_FOR_TESTING.inv_no_writer_sequence_hole.check(worldWith(dropped, 1));
    assert.ok(failure !== null, "the invariant did not fire on an unfillable hole");
    assert.match(failure.detail, /consumed and unterminalized/);
  });

  test("holds while the withdrawn record keeps the slot for its abort", () => {
    const settled = finalizeTerminals(beforeFinalize());
    assert.strictEqual(INVARIANTS_FOR_TESTING.inv_no_writer_sequence_hole.check(worldWith(settled, 1)), null);
  });
});

/**
 * §8.33's second clause, on the case the invariant above cannot see. The
 * withdrawn record was the writer's last one, so no slot sits above the hole
 * and the numbers the client consumed are all there is to read the rule from.
 */
describe("inv_converged [§1.3, §2.3, §5.14, §8.33]", () => {
  /** Quiescent, with the cursor at the relay's own sequence and one floor. */
  function quiescentWorld(durable: ClientDurableState): WorldState {
    const base = createInitialWorld((d) => clientCore.hydrate(d), [CLIENT]);
    const scope = base.relay.scopes[String(SCOPE_ID)];
    const writer: WriterState = {
      scopeId: SCOPE_ID,
      writerId: WRITER,
      installationId: durable.installationId,
      epoch: INITIAL_EPOCH,
      processedTxnSeq: 1 as DeviceTxnSeq,
      acknowledgedReceiptSeq: 0 as DeviceTxnSeq,
      maxCreatedRowSeq: 0 as CreatorRowSeq,
      fence: 1 as WriterFence,
      status: "active",
      lastSeenRelayMs: base.nowMs,
      openSlot: null,
    };
    const client: ClientState = { ...base.clients[String(CLIENT)], durable };
    return {
      ...base,
      clients: { ...base.clients, [String(CLIENT)]: client },
      relay: {
        ...base.relay,
        scopes: { [String(SCOPE_ID)]: { ...scope, relaySeq: durable.lastRelaySeq } },
        writers: { [writerKey(SCOPE_ID, WRITER)]: writer },
      },
    };
  }

  /** Slot 1 rejected and reached by the cursor, slot 2 authored on its ops. */
  function lastSlotWithdrawn(): ClientDurableState {
    return finalizeTerminals({
      ...beforeFinalize(),
      nextDeviceTxnSeq: 3 as DeviceTxnSeq,
      pendingTransactions: {
        [recordId(1)]: recordFor(1, { rejected: true }),
        [recordId(2)]: recordFor(2, { dependsOn: recordId(1) }),
      },
    });
  }

  test("fires on a consumed slot no record holds, with no later slot to read it from", () => {
    const settled = lastSlotWithdrawn();
    const dropped: ClientDurableState = { ...settled, pendingTransactions: {} };

    assert.strictEqual(
      INVARIANTS_FOR_TESTING.inv_no_writer_sequence_hole.check(quiescentWorld(dropped)),
      null,
      "the slot-side reading of §2.3 is expected to be silent here; that is what this clause is for",
    );
    const failure = INVARIANTS_FOR_TESTING.inv_converged.check(quiescentWorld(dropped));
    assert.ok(failure !== null, "a quiescent client whose writer can never move again was reported converged");
    assert.match(failure.detail, /consumed slot 2 .* holds no record for it/);
  });

  test("holds while the withdrawn record keeps the slot for its abort", () => {
    assert.strictEqual(INVARIANTS_FOR_TESTING.inv_converged.check(quiescentWorld(lastSlotWithdrawn())), null);
  });
});
