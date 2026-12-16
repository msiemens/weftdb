/**
 * WebSocket hub: upgrade, keepalive, fragment reassembly, and per-connection
 * dispatch into `RelayRuntime`.
 *
 * The bearer token is a WebSocket subprotocol (`SOCKET_PROTOCOL` plus
 * `TOKEN_PROTOCOL_PREFIX<token>`), matching `client/transport/socket.ts`.
 * Upgrade has no custom headers, and a query-string token would land in
 * access logs. The token is checked at upgrade and again as `credential` on
 * every message, so expiry mid-connection is still caught.
 *
 * `#scopeIndex` maps each scope to its attached connections, which is what
 * §5.22's notification is delivered over. Wire `notifyAdvance` to
 * `RelayRuntimeDependencies.onAdvance`.
 */

import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { AuthContext } from "../../core/relay/index.ts";
import type { ClientId, RelayEnvelope, ScopeId } from "../../core/protocol/index.ts";
import { envelopeScope, type Authenticator, type RelayResponseSink, type RelayRuntime } from "../runtime.ts";
import { AuthenticationError } from "../auth/jwt.ts";
import { decodeClientEnvelope, type ValidatedClientEnvelope } from "../envelope.ts";
import { refusalDetail, responseOutcome } from "../http/handler.ts";
import { toWireJson } from "../../shared/codec/envelope-json.ts";
import { describeError, stderrLogger, type Logger } from "../log.ts";
import { FragmentAccumulator } from "./fragment.ts";
import {
  CLOSE,
  decodeFrame,
  encodeClose,
  encodeFrame,
  MAX_PAYLOAD_BYTES,
  OPCODE,
  type Frame,
  type Opcode,
} from "./frames.ts";

/** RFC 6455 handshake salt. */
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** Must match `client/transport/socket.ts` exactly; both sides of one wire convention. */
export const SOCKET_PROTOCOL = "weft.sync.v1";
export const TOKEN_PROTOCOL_PREFIX = "weft.token.";

/** RFC 6455 §7.4.1 Policy Violation; not in `frames.ts` `CLOSE`. */
const POLICY_VIOLATION = 1008;

export const DEFAULT_KEEPALIVE_MS = 30_000;

interface Connection {
  readonly id: ClientId;
  readonly token: string;
  readonly auth: AuthContext;
  readonly socket: Duplex;
  alive: boolean;
  fragment: FragmentAccumulator | undefined;
}

export interface RelaySocketHubOptions {
  readonly runtime: RelayRuntime<string>;
  readonly authenticator: Authenticator<string>;
  /** Keepalive ping interval in milliseconds. `0` disables. */
  readonly keepaliveMs?: number;
  /** Defaults to `stderrLogger`. Never given a token, credential, or field/canonical value. */
  readonly logger?: Logger;
}

export class RelaySocketHub {
  readonly #connections = new Map<string, Connection>();
  readonly #scopeIndex = new Map<ScopeId, Set<Connection>>();
  readonly #runtime: RelayRuntime<string>;
  readonly #authenticator: Authenticator<string>;
  readonly #keepaliveMs: number;
  readonly #logger: Logger;
  #keepalive: ReturnType<typeof setInterval> | undefined;

  constructor(options: RelaySocketHubOptions) {
    this.#runtime = options.runtime;
    this.#authenticator = options.authenticator;
    this.#keepaliveMs = options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
    this.#logger = options.logger ?? stderrLogger;
  }

  get size(): number {
    return this.#connections.size;
  }

  connectionsInScope(scopeId: ScopeId): number {
    return this.#scopeIndex.get(scopeId)?.size ?? 0;
  }

  /**
   * §5.22. Every connection attached to the scope except the one that moved
   * it, which learns the same thing from its own response.
   *
   * Best-effort: a write that fails is not retried, and §5.6's interval is
   * what makes a client that missed one converge anyway.
   */
  notifyAdvance(scopeId: ScopeId, mover: ClientId): void {
    const attached = this.#scopeIndex.get(scopeId);
    if (attached === undefined) return;
    for (const connection of attached) {
      if (connection.id === mover) continue;
      this.#writeEnvelope(connection, { kind: "advance_envelope", scopeId });
    }
  }

  /** Ping live connections; drop any that missed the last ping. */
  sweep(): void {
    for (const connection of [...this.#connections.values()]) {
      if (!connection.alive) {
        this.#drop(connection, CLOSE.goingAway, "no response to keepalive");
        continue;
      }
      connection.alive = false;
      try {
        connection.socket.write(encodeFrame(OPCODE.ping, Buffer.alloc(0)));
      } catch (error) {
        this.#logger.debug("keepalive_ping_failed", {
          clientId: connection.id,
          error: describeError(error),
        });
        this.#drop(connection, CLOSE.internal, "socket error");
      }
    }
  }

  async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> {
    const key = request.headers["sec-websocket-key"];
    const offered = String(request.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    const token = offered.find((value) => value.startsWith(TOKEN_PROTOCOL_PREFIX))?.slice(TOKEN_PROTOCOL_PREFIX.length);

    if (typeof key !== "string" || request.headers.upgrade?.toLowerCase() !== "websocket") {
      this.#logger.warn("upgrade_refused", { reason: "not_a_websocket_upgrade", status: 400 });
      return refuse(socket, "400 Bad Request");
    }
    if (!offered.includes(SOCKET_PROTOCOL) || token === undefined) {
      this.#logger.warn("upgrade_refused", { reason: "missing_protocol_or_token", status: 400 });
      return refuse(socket, "400 Bad Request");
    }

    let auth: AuthContext;
    try {
      auth = await this.#authenticator.authenticate(token);
    } catch (error) {
      this.#logger.warn("upgrade_refused", {
        reason: "unauthorized",
        status: 401,
        detail: describeError(error),
      });
      // A browser never sees the status of a refused upgrade: the socket
      // reports 1006 with no reason. Completing the handshake and closing
      // with 1008 is the only way the reason reaches the client.
      return refuseAfterUpgrade(socket, key, describeError(error));
    }

    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept(key)}`,
        `Sec-WebSocket-Protocol: ${SOCKET_PROTOCOL}`,
        "\r\n",
      ].join("\r\n"),
    );

    const clientId = randomUUID() as ClientId;
    this.#logger.info("upgrade_accepted", {
      clientId,
      subject: auth.subject,
      scopes: [...auth.authorizedScopes].join(","),
    });
    this.#attach({ id: clientId, token, auth, socket, alive: true, fragment: undefined }, head);
    return true;
  }

  close(): void {
    for (const connection of [...this.#connections.values()]) {
      this.#drop(connection, CLOSE.goingAway, "server shutting down");
    }
    if (this.#keepalive !== undefined) clearInterval(this.#keepalive);
    this.#keepalive = undefined;
  }

  #startKeepalive(): void {
    if (this.#keepalive !== undefined || this.#keepaliveMs <= 0) return;
    this.#keepalive = setInterval(() => this.sweep(), this.#keepaliveMs);
    (this.#keepalive as { unref?: () => void }).unref?.();
  }

  #stopKeepalive(): void {
    if (this.#keepalive === undefined || this.#connections.size > 0) return;
    clearInterval(this.#keepalive);
    this.#keepalive = undefined;
  }

  /** Removes a connection's `#scopeIndex` entries after `#connections` drops it. */
  #untrack(connection: Connection): void {
    for (const scope of connection.auth.authorizedScopes) {
      const set = this.#scopeIndex.get(scope);
      if (set === undefined) continue;
      set.delete(connection);
      if (set.size === 0) this.#scopeIndex.delete(scope);
    }
    this.#stopKeepalive();
  }

  #attach(connection: Connection, head: Buffer): void {
    this.#connections.set(connection.id, connection);
    for (const scope of connection.auth.authorizedScopes) {
      let set = this.#scopeIndex.get(scope);
      if (set === undefined) {
        set = new Set();
        this.#scopeIndex.set(scope, set);
      }
      set.add(connection);
    }
    this.#startKeepalive();

    let pending: Buffer = Buffer.from(head);
    connection.socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const read = decodeFrame(pending, true);
        if (read.status === "partial") return;
        if (read.status === "invalid") {
          this.#drop(connection, CLOSE.protocolError, read.reason);
          return;
        }
        pending = read.rest;
        if (!this.#handleFrame(connection, read.frame)) return;
      }
    });

    const forget = (): void => {
      const existed = this.#connections.delete(connection.id);
      if (existed) {
        // `#drop` already logged the close; `socket.destroy()` retriggers this.
        // Log only when the socket closed on its own.
        this.#logger.info("connection_closed", {
          clientId: connection.id,
          subject: connection.auth.subject,
          reason: "socket closed",
        });
      }
      this.#untrack(connection);
    };
    connection.socket.on("close", forget);
    connection.socket.on("end", forget);
    connection.socket.on("error", (error: Error) => {
      this.#logger.warn("socket_error", { clientId: connection.id, error: describeError(error) });
      this.#drop(connection, CLOSE.internal, "socket error");
    });
  }

  /** Handle one frame. Returns false once the connection is closed. */
  #handleFrame(connection: Connection, frame: Frame): boolean {
    const { opcode, payload, fin } = frame;
    if (opcode === OPCODE.close) {
      this.#drop(connection, CLOSE.normal, "");
      return false;
    }
    if (opcode === OPCODE.ping) {
      connection.socket.write(encodeFrame(OPCODE.pong, payload));
      return true;
    }
    if (opcode === OPCODE.pong) {
      connection.alive = true;
      return true;
    }

    connection.alive = true;
    const assembled = this.#assemble(connection, opcode, payload, fin);
    if (assembled === "invalid") return false;
    if (assembled === undefined) return true;
    if (assembled.opcode === OPCODE.text) {
      void this.#dispatch(connection, assembled.payload);
    }
    return true;
  }

  /** Reassemble RFC 6455 continuation fragments into one message. */
  #assemble(
    connection: Connection,
    opcode: Opcode,
    payload: Buffer,
    fin: boolean,
  ): { readonly opcode: Opcode; readonly payload: Buffer } | undefined | "invalid" {
    const started = connection.fragment;
    if (opcode === OPCODE.continuation) {
      if (started === undefined) {
        this.#drop(connection, CLOSE.protocolError, "continuation frame with nothing to continue");
        return "invalid";
      }
      if (!started.append(payload)) {
        this.#drop(connection, CLOSE.tooLarge, "fragmented message exceeds the payload limit");
        return "invalid";
      }
      if (!fin) return undefined;
      connection.fragment = undefined;
      return { opcode: started.opcode, payload: started.concat() };
    }

    if (started !== undefined) {
      this.#drop(connection, CLOSE.protocolError, "a new message began before the last one finished");
      return "invalid";
    }
    if (fin) return { opcode, payload };
    connection.fragment = new FragmentAccumulator(opcode, payload);
    return undefined;
  }

  async #dispatch(connection: Connection, payload: Buffer): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload.toString("utf8"));
    } catch (error) {
      this.#logger.warn("envelope_dropped", {
        clientId: connection.id,
        reason: "invalid_json",
        bytes: payload.length,
        detail: describeError(error),
      });
      return;
    }

    let envelope: ValidatedClientEnvelope;
    try {
      envelope = decodeClientEnvelope(parsed);
    } catch (error) {
      this.#logger.warn("envelope_dropped", {
        clientId: connection.id,
        reason: "decode_failed",
        kind: probeKind(parsed),
        detail: describeError(error),
      });
      return;
    }

    this.#logger.debug("envelope_received", {
      clientId: connection.id,
      kind: envelope.kind,
      scope: envelopeScope(envelope),
      requestId: envelope.requestId,
    });

    const sink: RelayResponseSink = {
      send: async (clientId, sent) => {
        if (clientId !== connection.id) return;
        const outcome = responseOutcome(sent);
        if (outcome === "scope_forbidden")
          this.#logger.warn("scope_forbidden", { clientId, detail: refusalDetail(sent) });
        this.#logger.debug("response_sent", { clientId, kind: sent.kind, outcome });
        this.#writeEnvelope(connection, sent);
      },
    };

    try {
      await this.#runtime.handle({ clientId: connection.id, credential: connection.token, envelope }, sink);
    } catch (error) {
      if (error instanceof AuthenticationError) {
        this.#logger.warn("envelope_dropped", {
          clientId: connection.id,
          reason: "credential_rejected",
          kind: envelope.kind,
          requestId: envelope.requestId,
          detail: error.message,
        });
        this.#drop(connection, POLICY_VIOLATION, "credential rejected");
        return;
      }
      // Drop this message. Other in-flight requests still use the connection.
      this.#logger.error("dispatch_failed", {
        clientId: connection.id,
        kind: envelope.kind,
        requestId: envelope.requestId,
        error: describeError(error),
      });
    }
  }

  /** Write one `RelayEnvelope`, fragmenting per RFC 6455 if it exceeds one frame. */
  #writeEnvelope(connection: Connection, envelope: RelayEnvelope): void {
    const encoded = Buffer.from(JSON.stringify(toWireJson(envelope)), "utf8");
    if (encoded.length <= MAX_PAYLOAD_BYTES) {
      try {
        connection.socket.write(encodeFrame(OPCODE.text, encoded));
      } catch (error) {
        // Expected if the connection is already gone; the response never reached the client.
        this.#logger.debug("write_failed", { clientId: connection.id, error: describeError(error) });
      }
      return;
    }

    let offset = 0;
    let first = true;
    try {
      while (offset < encoded.length) {
        const end = Math.min(offset + MAX_PAYLOAD_BYTES, encoded.length);
        const fin = end === encoded.length;
        connection.socket.write(
          encodeFrame(first ? OPCODE.text : OPCODE.continuation, encoded.subarray(offset, end), fin),
        );
        first = false;
        offset = end;
      }
    } catch (error) {
      this.#logger.debug("write_failed", {
        clientId: connection.id,
        fragmented: true,
        error: describeError(error),
      });
    }
  }

  #drop(connection: Connection, code: number, reason: string): void {
    if (!this.#connections.has(connection.id)) return;
    this.#logger.info("connection_closed", {
      clientId: connection.id,
      subject: connection.auth.subject,
      code,
      reason,
    });
    this.#connections.delete(connection.id);
    this.#untrack(connection);
    try {
      connection.socket.write(encodeClose(code, reason));
    } catch (error) {
      this.#logger.debug("write_failed", {
        clientId: connection.id,
        closeFrame: true,
        error: describeError(error),
      });
    }
    connection.socket.destroy();
  }
}

function accept(key: string): string {
  return createHash("sha1").update(`${key}${GUID}`).digest("base64");
}

function refuse(socket: Duplex, status: string): boolean {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
  return false;
}

/** A close reason is at most 123 bytes on the wire. */
const MAX_CLOSE_REASON_BYTES = 123;

function refuseAfterUpgrade(socket: Duplex, key: string, detail: string): boolean {
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept(key)}`,
      `Sec-WebSocket-Protocol: ${SOCKET_PROTOCOL}`,
      "\r\n",
    ].join("\r\n"),
  );
  const reason = `unauthorized: ${detail}`.slice(0, MAX_CLOSE_REASON_BYTES);
  socket.write(encodeClose(POLICY_VIOLATION, reason));
  socket.end(() => socket.destroy());
  return false;
}

/** Best-effort `kind` from a value that failed to decode as a `ClientEnvelope`. */
function probeKind(parsed: unknown): string {
  if (parsed === null || typeof parsed !== "object") return "unknown";
  const kind = (parsed as { readonly kind?: unknown }).kind;
  return typeof kind === "string" ? kind : "unknown";
}
