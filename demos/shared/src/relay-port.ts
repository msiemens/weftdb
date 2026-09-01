/**
 * The wire between a demo's storage worker and the relay running beside it.
 *
 * §5.1 carriers travel as whole envelopes, so this adds no framing of its own.
 * A `MessagePort` preserves order and delivers structured clones, which covers
 * everything a `ClientEnvelope` holds, so the demo wire is the envelope plus
 * the credential the relay authenticates it under.
 *
 * §5.22's advance notification needs no message of its own: it is a
 * `RelayEnvelope`, so it travels as an ordinary response and the client core
 * admits it.
 */

import type { ClientEnvelope, RelayEnvelope } from "weftdb/core/protocol";
import type { RelayTransport } from "weftdb/client";

export const RELAY_WIRE = "weft-demo-relay-wire";

export type RelayWireMessage =
  | {
      readonly weft: typeof RELAY_WIRE;
      readonly kind: "request";
      readonly token: string;
      readonly envelope: ClientEnvelope;
    }
  | {
      readonly weft: typeof RELAY_WIRE;
      readonly kind: "response";
      readonly envelope: RelayEnvelope;
    };

/**
 * One end of a connection to the relay. Structural, so the same source
 * describes a browser `MessagePort` and the `node:worker_threads` port a test
 * drives the assembly with.
 */
export interface RelayEndpoint {
  postMessage(message: unknown, transfer?: readonly unknown[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  /** Required before a queued `MessagePort` delivers. */
  start?(): void;
  close?(): void;
}

/** A `SharedWorker` global scope, named here because this workspace omits the worker library. */
export interface DemoWorkerScope {
  onconnect: ((event: { readonly ports: readonly RelayEndpoint[] }) => void) | null;
}

export function isRelayWireMessage(value: unknown): value is RelayWireMessage {
  return typeof value === "object" && value !== null && (value as { readonly weft?: unknown }).weft === RELAY_WIRE;
}

/** A send this device cannot make yet. §1.4 admits it as an ordinary state. */
export class DemoRelayUnreachable extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "DemoRelayUnreachable";
  }
}

/**
 * The storage worker's one line to the relay, and the transports the databases
 * in that worker run over it.
 *
 * A worker cannot construct a `SharedWorker`, so the page transfers the port
 * in. Every send before one arrives fails, which §1.4 already admits as an
 * ordinary state, and `connect` is the redial the SQLite connector supervises.
 * `adopt` wakes the database on the line so a first open reaches the relay
 * when the port lands instead of waiting out its request timeout.
 *
 * One line per database. A line is one port and so one connection at the
 * relay, and an envelope arriving is evidence the connection is alive, so a
 * shared line would put a device back online that its tab had taken offline.
 */
export class DemoRelayLine {
  #endpoint: RelayEndpoint | undefined;
  #listener: ((event: MessageEvent<unknown>) => void) | undefined;
  readonly #responses = new Set<(envelope: RelayEnvelope) => void>();
  readonly #waiting = new Set<() => void>();
  readonly #adopted = new Set<() => void>();

  get reachable(): boolean {
    return this.#endpoint !== undefined;
  }

  /**
   * Takes a port to the relay and lets go of the one it was holding.
   *
   * The newest is the one known to be live. A port whose worker the browser
   * stopped stays open at this end and answers nothing, and a tab that has
   * just built a fresh connection is the only evidence of that there is.
   */
  adopt(endpoint: RelayEndpoint): void {
    this.#release();
    const listener = (event: MessageEvent<unknown>): void => {
      const message = event.data;
      if (!isRelayWireMessage(message)) return;
      if (message.kind === "response") {
        for (const listen of [...this.#responses]) listen(message.envelope);
      }
    };
    endpoint.addEventListener("message", listener);
    endpoint.start?.();
    this.#endpoint = endpoint;
    this.#listener = listener;
    for (const resolve of [...this.#waiting]) resolve();
    this.#waiting.clear();
    for (const wake of [...this.#adopted]) wake();
  }

  onAdopted(listener: () => void): () => void {
    this.#adopted.add(listener);
    return () => {
      this.#adopted.delete(listener);
    };
  }

  transport(credential: () => string | null): RelayLineTransport {
    return new RelayLineTransport(this, credential);
  }

  send(token: string, envelope: ClientEnvelope): void {
    const endpoint = this.#endpoint;
    if (endpoint === undefined) {
      throw new DemoRelayUnreachable("this device has no port to the relay yet");
    }
    endpoint.postMessage({
      weft: RELAY_WIRE,
      kind: "request",
      token,
      envelope,
    } satisfies RelayWireMessage);
  }

  subscribe(listener: (envelope: RelayEnvelope) => void): () => void {
    this.#responses.add(listener);
    return () => {
      this.#responses.delete(listener);
    };
  }

  /** Settles once a port exists. The runtime's reconnect waits on this. */
  awaitPort(): Promise<void> {
    if (this.#endpoint !== undefined) return Promise.resolve();
    return new Promise((resolve) => this.#waiting.add(resolve));
  }

  close(): void {
    this.#release();
    this.#responses.clear();
    this.#adopted.clear();
  }

  #release(): void {
    const endpoint = this.#endpoint;
    const listener = this.#listener;
    if (endpoint !== undefined && listener !== undefined) {
      endpoint.removeEventListener("message", listener);
    }
    endpoint?.close?.();
    this.#endpoint = undefined;
    this.#listener = undefined;
  }
}

/**
 * One database's `MessageTransport` over a shared line, and the
 * `ConnectionSupervisor` the SQLite connector redials through.
 *
 * The credential is read per send because a transport holds no copy of it and
 * a tab may rotate the token underneath an open session.
 *
 * A worker cannot read the storage a token lives in, so the tab sends one
 * (`auth`, which reaches `startWeftWorker`'s accessor) and the database opens
 * before it arrives. Sending in that window would present the relay an empty
 * credential and be refused, so it fails here as an unreachable relay instead.
 * `setCredential` reconnects once the real token lands, which is what makes
 * the wait a moment rather than a retry interval.
 */
export class RelayLineTransport {
  readonly #line: DemoRelayLine;
  readonly #credential: () => string | null;

  constructor(line: DemoRelayLine, credential: () => string | null) {
    this.#line = line;
    this.#credential = credential;
  }

  // `async`, so an unreachable relay reaches the caller as a rejected promise.
  // A synchronous throw escapes whatever the runtime wrapped the await in.
  async send(envelope: ClientEnvelope): Promise<void> {
    const token = this.#credential();
    if (token === null || token === "") {
      throw new DemoRelayUnreachable("this device has no credential yet, so nothing was sent");
    }
    this.#line.send(token, envelope);
  }

  subscribe(listener: (envelope: RelayEnvelope) => void): () => void {
    return this.#line.subscribe(listener);
  }

  connect(): Promise<void> {
    return this.#line.awaitPort();
  }
}

/** The `RelayTransport` a demo hands the SQLite connector. */
export function relayOverLine(line: DemoRelayLine): RelayTransport {
  return ({ credential }) => line.transport(credential);
}
