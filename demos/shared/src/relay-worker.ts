/**
 * The relay, running in the visitor's own browser.
 *
 * One `RelayRuntime` over the in-memory `LinearizableStore` production uses
 * when no external store is configured, serving a port to each tab of the
 * origin. Only the network is gone. The envelopes, the fencing, the receipts
 * and the refusals are the ones a deployed relay would produce, which is what
 * a demo on a static page cannot otherwise have.
 *
 * Nothing here reaches storage, so a scope's history lasts as long as the
 * worker. Close every tab of the origin and the relay's copy is gone, while
 * each tab keeps its own rows in its own database.
 *
 * Split from the module that binds it to `onconnect` because `SharedWorker`
 * does not exist under Node, and a relay reachable only by constructing one
 * would be a relay no test could drive.
 */

import type { ClientId, Epoch, ScopeId, SessionId } from "weftdb/core/protocol";
import {
  createRelayProtocol,
  digestCanonicalBytes,
  emptyRelayState,
  parseRowUid,
  DEFAULT_RELAY_LIMITS,
  InMemoryLinearizableStore,
  RelayRuntime,
  type Authenticator,
  type RelayResponseSink,
} from "weftdb/relay";
import { demoAuthenticator } from "./auth.ts";
import { RELAY_WIRE, isRelayWireMessage, type RelayEndpoint, type RelayWireMessage } from "./relay-port.ts";

export interface DemoRelayOptions {
  readonly authenticator?: Authenticator<string>;
  /** A refused token and a store failure both land here. Defaults to the console. */
  readonly onError?: (error: unknown) => void;
  nowMs?(): number;
}

export interface DemoRelay {
  connect(port: RelayEndpoint): void;
  readonly runtime: RelayRuntime<string>;
  readonly connections: number;
  stop(): void;
}

export function serveDemoRelay(options: DemoRelayOptions = {}): DemoRelay {
  const store = new InMemoryLinearizableStore(emptyRelayState());
  const onError = options.onError ?? ((error: unknown) => console.error("weft demo relay", error));
  const runtime = new RelayRuntime<string>({
    core: createRelayProtocol({
      limits: DEFAULT_RELAY_LIMITS,
      digest: digestCanonicalBytes,
      parseRowUid,
      // Random per scope. This relay keeps nothing, so closing every tab of
      // the origin retires its history, and §5.16 makes an epoch the claim
      // that nothing before it is comparable. Deriving one from the scope id
      // would hand a recreated scope the epoch a client still holds shadow
      // for, and that client would treat a dead cursor as meaningful.
      mintEpoch: () => crypto.randomUUID() as Epoch,
    }),
    store,
    authenticator: options.authenticator ?? demoAuthenticator,
    sessions: { mint: () => crypto.randomUUID() as SessionId },
    nowMs: () => (options.nowMs === undefined ? Date.now() : options.nowMs()),
    onAdvance: (scopeId, mover) => announce(scopeId, mover),
  });

  const connections = new Map<
    RelayEndpoint,
    { readonly clientId: ClientId; readonly listener: (event: MessageEvent<unknown>) => void }
  >();
  let serving = true;

  /**
   * §5.22 to every connection but the one that moved the scope. The notice is
   * a `RelayEnvelope`, so it reaches the client core through the path a
   * response takes.
   */
  const announce = (scopeId: ScopeId, mover: ClientId): void => {
    for (const [port, connection] of connections) {
      if (connection.clientId === mover) continue;
      port.postMessage({
        weft: RELAY_WIRE,
        kind: "response",
        envelope: { kind: "advance_envelope", scopeId },
      } satisfies RelayWireMessage);
    }
  };

  const serve = async (port: RelayEndpoint, clientId: ClientId, message: RelayWireMessage): Promise<void> => {
    if (message.kind !== "request") return;
    const sink: RelayResponseSink = {
      send: async (addressed, envelope) => {
        if (addressed !== clientId) return;
        port.postMessage({ weft: RELAY_WIRE, kind: "response", envelope } satisfies RelayWireMessage);
      },
    };
    await runtime.handle({ clientId, credential: message.token, envelope: message.envelope }, sink);
  };

  return {
    runtime,
    get connections() {
      return connections.size;
    },
    connect: (port) => {
      if (!serving) return;
      const clientId = crypto.randomUUID() as ClientId;
      const listener = (event: MessageEvent<unknown>): void => {
        if (!serving) return;
        const message = event.data;
        if (!isRelayWireMessage(message)) return;
        void serve(port, clientId, message).catch(onError);
      };
      connections.set(port, { clientId, listener });
      port.addEventListener("message", listener);
      port.start?.();
    },
    stop: () => {
      serving = false;
      for (const [port, { listener }] of connections) port.removeEventListener("message", listener);
      connections.clear();
    },
  };
}
