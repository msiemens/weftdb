/** `decodeClientEnvelope`. §3.21 covers the shell versus one op's own shape. */
import { describe, expect, it } from "vitest";
import { decodeClientEnvelope } from "./envelope.ts";

function validHandshakeBody(): Record<string, unknown> {
  return {
    kind: "handshake",
    scopeId: "scope-a",
    installationId: "inst-1",
    schemaVersion: 1,
    schemaHash: "hash-1",
    cursorEpoch: null,
    lastRelaySeq: null,
    acquireWriterFence: false,
    writer: null,
    retiredWriter: null,
  };
}

function validPushBody(ops: readonly unknown[]): Record<string, unknown> {
  return {
    kind: "push",
    writerId: "w:writer-1",
    writerFence: 1,
    receiptAckSeq: 0,
    attempt: {
      protocolVersion: 1,
      writerId: "w:writer-1",
      deviceTxnSeq: 1,
      txnId: "txn:1",
      attemptNo: 0,
      authoredEpoch: "epoch:1",
      authoredSchemaGeneration: 0,
      kind: "mutation",
      ops,
    },
    attemptHash: "sha256:whatever",
  };
}

describe("decodeClientEnvelope", () => {
  it("accepts a well-formed handshake envelope", () => {
    const envelope = decodeClientEnvelope({
      kind: "handshake_envelope",
      requestId: "r1",
      body: validHandshakeBody(),
    });
    expect(envelope.kind).toBe("handshake_envelope");
  });

  it("accepts a well-formed push envelope", () => {
    const envelope = decodeClientEnvelope({
      kind: "session_envelope",
      scopeId: "scope-a",
      sessionId: "session-1",
      requestId: "r1",
      body: validPushBody([
        {
          kind: "create",
          table: "items",
          rowUid: "w:writer-1#1",
          creatorRowSeq: 1,
          hlc: { wallMs: 0, logicalCounter: 0, writerId: "w:writer-1" },
        },
      ]),
    });
    expect(envelope.kind).toBe("session_envelope");
  });

  it("rejects an unknown envelope kind", () => {
    expect(() => decodeClientEnvelope({ kind: "not_a_real_kind", requestId: "r1" })).toThrow();
  });

  it("rejects a handshake body missing a required field", () => {
    const body = validHandshakeBody();
    delete body.acquireWriterFence;
    expect(() => decodeClientEnvelope({ kind: "handshake_envelope", requestId: "r1", body })).toThrow();
  });

  it("rejects a push whose writerFence is the wrong type", () => {
    const body = validPushBody([]);
    body.writerFence = "not-a-number";
    expect(() =>
      decodeClientEnvelope({
        kind: "session_envelope",
        scopeId: "scope-a",
        sessionId: "session-1",
        requestId: "r1",
        body,
      }),
    ).toThrow();
  });

  it("rejects a push whose ops is not an array", () => {
    const body = validPushBody([]);
    (body.attempt as Record<string, unknown>).ops = "not-an-array";
    expect(() =>
      decodeClientEnvelope({
        kind: "session_envelope",
        scopeId: "scope-a",
        sessionId: "session-1",
        requestId: "r1",
        body,
      }),
    ).toThrow();
  });

  it("decodes a push shell even when one op is structurally invalid, deferring op validation to the relay", () => {
    const envelope = decodeClientEnvelope({
      kind: "session_envelope",
      scopeId: "scope-a",
      sessionId: "session-1",
      requestId: "r1",
      body: validPushBody([{ kind: "set", table: 123, rowUid: null }]),
    });
    expect(envelope.kind).toBe("session_envelope");
  });
});
