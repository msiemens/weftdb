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
  return { scopes: {}, writers: {}, receipts: {}, fields: {}, rows: {} };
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
          writer: null,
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
          writer: null,
        },
      }),
    });

    const response = await handler(request);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { body: { disposition: string } };
    expect(body.body.disposition).toBe("normal");
  });
});
