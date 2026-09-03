/**
 * §7.5 / §7.6 / §7.7. A pending attempt authored while one schema generation
 * was current, refused `schema_generation_changed` once the relay's scope
 * has moved to a later one.
 *
 * §7.6 distinguishes this from a generation that was never issued. This
 * attempt was valid when authored and lost a race it can never win again,
 * because §7.7 forbids the generation moving backward, so the repair is a
 * new attempt at the same slot and the same attempt number, re-stamped to
 * the generation a later handshake granted
 * (`retryStaleSchemaGeneration`, `packages/weftdb/src/core/client/retry.ts`).
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  createClientProtocol,
  type ClientDurableState,
  type ClientState,
  type LocalMutationIntent,
  type PendingTransaction,
} from "../packages/weftdb/src/core/client/index.ts";
import { retryStaleSchemaGeneration } from "../packages/weftdb/src/core/client/retry.ts";
import {
  relayHandshake,
  relayPull,
  relayPush,
  type RelayState,
  type ScopeState,
} from "../packages/weftdb/src/core/relay/index.ts";

import type {
  AttemptNo,
  ClientEnvelope,
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  HandshakeRequest,
  HandshakeResponse,
  LocalTxnRecordId,
  LogicalIntentId,
  SchemaGeneration,
  SchemaHash,
  SchemaVersion,
  SemanticAttemptBody,
  SessionId,
  TxnId,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  attemptHashOf,
  canonical,
  DEFAULT_WORLD_CONFIG,
  demoAuthoringConfig,
  initialDurableState,
  initialRelayState,
  INITIAL_EPOCH,
  INITIAL_SCHEMA_GENERATION,
  LWW_FIELDS,
  encodeRowUid,
  relayConfigFrom,
  scopeOf,
  TABLE,
  UPGRADE_SCHEMA_HASH,
  UPGRADE_SCHEMA_VERSION,
} from "./world/world.fixtures.ts";

const CLIENT = "c1" as ClientId;
const WRITER = "w-c1" as WriterId;
const NOW_MS = 5_000;
const GEN_2 = 2 as SchemaGeneration;
const RELAY_CONFIG = relayConfigFrom(DEFAULT_WORLD_CONFIG);

const clientCore = createClientProtocol({ authoring: demoAuthoringConfig });

// ---------------------------------------------------------------------------
// §7.6 / §7.7 re-stamp, direct unit coverage of `retryStaleSchemaGeneration`.
// ---------------------------------------------------------------------------

function bodyAt(generation: SchemaGeneration, attemptNo: AttemptNo): SemanticAttemptBody {
  const rowUid = encodeRowUid(WRITER, 1 as CreatorRowSeq);
  return {
    protocolVersion: 1,
    writerId: WRITER,
    deviceTxnSeq: 1 as DeviceTxnSeq,
    txnId: "txn:1" as TxnId,
    attemptNo,
    authoredEpoch: INITIAL_EPOCH,
    authoredSchemaGeneration: generation,
    kind: "mutation",
    ops: [
      {
        kind: "create",
        table: TABLE,
        rowUid,
        creatorRowSeq: 1 as CreatorRowSeq,
        hlc: { wallMs: 1_000, logicalCounter: 0, writerId: WRITER },
      },
      {
        kind: "set",
        mode: "lww",
        table: TABLE,
        rowUid,
        field: LWW_FIELDS[0],
        value: canonical("v1"),
        hlc: { wallMs: 1_000, logicalCounter: 1, writerId: WRITER },
      },
    ],
  };
}

function txnWith(body: SemanticAttemptBody, slotState: PendingTransaction["slotState"]): PendingTransaction {
  return {
    localTxnRecordId: "L-1" as LocalTxnRecordId,
    logicalIntentId: "G-1" as LogicalIntentId,
    writerId: WRITER,
    deviceTxnSeq: body.deviceTxnSeq,
    txnId: body.txnId,
    attempts: [{ attemptNo: body.attemptNo, semanticBody: body, attemptHash: attemptHashOf(body) }],
    slotState,
    opMetadata:
      body.kind === "mutation"
        ? body.ops.map((_, opIndex) => ({ opIndex, baseValue: null, baseSource: { kind: "relay" as const } }))
        : [],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: null,
    explicitlyRecovered: false,
    withdrawnTo: null,
  };
}

function durableWith(txn: PendingTransaction): ClientDurableState {
  return {
    ...initialDurableState(CLIENT),
    nextDeviceTxnSeq: 2 as DeviceTxnSeq,
    pendingTransactions: { "L-1": txn },
  };
}

describe("retryStaleSchemaGeneration", () => {
  test("re-stamps the refused attempt number to the newly granted generation", () => {
    const body = bodyAt(INITIAL_SCHEMA_GENERATION, 0 as AttemptNo);
    const txn = txnWith(body, {
      kind: "unprocessed",
      currentAttemptNo: 0 as AttemptNo,
      latestEvaluatedAttemptNo: null,
    });
    const durable = durableWith(txn);

    const repaired = retryStaleSchemaGeneration(durable, "L-1", txn, GEN_2, demoAuthoringConfig);
    assert.ok(repaired !== null, "a newly known generation must trigger a repair");
    const record = repaired.pendingTransactions["L-1"];

    assert.equal(
      record.attempts.length,
      2,
      "the relay never bound attempt 0 (open_txn_id stayed null), so §3.8 lets the next one take any number",
    );
    const latest = record.attempts[record.attempts.length - 1];
    assert.equal(Number(latest.attemptNo), 1);
    assert.equal(Number(latest.semanticBody.authoredSchemaGeneration), Number(GEN_2));
    assert.deepEqual(
      latest.semanticBody.kind === "mutation" ? latest.semanticBody.ops : null,
      body.kind === "mutation" ? body.ops : null,
    );
    assert.notEqual(latest.attemptHash, txn.attempts[0].attemptHash);
    assert.deepEqual(record.slotState, {
      kind: "unprocessed",
      currentAttemptNo: 1 as AttemptNo,
      latestEvaluatedAttemptNo: null,
    });
  });

  test("is a no-op once the attempt already names the known generation", () => {
    const body = bodyAt(INITIAL_SCHEMA_GENERATION, 0 as AttemptNo);
    const txn = txnWith(body, {
      kind: "unprocessed",
      currentAttemptNo: 0 as AttemptNo,
      latestEvaluatedAttemptNo: null,
    });
    const durable = durableWith(txn);

    assert.strictEqual(
      retryStaleSchemaGeneration(durable, "L-1", txn, INITIAL_SCHEMA_GENERATION, demoAuthoringConfig),
      null,
    );
  });

  test("§3.8: reuses the number the relay's own binding still expects, never skipping one", () => {
    const body = bodyAt(INITIAL_SCHEMA_GENERATION, 3 as AttemptNo);
    const txn = txnWith(body, {
      kind: "unprocessed",
      currentAttemptNo: 3 as AttemptNo,
      latestEvaluatedAttemptNo: 2 as AttemptNo,
    });
    const durable = durableWith(txn);

    const repaired = retryStaleSchemaGeneration(durable, "L-1", txn, GEN_2, demoAuthoringConfig);
    assert.ok(repaired !== null);
    const record = repaired.pendingTransactions["L-1"];
    assert.equal(
      Number(record.attempts[record.attempts.length - 1].attemptNo),
      3,
      "a non-outcome refusal never advanced open_latest_attempt_no, so the successor is still 3",
    );
    assert.deepEqual(record.slotState, {
      kind: "unprocessed",
      currentAttemptNo: 3 as AttemptNo,
      latestEvaluatedAttemptNo: 2 as AttemptNo,
    });
  });

  test("re-stamps an abort's header the same way", () => {
    const mutation = bodyAt(INITIAL_SCHEMA_GENERATION, 0 as AttemptNo);
    const abortBody: SemanticAttemptBody = {
      protocolVersion: mutation.protocolVersion,
      writerId: mutation.writerId,
      deviceTxnSeq: mutation.deviceTxnSeq,
      txnId: mutation.txnId,
      attemptNo: mutation.attemptNo,
      authoredEpoch: mutation.authoredEpoch,
      authoredSchemaGeneration: mutation.authoredSchemaGeneration,
      kind: "abort",
      reason: "client_retry_limit_exhausted",
    };
    const txn = txnWith(abortBody, {
      kind: "unprocessed",
      currentAttemptNo: 0 as AttemptNo,
      latestEvaluatedAttemptNo: null,
    });
    const durable = durableWith(txn);

    const repaired = retryStaleSchemaGeneration(durable, "L-1", txn, GEN_2, demoAuthoringConfig);
    assert.ok(repaired !== null);
    const attempts = repaired.pendingTransactions["L-1"].attempts;
    const latest = attempts[attempts.length - 1];
    assert.equal(latest.semanticBody.kind, "abort");
    assert.equal(Number(latest.semanticBody.authoredSchemaGeneration), Number(GEN_2));
    assert.equal(
      latest.semanticBody.kind === "abort" ? latest.semanticBody.reason : null,
      "client_retry_limit_exhausted",
    );
  });
});

// ---------------------------------------------------------------------------
// End-to-end, the real client protocol against the real relay.
// ---------------------------------------------------------------------------

function scopeIn(relay: RelayState): ScopeState {
  const scope = scopeOf(relay);
  assert.ok(scope !== null && scope !== undefined, "the fixture built no scope");
  return scope;
}

function handshakeOut(state: ClientState): {
  readonly state: ClientState;
  readonly requestId: ClientEnvelope["requestId"];
  readonly body: HandshakeRequest;
} {
  const transition = clientCore.step(state, { kind: "wake_sync", nowMs: NOW_MS });
  const sends = transition.effects.filter((e) => e.kind === "send");
  assert.strictEqual(sends.length, 1, "a wake with no session should issue exactly one handshake");
  const envelope = sends[0].kind === "send" ? sends[0].envelope : null;
  assert.ok(envelope !== null && envelope.kind === "handshake_envelope");
  return { state: transition.state, requestId: envelope.requestId, body: envelope.body };
}

function handshake(
  relay: RelayState,
  client: ClientState,
  sessionId: string,
): {
  readonly relay: RelayState;
  readonly client: ClientState;
  readonly response: HandshakeResponse;
  readonly cascaded: readonly ClientEnvelope[];
} {
  const out = handshakeOut(client);
  const answered = relayHandshake(relay, scopeIn(relay), out.body, sessionId as SessionId, NOW_MS);
  const admitted = clientCore.step(out.state, {
    kind: "receive",
    nowMs: NOW_MS,
    envelope: { kind: "handshake_envelope", requestId: out.requestId, body: answered.response },
  });
  // §5.6: admitting the handshake immediately runs the sync loop again, so a
  // transmittable slot's push (and the pull behind it) go out in this same
  // step, before this helper's caller gets to look at anything.
  const cascaded = admitted.effects.filter((e) => e.kind === "send").map((e) => e.envelope);
  return { relay: answered.state, client: admitted.state, response: answered.response, cascaded };
}

/** Another device ships the next build first; this device is still offline. */
function rolloutTo(relay: RelayState, version: SchemaVersion, hash: SchemaHash): RelayState {
  const request: HandshakeRequest = {
    kind: "handshake",
    scopeId: scopeIn(relay).scopeId,
    installationId: "inst-upgraded" as never,
    schemaVersion: version,
    schemaHash: hash,
    cursorEpoch: null,
    lastRelaySeq: null,
    acquireWriterFence: false,
    writer: null,
    retiredWriter: null,
  };
  const answered = relayHandshake(relay, scopeIn(relay), request, "s-rollout" as SessionId, NOW_MS);
  assert.strictEqual(answered.response.disposition, "normal", "the rollout handshake was itself refused");
  return answered.state;
}

/**
 * Answers every envelope this client has already sent (`start`), plus every
 * envelope answering one of those cascades into (§5.6 always runs the sync
 * loop again after an admission), until nothing is outstanding.
 *
 * A push this section's bug leaves permanently refused never drains. Every
 * answered push reissues the identical refused body, so the queue never
 * empties, and the bound below is what turns that into a clean test failure
 * instead of a hang.
 */
function drain(
  relay: RelayState,
  client: ClientState,
  start: readonly ClientEnvelope[],
): { readonly relay: RelayState; readonly client: ClientState; readonly log: readonly string[] } {
  const log: string[] = [];
  const queue: ClientEnvelope[] = [...start];
  let iterations = 0;

  while (queue.length > 0) {
    iterations += 1;
    assert.ok(iterations < 50, "did not drain: the writer looks permanently stuck");
    const envelope = queue.shift() as ClientEnvelope;

    if (envelope.kind === "handshake_envelope") {
      const answered = relayHandshake(
        relay,
        scopeIn(relay),
        envelope.body,
        `s-drain-${iterations}` as SessionId,
        NOW_MS,
      );
      relay = answered.state;
      const admitted = clientCore.step(client, {
        kind: "receive",
        nowMs: NOW_MS,
        envelope: { kind: "handshake_envelope", requestId: envelope.requestId, body: answered.response },
      });
      client = admitted.state;
      log.push(`handshake:${answered.response.disposition}`);
      for (const e of admitted.effects) if (e.kind === "send") queue.push(e.envelope);
      continue;
    }

    const scope = scopeIn(relay);
    if (envelope.body.kind === "push") {
      const outcome = relayPush(relay, scope, envelope.body, RELAY_CONFIG, NOW_MS);
      relay = outcome.state;
      const admitted = clientCore.step(client, {
        kind: "receive",
        nowMs: NOW_MS,
        envelope: {
          kind: "session_envelope",
          scopeId: envelope.scopeId,
          sessionId: envelope.sessionId,
          requestId: envelope.requestId,
          body: outcome.response,
        },
      });
      client = admitted.state;
      log.push(
        outcome.response.kind === "push_protocol_error"
          ? `push:${outcome.response.disposition}`
          : `push:${outcome.response.kind}`,
      );
      for (const e of admitted.effects) if (e.kind === "send") queue.push(e.envelope);
      continue;
    }

    if (envelope.body.kind === "pull") {
      const response = relayPull(relay, scope, envelope.body);
      const admitted = clientCore.step(client, {
        kind: "receive",
        nowMs: NOW_MS,
        envelope: {
          kind: "session_envelope",
          scopeId: envelope.scopeId,
          sessionId: envelope.sessionId,
          requestId: envelope.requestId,
          body: response,
        },
      });
      client = admitted.state;
      log.push(`pull:${response.disposition ?? "ok"}`);
      for (const e of admitted.effects) if (e.kind === "send") queue.push(e.envelope);
      continue;
    }

    throw new Error(`drain does not model this request kind: ${envelope.body.kind}`);
  }

  return { relay, client, log };
}

const intent: LocalMutationIntent = {
  ops: [
    { kind: "create", table: TABLE },
    {
      kind: "set",
      target: { kind: "created", opIndex: 0 },
      field: LWW_FIELDS[0],
      value: canonical("authored-offline"),
      mode: "lww",
    },
  ],
};

describe("§7.6 / §7.7 a writer wedged behind a stale authored_schema_generation", () => {
  test("upgrading the build alone does not clear it, but the re-stamp does", () => {
    let relay = initialRelayState(NOW_MS);
    let client = clientCore.hydrate(initialDurableState(CLIENT));

    const authored = clientCore.step(client, { kind: "local_mutation", intent, nowMs: NOW_MS });
    assert.ok(authored.mutationCommit !== undefined, "§2.12 accepts the write");
    client = authored.state;
    const recordId = Object.keys(client.durable.pendingTransactions)[0];
    assert.equal(
      Number(client.durable.pendingTransactions[recordId].attempts[0].semanticBody.authoredSchemaGeneration),
      Number(INITIAL_SCHEMA_GENERATION),
    );

    relay = rolloutTo(relay, UPGRADE_SCHEMA_VERSION, UPGRADE_SCHEMA_HASH);

    client = clientCore.hydrate({
      ...client.durable,
      schemaVersion: UPGRADE_SCHEMA_VERSION,
      schemaHash: UPGRADE_SCHEMA_HASH,
    });
    const round1 = handshake(relay, client, "s-1");
    relay = round1.relay;
    client = round1.client;

    assert.equal(round1.response.disposition, "normal", "the upgraded build matches the scope's new selection");
    assert.notEqual(
      Number(client.durable.schemaGeneration),
      Number(INITIAL_SCHEMA_GENERATION),
      "the handshake granted the newer generation",
    );
    assert.ok(client.durable.writerFence !== null, "a push needs the fence this handshake acquired");
    assert.equal(
      Number(client.durable.pendingTransactions[recordId].attempts[0].semanticBody.authoredSchemaGeneration),
      Number(INITIAL_SCHEMA_GENERATION),
      "§2.4 fixed the generation at authoring time; the upgrade alone does not touch it",
    );

    const drained = drain(relay, client, round1.cascaded);
    client = drained.client;

    assert.ok(
      drained.log.includes("push:schema_generation_changed"),
      `the relay never refused the stale generation: ${drained.log.join(", ")}`,
    );
    assert.ok(
      drained.log.includes("push:push_receipt"),
      `the re-stamped attempt never landed, so the writer is still bricked: ${drained.log.join(", ")}`,
    );
    assert.ok(
      drained.log.indexOf("push:schema_generation_changed") < drained.log.indexOf("push:push_receipt"),
      "the receipt must follow the refusal it repairs, not precede it",
    );

    const record = client.durable.pendingTransactions[recordId];
    assert.ok(record !== undefined, "the record settled out of pendingTransactions entirely");
    assert.notEqual(record.slotState.kind, "unprocessed", "the winning attempt reached the relay's evaluation");
    const won = record.attempts[record.attempts.length - 1];
    assert.notEqual(
      Number(won.semanticBody.authoredSchemaGeneration),
      Number(INITIAL_SCHEMA_GENERATION),
      "the attempt that landed named the generation the handshake granted, not the stale one",
    );
  });
});
