/**
 * `Endpoint` conformance suite. Delivery, fan-out to every listener, and
 * listener removal, run against a real `MessageChannel` port and a fake.
 */
import { describe, expect, it } from "vitest";

import type { Endpoint } from "../../packages/weftdb/src/client/worker/transport.ts";

export interface EndpointPair {
  readonly a: Endpoint;
  readonly b: Endpoint;
}

export interface EndpointContractFixture {
  /** A fresh, connected pair. A message posted on one side reaches the other. */
  pair(): EndpointPair;
}

function collect(endpoint: Endpoint): { readonly received: unknown[]; stop(): void } {
  const received: unknown[] = [];
  const listener = (event: MessageEvent): void => {
    received.push(event.data);
  };
  endpoint.addEventListener("message", listener);
  endpoint.start?.();
  return {
    received,
    stop: () => {
      endpoint.removeEventListener("message", listener);
    },
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

export function runEndpointContract(label: string, fixture: EndpointContractFixture): void {
  describe(`Endpoint contract: ${label}`, () => {
    it("delivers a message posted on one side to a listener on the other", async () => {
      const { a, b } = fixture.pair();
      const listener = collect(b);
      a.postMessage({ hello: "world" });
      await flush();
      expect(listener.received).toEqual([{ hello: "world" }]);
      listener.stop();
    });

    it("delivers to every listener registered on the receiving side", async () => {
      const { a, b } = fixture.pair();
      const first = collect(b);
      const second = collect(b);
      a.postMessage("one");
      await flush();
      expect(first.received).toEqual(["one"]);
      expect(second.received).toEqual(["one"]);
      first.stop();
      second.stop();
    });

    it("stops delivering to a removed listener without affecting another", async () => {
      const { a, b } = fixture.pair();
      const first = collect(b);
      const second = collect(b);
      first.stop();
      a.postMessage("two");
      await flush();
      expect(first.received).toEqual([]);
      expect(second.received).toEqual(["two"]);
      second.stop();
    });

    it("preserves the order messages were posted in", async () => {
      const { a, b } = fixture.pair();
      const listener = collect(b);
      a.postMessage(1);
      a.postMessage(2);
      a.postMessage(3);
      await flush();
      expect(listener.received).toEqual([1, 2, 3]);
      listener.stop();
    });

    it("close, when present, does not throw", () => {
      const { a } = fixture.pair();
      expect(() => a.close?.()).not.toThrow();
    });
  });
}

// ===========================================================================
// A strict fake pair, modeling a browser `MessagePort`'s weaker guarantee
// ===========================================================================

/**
 * Unlike `node:worker_threads`, a browser `MessagePort` queues messages
 * until `start()` is called; adding a listener alone does not begin
 * delivery. `startWeftWorker`'s port lifecycle bug shipped past a green
 * suite because every test doubled as a `MessageChannel`, which does not
 * have this requirement.
 */
interface Side {
  readonly queue: unknown[];
  readonly listeners: Set<(event: MessageEvent) => void>;
  started: boolean;
}

function deliver(side: Side): void {
  if (!side.started) return;
  for (const message of side.queue.splice(0)) {
    for (const listener of [...side.listeners]) listener({ data: message } as MessageEvent);
  }
}

/** `mine` is what this end listens on; `theirs` is what `postMessage` reaches. */
function makeEndpoint(mine: Side, theirs: Side): Endpoint {
  return {
    postMessage: (message) => {
      theirs.queue.push(message);
      deliver(theirs);
    },
    addEventListener: (_type, listener) => {
      mine.listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      mine.listeners.delete(listener);
    },
    start: () => {
      mine.started = true;
      deliver(mine);
    },
    close: () => {
      mine.listeners.clear();
    },
  };
}

export function pairedFakeEndpoints(): EndpointPair {
  const left: Side = { queue: [], listeners: new Set(), started: false };
  const right: Side = { queue: [], listeners: new Set(), started: false };
  return {
    a: makeEndpoint(left, right),
    b: makeEndpoint(right, left),
  };
}
