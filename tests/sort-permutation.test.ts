/**
 * The sort permutation property, from `notes/mutation-survivors.md`'s
 * "Cross-cutting: iteration order is free". Two runs over the same durable
 * state, with the underlying record's key insertion order permuted, must
 * produce identical output. Eight `.sort()` calls exist only to guarantee
 * this, since `Object.keys` order is not itself a durable-state property.
 *
 * Covers `core.ts::sweepWithdrawnSlots`, `core.ts::sweepDoomedSlots`,
 * `mutation.ts::pendingCreateOf`, `mutation.ts::heldCreateOf`,
 * `mutation.ts::pendingFieldSource`, `mutation.ts::authorHeldIntent`,
 * `retry.ts::repairClockSkew`, `retry.ts::reconcileRetryables`.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  authorHeldIntent,
  authorLocalMutation,
  createClientProtocol,
  fieldKeyOf,
  heldIntentKeys,
  rowKeyOf,
  type ClientAuthoringConfig,
  type ClientDurableState,
  type HeldIntent,
  type HeldRowIdentity,
  type LocalMutationIntent,
  type PendingTransaction,
  type QuarantinedIntent,
  type RecoveryClassification,
  type SlotState,
} from "../packages/weftdb/src/core/client/index.ts";
import { reconcileRetryables, repairClockSkew } from "../packages/weftdb/src/core/client/retry.ts";

import type {
  AttemptNo,
  AttemptReceipt,
  CreatorRowSeq,
  DeviceTxnSeq,
  Hlc,
  LocalTxnRecordId,
  LogicalIntentId,
  PendingValueSource,
  RelaySeq,
  Revision,
  RowAddress,
  SemanticAttemptBody,
  TxnId,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  attemptHashOf,
  canonical,
  demoAuthoringConfig,
  DEFAULT_WORLD_CONFIG,
  encodeRowUid,
  initialDurableState,
  INITIAL_EPOCH,
  INITIAL_SCHEMA_GENERATION,
  LWW_FIELDS,
  SCOPE_ID,
  TABLE,
} from "./world/world.fixtures.ts";

import type { ClientId } from "../packages/weftdb/src/core/protocol/index.ts";

const CLIENT = "c1" as ClientId;
const BASE = initialDurableState(CLIENT);
const WRITER = BASE.writerId;
const FIELD = LWW_FIELDS[0];
const CONFIG: ClientAuthoringConfig = demoAuthoringConfig;
const NOW_MS = 5_000;

/** Builds a `Record` with keys inserted in exactly the order given. */
function inOrder<T>(entries: readonly (readonly [string, T])[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of entries) out[k] = v;
  return out;
}

/** The same key/value pairs, physically inserted in the opposite order. */
function reversed<T>(entries: readonly (readonly [string, T])[]): Record<string, T> {
  return inOrder([...entries].reverse());
}

function hlcAt(wallMs: number, writerId: WriterId, logicalCounter = 0): Hlc {
  return { wallMs, logicalCounter, writerId };
}

/** A single-op mutation body, either one `create` or one `set` on `FIELD`. */
function bodyFor(
  writerId: WriterId,
  deviceTxnSeq: number,
  op:
    | { readonly kind: "create"; readonly rowSeq: number }
    | { readonly kind: "set"; readonly rowUid: ReturnType<typeof encodeRowUid>; readonly hlc: Hlc },
): SemanticAttemptBody {
  const header = {
    protocolVersion: 1 as const,
    writerId,
    deviceTxnSeq: deviceTxnSeq as DeviceTxnSeq,
    txnId: `txn:${String(writerId)}:${deviceTxnSeq}` as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: INITIAL_EPOCH,
    authoredSchemaGeneration: INITIAL_SCHEMA_GENERATION,
  };
  if (op.kind === "create") {
    const rowUid = encodeRowUid(writerId, op.rowSeq as CreatorRowSeq);
    return {
      ...header,
      kind: "mutation",
      ops: [
        {
          kind: "create",
          table: TABLE,
          rowUid,
          creatorRowSeq: op.rowSeq as CreatorRowSeq,
          hlc: hlcAt(1_000 + deviceTxnSeq, writerId),
        },
      ],
    };
  }
  return {
    ...header,
    kind: "mutation",
    ops: [
      { kind: "set", mode: "lww", table: TABLE, rowUid: op.rowUid, field: FIELD, value: canonical("x"), hlc: op.hlc },
    ],
  };
}

function unprocessedTxn(params: {
  readonly id: string;
  readonly writerId: WriterId;
  readonly deviceTxnSeq: number;
  readonly body: SemanticAttemptBody;
  readonly withdrawnTo?: QuarantinedIntent["reason"] | null;
  readonly recoveryClassification?: RecoveryClassification | null;
}): PendingTransaction {
  return {
    localTxnRecordId: params.id as LocalTxnRecordId,
    logicalIntentId: `intent:${params.id}` as LogicalIntentId,
    writerId: params.writerId,
    deviceTxnSeq: params.deviceTxnSeq as DeviceTxnSeq,
    txnId: params.body.txnId,
    attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: params.body, attemptHash: attemptHashOf(params.body) }],
    slotState: { kind: "unprocessed", currentAttemptNo: 0 as AttemptNo, latestEvaluatedAttemptNo: null },
    opMetadata: [{ opIndex: 0, baseValue: null, baseSource: null }],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: params.recoveryClassification ?? null,
    explicitlyRecovered: false,
    withdrawnTo: params.withdrawnTo ?? null,
  };
}

function retryableClockSkewTxn(params: {
  readonly id: string;
  readonly writerId: WriterId;
  readonly deviceTxnSeq: number;
  readonly relayNowMs: number;
}): PendingTransaction {
  const body = bodyFor(params.writerId, params.deviceTxnSeq, { kind: "create", rowSeq: params.deviceTxnSeq });
  const receipt: AttemptReceipt = {
    scopeId: SCOPE_ID,
    writerId: params.writerId,
    deviceTxnSeq: params.deviceTxnSeq as DeviceTxnSeq,
    txnId: body.txnId,
    attemptNo: 0 as AttemptNo,
    attemptHash: attemptHashOf(body),
    outcomeEpoch: INITIAL_EPOCH,
    terminal: false,
    outcome: {
      kind: "clock_skew",
      relayNowMs: params.relayNowMs,
      maximumAcceptedWallMs: params.relayNowMs + DEFAULT_WORLD_CONFIG.maxClockSkewMs,
      offendingOpIndexes: [0],
    },
    outcomeRelaySeq: 1 as RelaySeq,
  };
  const slotState: SlotState = {
    kind: "retryable",
    currentAttemptNo: 0 as AttemptNo,
    latestEvaluatedAttemptNo: 0 as AttemptNo,
    receipt,
  };
  return {
    localTxnRecordId: params.id as LocalTxnRecordId,
    logicalIntentId: `intent:${params.id}` as LogicalIntentId,
    writerId: params.writerId,
    deviceTxnSeq: params.deviceTxnSeq as DeviceTxnSeq,
    txnId: body.txnId,
    attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: body, attemptHash: receipt.attemptHash }],
    slotState,
    opMetadata: [{ opIndex: 0, baseValue: null, baseSource: null }],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: null,
    explicitlyRecovered: false,
    withdrawnTo: null,
  };
}

const clientCore = createClientProtocol({ authoring: demoAuthoringConfig });

function wake(durable: ClientDurableState): ClientDurableState {
  return clientCore.step(clientCore.hydrate(durable), { kind: "wake_sync", nowMs: NOW_MS }).state.durable;
}

describe("the sort permutation property", () => {
  describe("core.ts::sweepWithdrawnSlots", () => {
    test("which slot is aborted does not depend on pendingTransactions insertion order", () => {
      const entries: readonly (readonly [string, PendingTransaction])[] = [
        [
          "A",
          unprocessedTxn({
            id: "A",
            writerId: WRITER,
            deviceTxnSeq: 5,
            body: bodyFor(WRITER, 5, { kind: "create", rowSeq: 5 }),
            withdrawnTo: "other",
          }),
        ],
        [
          "B",
          unprocessedTxn({
            id: "B",
            writerId: WRITER,
            deviceTxnSeq: 2,
            body: bodyFor(WRITER, 2, { kind: "create", rowSeq: 2 }),
            withdrawnTo: "other",
          }),
        ],
      ];

      const forward = wake({ ...BASE, pendingTransactions: inOrder(entries) });
      const backward = wake({ ...BASE, pendingTransactions: reversed(entries) });

      assert.deepStrictEqual(forward, backward);
      // §2.3: the earliest writer-sequence slot goes first, so "B" (seq 2)
      // is the one that moved to an abort body, regardless of insertion order.
      assert.equal(forward.pendingTransactions["B"].attempts.at(-1)?.semanticBody.kind, "abort");
      assert.equal(forward.pendingTransactions["A"].attempts.at(-1)?.semanticBody.kind, "mutation");
    });
  });

  describe("core.ts::sweepDoomedSlots", () => {
    test("which slot is aborted does not depend on pendingTransactions insertion order", () => {
      const oldWriter = "w-old" as WriterId;
      const rowA = encodeRowUid(oldWriter, 5 as CreatorRowSeq);
      const rowB = encodeRowUid(oldWriter, 2 as CreatorRowSeq);
      const entries: readonly (readonly [string, PendingTransaction])[] = [
        [
          "A",
          unprocessedTxn({
            id: "A",
            writerId: oldWriter,
            deviceTxnSeq: 5,
            body: bodyFor(oldWriter, 5, { kind: "set", rowUid: rowA, hlc: hlcAt(1_005, oldWriter) }),
            recoveryClassification: "proven_unprocessed",
          }),
        ],
        [
          "B",
          unprocessedTxn({
            id: "B",
            writerId: oldWriter,
            deviceTxnSeq: 2,
            body: bodyFor(oldWriter, 2, { kind: "set", rowUid: rowB, hlc: hlcAt(1_002, oldWriter) }),
            recoveryClassification: "proven_unprocessed",
          }),
        ],
      ];

      const forward = wake({ ...BASE, pendingTransactions: inOrder(entries) });
      const backward = wake({ ...BASE, pendingTransactions: reversed(entries) });

      assert.deepStrictEqual(forward, backward);
      assert.equal(forward.pendingTransactions["B"].attempts.at(-1)?.semanticBody.kind, "abort");
      assert.equal(forward.pendingTransactions["A"].attempts.at(-1)?.semanticBody.kind, "mutation");
    });
  });

  describe("retry.ts::reconcileRetryables", () => {
    test("which retryable slot is repaired first does not depend on insertion order", () => {
      const writerC = "w-c" as WriterId;
      const writerD = "w-d" as WriterId;
      const entries: readonly (readonly [string, PendingTransaction])[] = [
        ["C", retryableClockSkewTxn({ id: "C", writerId: writerC, deviceTxnSeq: 1, relayNowMs: NOW_MS })],
        ["D", retryableClockSkewTxn({ id: "D", writerId: writerD, deviceTxnSeq: 1, relayNowMs: NOW_MS })],
      ];
      const durableFor = (pendingTransactions: Record<string, PendingTransaction>): ClientDurableState => ({
        ...BASE,
        pendingTransactions,
      });

      const forward = reconcileRetryables(durableFor(inOrder(entries)), CONFIG, DEFAULT_WORLD_CONFIG.maxClockSkewMs);
      const backward = reconcileRetryables(durableFor(reversed(entries)), CONFIG, DEFAULT_WORLD_CONFIG.maxClockSkewMs);

      assert.ok(forward !== null && backward !== null);
      assert.deepStrictEqual(forward, backward);
      // Lexicographically "C" sorts first, so it is the one repaired.
      assert.equal(forward.pendingTransactions["C"].attempts.length, 2);
      assert.equal(forward.pendingTransactions["D"].attempts.length, 1);
    });
  });

  describe("mutation.ts::authorHeldIntent", () => {
    function unresolvableIntent(): LocalMutationIntent {
      const row: RowAddress = { table: TABLE, rowUid: encodeRowUid("nobody" as WriterId, 1 as CreatorRowSeq) };
      return {
        ops: [{ kind: "set", target: { kind: "row", row }, field: FIELD, value: canonical("x"), mode: "lww" }],
      };
    }

    function held(id: string, acceptedAtRevision: number): HeldIntent {
      return {
        localTxnRecordId: id as LocalTxnRecordId,
        logicalIntentId: `intent:${id}` as LogicalIntentId,
        intent: unresolvableIntent(),
        reservedRows: [],
        acceptedAtRevision: acceptedAtRevision as Revision,
      };
    }

    test("which held intent is drained first does not depend on insertion order", () => {
      const entries: readonly (readonly [string, HeldIntent])[] = [
        ["later-accepted", held("later-accepted", 5)],
        ["earlier-accepted", held("earlier-accepted", 2)],
      ];

      const forward = authorHeldIntent({ ...BASE, heldIntents: inOrder(entries) }, CONFIG, NOW_MS);
      const backward = authorHeldIntent({ ...BASE, heldIntents: reversed(entries) }, CONFIG, NOW_MS);

      assert.ok(forward !== null && backward !== null);
      assert.deepStrictEqual(forward, backward);
      // The earliest-accepted intent is authored (and here, unresolvable, so
      // quarantined) first, regardless of insertion order.
      assert.deepStrictEqual(Object.keys(forward.durable.quarantine), ["earlier-accepted"]);
      assert.ok(forward.durable.heldIntents["later-accepted"] !== undefined);
    });
  });

  describe("retry.ts::repairClockSkew", () => {
    test("the causal HLC assigned to each suffix member does not depend on insertion order", () => {
      const skewedId = "skewed";
      const laterId = "later";
      const skewed = retryableClockSkewTxn({ id: skewedId, writerId: WRITER, deviceTxnSeq: 1, relayNowMs: NOW_MS });
      const later = unprocessedTxn({
        id: laterId,
        writerId: WRITER,
        deviceTxnSeq: 2,
        body: bodyFor(WRITER, 2, { kind: "create", rowSeq: 2 }),
      });
      const entries: readonly (readonly [string, PendingTransaction])[] = [
        [laterId, later],
        [skewedId, skewed],
      ];
      const durableFor = (pendingTransactions: Record<string, PendingTransaction>): ClientDurableState => ({
        ...BASE,
        pendingTransactions,
      });

      const forward = repairClockSkew(
        durableFor(inOrder(entries)),
        skewedId,
        CONFIG,
        DEFAULT_WORLD_CONFIG.maxClockSkewMs,
      );
      const backward = repairClockSkew(
        durableFor(reversed(entries)),
        skewedId,
        CONFIG,
        DEFAULT_WORLD_CONFIG.maxClockSkewMs,
      );

      assert.ok(forward !== null && forward !== "blocked" && backward !== null && backward !== "blocked");
      assert.deepStrictEqual(forward, backward);
      // §6.4: the skewed slot is stamped ahead of the floor first (writer-
      // sequence order), so it always receives logical counter 0.
      const skewedOp = forward.durable.pendingTransactions[skewedId].attempts.at(-1)?.semanticBody;
      const laterOp = forward.durable.pendingTransactions[laterId].attempts.at(-1)?.semanticBody;
      assert.ok(skewedOp?.kind === "mutation" && laterOp?.kind === "mutation");
      assert.equal(skewedOp.ops[0].hlc.logicalCounter, 0);
      assert.equal(laterOp.ops[0].hlc.logicalCounter, 1);
    });
  });

  describe("mutation.ts::pendingFieldSource", () => {
    test("a tied exact-base ancestor does not depend on pendingTransactions insertion order", () => {
      const rowUid = encodeRowUid(WRITER, 1 as CreatorRowSeq);
      const row: RowAddress = { table: TABLE, rowUid };
      const tiedHlc = hlcAt(2_000, WRITER);

      const txnAt = (id: string, deviceTxnSeq: number): PendingTransaction =>
        unprocessedTxn({
          id,
          writerId: WRITER,
          deviceTxnSeq,
          body: bodyFor(WRITER, deviceTxnSeq, { kind: "set", rowUid, hlc: tiedHlc }),
        });
      const entries: readonly (readonly [string, PendingTransaction])[] = [
        ["P", txnAt("P", 1)],
        ["Q", txnAt("Q", 2)],
      ];

      const intent: LocalMutationIntent = {
        ops: [
          {
            kind: "set",
            target: { kind: "row", row },
            field: FIELD,
            value: canonical("rebased"),
            mode: "exact_base",
          },
        ],
      };
      const durableFor = (pendingTransactions: Record<string, PendingTransaction>): ClientDurableState => ({
        ...BASE,
        shadow: {
          ...BASE.shadow,
          rows: {
            [rowKeyOf(row)]: {
              scopeId: SCOPE_ID,
              ...row,
              relaySeq: 0 as RelaySeq,
              liveness: { state: "live", hlc: tiedHlc },
            },
          },
        },
        pendingTransactions,
      });

      const forward = authorLocalMutation(durableFor(inOrder(entries)), intent, CONFIG, NOW_MS);
      const backward = authorLocalMutation(durableFor(reversed(entries)), intent, CONFIG, NOW_MS);

      assert.ok(forward !== null && backward !== null);
      assert.deepStrictEqual(forward, backward);
      // The tie is broken by scanning `pendingTransactions` in sorted key
      // order, so "P" (sorts before "Q") always wins it.
      const authored = forward.durable.pendingTransactions[String(forward.commit.localTxnRecordId)];
      const source = authored.opMetadata[0].baseSource as PendingValueSource;
      assert.ok(source.kind === "pending");
      assert.equal(String(source.localTxnRecordId), "P");
    });
  });

  describe("mutation.ts::pendingCreateOf (order-invariant by construction)", () => {
    test("permuting pendingTransactions insertion order never changes which row resolves", () => {
      const rowUid = encodeRowUid(WRITER, 9 as CreatorRowSeq);
      const row: RowAddress = { table: TABLE, rowUid };
      const creator = unprocessedTxn({
        id: "creator",
        writerId: WRITER,
        deviceTxnSeq: 1,
        body: bodyFor(WRITER, 1, { kind: "create", rowSeq: 9 }),
      });
      const unrelated = unprocessedTxn({
        id: "unrelated",
        writerId: WRITER,
        deviceTxnSeq: 2,
        body: bodyFor(WRITER, 2, { kind: "create", rowSeq: 2 }),
      });
      const entries: readonly (readonly [string, PendingTransaction])[] = [
        ["creator", creator],
        ["unrelated", unrelated],
      ];

      const intent: LocalMutationIntent = {
        ops: [{ kind: "set", target: { kind: "row", row }, field: FIELD, value: canonical("v"), mode: "lww" }],
      };
      const durableFor = (pendingTransactions: Record<string, PendingTransaction>): ClientDurableState => ({
        ...BASE,
        pendingTransactions,
      });

      const forward = authorLocalMutation(durableFor(inOrder(entries)), intent, CONFIG, NOW_MS);
      const backward = authorLocalMutation(durableFor(reversed(entries)), intent, CONFIG, NOW_MS);

      assert.ok(forward !== null && backward !== null);
      assert.deepStrictEqual(forward, backward);
    });
  });

  describe("mutation.ts::heldCreateOf (order-invariant by construction)", () => {
    test("permuting heldIntents insertion order never changes which row resolves", () => {
      const rowUid = encodeRowUid(WRITER, 3 as CreatorRowSeq);
      const row: RowAddress = { table: TABLE, rowUid };
      const reservation: HeldRowIdentity = { opIndex: 0, rowUid, creatorRowSeq: 3 as CreatorRowSeq, writerId: WRITER };
      const creator: HeldIntent = {
        localTxnRecordId: "held-creator" as LocalTxnRecordId,
        logicalIntentId: "intent:held-creator" as LogicalIntentId,
        intent: { ops: [{ kind: "create", table: TABLE }] },
        reservedRows: [reservation],
        acceptedAtRevision: 1 as Revision,
      };
      const setter: HeldIntent = {
        localTxnRecordId: "held-setter" as LocalTxnRecordId,
        logicalIntentId: "intent:held-setter" as LogicalIntentId,
        intent: {
          ops: [{ kind: "set", target: { kind: "row", row }, field: FIELD, value: canonical("v"), mode: "lww" }],
        },
        reservedRows: [],
        acceptedAtRevision: 2 as Revision,
      };
      const entries: readonly (readonly [string, HeldIntent])[] = [
        ["held-creator", creator],
        ["held-setter", setter],
      ];

      const forward = heldIntentKeys({ ...BASE, heldIntents: inOrder(entries) });
      const backward = heldIntentKeys({ ...BASE, heldIntents: reversed(entries) });

      assert.deepStrictEqual(forward, backward);
      assert.ok(forward.rows.has(rowKeyOf(row)));
      assert.ok(forward.fields.has(fieldKeyOf({ ...row, field: FIELD })));
    });
  });
});
