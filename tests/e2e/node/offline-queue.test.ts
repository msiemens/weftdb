/**
 * Offline writes queue locally and drain on reconnect, driven through
 * `setOnline`/`wake` (`SyncLifecycle`), the sanctioned connectivity signal.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { startTestRelay } from "../support/relay.ts";
import {
  inspect,
  inspectSettled,
  openClient,
  readDomainRows,
  seedNegotiatedIdentity,
  tempDatabaseFile,
  waitFor,
  waitForInspect,
  waitForSteadyState,
} from "../support/client.ts";
import type { ClientId } from "../../../packages/weftdb/src/core/protocol/index.ts";

describe("offline writes queue and drain on reconnect", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("mutations made while offline stay pending, then drain once online again", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-offline-queue");
    cleanups.push(file.cleanup);
    // Without this, the drain cannot succeed on an ordinary bootstrapped
    // client (see `writer-epoch-never-negotiated.test.ts`).
    await seedNegotiatedIdentity(file.path, "scope-a");

    const db = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
      debug: true,
    });
    cleanups.push(() => void db.close());
    await waitForSteadyState(db);

    await db.setOnline(false);
    expect(db.status().online).toBe(false);
    expect(db.health().kind).toBe("offline");

    const created1 = await db.create("items", { title: "offline 1", note: "", done: false });
    const created2 = await db.create("items", { title: "offline 2", note: "", done: false });
    expect(created1.held).toBe(false);
    expect(created2.held).toBe(false);

    // Offline after a handshake: authoring is open, so these are pending
    // slots, not held intent. Genesis hold is `restart.test.ts`.
    const queued = await inspect(db);
    expect(queued.session.authoringPaused).toBe(false);
    expect(queued.held).toEqual([]);
    expect(queued.pending.map((txn) => txn.logicalIntentId).sort()).toEqual(
      [created1.handle.logicalIntentId, created2.handle.logicalIntentId].sort(),
    );
    expect(queued.pending.every((txn) => txn.slot === "unprocessed")).toBe(true);
    expect(
      queued.overlayDiff
        .filter((d) => d.field === "title")
        .map((d) => d.overlay)
        .sort(),
    ).toEqual(["offline 1", "offline 2"]);

    // Domain columns are visible locally even offline (§7.13: domain write
    // and intent commit together, independent of the network).
    expect(readDomainRows(file.path, "scope-a", "items")).toHaveLength(2);

    // Still offline, so the relay must not have a receipt.
    const beforeOnline = await relay.store.readSnapshot((s) => Object.keys(s.receipts).length);
    expect(beforeOnline).toBe(0);

    await db.setOnline(true);
    expect(db.status().online).toBe(true);
    await db.wake();

    await waitForInspect(db, inspectSettled, { timeoutMs: 5_000 });

    const afterOnline = await relay.store.readSnapshot((s) => Object.keys(s.receipts).length);
    expect(afterOnline).toBe(2);
  });

  it("a rejecting transport enters backoff, not a hot loop", async () => {
    // A transport that always rejects `send` must not cause unbounded
    // request volume. Same guarantee as `runtime.test.ts`, at the
    // assembled-client layer.
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-offline-hotloop");
    cleanups.push(file.cleanup);

    let sendAttempts = 0;
    const db = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: (ctx) => {
        const inner = relay.transportFor(randomUUID() as ClientId, "dev-token")(ctx);
        return {
          send: async () => {
            sendAttempts += 1;
            void inner; // never forwarded: every send fails
            throw new Error("connection refused");
          },
          subscribe: () => () => {},
        };
      },
    });
    cleanups.push(() => void db.close());

    // Wait for the failed handshake to enter reconnect/backoff.
    await waitFor(() => sendAttempts > 0, { timeoutMs: 2_000 });
    const first = sendAttempts;
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = sendAttempts;

    // A hot loop would produce hundreds of attempts in 200ms; healthy
    // backoff is a handful (default base delay is 500ms).
    expect(second - first).toBeLessThan(5);
  });
});
