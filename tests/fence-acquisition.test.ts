/**
 * §3.4, §3.7, §7.5. `handshakeNeedsFence` decides whether a handshake asks the
 * relay to acquire a writer fence. Table-driven: each clause is built in
 * isolation against a baseline where none of the others hold.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  emptyEphemeralState,
  handshakeNeedsFence,
  type ClientDurableState,
  type ClientState,
  type PendingTransaction,
  type RecoveryClassification,
} from "../packages/weftdb/src/core/client/index.ts";

import type {
  AttemptNo,
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  LocalTxnRecordId,
  LogicalIntentId,
  SchemaRefusal,
  SemanticAttemptBody,
  TxnId,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  attemptHashOf,
  canonical,
  encodeRowUid,
  initialDurableState,
  LWW_FIELDS,
  TABLE,
} from "./world/world.fixtures.ts";

const CLIENT = "c1" as ClientId;
const WRITER = "w-c1" as WriterId;
const REFUSAL: SchemaRefusal = "schema_mismatch";

function bodyAt(seq: number, writerId: WriterId = WRITER): SemanticAttemptBody {
  const durable = initialDurableState(CLIENT);
  return {
    protocolVersion: 1,
    writerId,
    deviceTxnSeq: seq as DeviceTxnSeq,
    txnId: `txn:${seq}` as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: durable.writerEpoch as NonNullable<typeof durable.writerEpoch>,
    authoredSchemaGeneration: durable.schemaGeneration as NonNullable<typeof durable.schemaGeneration>,
    kind: "mutation",
    ops: [
      {
        kind: "set",
        mode: "lww",
        table: TABLE,
        rowUid: encodeRowUid(writerId, 1 as CreatorRowSeq),
        field: LWW_FIELDS[0],
        value: canonical(`v${seq}`),
        hlc: { wallMs: 2_000 + seq, logicalCounter: 0, writerId },
      },
    ],
  };
}

/** An ordinary unprocessed slot of `WRITER`, eligible to transmit unless overridden. */
function slot(
  seq: number,
  overrides: Partial<Pick<PendingTransaction, "writerId" | "recoveryClassification" | "withdrawnTo">> = {},
): PendingTransaction {
  const writerId = overrides.writerId ?? WRITER;
  const body = bodyAt(seq, writerId);
  return {
    localTxnRecordId: `L-${seq}` as LocalTxnRecordId,
    logicalIntentId: `G-${seq}` as LogicalIntentId,
    writerId,
    deviceTxnSeq: seq as DeviceTxnSeq,
    txnId: body.txnId,
    attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: body, attemptHash: attemptHashOf(body) }],
    slotState: { kind: "unprocessed", currentAttemptNo: 0 as AttemptNo, latestEvaluatedAttemptNo: null },
    opMetadata: [{ opIndex: 0, baseValue: null, baseSource: { kind: "relay" } }],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: overrides.recoveryClassification ?? null,
    explicitlyRecovered: false,
    withdrawnTo: overrides.withdrawnTo ?? null,
  };
}

/**
 * Nothing pending, clock blocked. §7.5 genesis, §2.1 genesis and §3.13/§3.17
 * are all absent, and the blocked clock keeps the final clause's `!authoringPaused`
 * disjunct false too, so this is the one state where no clause holds.
 */
function baseline(durable: Partial<ClientDurableState> = {}): ClientState {
  return {
    durable: { ...initialDurableState(CLIENT), blockedClock: true, ...durable },
    ephemeral: emptyEphemeralState(),
  };
}

describe("§3.4, §3.7, §7.5 handshakeNeedsFence", () => {
  test("no clause holding refuses a fence", () => {
    assert.equal(handshakeNeedsFence(baseline()), false);
  });

  test("§3.13 step 2: a status scan in progress acquires a fence alone", () => {
    const state: ClientState = {
      ...baseline(),
      ephemeral: { ...emptyEphemeralState(), statusScan: { pending: ["L-1"], fence: null } },
    };
    assert.equal(handshakeNeedsFence(state), true);
  });

  test("§3.17 step 1 / §3.7: a diverged writer acquires a fence alone", () => {
    const state = baseline({
      pendingTransactions: {
        "L-1": slot(1, { recoveryClassification: "proven_unprocessed" as RecoveryClassification }),
      },
    });
    assert.equal(handshakeNeedsFence(state), true);
  });

  test("§2.1 genesis: no confirmed epoch acquires a fence alone", () => {
    const state = baseline({ writerEpoch: null });
    assert.equal(handshakeNeedsFence(state), true);
  });

  test("§7.5 genesis: no negotiated schema generation acquires a fence alone", () => {
    const state = baseline({ schemaGeneration: null });
    assert.equal(handshakeNeedsFence(state), true);
  });

  test("a transmittable slot acquires a fence alone, clock blocked and nothing else pending", () => {
    const state = baseline({ pendingTransactions: { "L-1": slot(1) } });
    assert.equal(handshakeNeedsFence(state), true);
  });

  test("an ordinary unblocked handshake acquires a fence with nothing pending", () => {
    const state = baseline({ blockedClock: false });
    assert.equal(handshakeNeedsFence(state), true);
  });

  test("§7.6: a schema refusal vetoes the §7.5 genesis clause", () => {
    const state = baseline({ schemaGeneration: null, schemaRefusal: REFUSAL });
    assert.equal(handshakeNeedsFence(state), false);
  });

  test("§7.6: a schema refusal vetoes a transmittable slot even unblocked", () => {
    const state = baseline({
      blockedClock: false,
      schemaRefusal: REFUSAL,
      pendingTransactions: { "L-1": slot(1) },
    });
    assert.equal(handshakeNeedsFence(state), false);
  });

  test("§3.13's status scan takes priority over a §7.6 schema refusal", () => {
    const state: ClientState = {
      durable: { ...baseline().durable, schemaRefusal: REFUSAL },
      ephemeral: { ...emptyEphemeralState(), statusScan: { pending: ["L-1"], fence: null } },
    };
    assert.equal(handshakeNeedsFence(state), true);
  });

  test("§3.7 divergence takes priority over a §7.6 schema refusal", () => {
    const state = baseline({
      schemaRefusal: REFUSAL,
      pendingTransactions: {
        "L-1": slot(1, { recoveryClassification: "proven_unprocessed" as RecoveryClassification }),
      },
    });
    assert.equal(handshakeNeedsFence(state), true);
  });

  test("§2.1 genesis takes priority over a §7.6 schema refusal", () => {
    const state = baseline({
      writerEpoch: null,
      schemaRefusal: REFUSAL,
    });
    assert.equal(handshakeNeedsFence(state), true);
  });
});
