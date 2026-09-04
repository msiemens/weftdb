/**
 * Local mutation reaches the relay, the relay commits, and the client's
 * pending count, cursor, and intent status reflect the outcome.
 *
 * Uses `seedNegotiatedIdentity`: an ordinary bootstrapped client's
 * `writerEpoch` is never negotiated, so `relayPush` refuses every push
 * `epoch_changed`. Seeding pre-agrees the epoch so this suite can exercise
 * a push that actually reaches the relay.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { startTestRelay } from "../support/relay.ts";
import {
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

describe("sync round trip", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("a create is pushed, receipted, and settles to pendingIntentCount 0", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-roundtrip");
    cleanups.push(file.cleanup);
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

    const created = await db.create("items", { title: "roundtrip", note: "", done: false });
    expect(created.held).toBe(false);
    if (created.rowUid === null) throw new Error("unreachable");

    expect(db.status().pendingIntentCount).toBe(1);

    // No manual `wake()`: `local_mutation` is chained through the ordinary
    // loop (`continueWith`), so it transmits on its own.
    const settled = await waitForInspect(db, inspectSettled, { timeoutMs: 5_000 });
    expect(settled.pending.find((txn) => txn.logicalIntentId === created.handle.logicalIntentId)?.slot).toBe(
      "terminal_finalized",
    );

    const status = await db.statusOf(created.handle);
    expect(status.kind === "settled" || status.kind === "awaiting_visibility").toBe(true);

    // Relay state: a terminal receipt exists for this slot.
    const relayState = await relay.store.readSnapshot((s) => s);
    const receipts = Object.values(relayState.receipts);
    expect(receipts.some((r) => r.terminal)).toBe(true);
  });

  it("a second client sees the first client's committed change after a pull", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const fileA = tempDatabaseFile("weft-roundtrip-a");
    const fileB = tempDatabaseFile("weft-roundtrip-b");
    cleanups.push(fileA.cleanup, fileB.cleanup);
    await seedNegotiatedIdentity(fileA.path, "scope-a");
    await seedNegotiatedIdentity(fileB.path, "scope-a");

    const dbA = await openClient({
      file: fileA.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
      debug: true,
    });
    cleanups.push(() => void dbA.close());
    await waitForSteadyState(dbA);

    const created = await dbA.create("items", { title: "from A", note: "", done: false });
    expect(created.held).toBe(false);
    await waitForInspect(dbA, inspectSettled, { timeoutMs: 5_000 });

    const dbB = await openClient({
      file: fileB.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    cleanups.push(() => void dbB.close());
    await waitForSteadyState(dbB);
    // B's handshake reports the relay's head and the loop pulls up to it.
    // `wake()` is an unambiguous trigger rather than the idle poll timer.
    await dbB.wake();

    await waitFor(() => readDomainRows(fileB.path, "scope-a", "items").length === 1, { timeoutMs: 5_000 });

    const rows = readDomainRows(fileB.path, "scope-a", "items");
    expect(rows[0]?.["title"]).toBe("from A");
  });
});
