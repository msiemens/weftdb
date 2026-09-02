/**
 * `WorkerPortTransport`: request/response correlation and push fan-out.
 * Timeout is the only peer-gone signal: a `MessagePort` announces neither
 * its own closing nor the other end's.
 */
import { describe, expect, it, vi } from "vitest";

import { MutationError, type ChangeSet, type SyncStatus } from "../api.ts";
import { WorkerPortTransport, type Endpoint, type WorkerMessage } from "./transport.ts";

function fakeStatus(): SyncStatus {
  return {
    started: true,
    online: true,
    sessionEstablished: false,
    outstandingPhases: [],
    pendingIntentCount: 0,
    heldIntentCount: 0,
    heldIntentBytes: 0,
    heldIntentLimitBytes: 1_000_000,
    heldIntentAtLimit: false,
    awaitingVisibilityCount: 0,
    resyncRequired: false,
    blockedClock: false,
    writerPaused: false,
    clientTransactionOpen: false,
    writesWaitingOnClientTransaction: false,
    quarantinedCount: 0,
    cursor: 0 as never,
    epoch: "" as never,
    schemaGeneration: 0 as never,
    schemaRefusal: null,
    writerId: "" as never,
  };
}

function fakeChangeSet(): ChangeSet {
  return { revision: 1 as never, cause: "pull", resetAll: false, rows: [], tables: [] };
}

class FakeEndpoint implements Endpoint {
  readonly sent: unknown[] = [];
  #listeners = new Set<(event: MessageEvent) => void>();

  postMessage(message: unknown): void {
    this.sent.push(message);
  }

  addEventListener(_type: "message", listener: (event: MessageEvent) => void): void {
    this.#listeners.add(listener);
  }

  removeEventListener(_type: "message", listener: (event: MessageEvent) => void): void {
    this.#listeners.delete(listener);
  }

  /** Worker reply. */
  deliver(message: WorkerMessage): void {
    const event = { data: message } as MessageEvent;
    for (const listener of [...this.#listeners]) listener(event);
  }
}

describe("WorkerPortTransport", () => {
  it("assigns increasing request ids and resolves on a matching response", async () => {
    const endpoint = new FakeEndpoint();
    const transport = new WorkerPortTransport(endpoint);

    const reply = transport.request({ type: "wake" });
    expect(endpoint.sent).toEqual([{ type: "wake", id: 1 }]);
    endpoint.deliver({ id: 1, ok: true, value: null });
    await expect(reply).resolves.toBeNull();

    transport.dispose();
  });

  it("rejects with the reported name and message on an error response", async () => {
    const endpoint = new FakeEndpoint();
    const transport = new WorkerPortTransport(endpoint);

    const reply = transport.request({ type: "wake" });
    endpoint.deliver({ id: 1, ok: false, error: "boom", errorName: "RuntimeStoppedError" });
    await expect(reply).rejects.toMatchObject({ message: "boom", name: "RuntimeStoppedError" });

    transport.dispose();
  });

  it("carries the worker's own stack on a reconstructed error, not this transport's", async () => {
    const endpoint = new FakeEndpoint();
    const transport = new WorkerPortTransport(endpoint);

    const reply = transport.request({ type: "wake" });
    const workerStack =
      "SyntaxError: Unexpected end of JSON input\n    at readState (client/persistence/sqlite.ts:458:20)";
    endpoint.deliver({ id: 1, ok: false, error: "boom", errorName: "SyntaxError", errorStack: workerStack });
    await expect(reply).rejects.toSatisfy((error: unknown) => {
      const stack = (error as Error).stack ?? "";
      return stack.includes("client/persistence/sqlite.ts") && !stack.includes("transport.ts");
    });

    transport.dispose();
  });

  it("reconstructs MutationError from an error response that includes the refusal", async () => {
    const endpoint = new FakeEndpoint();
    const transport = new WorkerPortTransport(endpoint);

    const reply = transport.request({ type: "wake" });
    endpoint.deliver({
      id: 1,
      ok: false,
      error: "unknown field",
      errorName: "MutationError",
      refusal: { kind: "schema_violation", detail: "unknown field" },
    });
    await expect(reply).rejects.toSatisfy(
      (error: unknown) => error instanceof MutationError && error.refusal.kind === "schema_violation",
    );

    transport.dispose();
  });

  it("times out an unanswered request and fires onClosed once", async () => {
    vi.useFakeTimers();
    try {
      const endpoint = new FakeEndpoint();
      const transport = new WorkerPortTransport(endpoint, { deadlineMs: 1_000 });
      const closed = vi.fn();
      transport.onClosed(closed);

      const reply = transport.request({ type: "wake" });
      const assertion = expect(reply).rejects.toThrow(/did not answer/);
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(closed).toHaveBeenCalledTimes(1);

      transport.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose rejects every outstanding request", async () => {
    const endpoint = new FakeEndpoint();
    const transport = new WorkerPortTransport(endpoint);
    const reply = transport.request({ type: "wake" });
    transport.dispose("shutting down");
    await expect(reply).rejects.toThrow("shutting down");
  });

  it("fans unsolicited pushes to every handler, distinct from a correlated response", () => {
    const endpoint = new FakeEndpoint();
    const transport = new WorkerPortTransport(endpoint);
    const received: unknown[] = [];
    transport.onPush((push) => received.push(push));

    const status = fakeStatus();
    const change = fakeChangeSet();
    endpoint.deliver({ push: "delta", status, change, rows: [], removed: [], results: [] });
    expect(received).toEqual([{ push: "delta", status, change, rows: [], removed: [], results: [] }]);

    transport.dispose();
  });
});
