/**
 * HTTP handshake against a real `RelayRuntime` wired like `startRelay`.
 * An unknown scope must be created on first authorized handshake; HTTP
 * otherwise surfaces zero effects as 502 `no_response`.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createRelayProtocol, DEFAULT_RELAY_LIMITS, type RelayState } from "../../core/relay/index.ts";
import type { Epoch, SessionId } from "../../core/protocol/index.ts";
import { digestCanonicalBytes } from "../../shared/codec/digest.ts";
import { parseRowUid } from "../../shared/codec/row-uid.ts";
import { InMemoryLinearizableStore } from "../persistence/in-memory.ts";
import { RelayRuntime } from "../runtime.ts";
import type { LogFields, LogLevel, Logger } from "../log.ts";
import { authContext, createRelayHttpHandler, staticTokenAuthenticator } from "./handler.ts";

interface LogCall {
  readonly level: LogLevel;
  readonly event: string;
  readonly fields: LogFields | undefined;
}

function captureLogger(): { readonly logger: Logger; readonly calls: LogCall[] } {
  const calls: LogCall[] = [];
  const record = (level: LogLevel) => (event: string, fields?: LogFields) => calls.push({ level, event, fields });
  return {
    logger: { error: record("error"), warn: record("warn"), info: record("info"), debug: record("debug") },
    calls,
  };
}

function emptyRelayState(): RelayState {
  return { scopes: {}, writers: {}, receipts: {}, fields: {}, rows: {}, fieldsByScope: {}, rowsByScope: {} };
}

function freshRuntime(tokens: ReadonlyMap<string, ReturnType<typeof authContext>>): RelayRuntime<string> {
  return new RelayRuntime<string>({
    core: createRelayProtocol({
      limits: DEFAULT_RELAY_LIMITS,
      digest: digestCanonicalBytes,
      parseRowUid,
      mintEpoch: () => "epoch:test" as Epoch,
    }),
    store: new InMemoryLinearizableStore(emptyRelayState()),
    authenticator: staticTokenAuthenticator(tokens),
    sessions: { mint: () => randomUUID() as SessionId },
    nowMs: () => Date.now(),
  });
}

describe("createRelayHttpHandler on a fresh relay", () => {
  it("creates a scope on the first authorized handshake that names it", async () => {
    const { logger, calls } = captureLogger();
    const tokens = new Map([["dev-token", authContext("dev-user", ["example-scope"])]]);
    const handler = createRelayHttpHandler(freshRuntime(tokens), { logger });

    const request = new Request("http://localhost/", {
      method: "POST",
      headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({
        kind: "handshake_envelope",
        requestId: "r1",
        body: {
          kind: "handshake",
          scopeId: "example-scope",
          installationId: "install-1",
          schemaVersion: 1,
          schemaHash: "hash-1",
          cursorEpoch: null,
          lastRelaySeq: null,
          acquireWriterFence: false,
          writer: null,
          retiredWriter: null,
        },
      }),
    });

    const response = await handler(request);

    // First handshake must not fall through to 502 `no_response`.
    expect(response.status).toBe(200);
    const body = (await response.json()) as { body: { kind: string; relaySeq: number } };
    expect(body.body.kind).toBe("handshake");
    // New scopes start at `relaySeq` 0; the client uses that to decide whether to pull.
    expect(body.body.relaySeq).toBe(0);

    expect(calls.find((c) => c.event === "no_response")).toBeUndefined();
  });

  it("answers a handshake when the scope is already in RelayState", async () => {
    const { logger } = captureLogger();
    const tokens = new Map([["dev-token", authContext("dev-user", ["example-scope"])]]);
    const store = new InMemoryLinearizableStore({
      scopes: {
        "example-scope": {
          scopeId: "example-scope",
          epoch: 1,
          relaySeq: 0,
          tombstoneFloorSeq: 0,
          schemaVersion: 0,
          schemaHash: "",
          schemaGeneration: 0,
          schemaRegistry: {},
          schemaPinned: false,
          pinnedVersion: null,
          safeRelayTimeMs: 0,
          gcClockStatus: "ok",
        },
      },
      writers: {},
      receipts: {},
      fields: {},
      rows: {},
    } as unknown as RelayState);
    const runtime = new RelayRuntime<string>({
      core: createRelayProtocol({
        limits: DEFAULT_RELAY_LIMITS,
        digest: digestCanonicalBytes,
        parseRowUid,
        mintEpoch: () => "epoch:test" as Epoch,
      }),
      store,
      authenticator: staticTokenAuthenticator(tokens),
      sessions: { mint: () => randomUUID() as SessionId },
      nowMs: () => Date.now(),
    });
    const handler = createRelayHttpHandler(runtime, { logger });

    const request = new Request("http://localhost/", {
      method: "POST",
      headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({
        kind: "handshake_envelope",
        requestId: "r1",
        body: {
          kind: "handshake",
          scopeId: "example-scope",
          installationId: "install-1",
          schemaVersion: 1,
          schemaHash: "hash-1",
          cursorEpoch: null,
          lastRelaySeq: null,
          acquireWriterFence: false,
          writer: null,
          retiredWriter: null,
        },
      }),
    });

    const response = await handler(request);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { body: { disposition: string } };
    expect(body.body.disposition).toBe("normal");
  });
});

describe("createRelayHttpHandler malformed request content", () => {
  it("returns a terminal malformed_op receipt for a push whose op is structurally invalid, not a 500", async () => {
    const { logger } = captureLogger();
    const tokens = new Map([["dev-token", authContext("dev-user", ["example-scope"])]]);
    const handler = createRelayHttpHandler(freshRuntime(tokens), { logger });

    const handshake = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({
          kind: "handshake_envelope",
          requestId: "r1",
          body: {
            kind: "handshake",
            scopeId: "example-scope",
            installationId: "install-1",
            schemaVersion: 1,
            schemaHash: "hash-1",
            cursorEpoch: null,
            lastRelaySeq: null,
            acquireWriterFence: true,
            writer: { writerId: "w:writer-1", writerEpoch: null, nextDeviceTxnSeq: 1, receiptAckSeq: 0 },
            retiredWriter: null,
          },
        }),
      }),
    );
    expect(handshake.status).toBe(200);
    const handshakeBody = (await handshake.json()) as {
      body: { epoch: string; writer: { writerFence: number } };
    };

    const push = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({
          kind: "session_envelope",
          scopeId: "example-scope",
          sessionId: "session-1",
          requestId: "r2",
          body: {
            kind: "push",
            writerId: "w:writer-1",
            writerFence: handshakeBody.body.writer.writerFence,
            receiptAckSeq: 0,
            attempt: {
              protocolVersion: 1,
              writerId: "w:writer-1",
              deviceTxnSeq: 1,
              txnId: "txn:1",
              attemptNo: 0,
              authoredEpoch: handshakeBody.body.epoch,
              authoredSchemaGeneration: 0,
              kind: "mutation",
              ops: [{ kind: "set", table: 123, rowUid: null }],
            },
            attemptHash: "sha256:whatever",
          },
        }),
      }),
    );

    expect(push.status).toBe(200);
    const pushBody = (await push.json()) as {
      body: { kind: string; receipt: { outcome: { kind: string; disposition: string; failedOpIndex: number } } };
    };
    expect(pushBody.body.kind).toBe("push_receipt");
    expect(pushBody.body.receipt.outcome.kind).toBe("rejected");
    expect(pushBody.body.receipt.outcome.disposition).toBe("malformed_op");
    expect(pushBody.body.receipt.outcome.failedOpIndex).toBe(0);
  });

  it("returns 400 malformed_envelope, not 500, for a request too broken to identify", async () => {
    const { logger } = captureLogger();
    const tokens = new Map([["dev-token", authContext("dev-user", ["example-scope"])]]);
    const handler = createRelayHttpHandler(freshRuntime(tokens), { logger });

    const response = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({ kind: "not_a_real_kind", requestId: "r1" }),
      }),
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("malformed_envelope");
  });

  it("never echoes the parse error's message in a 400 bad_request body", async () => {
    const { logger, calls } = captureLogger();
    const tokens = new Map([["dev-token", authContext("dev-user", ["example-scope"])]]);
    const handler = createRelayHttpHandler(freshRuntime(tokens), { logger });

    const response = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
        body: "{not json at all secret-marker",
      }),
    );

    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).not.toContain("secret-marker");
    expect(JSON.parse(text)).toEqual({ error: "bad_request" });
    expect(calls.some((call) => call.fields?.["detail"] !== undefined)).toBe(true);
  });

  it("never echoes the decode error's message in a 400 malformed_envelope body", async () => {
    const { logger, calls } = captureLogger();
    const tokens = new Map([["dev-token", authContext("dev-user", ["example-scope"])]]);
    const handler = createRelayHttpHandler(freshRuntime(tokens), { logger });

    const response = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({ kind: "not_a_real_kind", requestId: "r1" }),
      }),
    );

    expect(response.status).toBe(400);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "malformed_envelope" });
    expect(calls.some((call) => call.fields?.["detail"] !== undefined)).toBe(true);
  });

  it("never echoes an internal exception's message in a 500 response body", async () => {
    const { logger } = captureLogger();
    const runtime = {
      handle: async () => {
        throw new Error("a secret internal detail");
      },
    } as unknown as RelayRuntime<string>;
    const handler = createRelayHttpHandler(runtime, { logger });

    const response = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({
          kind: "handshake_envelope",
          requestId: "r1",
          body: {
            kind: "handshake",
            scopeId: "example-scope",
            installationId: "install-1",
            schemaVersion: 1,
            schemaHash: "hash-1",
            cursorEpoch: null,
            lastRelaySeq: null,
            acquireWriterFence: false,
            writer: null,
            retiredWriter: null,
          },
        }),
      }),
    );

    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("a secret internal detail");
    expect(JSON.parse(text)).toEqual({ error: "internal_error" });
  });
});
