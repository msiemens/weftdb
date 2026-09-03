/**
 * §5.22. `RelayRuntime.handle`/`gc` call `onAdvance` exactly when the scope's
 * `relaySeq` moved (`advancedScope`, `relay/runtime.ts`), which is the same
 * condition §4.1 allocates one under. A handshake, a terminal rejection, and
 * a GC sweep that purges nothing owe no notice; a commit and a purging sweep
 * owe exactly one.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  createRelayProtocol,
  emptyRelayState,
  InMemoryLinearizableStore,
  RelayRuntime,
  type AuthContext,
  type Authenticator,
  type RelayResponseSink,
  type SessionIdMinter,
} from "../packages/weftdb/src/relay/index.ts";

import type {
  AttemptNo,
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  HandshakeRequest,
  HandshakeResponse,
  InstallationId,
  PushRequest,
  PushResponse,
  RelayEnvelope,
  RequestId,
  ScopeId,
  SessionId,
  SessionRelayBody,
  TxnId,
  WriterFence,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  attemptHashOf,
  canonical,
  DEFAULT_WORLD_CONFIG,
  encodeRowUid,
  INITIAL_NOW_MS,
  INITIAL_SCHEMA_HASH,
  INITIAL_SCHEMA_VERSION,
  LWW_FIELDS,
  relayConfigFrom,
  SCOPE_ID,
  TABLE,
} from "./world/world.fixtures.ts";

const CLIENT = "client-a" as ClientId;
const WRITER = "w-a" as WriterId;

interface AdvanceCall {
  readonly scopeId: ScopeId;
  readonly clientId: ClientId;
}

function makeRuntime(): {
  readonly runtime: RelayRuntime;
  readonly calls: AdvanceCall[];
  readonly setNow: (ms: number) => void;
} {
  let now = INITIAL_NOW_MS;
  const calls: AdvanceCall[] = [];
  const authenticator: Authenticator = {
    authenticate: async (): Promise<AuthContext> => ({
      subject: "test",
      authorizedScopes: new Set([SCOPE_ID]),
    }),
  };
  let nextSession = 0;
  const sessions: SessionIdMinter = {
    mint: () => `s${(nextSession += 1)}` as SessionId,
  };
  const runtime = new RelayRuntime({
    core: createRelayProtocol(relayConfigFrom(DEFAULT_WORLD_CONFIG)),
    store: new InMemoryLinearizableStore(emptyRelayState()),
    authenticator,
    sessions,
    nowMs: () => now,
    onAdvance: (scopeId, clientId) => calls.push({ scopeId, clientId }),
  });
  return { runtime, calls, setNow: (ms) => (now = ms) };
}

function sink(): { readonly sink: RelayResponseSink; readonly sent: RelayEnvelope[] } {
  const sent: RelayEnvelope[] = [];
  return {
    sink: {
      send: async (_clientId, envelope) => {
        sent.push(envelope);
      },
    },
    sent,
  };
}

function handshakeEnvelope(requestId: RequestId): {
  kind: "handshake_envelope";
  requestId: RequestId;
  body: HandshakeRequest;
} {
  return {
    kind: "handshake_envelope",
    requestId,
    body: {
      kind: "handshake",
      scopeId: SCOPE_ID,
      installationId: "inst-a" as InstallationId,
      schemaVersion: INITIAL_SCHEMA_VERSION,
      schemaHash: INITIAL_SCHEMA_HASH,
      cursorEpoch: null,
      lastRelaySeq: null,
      acquireWriterFence: true,
      writer: {
        writerId: WRITER,
        writerEpoch: null,
        nextDeviceTxnSeq: 1 as DeviceTxnSeq,
        receiptAckSeq: 0 as DeviceTxnSeq,
      },
      retiredWriter: null,
    },
  };
}

function handshakeBody(sent: readonly RelayEnvelope[]): HandshakeResponse {
  const envelope = sent[sent.length - 1];
  assert.ok(envelope !== undefined && envelope.kind === "handshake_envelope", "expected a handshake response");
  return envelope.body;
}

function pushBody(sent: readonly RelayEnvelope[]): Extract<SessionRelayBody, PushResponse> {
  const envelope = sent[sent.length - 1];
  assert.ok(envelope !== undefined && envelope.kind === "session_envelope", "expected a session response");
  return envelope.body as Extract<SessionRelayBody, PushResponse>;
}

function pushEnvelope(
  requestId: RequestId,
  sessionId: SessionId,
  body: PushRequest,
): { kind: "session_envelope"; scopeId: ScopeId; sessionId: SessionId; requestId: RequestId; body: PushRequest } {
  return { kind: "session_envelope", scopeId: SCOPE_ID, sessionId, requestId, body };
}

async function fencedHandshake(runtime: RelayRuntime): Promise<{
  readonly sessionId: SessionId;
  readonly fence: WriterFence;
  readonly epoch: Epoch;
  readonly schemaGeneration: number;
}> {
  const { sink: s, sent } = sink();
  await runtime.handle(
    { clientId: CLIENT, credential: undefined, envelope: handshakeEnvelope("req:1" as RequestId) },
    s,
  );
  const response = handshakeBody(sent);
  assert.equal(response.disposition, "normal");
  assert.ok(response.writer !== null && response.writer.fenceAcquired);
  return {
    sessionId: response.sessionId,
    fence: response.writer.writerFence,
    epoch: response.epoch,
    schemaGeneration: Number(response.schemaGeneration),
  };
}

function createOp(seq: number, epoch: Epoch, schemaGeneration: number): PushRequest {
  const rowUid = encodeRowUid(WRITER, 1 as CreatorRowSeq);
  return {
    kind: "push",
    writerId: WRITER,
    writerFence: 0 as WriterFence, // overwritten by callers
    receiptAckSeq: 0 as DeviceTxnSeq,
    attemptHash: "" as PushRequest["attemptHash"],
    attempt: {
      protocolVersion: 1,
      writerId: WRITER,
      deviceTxnSeq: seq as DeviceTxnSeq,
      txnId: `txn:${seq}` as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: epoch,
      authoredSchemaGeneration: schemaGeneration as PushRequest["attempt"]["authoredSchemaGeneration"],
      kind: "mutation",
      ops: [
        {
          kind: "create",
          table: TABLE,
          rowUid,
          creatorRowSeq: 1 as CreatorRowSeq,
          hlc: { wallMs: INITIAL_NOW_MS + seq, logicalCounter: 0, writerId: WRITER },
        },
      ],
    },
  };
}

function signed(req: PushRequest, fence: WriterFence): PushRequest {
  return { ...req, writerFence: fence, attemptHash: attemptHashOf(req.attempt) };
}

describe("§5.22 relay runtime notification", () => {
  test("a handshake against an already-established scope advances nothing", async () => {
    const { runtime, calls } = makeRuntime();
    // The scope's own creation, on the first authorized handshake naming it,
    // is itself an advance (`advancedScope` treats "no prior scope" as one);
    // an ordinary handshake against the scope that already exists is not.
    await fencedHandshake(runtime);
    calls.length = 0;

    const second = handshakeEnvelope("req:1b" as RequestId);
    const { sink: s, sent } = sink();
    await runtime.handle(
      {
        clientId: CLIENT,
        credential: undefined,
        envelope: { ...second, body: { ...second.body, acquireWriterFence: false } },
      },
      s,
    );
    const response = handshakeBody(sent);
    assert.equal(response.disposition, "normal");
    assert.deepEqual(calls, []);
  });

  test("a committed push advances exactly once", async () => {
    const { runtime, calls } = makeRuntime();
    const { sessionId, fence, epoch, schemaGeneration } = await fencedHandshake(runtime);
    calls.length = 0;

    const { sink: s, sent } = sink();
    const req = signed(createOp(1, epoch, schemaGeneration), fence);
    await runtime.handle(
      { clientId: CLIENT, credential: undefined, envelope: pushEnvelope("req:2" as RequestId, sessionId, req) },
      s,
    );
    const response = pushBody(sent);
    assert.equal(response.kind, "push_receipt");
    if (response.kind === "push_receipt") assert.equal(response.receipt.outcome.kind, "committed");
    assert.equal(calls.length, 1);
    assert.equal(String(calls[0].scopeId), String(SCOPE_ID));
    assert.equal(String(calls[0].clientId), String(CLIENT));
  });

  test("a rejected push advances nothing", async () => {
    const { runtime, calls } = makeRuntime();
    const { sessionId, fence, epoch, schemaGeneration } = await fencedHandshake(runtime);
    calls.length = 0;

    // A `set` against a row nobody created: §4.6 refuses it `missing_row`,
    // a terminal rejection with no committing op (§4.16).
    const missing: PushRequest = {
      kind: "push",
      writerId: WRITER,
      writerFence: fence,
      receiptAckSeq: 0 as DeviceTxnSeq,
      attemptHash: "" as PushRequest["attemptHash"],
      attempt: {
        protocolVersion: 1,
        writerId: WRITER,
        deviceTxnSeq: 1 as DeviceTxnSeq,
        txnId: "txn:reject" as TxnId,
        attemptNo: 0 as AttemptNo,
        authoredEpoch: epoch,
        authoredSchemaGeneration: schemaGeneration as PushRequest["attempt"]["authoredSchemaGeneration"],
        kind: "mutation",
        ops: [
          {
            kind: "set",
            mode: "lww",
            table: TABLE,
            rowUid: encodeRowUid(WRITER, 99 as CreatorRowSeq),
            field: LWW_FIELDS[0],
            value: canonical("v"),
            hlc: { wallMs: INITIAL_NOW_MS + 1, logicalCounter: 0, writerId: WRITER },
          },
        ],
      },
    };
    const req = signed(missing, fence);
    const { sink: s, sent } = sink();
    await runtime.handle(
      { clientId: CLIENT, credential: undefined, envelope: pushEnvelope("req:2" as RequestId, sessionId, req) },
      s,
    );
    const response = pushBody(sent);
    assert.equal(response.kind, "push_receipt");
    if (response.kind === "push_receipt") assert.equal(response.receipt.outcome.kind, "rejected");
    assert.deepEqual(calls, []);
  });

  test("a GC sweep that purges advances exactly once, attributed to no mover", async () => {
    const { runtime, calls, setNow } = makeRuntime();
    const { sessionId, fence, epoch, schemaGeneration } = await fencedHandshake(runtime);
    calls.length = 0;

    const rowUid = encodeRowUid(WRITER, 1 as CreatorRowSeq);
    const createReq = signed(createOp(1, epoch, schemaGeneration), fence);
    {
      const { sink: s, sent } = sink();
      await runtime.handle(
        { clientId: CLIENT, credential: undefined, envelope: pushEnvelope("req:2" as RequestId, sessionId, createReq) },
        s,
      );
      const response = pushBody(sent);
      assert.equal(response.kind, "push_receipt");
      if (response.kind === "push_receipt") assert.equal(response.receipt.outcome.kind, "committed");
    }
    assert.equal(calls.length, 1);
    calls.length = 0;

    const deleteBody: PushRequest = {
      kind: "push",
      writerId: WRITER,
      writerFence: fence,
      receiptAckSeq: 0 as DeviceTxnSeq,
      attemptHash: "" as PushRequest["attemptHash"],
      attempt: {
        protocolVersion: 1,
        writerId: WRITER,
        deviceTxnSeq: 2 as DeviceTxnSeq,
        txnId: "txn:del" as TxnId,
        attemptNo: 0 as AttemptNo,
        authoredEpoch: epoch,
        authoredSchemaGeneration: schemaGeneration as PushRequest["attempt"]["authoredSchemaGeneration"],
        kind: "mutation",
        ops: [
          {
            kind: "delete",
            table: TABLE,
            rowUid,
            hlc: { wallMs: INITIAL_NOW_MS + 2, logicalCounter: 0, writerId: WRITER },
          },
        ],
      },
    };
    {
      const req = signed(deleteBody, fence);
      const { sink: s, sent } = sink();
      await runtime.handle(
        { clientId: CLIENT, credential: undefined, envelope: pushEnvelope("req:3" as RequestId, sessionId, req) },
        s,
      );
      const response = pushBody(sent);
      assert.equal(response.kind, "push_receipt");
      if (response.kind === "push_receipt") assert.equal(response.receipt.outcome.kind, "committed");
    }
    assert.equal(calls.length, 1);
    calls.length = 0;

    // §6.6/§6.8: past the tombstone TTL, a sweep purges the row and owes §5.22.
    setNow(INITIAL_NOW_MS + 2 + DEFAULT_WORLD_CONFIG.tombstoneTtlMs + 1);
    await runtime.gc(SCOPE_ID);
    assert.equal(calls.length, 1);
    assert.equal(String(calls[0].scopeId), String(SCOPE_ID));
    assert.equal(String(calls[0].clientId), "");

    // A second sweep with nothing left to purge owes nothing more.
    calls.length = 0;
    await runtime.gc(SCOPE_ID);
    assert.deepEqual(calls, []);
  });
});
