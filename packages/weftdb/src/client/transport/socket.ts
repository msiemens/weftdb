/**
 * WebSocket `MessageTransport` and `ConnectionSupervisor`.
 *
 * `send` puts an envelope on the wire; `subscribe` fans inbound envelopes to
 * listeners. Request deadlines live in `client/runtime.ts`. Large messages
 * are RFC 6455 fragments reassembled by the platform `WebSocket`; this
 * transport has no application-level chunk protocol.
 */

import type { ClientEnvelope, RelayEnvelope } from "../../core/protocol/index.ts";
import type { ConnectionSupervisor, MessageTransport } from "../../shared/transport.ts";
import { decodeRelayEnvelope, encodeClientEnvelope } from "./http.ts";
import { reportWeftFailure } from "../log.ts";

/** A close carries why the relay hung up; an auth refusal arrives only as this. */
export interface SocketCloseLike {
  readonly code?: number;
  readonly reason?: string;
}

/** Platform `WebSocket` surface, faked in tests. */
export interface WebSocketLike {
  addEventListener(type: "open" | "error", listener: () => void): void;
  addEventListener(type: "close", listener: (event: SocketCloseLike) => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  send(data: string): void;
  close(): void;
  readonly readyState: number;
}

export type WebSocketFactory = (url: string, protocols: readonly string[]) => WebSocketLike;

/** WebSocket `readyState` for OPEN. */
const OPEN_READY_STATE = 1;

const NORMAL_CLOSURE = 1000;

/** What `relay/socket/hub.ts` closes with when it refuses a credential. */
const POLICY_VIOLATION = 1008;

function describeClose(event: SocketCloseLike): string {
  const code = event.code ?? 0;
  const reason = event.reason !== undefined && event.reason.length > 0 ? ` ${event.reason}` : "";
  return `code ${String(code)}${reason}`;
}

/**
 * Bearer token as a WebSocket subprotocol at upgrade. WHATWG `WebSocket` has
 * no header support; a query-string token would land in access logs.
 * `relay/socket/hub.ts` must agree on these protocol strings.
 */
export const SOCKET_PROTOCOL = "weft.sync.v1";
export const TOKEN_PROTOCOL_PREFIX = "weft.token.";

export interface SocketTransportOptions {
  readonly url: string;
  /** Read at every connect: a rotated credential must reach the next socket. */
  readonly token: () => string;
  readonly WebSocket?: WebSocketFactory;
}

const defaultFactory: WebSocketFactory = (url, protocols) => new WebSocket(url, [...protocols]);

export class SocketNotOpenError extends Error {
  constructor() {
    super("relay socket is not open");
    this.name = "SocketNotOpenError";
  }
}

/**
 * No credential was available at connect. A shared worker holds none until a
 * tab sends one, and the relay cannot tell an empty token from a wrong one.
 */
export class MissingCredentialError extends Error {
  constructor() {
    super("no credential available; not dialling the relay");
    this.name = "MissingCredentialError";
  }
}

export class CredentialRejectedError extends Error {
  constructor(readonly reason: string) {
    super(`the relay rejected the credential: ${reason}`);
    this.name = "CredentialRejectedError";
  }
}

export class SocketTransport implements MessageTransport, ConnectionSupervisor {
  private readonly factory: WebSocketFactory;
  private socket: WebSocketLike | undefined;
  private connecting: Promise<void> | undefined;
  private readonly listeners = new Set<(envelope: RelayEnvelope) => void>();
  private readonly disconnectListeners = new Set<() => void>();
  private closed = false;
  private rejected: { readonly token: string; readonly reason: string } | undefined;

  constructor(private readonly options: SocketTransportOptions) {
    this.factory = options.WebSocket ?? defaultFactory;
  }

  /** Resolves once the socket is open. Idempotent while open or opening. */
  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new SocketNotOpenError());
    if (this.socket?.readyState === OPEN_READY_STATE) return Promise.resolve();
    if (this.connecting !== undefined) return this.connecting;

    const attempt = new Promise<void>((resolve, reject) => {
      let settled = false;
      let socket: WebSocketLike;
      const token = this.options.token();
      if (token.length === 0) {
        // Dialling without one spends a rejected upgrade at the relay, which
        // costs a signature verification and trips failed-auth rate limits.
        reject(new MissingCredentialError());
        return;
      }
      if (this.rejected?.token === token) {
        reject(new CredentialRejectedError(this.rejected.reason));
        return;
      }
      try {
        socket = this.factory(this.options.url, [SOCKET_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`]);
      } catch (error) {
        reject(error instanceof Error ? error : new Error("could not open relay socket"));
        return;
      }

      socket.addEventListener("open", () => {
        settled = true;
        if (this.closed) {
          socket.close();
          reject(new SocketNotOpenError());
          return;
        }
        this.attach(socket, token);
        resolve();
      });
      socket.addEventListener("error", () => {
        if (settled) return;
        settled = true;
        reject(new Error("relay socket failed to open"));
      });
      socket.addEventListener("close", (event) => {
        if (settled) return;
        settled = true;
        if (event.code === POLICY_VIOLATION) {
          reject(this.noteRejection(token, event));
          return;
        }
        if (event.code !== NORMAL_CLOSURE) {
          reportWeftFailure("connection", `relay closed the socket before it opened: ${describeClose(event)}`, {
            url: this.options.url,
            code: event.code,
            reason: event.reason,
          });
        }
        reject(new Error(`relay socket closed before opening: ${describeClose(event)}`));
      });
    }).finally(() => {
      this.connecting = undefined;
    });

    this.connecting = attempt;
    return attempt;
  }

  /**
   * Resolves once the local socket has accepted the envelope, not once the
   * relay answers. Dials on first send (cold start hydrates `online: true`
   * and §5.6 handshakes immediately) and again after a drop (`forget` clears
   * `this.socket`). Nothing is queued while the core believes it was
   * transmitted (§2.5); a down relay is a slow send before `transport_offline`.
   *
   * `SocketNotOpenError` is the remaining case: a held socket that is already
   * closing. The runtime treats that as `transport_offline` and reconnects.
   */
  async send(envelope: ClientEnvelope): Promise<void> {
    if (this.socket === undefined) await this.connect();
    const socket = this.socket;
    if (socket === undefined || socket.readyState !== OPEN_READY_STATE) throw new SocketNotOpenError();
    socket.send(encodeClientEnvelope(envelope));
  }

  subscribe(listener: (envelope: RelayEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  /** Releases the socket and its listeners. A closed transport never dials again. */
  close(): void {
    this.closed = true;
    this.listeners.clear();
    this.disconnectListeners.clear();
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }

  private noteRejection(token: string, event: SocketCloseLike): CredentialRejectedError {
    const reason = describeClose(event);
    this.rejected = { token, reason };
    reportWeftFailure("connection", `relay rejected the credential: ${reason}`, {
      url: this.options.url,
      code: event.code,
      reason: event.reason,
    });
    return new CredentialRejectedError(reason);
  }

  private attach(socket: WebSocketLike, token: string): void {
    this.socket = socket;
    socket.addEventListener("close", (event) => {
      if (event.code === POLICY_VIOLATION) this.noteRejection(token, event);
      if (this.socket !== socket) return;
      this.socket = undefined;
      for (const listener of [...this.disconnectListeners]) listener();
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let envelope: RelayEnvelope;
      try {
        envelope = decodeRelayEnvelope(event.data);
      } catch {
        return;
      }
      for (const listener of this.listeners) listener(envelope);
    });
  }
}
