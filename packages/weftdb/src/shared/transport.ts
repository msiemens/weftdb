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
 * or connection state. A dead socket is visible only as a rejected `send`.
 * Kept off `MessageTransport` because HTTP has no equivalent, and §1.4/§5.2
 * already make the protocol correct from send/receive outcomes alone.
 */
export interface ConnectionSupervisor {
  /** Resolves when the underlying connection is usable again. */
  connect(): Promise<void>;
}
