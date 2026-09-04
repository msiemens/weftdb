/**
 * A real `RelayRuntime` over the in-memory `LinearizableStore` production
 * uses when no external store is configured. Only the network is swapped
 * (`InProcessTransport`).
 *
 * One `TestRelay` persists across client sessions the way a real relay
 * process does. Constructing a new one is the only way to model a relay
 * restart (in-memory state is lost). Tests that need the relay still up
 * across a client restart must reuse one `TestRelay` and hand out fresh
 * transports, never construct a second one.
 */
import { randomUUID } from "node:crypto";
import {
  createRelayProtocol,
  DEFAULT_RELAY_LIMITS,
  type RelayConfig,
} from "../../../packages/weftdb/src/core/relay/index.ts";
import { negotiatedEpochFor } from "./client.ts";
import { digestCanonicalBytes } from "../../../packages/weftdb/src/shared/codec/digest.ts";
import { parseRowUid } from "../../../packages/weftdb/src/shared/codec/row-uid.ts";
import { InMemoryLinearizableStore } from "../../../packages/weftdb/src/relay/persistence/in-memory.ts";
import { emptyRelayState } from "../../../packages/weftdb/src/relay/persistence/state.ts";
import {
  RelayRuntime,
  type AuthenticatedInboundEnvelope,
  type RelayResponseSink,
} from "../../../packages/weftdb/src/relay/index.ts";
import { authContext, staticTokenAuthenticator } from "../../../packages/weftdb/src/relay/http/handler.ts";
import type { ClientId, Epoch, RelayEnvelope, SessionId } from "../../../packages/weftdb/src/core/protocol/index.ts";
import type { MessageTransport } from "../../../packages/weftdb/src/shared/transport.ts";
import type { RelayTransport } from "../../../packages/weftdb/src/client/index.ts";

export interface TestRelay {
  readonly runtime: RelayRuntime<string>;
  readonly store: InMemoryLinearizableStore;
  /** Registers `token -> (subject, scopes)`. Call before the client authenticates. */
  authorize(token: string, subject: string, scopes: readonly string[]): void;
  /** `RelayTransport` bound to this relay and one stable `clientId`. */
  transportFor(clientId: ClientId, token: string): RelayTransport;
}

/**
 * One in-memory relay. `nowMs` defaults to `Date.now`, matching
 * `ClientRuntime`. A frozen fake relay clock against a live client clock
 * trips §6.1/§6.3 `clock_skew` within a minute. A controlled-clock test must
 * pass the same clock (or lockstep clocks) to both sides.
 *
 * `epoch`, when given, replaces the scope-derived `mintEpoch` with a fixed
 * one. §5.16: a second `startTestRelay` for the same scope with a different
 * `epoch` models a relay restored from backup.
 */
export function startTestRelay(options: { readonly nowMs?: () => number; readonly epoch?: Epoch } = {}): TestRelay {
  const nowMs = options.nowMs ?? Date.now;

  const tokens = new Map<string, ReturnType<typeof authContext>>();
  const authenticator = staticTokenAuthenticator(tokens);

  const fixedEpoch = options.epoch;
  const relayConfig: RelayConfig = {
    limits: DEFAULT_RELAY_LIMITS,
    digest: digestCanonicalBytes,
    parseRowUid,
    // Deterministic per scope so `seedNegotiatedIdentity` can pre-agree.
    // Do not use this in `refresh-quarantine` tests: they need the real
    // bootstrap-vs-relay handshake this would mask.
    mintEpoch: (scopeId) => fixedEpoch ?? negotiatedEpochFor(scopeId),
  };

  const runtime = new RelayRuntime<string>({
    core: createRelayProtocol(relayConfig),
    store: new InMemoryLinearizableStore(emptyRelayState()),
    authenticator,
    sessions: { mint: () => randomUUID() as SessionId },
    nowMs,
  });

  return {
    runtime,
    store: runtime.deps.store as InMemoryLinearizableStore,
    authorize(token, subject, scopes) {
      tokens.set(token, authContext(subject, scopes));
    },
    transportFor(clientId, token) {
      return () => inProcessTransport(runtime, clientId, token);
    },
  };
}

/** `MessageTransport` used by `transportFor`, so `HoldableTransport` can wrap it. */
function inProcessTransport(runtime: RelayRuntime<string>, clientId: ClientId, token: string): MessageTransport {
  const listeners = new Set<(envelope: RelayEnvelope) => void>();
  const sink: RelayResponseSink = {
    send: async (id, envelope) => {
      if (id !== clientId) return;
      for (const listener of listeners) listener(envelope);
    },
  };
  return {
    async send(envelope) {
      const inbound: AuthenticatedInboundEnvelope<string> = { clientId, credential: token, envelope };
      // `send` resolves on handoff; the response arrives later via `subscribe`.
      queueMicrotask(() => {
        void runtime.handle(inbound, sink);
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * Holds back selected response envelopes until `release()`.
 *
 * Needed for the §5.5 awaiting-visibility window: let the PUSH receipt
 * through while withholding the PULL that would advance the cursor in the
 * same wake.
 */
export class HoldableTransport implements MessageTransport {
  private readonly listeners = new Set<(envelope: RelayEnvelope) => void>();
  private readonly held: RelayEnvelope[] = [];
  private holding = false;

  constructor(
    private readonly inner: MessageTransport,
    private readonly shouldHold: (envelope: RelayEnvelope) => boolean,
  ) {
    inner.subscribe((envelope) => {
      if (this.holding && this.shouldHold(envelope)) {
        this.held.push(envelope);
        return;
      }
      this.deliver(envelope);
    });
  }

  private deliver(envelope: RelayEnvelope): void {
    for (const listener of this.listeners) listener(envelope);
  }

  send(envelope: Parameters<MessageTransport["send"]>[0]): Promise<void> {
    return this.inner.send(envelope);
  }

  subscribe(listener: (envelope: RelayEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Start withholding envelopes `shouldHold` selects. */
  hold(): void {
    this.holding = true;
  }

  /** Stop withholding and flush held envelopes in arrival order. */
  release(): void {
    this.holding = false;
    const batch = this.held.splice(0);
    for (const envelope of batch) this.deliver(envelope);
  }
}
