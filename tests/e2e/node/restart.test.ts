/**
 * Restart over the same storage after settling, or while never reaching the
 * relay. Neither should produce quarantine. Distinct from
 * `refresh-quarantine.test.ts`'s interrupted-handshake window.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { startTestRelay } from "../support/relay.ts";
import {
  inspect,
  inspectSettled,
  openClient,
  readDomainRows,
  restartClient,
  seedNegotiatedIdentity,
  tempDatabaseFile,
  waitForInspect,
  waitForSteadyState,
} from "../support/client.ts";
import type { ClientId } from "../../../packages/weftdb/src/core/protocol/index.ts";

describe("restart over the same storage", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("a restart after a mutation has fully settled stays clean", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-restart-settled");
    cleanups.push(file.cleanup);
    await seedNegotiatedIdentity(file.path, "scope-a");

    const db1 = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
      debug: true,
    });
    await waitForSteadyState(db1);
    const created = await db1.create("items", { title: "settled before restart", note: "", done: false });
    await waitForInspect(db1, inspectSettled, { timeoutMs: 5_000 });

    const db2 = await restartClient(db1, {
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
      debug: true,
    });
    cleanups.push(() => void db2.close());
    await waitForSteadyState(db2);

    const after = await inspect(db2);
    expect(after.held).toEqual([]);
    expect(after.quarantine).toEqual([]);
    expect(after.overlayDiff).toEqual([]);
    expect(after.pending.every((txn) => txn.slot === "terminal_finalized")).toBe(true);
    expect(after.pending.find((txn) => txn.logicalIntentId === created.handle.logicalIntentId)?.slot).toBe(
      "terminal_finalized",
    );
    expect(readDomainRows(file.path, "scope-a", "items")).toHaveLength(1);
  });

  it("never-transmitted pending work stays pending across restart, not quarantined", async () => {
    // A relay exists but is unreachable for the whole test: a client that
    // has never completed a handshake. An always-rejecting transport, not
    // `setOnline(false)`: `setOnline` only flips the flag after `start()`
    // has already had a chance to handshake against a working transport.
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-restart-offline");
    cleanups.push(file.cleanup);
    const unreachable = () => ({
      send: async (): Promise<void> => {
        throw new Error("connection refused");
      },
      subscribe: () => () => {},
    });

    const db1 = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: unreachable,
      debug: true,
    });
    // §2.1: never handshaked, so never epoch-grounded. The write is
    // accepted and held (§2.12), not authored against an epoch no relay
    // issued. `pendingIntentCount` counts held intent as unsettled work.
    const created = await db1.create("items", { title: "offline only", note: "", done: false });
    expect(created.held).toBe(true);
    expect(db1.status().sessionEstablished).toBe(false);
    const heldBefore = await inspect(db1);
    expect(heldBefore.session.authoringPaused).toBe(true);
    expect(heldBefore.held.map((h) => h.logicalIntentId)).toEqual([created.handle.logicalIntentId]);
    expect(heldBefore.pending).toEqual([]);
    expect(heldBefore.overlayDiff.find((d) => d.field === "title")?.overlay).toBe("offline only");

    // §1.4 / §2.12: §2.6 derives the row uid from local
    // `(creator_writer_id, creator_row_seq)`, so the write is materialized
    // immediately. The hold is on the protocol attempt. The user's data
    // is already visible. A client offline from first launch never ends
    // the hold, so a row withheld until authoring is a row it never sees.
    expect(created.rowUid).not.toBeNull();
    const offlineRows = readDomainRows(file.path, "scope-a", "items");
    expect(offlineRows).toHaveLength(1);
    expect(offlineRows[0]?.["title"]).toBe("offline only");

    // The row is addressable, so an edit works while the intent is still held (§2.12).
    const renamed = await db1.set(
      "items",
      created.rowUid !== null ? created.rowUid : ("" as never),
      "title",
      "offline, renamed",
    );
    expect(renamed.held).toBe(true);
    expect(readDomainRows(file.path, "scope-a", "items")[0]?.["title"]).toBe("offline, renamed");

    const db2 = await restartClient(db1, {
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: unreachable,
      debug: true,
    });
    cleanups.push(() => void db2.close());

    // Create and rename, both held and durable. Looked up by
    // `logicalIntentId` after restart: that id is what survives authoring on resume.
    const heldAfter = await inspect(db2);
    expect(heldAfter.held.map((h) => h.logicalIntentId).sort()).toEqual(
      [created.handle.logicalIntentId, renamed.handle.logicalIntentId].sort(),
    );
    expect(heldAfter.pending).toEqual([]);
    expect(heldAfter.quarantine).toEqual([]);
    expect(heldAfter.session.authoringPaused).toBe(true);
    expect(heldAfter.overlayDiff.find((d) => d.field === "title")?.overlay).toBe("offline, renamed");
    expect(readDomainRows(file.path, "scope-a", "items")[0]?.["title"]).toBe("offline, renamed");
    void relay; // relay is running; this client never reaches it
  });

  it("restart rehydrates domain rows written before the restart", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-restart-rehydrate");
    cleanups.push(file.cleanup);
    await seedNegotiatedIdentity(file.path, "scope-a");

    const db1 = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
      debug: true,
    });
    await waitForSteadyState(db1);
    const created = await db1.create("items", { title: "still here", note: "", done: false });
    if (created.rowUid === null) throw new Error("unreachable");
    await waitForInspect(db1, inspectSettled, { timeoutMs: 5_000 });
    const before = await inspect(db1);

    const db2 = await restartClient(db1, {
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
      debug: true,
    });
    cleanups.push(() => void db2.close());
    await waitForSteadyState(db2);

    // Same writer identity survives the restart (§2.1/§2.7): a writer id
    // must never be reused, so it must also never be silently replaced.
    // Epoch is the incarnation fact; the fence is session-issued and may
    // advance on the new handshake.
    const after = await inspect(db2);
    expect(after.identity.writerId).toBe(before.identity.writerId);
    expect(after.identity.writerEpoch).toBe(before.identity.writerEpoch);
    expect(after.identity.writerFence).not.toBeNull();
    expect(after.identity.schemaGeneration).toBe(before.identity.schemaGeneration);

    const rows = readDomainRows(file.path, "scope-a", "items");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["_weft_row_uid"]).toBe(String(created.rowUid));
  });
});
