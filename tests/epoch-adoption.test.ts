/**
 * §5.16 / §3.18. Which handshakes may move `shadowEpoch`.
 *
 * `admitHandshake` adopts the relay's epoch where the client holds nothing
 * that names an incarnation. A client at cursor zero can still hold plenty,
 * because authoring needs a confirmed epoch (§2.1) and no pull, so an attempt
 * stamped with the previous epoch, and a held intent about to be stamped with
 * it, both live there. Adopting under them skips §3.18 entirely, because
 * `admitSnapshot` decides on `response.epoch !== durable.shadowEpoch` and the
 * handshake has just made those equal.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  carrierOf,
  createClientProtocol,
  type ClientDurableState,
  type ClientState,
  type LocalMutationIntent,
  type PendingTransaction,
} from "../packages/weftdb/src/core/client/index.ts";
import { relayHandshake, type RelayState } from "../packages/weftdb/src/core/relay/index.ts";

import type {
  AttemptNo,
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  HandshakeRequest,
  HandshakeResponse,
  LocalTxnRecordId,
  LogicalIntentId,
  RelaySeq,
  RelayEnvelope,
  SemanticAttemptBody,
  SessionId,
  TombstoneSeq,
  TxnId,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  attemptHashOf,
  canonical,
  demoAuthoringConfig,
  genesisDurableState,
  initialDurableState,
  initialRelayState,
  INITIAL_EPOCH,
  INITIAL_SCHEMA_GENERATION,
  INITIAL_SCHEMA_HASH,
  LWW_FIELDS,
  encodeRowUid,
  SCOPE_ID,
  scopeOf,
  TABLE,
  UNNEGOTIATED_EPOCH,
} from "./world/world.fixtures.ts";
import { fieldKey } from "./world/world.ts";

const CLIENT = "c1" as ClientId;
const WRITER = "w-c1" as WriterId;
const REPLACEMENT_EPOCH = "E2" as Epoch;
const NOW_MS = 6_000;
const ROW = encodeRowUid(WRITER, 1 as CreatorRowSeq);

const clientCore = createClientProtocol({ authoring: demoAuthoringConfig });

function scopeIn(relay: RelayState) {
  const scope = scopeOf(relay);
  assert.ok(scope !== null && scope !== undefined, "the fixture built no scope");
  return scope;
}

/** A relay that registered this writer in E1 and has since been given a fresh epoch. */
function relayAfterEpochReplacement(): RelayState {
  const opened = relayHandshake(
    initialRelayState(NOW_MS),
    scopeIn(initialRelayState(NOW_MS)),
    {
      kind: "handshake",
      scopeId: SCOPE_ID,
      installationId: "inst-c1" as never,
      schemaVersion: scopeIn(initialRelayState(NOW_MS)).schemaVersion,
      schemaHash: INITIAL_SCHEMA_HASH,
      cursorEpoch: null,
      lastRelaySeq: null,
      acquireWriterFence: true,
      writer: {
        writerId: WRITER,
        writerEpoch: INITIAL_EPOCH,
        nextDeviceTxnSeq: 1 as DeviceTxnSeq,
        receiptAckSeq: 0 as DeviceTxnSeq,
      },
      retiredWriter: null,
    },
    "s-open" as SessionId,
    NOW_MS,
  );
  const scope = scopeIn(opened.state);
  return {
    ...opened.state,
    scopes: { ...opened.state.scopes, [String(SCOPE_ID)]: { ...scope, epoch: REPLACEMENT_EPOCH } },
  };
}

function bodyAtInitialEpoch(): SemanticAttemptBody {
  return {
    protocolVersion: 1,
    writerId: WRITER,
    deviceTxnSeq: 1 as DeviceTxnSeq,
    txnId: "txn:1" as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: INITIAL_EPOCH,
    authoredSchemaGeneration: INITIAL_SCHEMA_GENERATION,
    kind: "mutation",
    ops: [
      {
        kind: "set",
        mode: "lww",
        table: TABLE,
        rowUid: ROW,
        field: LWW_FIELDS[0],
        value: canonical("authored-in-E1"),
        hlc: { wallMs: 2_000, logicalCounter: 0, writerId: WRITER },
      },
    ],
  };
}

/** One unsent slot stamped in the epoch the relay has since replaced. */
function unsentInInitialEpoch(): PendingTransaction {
  const body = bodyAtInitialEpoch();
  return {
    localTxnRecordId: "L-1" as LocalTxnRecordId,
    logicalIntentId: "G-1" as LogicalIntentId,
    writerId: WRITER,
    deviceTxnSeq: 1 as DeviceTxnSeq,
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
 * A device that authored in E1 and never pulled, which is the whole of the
 * state: `lastRelaySeq` is 0 and the shadow is empty.
 */
function authoredButNeverPulled(): ClientDurableState {
  const durable = initialDurableState(CLIENT);
  return {
    ...durable,
    nextDeviceTxnSeq: 2 as DeviceTxnSeq,
    lastRelaySeq: 0 as RelaySeq,
    overlay: {
      fields: {
        [fieldKey({ table: TABLE, rowUid: ROW, field: LWW_FIELDS[0] })]: {
          table: TABLE,
          rowUid: ROW,
          field: LWW_FIELDS[0],
          value: canonical("authored-in-E1"),
        },
      },
      rows: {},
    },
    pendingTransactions: { "L-1": unsentInInitialEpoch() },
  };
}

interface Round {
  readonly relay: RelayState;
  readonly client: ClientState;
  readonly request: HandshakeRequest;
  readonly response: HandshakeResponse;
}

/** One handshake the client core itself issued, answered by the real relay. */
function handshake(relay: RelayState, client: ClientState, sessionId: string): Round {
  const woken = clientCore.step(client, { kind: "wake_sync", nowMs: NOW_MS });
  const sent = woken.effects.find((e) => e.kind === "send");
  assert.ok(sent !== undefined && sent.kind === "send" && sent.envelope.kind === "handshake_envelope");
  const request = sent.envelope.body;
  const answered = relayHandshake(relay, scopeIn(relay), request, sessionId as SessionId, NOW_MS);
  const admitted = clientCore.step(woken.state, {
    kind: "receive",
    nowMs: NOW_MS,
    envelope: { kind: "handshake_envelope", requestId: sent.envelope.requestId, body: answered.response },
  });
  return { relay: answered.state, client: admitted.state, request, response: answered.response };
}

/** The snapshot the client's own resync obligation asked for, answered empty. */
function answerSnapshot(client: ClientState, sessionId: string, epoch: Epoch): ClientState {
  const carrier = carrierOf(client.ephemeral, "snapshot");
  assert.ok(carrier !== null, "the client issued no snapshot, so §3.18 has no way to run");
  const envelope: RelayEnvelope = {
    kind: "session_envelope",
    scopeId: SCOPE_ID,
    sessionId: sessionId as SessionId,
    requestId: carrier.requestId,
    body: {
      kind: "snapshot",
      epoch,
      schemaGeneration: INITIAL_SCHEMA_GENERATION,
      schemaHash: INITIAL_SCHEMA_HASH,
      throughSeq: 12 as RelaySeq,
      tombstoneFloorSeq: 0 as TombstoneSeq,
      fields: [],
      rows: [],
    },
  };
  return clientCore.step(client, { kind: "receive", envelope, nowMs: NOW_MS }).state;
}

describe("§5.16 a handshake at cursor zero", () => {
  test("a client that has confirmed an epoch asks about it", () => {
    const round = handshake(relayAfterEpochReplacement(), clientCore.hydrate(authoredButNeverPulled()), "s1");

    assert.strictEqual(
      round.request.cursorEpoch,
      INITIAL_EPOCH,
      "§5.16 can only answer a question the client asked, and this client holds an attempt stamped in E1",
    );
    assert.strictEqual(round.response.disposition, "epoch_changed");
  });

  test("the shadow epoch does not move, and a snapshot is owed", () => {
    const round = handshake(relayAfterEpochReplacement(), clientCore.hydrate(authoredButNeverPulled()), "s1");
    const d = round.client.durable;

    assert.strictEqual(
      d.shadowEpoch,
      INITIAL_EPOCH,
      "the handshake took the relay's epoch, so `admitSnapshot` will see the epochs equal and §3.18 will never run",
    );
    assert.strictEqual(d.resyncRequired, true, "§5.16 makes a snapshot the only way back");
    assert.ok(d.pendingTransactions["L-1"] !== undefined);
  });

  test("§3.18 then disposes of the abandoned attempt and rotates the writer", () => {
    const round = handshake(relayAfterEpochReplacement(), clientCore.hydrate(authoredButNeverPulled()), "s1");
    const after = answerSnapshot(round.client, String(round.response.sessionId), REPLACEMENT_EPOCH).durable;

    assert.strictEqual(after.shadowEpoch, REPLACEMENT_EPOCH);
    assert.strictEqual(after.pendingTransactions["L-1"], undefined, "§3.18 left the E1 attempt in place");
    assert.strictEqual(
      after.quarantine["L-1"].reason,
      "lineage_uncertain",
      "§3.18 makes abandoned-epoch intent `historically_ambiguous` by construction, and §3.15 quarantines it",
    );
    assert.notStrictEqual(after.writerId, WRITER, "§3.18 step 3 opens a replacement writer");
    assert.strictEqual(after.writerEpoch, REPLACEMENT_EPOCH);
  });

  test("held intent is not stamped in the abandoned epoch either", () => {
    const durable: ClientDurableState = { ...authoredButNeverPulled(), pendingTransactions: {} };
    const intent: LocalMutationIntent = {
      ops: [{ kind: "create", table: TABLE }],
    };
    // Held while the writer is diverged, then flushed once §3.18 has run.
    const round = handshake(relayAfterEpochReplacement(), clientCore.hydrate(durable), "s1");
    const withIntent = clientCore.step(round.client, { kind: "local_mutation", intent, nowMs: NOW_MS }).state;
    const after = answerSnapshot(withIntent, String(round.response.sessionId), REPLACEMENT_EPOCH).durable;

    for (const [key, txn] of Object.entries(after.pendingTransactions)) {
      const body = txn.attempts[txn.attempts.length - 1]?.semanticBody;
      assert.notStrictEqual(
        body === undefined ? null : body.authoredEpoch,
        INITIAL_EPOCH,
        `record ${key} was stamped in the abandoned epoch, which §7.6 and §3.5 refuse for its whole life`,
      );
    }
  });
});

describe("§2.1 a genesis handshake still adopts", () => {
  test("a client that has never confirmed an epoch takes the relay's", () => {
    const round = handshake(initialRelayState(NOW_MS), clientCore.hydrate(genesisDurableState(CLIENT)), "s1");

    assert.strictEqual(round.request.cursorEpoch, null, "a placeholder epoch would be answered `epoch_changed`");
    assert.strictEqual(round.client.durable.shadowEpoch, INITIAL_EPOCH);
    assert.notStrictEqual(
      round.client.durable.shadowEpoch,
      UNNEGOTIATED_EPOCH,
      "the bootstrap placeholder survived a handshake that should have replaced it",
    );
    assert.strictEqual(round.client.durable.resyncRequired, false, "bootstrap should not owe a snapshot");
  });
});
