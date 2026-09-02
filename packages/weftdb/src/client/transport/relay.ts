/**
 * Transport selection. Implementations live in `http.ts`, `socket.ts`, and
 * `in-process.ts`.
 */

import type { ClientEnvelope, RelayEnvelope } from "../../core/protocol/index.ts";
import type { MessageTransport } from "../../shared/transport.ts";
import { HttpTransport, type FetchLike } from "./http.ts";
import { SocketTransport, type WebSocketFactory } from "./socket.ts";

/**
 * How to reach the relay, as a factory called once per open. A deployment
 * supplies its own. The factory receives a credential accessor because
 * HTTP presents the token per request and a socket at connect time.
 */
export type RelayTransport = (context: { readonly credential: () => string | null }) => MessageTransport;

/**
 * Default. The relay answers when it has something to say; over HTTP that
 * would hold a request open against proxy idle timeouts.
 */
export function websocket(options: {
  readonly url: string;
  /** Injected `WebSocket` for tests or environments with no global. */
  readonly WebSocket?: WebSocketFactory;
}): RelayTransport {
  return ({ credential }) =>
    new SocketTransport({
      url: options.url,
      // Read at connect, not at dial: a socket presents its credential at
      // upgrade, and a rotated token reaches the next one this way.
      token: () => credential() ?? "",
      ...(options.WebSocket === undefined ? {} : { WebSocket: options.WebSocket }),
    });
}

/** For deployments that cannot hold a socket open. */
export function http(options: { readonly url: string; readonly fetch?: FetchLike }): RelayTransport {
  return ({ credential }) => httpMessageTransport(options, credential);
}

/**
 * §5.1. The runtime speaks send/subscribe; HTTP is request/response. The core
 * matches a response to its carrier by request id, so this adapts delivery
 * only.
 */
function httpMessageTransport(
  endpoint: { readonly url: string; readonly fetch?: FetchLike },
  credential: () => string | null,
): MessageTransport {
  const listeners = new Set<(envelope: RelayEnvelope) => void>();
  return {
    async send(envelope: ClientEnvelope): Promise<void> {
      // Read per request: a rotated credential must reach the next call.
      const client = new HttpTransport({
        url: endpoint.url,
        token: credential() ?? "",
        ...(endpoint.fetch === undefined ? {} : { fetch: endpoint.fetch }),
      });
      const response = await client.request(envelope);
      for (const listener of listeners) listener(response);
    },
    subscribe(listener: (envelope: RelayEnvelope) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
