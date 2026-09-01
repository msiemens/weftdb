/**
 * In-process `MessageTransport` wired to a `RelayRuntime`. `send` hands the
 * envelope to `handle`; the `RelayResponseSink` delivers into `subscribe`
 * listeners: the same round-trip as a socket, without one.
 */

import type { ClientEnvelope, ClientId, RelayEnvelope } from "../../core/protocol/index.ts";
import type { AuthenticatedInboundEnvelope, RelayResponseSink, RelayRuntime } from "../../relay/index.ts";
import type { MessageTransport } from "../../shared/transport.ts";

export interface InProcessTransportOptions<Credential = unknown> {
  readonly runtime: RelayRuntime<Credential>;
  readonly clientId: ClientId;
  /** Passed to `RelayRuntime`'s `Authenticator` on every `send`. */
  readonly credential: Credential;
  /** Authentication failure or a thrown store error from `handle`. */
  onError?(error: unknown): void;
}

export class InProcessTransport<Credential = unknown> implements MessageTransport {
  private readonly listeners = new Set<(envelope: RelayEnvelope) => void>();
  private readonly sink: RelayResponseSink;

  constructor(private readonly options: InProcessTransportOptions<Credential>) {
    this.sink = {
      send: async (clientId, envelope) => {
        if (clientId !== this.options.clientId) return;
        for (const listener of this.listeners) listener(envelope);
      },
    };
  }

  /**
   * Resolves once the envelope is handed off, not once the relay answers.
   * `handle` runs as a microtask so the response always arrives after `send`
   * settles.
   */
  async send(envelope: ClientEnvelope): Promise<void> {
    const inbound: AuthenticatedInboundEnvelope<Credential> = {
      clientId: this.options.clientId,
      credential: this.options.credential,
      envelope,
    };
    queueMicrotask(() => {
      this.options.runtime.handle(inbound, this.sink).catch((error: unknown) => {
        this.options.onError?.(error);
      });
    });
  }

  subscribe(listener: (envelope: RelayEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
