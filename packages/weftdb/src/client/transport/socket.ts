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

/** Platform `WebSocket` surface, faked in tests. */
export interface WebSocketLike {
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  send(data: string): void;
  close(): void;
  readonly readyState: number;
}

export type WebSocketFactory = (url: string, protocols: readonly string[]) => WebSocketLike;

/** WebSocket `readyState` for OPEN. */
const OPEN_READY_STATE = 1;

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

export class SocketTransport implements MessageTransport, ConnectionSupervisor {
  private readonly factory: WebSocketFactory;
  private socket: WebSocketLike | undefined;
  private connecting: Promise<void> | undefined;
  private readonly listeners = new Set<(envelope: RelayEnvelope) => void>();
  private closed = false;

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
      try {
        socket = this.factory(this.options.url, [SOCKET_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${this.options.token()}`]);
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
        this.attach(socket);
        resolve();
      });
      socket.addEventListener("error", () => {
        if (settled) return;
        settled = true;
        reject(new Error("relay socket failed to open"));
      });
      socket.addEventListener("close", () => {
        if (settled) return;
        settled = true;
        reject(new Error("relay socket closed before opening"));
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

  /** Releases the socket and its listeners. A closed transport never dials again. */
  close(): void {
    this.closed = true;
    this.listeners.clear();
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }

  private attach(socket: WebSocketLike): void {
    this.socket = socket;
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
    const forget = (): void => {
      if (this.socket === socket) this.socket = undefined;
    };
    socket.addEventListener("close", forget);
    socket.addEventListener("error", forget);
  }
}
