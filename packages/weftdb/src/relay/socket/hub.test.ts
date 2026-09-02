/**
 * `RelaySocketHub` diagnostics: invalid JSON, a failed envelope decode, and
 * `RelayRuntime.handle` throwing must each log. A bad request drops only
 * that message; the connection stays open for other in-flight requests.
 */
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import type { AuthContext } from "../../core/relay/index.ts";
import type { ScopeId } from "../../core/protocol/index.ts";
import type { Authenticator, RelayRuntime } from "../runtime.ts";
import type { LogFields, LogLevel, Logger } from "../log.ts";
import { RelaySocketHub, SOCKET_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from "./hub.ts";

class FakeSocket extends EventEmitter {
  readonly written: Buffer[] = [];
  destroyed = false;
  write(data: Buffer | string): boolean {
    this.written.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    return true;
  }
  destroy(): void {
    this.destroyed = true;
  }
  /** A real `Duplex` flushes what is written before closing; `destroy` may not. */
  ended = false;
  end(): void {
    this.ended = true;
  }
}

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

function fakeUpgradeRequest(token: string): IncomingMessage {
  return {
    headers: {
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      upgrade: "websocket",
      "sec-websocket-protocol": `${SOCKET_PROTOCOL}, ${TOKEN_PROTOCOL_PREFIX}${token}`,
    },
  } as unknown as IncomingMessage;
}

/** Masked (client-to-server) RFC 6455 text frame for payloads under 126 bytes. */
function maskedTextFrame(payload: Buffer): Buffer {
  if (payload.length >= 126) throw new Error("test helper only supports short payloads");
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const masked = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index += 1)
    masked[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
  return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
}

const authenticator: Authenticator<string> = {
  authenticate: async (): Promise<AuthContext> => ({
    subject: "test-subject",
    authorizedScopes: new Set(["scope-a"] as ScopeId[]),
  }),
};

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("RelaySocketHub diagnostics", () => {
  it("logs dispatch_failed and drops only the message when handle throws", async () => {
    const { logger, calls } = captureLogger();
    const runtime = {
      handle: async () => {
        throw new Error("boom");
      },
    } as unknown as RelayRuntime<string>;
    const hub = new RelaySocketHub({ runtime, authenticator, logger, keepaliveMs: 0 });
    const socket = new FakeSocket();

    const accepted = await hub.upgrade(fakeUpgradeRequest("dev-token"), socket as unknown as Duplex, Buffer.alloc(0));
    expect(accepted).toBe(true);
    expect(hub.size).toBe(1);

    const envelope = Buffer.from(JSON.stringify({ kind: "handshake_envelope", requestId: "r1" }), "utf8");
    socket.emit("data", maskedTextFrame(envelope));
    await flush();

    expect(hub.size).toBe(1);
    expect(socket.destroyed).toBe(false);

    const failure = calls.find((c) => c.event === "dispatch_failed");
    expect(failure?.level).toBe("error");
    expect(failure?.fields?.error).toBe("boom");
    expect(failure?.fields?.kind).toBe("handshake_envelope");
    expect(failure?.fields?.requestId).toBe("r1");
  });

  it("logs envelope_dropped and never calls the runtime on invalid JSON", async () => {
    const { logger, calls } = captureLogger();
    let handled = false;
    const runtime = {
      handle: async () => {
        handled = true;
      },
    } as unknown as RelayRuntime<string>;
    const hub = new RelaySocketHub({ runtime, authenticator, logger, keepaliveMs: 0 });
    const socket = new FakeSocket();
    await hub.upgrade(fakeUpgradeRequest("dev-token"), socket as unknown as Duplex, Buffer.alloc(0));

    socket.emit("data", maskedTextFrame(Buffer.from("{not json", "utf8")));
    await flush();

    expect(handled).toBe(false);
    const dropped = calls.find((c) => c.event === "envelope_dropped");
    expect(dropped?.level).toBe("warn");
    expect(dropped?.fields?.reason).toBe("invalid_json");
  });

  it("logs envelope_dropped and never calls the runtime on a structurally invalid envelope", async () => {
    const { logger, calls } = captureLogger();
    let handled = false;
    const runtime = {
      handle: async () => {
        handled = true;
      },
    } as unknown as RelayRuntime<string>;
    const hub = new RelaySocketHub({ runtime, authenticator, logger, keepaliveMs: 0 });
    const socket = new FakeSocket();
    await hub.upgrade(fakeUpgradeRequest("dev-token"), socket as unknown as Duplex, Buffer.alloc(0));

    const bogus = Buffer.from(JSON.stringify({ kind: "not_a_real_kind", requestId: "r1" }), "utf8");
    socket.emit("data", maskedTextFrame(bogus));
    await flush();

    expect(handled).toBe(false);
    const dropped = calls.find((c) => c.event === "envelope_dropped");
    expect(dropped?.level).toBe("warn");
    expect(dropped?.fields?.reason).toBe("decode_failed");
    expect(dropped?.fields?.kind).toBe("not_a_real_kind");
  });

  it("logs upgrade_refused with the reason when upgrade authentication fails", async () => {
    const { logger, calls } = captureLogger();
    const failingAuthenticator: Authenticator<string> = {
      authenticate: async () => {
        throw new Error("unknown token");
      },
    };
    const runtime = { handle: async () => undefined } as unknown as RelayRuntime<string>;
    const hub = new RelaySocketHub({ runtime, authenticator: failingAuthenticator, logger, keepaliveMs: 0 });
    const socket = new FakeSocket();

    const accepted = await hub.upgrade(fakeUpgradeRequest("bad-token"), socket as unknown as Duplex, Buffer.alloc(0));

    expect(accepted).toBe(false);
    const refusal = calls.find((c) => c.event === "upgrade_refused");
    expect(refusal?.level).toBe("warn");
    expect(refusal?.fields?.reason).toBe("unauthorized");
    expect(refusal?.fields?.status).toBe(401);
  });

  it("logs upgrade_accepted without the token", async () => {
    const { logger, calls } = captureLogger();
    const runtime = { handle: async () => undefined } as unknown as RelayRuntime<string>;
    const hub = new RelaySocketHub({ runtime, authenticator, logger, keepaliveMs: 0 });
    const socket = new FakeSocket();

    await hub.upgrade(fakeUpgradeRequest("dev-token"), socket as unknown as Duplex, Buffer.alloc(0));

    const accepted = calls.find((c) => c.event === "upgrade_accepted");
    expect(accepted?.level).toBe("info");
    expect(accepted?.fields?.subject).toBe("test-subject");
    expect(JSON.stringify(accepted?.fields)).not.toContain("dev-token");
  });
});
