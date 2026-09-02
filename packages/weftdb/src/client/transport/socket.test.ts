/**
 * `SocketTransport`: dial, send, drop, and presenting the token as a
 * WebSocket subprotocol. Cases are named states. The one universal claim
 * (any token arrives intact as a subprotocol) is a property below.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import {
  MissingCredentialError,
  SOCKET_PROTOCOL,
  SocketNotOpenError,
  SocketTransport,
  TOKEN_PROTOCOL_PREFIX,
  type WebSocketLike,
} from "./socket.ts";
import type { ClientEnvelope } from "../../core/protocol/index.ts";

const OPEN = 1;
const CLOSED = 3;

/** Controllable WebSocket stand-in. */
class FakeSocket {
  readyState = 0;
  readonly sent: string[] = [];
  closed = false;
  readonly #listeners = new Map<string, ((event: never) => void)[]>();

  constructor(
    readonly url: string,
    readonly protocols: readonly string[],
  ) {}

  /**
   * One overload covering both of `WebSocketLike`'s: a class method cannot
   * implement an overloaded member with only the narrow signature.
   */
  addEventListener(type: "open" | "close" | "error" | "message", listener: (event: never) => void): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = CLOSED;
  }

  /** A real close carries a code and a reason; the fake must too (§ CLAUDE.md close events). */
  fire(type: "open" | "close" | "error", close?: { readonly code?: number; readonly reason?: string }): void {
    if (type === "open") this.readyState = OPEN;
    if (type === "close") this.readyState = CLOSED;
    const event = type === "close" ? (close ?? { code: 1000, reason: "" }) : { data: undefined };
    for (const listener of this.#listeners.get(type) ?? []) (listener as (event: unknown) => void)(event);
  }
}

function build(token = "t0"): { transport: SocketTransport; sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = [];
  const transport = new SocketTransport({
    url: "ws://relay.test",
    token: () => token,
    WebSocket: (url, protocols): WebSocketLike => {
      const socket = new FakeSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
  });
  return { transport, sockets };
}

const envelope = { kind: "handshake_envelope", requestId: "r1" } as unknown as ClientEnvelope;

describe("SocketTransport credentials", () => {
  it("presents the dialect and the token as subprotocols", () => {
    const { transport, sockets } = build("secret-token");
    void transport.connect();
    // The token is offered as a subprotocol. URLs are logged, and a browser
    // `WebSocket` has no Authorization header, so this is the only channel.
    expect(sockets[0]?.protocols).toEqual([SOCKET_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}secret-token`]);
  });

  it("passes any token through unchanged", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 40 }), (token) => {
        const { transport, sockets } = build(token);
        void transport.connect();
        const offered = sockets[0]?.protocols[1] ?? "";
        // Prefix is stripped by the relay; mangling it would authenticate
        // as a different principal, or as none.
        expect(offered.slice(TOKEN_PROTOCOL_PREFIX.length)).toBe(token);
      }),
      { numRuns: 200 },
    );
  });

  it("refuses the empty token rather than offering it", async () => {
    const { transport, sockets } = build("");
    await expect(transport.connect()).rejects.toThrow(MissingCredentialError);
    expect(sockets).toHaveLength(0);
  });

  it("dials the configured url", () => {
    const { transport, sockets } = build();
    void transport.connect();
    expect(sockets[0]?.url).toBe("ws://relay.test");
  });

  it("presents the token the accessor holds now, not the one it held at dial", async () => {
    let token = "";
    const sockets: FakeSocket[] = [];
    const transport = new SocketTransport({
      url: "ws://relay.test",
      token: () => token,
      WebSocket: (url, protocols): WebSocketLike => {
        const socket = new FakeSocket(url, protocols);
        sockets.push(socket);
        return socket;
      },
    });

    // A worker holds no credential until a page sends one. Dialling anyway
    // spends a rejected upgrade at the relay, so no socket is opened at all.
    await expect(transport.connect()).rejects.toThrow(MissingCredentialError);
    expect(sockets).toHaveLength(0);

    // The page sends one, and the dial must carry it.
    token = "first-token";
    const first = transport.connect();
    sockets[0]?.fire("open");
    await first;
    expect(sockets[0]?.protocols[1]).toBe(`${TOKEN_PROTOCOL_PREFIX}first-token`);

    // A rotation reaches the next socket rather than the one held at dial.
    token = "rotated-token";
    sockets[0]?.fire("close", { code: 1000, reason: "" });
    const second = transport.connect();
    sockets[1]?.fire("open");
    await second;

    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.protocols[1]).toBe(`${TOKEN_PROTOCOL_PREFIX}rotated-token`);
  });
});

describe("SocketTransport connection", () => {
  it("resolves once the socket opens", async () => {
    const { transport, sockets } = build();
    const opening = transport.connect();
    sockets[0]?.fire("open");
    await expect(opening).resolves.toBeUndefined();
  });

  it("rejects when the socket errors before opening", async () => {
    const { transport, sockets } = build();
    const opening = transport.connect();
    sockets[0]?.fire("error");
    await expect(opening).rejects.toThrow(/failed to open/u);
  });

  it("rejects when the socket closes before opening", async () => {
    // Close-before-open is the auth-failure path: a refusing relay closes
    // rather than errors.
    const { transport, sockets } = build();
    const opening = transport.connect();
    sockets[0]?.fire("close");
    await expect(opening).rejects.toThrow(/closed before opening/u);
  });

  it("rejects when the factory itself throws", async () => {
    const transport = new SocketTransport({
      url: "ws://relay.test",
      token: () => "t",
      WebSocket: () => {
        throw new Error("no WebSocket here");
      },
    });
    // The factory returns a rejected promise. The runtime awaits this and
    // reads a rejection as `transport_offline`; a synchronous throw would
    // skip that path.
    await expect(transport.connect()).rejects.toThrow(/no WebSocket here/u);
  });

  it("dials once while an attempt is already in flight", async () => {
    const { transport, sockets } = build();
    const a = transport.connect();
    const b = transport.connect();
    sockets[0]?.fire("open");
    await Promise.all([a, b]);
    // Two sockets for one connect would leave one unowned and still open.
    expect(sockets).toHaveLength(1);
  });

  it("is a no-op once open", async () => {
    const { transport, sockets } = build();
    const opening = transport.connect();
    sockets[0]?.fire("open");
    await opening;
    await transport.connect();
    expect(sockets).toHaveLength(1);
  });

  it("dials again after a failed attempt, rather than latching the failure", async () => {
    const { transport, sockets } = build();
    const first = transport.connect();
    sockets[0]?.fire("error");
    await expect(first).rejects.toThrow();

    const second = transport.connect();
    sockets[1]?.fire("open");
    await expect(second).resolves.toBeUndefined();
    expect(sockets).toHaveLength(2);
  });
});

describe("SocketTransport sending", () => {
  it("dials when the first send precedes the socket", async () => {
    // A client hydrates `online: true` and §5.6 issues a handshake at once, so
    // on a cold start the first send arrives before any socket exists.
    const { transport, sockets } = build();
    const sending = transport.send(envelope);
    sockets[0]?.fire("open");
    await sending;
    expect(sockets[0]?.sent).toHaveLength(1);
  });

  it("re-dials after a drop rather than rejecting", async () => {
    const { transport, sockets } = build();
    const opening = transport.connect();
    sockets[0]?.fire("open");
    await opening;
    sockets[0]?.fire("close");

    // `attach`'s `forget` clears `this.socket` on close, so a dropped socket
    // and a never-dialled one both re-dial. The envelope goes on the fresh
    // socket; the send stays pending for the dial rather than failing fast.
    const sending = transport.send(envelope);
    expect(sockets).toHaveLength(2);
    sockets[1]?.fire("open");
    await sending;
    expect(sockets[1]?.sent).toHaveLength(1);
  });

  it("rejects when the socket it still holds is not open", async () => {
    const { transport, sockets } = build();
    const opening = transport.connect();
    sockets[0]?.fire("open");
    await opening;
    // Closing without the event: `forget` has not run, so the transport
    // still holds the socket: the `SocketNotOpenError` window.
    const socket = sockets[0];
    if (socket !== undefined) socket.readyState = 2; // CLOSING

    await expect(transport.send(envelope)).rejects.toBeInstanceOf(SocketNotOpenError);
    expect(sockets).toHaveLength(1);
  });

  it("sends an encoded envelope, not the object", async () => {
    const { transport, sockets } = build();
    const sending = transport.send(envelope);
    sockets[0]?.fire("open");
    await sending;
    const [payload] = sockets[0]?.sent ?? [];
    expect(typeof payload).toBe("string");
    expect(JSON.parse(payload ?? "null")).toMatchObject({ kind: "handshake_envelope" });
  });
});
