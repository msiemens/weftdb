/** Production transport contracts. The protocol core never imports these. */

import type { ClientEnvelope, RelayEnvelope } from "../core/protocol/index.ts";

/** Duplex transport: responses arrive independently of any particular `send`. */
export interface MessageTransport {
  /**
   * Resolves when the local transport has accepted the envelope, not when the
   * relay has received or committed it.
   */
  send(envelope: ClientEnvelope): Promise<void>;

  subscribe(listener: (envelope: RelayEnvelope) => void): () => void;
}

/**
 * Optional HTTP adapter. A request/response runtime should feed the returned
 * envelope back through the same inbound path the protocol core uses.
 */
export interface HttpProtocolAdapter {
  request(envelope: ClientEnvelope): Promise<RelayEnvelope>;
}

/**
 * Redial probe for a duplex transport. `MessageTransport` has no connect, close,
 * or connection state. Kept off `MessageTransport` because HTTP has no
 * equivalent, and §1.4/§5.2 already make the protocol correct from send/receive
 * outcomes alone.
 */
export interface ConnectionSupervisor {
  /** Resolves when the underlying connection is usable again. */
  connect(): Promise<void>;
  onDisconnect(listener: () => void): () => void;
}

export function connectionSupervisorOf(transport: MessageTransport): ConnectionSupervisor | null {
  const candidate = transport as MessageTransport & Partial<ConnectionSupervisor>;
  if (typeof candidate.connect !== "function" || typeof candidate.onDisconnect !== "function") return null;
  const connect = candidate.connect.bind(transport);
  const onDisconnect = candidate.onDisconnect.bind(transport);
  return { connect: () => connect(), onDisconnect: (listener) => onDisconnect(listener) };
}
