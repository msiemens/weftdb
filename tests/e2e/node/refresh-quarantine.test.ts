/**
 * A mutation accepted before the first handshake is admitted must survive
 * it without landing `historically_ambiguous` (§3.13/§3.18).
 *
 * `durable.writerEpoch` is `Epoch | null`. `null` is absence; a sentinel
 * would be a structurally valid epoch. `authoringPaused` holds the write
 * as §2.12 intent until a fenced handshake grounds an epoch. Authoring
 * in that window would stamp a bootstrap placeholder as `authoredEpoch`;
 * §3.8 fixes attempt identity at authoring time, so `relayPush` would
 * refuse it `epoch_changed` for life.
 *
 * A restart is not vulnerable: `beginStatusScan` runs first, and its
 * fence-checked `txn_status` read (§3.13) wins the priority race against
 * a pull-refusal snapshot. Interrupted intent is classified
 * `proven_unprocessed` and migrated (§3.17) before any snapshot can see it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { startTestRelay, HoldableTransport } from "../support/relay.ts";
import {
  inspect,
  inspectSettled,
  openClient,
  readDomainRows,
  restartClient,
  tempDatabaseFile,
  waitFor,
  waitForInspect,
  type TestDatabase,
} from "../support/client.ts";
import type { ClientId } from "../../../packages/weftdb/src/core/protocol/index.ts";

describe("refresh-quarantine: epoch on the wire (§3.13/§3.18)", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("a pre-handshake mutation is not quarantined historically_ambiguous", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-refresh-quarantine-direct");
    cleanups.push(file.cleanup);

    const held: { current: HoldableTransport | null } = { current: null };
    const db = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: (ctx) => {
        // Hold the handshake itself. `cursorEpoch: null` closed the
        // window at the handshake response, so authoring must race the
        // handshake completing at all to land before `writerEpoch` is
        // negotiated.
        const transport = new HoldableTransport(
          relay.transportFor(randomUUID() as ClientId, "dev-token")(ctx),
          (envelope) => envelope.kind === "handshake_envelope",
        );
        transport.hold();
        held.current = transport;
        return transport;
      },
      debug: true,
    });
    cleanups.push(() => void db.close());

    await waitFor(() => db.status().outstandingPhases.includes("handshake"));
    // `writerEpoch` is still null. The handshake that would negotiate it
    // is withheld. This is the window.
    const beforeWrite = await inspect(db);
    expect(beforeWrite.identity.writerEpoch).toBeNull();
    expect(beforeWrite.identity.schemaGeneration).toBeNull();
    expect(beforeWrite.session.authoringPaused).toBe(true);
    expect(beforeWrite.session.carriers.some((c) => c.kind === "handshake" && c.requestId.length > 0)).toBe(true);

    // §2.1: accepted and held, not authored (§2.12). Authoring here would
    // stamp `authoredEpoch` with a value no relay issued; §3.8 fixes
    // attempt identity at authoring time, so `relayPush` would refuse it
    // `epoch_changed` for life: durable, visible, and permanently unsendable.
    const created = await db.create("items", { title: "hello", note: "", done: false });
    expect(created.held).toBe(true);
    expect(db.quarantine.count()).toBe(0);
    const heldSnap = await inspect(db);
    expect(heldSnap.held.map((h) => h.logicalIntentId)).toEqual([created.handle.logicalIntentId]);
    expect(heldSnap.pending).toEqual([]);
    expect(heldSnap.overlayDiff.find((d) => d.field === "title")?.overlay).toBe("hello");

    // §2.12: the create is optimistically visible in the domain columns
    // before any attempt exists. §2.6 needs only the writer and local
    // creation sequence. Assert before grounding: after the drain the
    // row would be visible even if hold-time visibility had failed.
    const beforeGrounding = readDomainRows(file.path, "scope-a", "items");
    expect(beforeGrounding).toHaveLength(1);
    expect(beforeGrounding[0]?.["title"]).toBe("hello");
    expect(created.rowUid).toBe(beforeGrounding[0]?.["_weft_row_uid"]);

    held.current?.release();

    // Once the handshake grounds the epoch, `continueWith` drains the held
    // queue (§2.12) and the attempt is authored under the negotiated epoch.
    const drained = await waitForInspect(db, inspectSettled, { timeoutMs: 5_000 });
    expect(drained.held).toEqual([]);
    expect(drained.identity.writerEpoch).not.toBeNull();
    expect(drained.identity.writerFence).not.toBeNull();
    expect(drained.identity.schemaGeneration).not.toBeNull();
    expect(drained.session.authoringPaused).toBe(false);
    expect(db.quarantine.count()).toBe(0);
    const rows = readDomainRows(file.path, "scope-a", "items");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["title"]).toBe("hello");
  });

  it("a restart with an interrupted session never produces historically_ambiguous (proven_unprocessed + §3.17 migration is ok)", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-refresh-quarantine-restart");
    cleanups.push(file.cleanup);

    const db1: TestDatabase = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: (ctx) => {
        // Same window as test 1: session 1 never admits its handshake.
        const transport = new HoldableTransport(
          relay.transportFor(randomUUID() as ClientId, "dev-token")(ctx),
          (envelope) => envelope.kind === "handshake_envelope",
        );
        transport.hold();
        return transport;
      },
      debug: true,
    });

    await waitFor(() => db1.status().outstandingPhases.includes("handshake"));
    // §2.1: session 1 never negotiates an epoch, so this is held intent
    // (§2.12). It is durable, which is what session 2 has to deal with.
    const created = await db1.create("items", { title: "hello", note: "", done: false });
    expect(created.held).toBe(true);
    const interrupted = await inspect(db1);
    expect(interrupted.held.map((h) => h.logicalIntentId)).toEqual([created.handle.logicalIntentId]);
    expect(interrupted.pending).toEqual([]);

    // Close session 1 (its held handshake is dropped, as a page reload
    // drops in-flight frames) and open session 2 over the same storage
    // with an ordinary transport.
    const db2 = await restartClient(db1, {
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
      debug: true,
    });
    cleanups.push(() => void db2.close());

    // The restart's §3.13 scan settles this before a pull-refusal
    // snapshot can see it (see module doc).
    const after = await waitForInspect(db2, (snap) => inspectSettled(snap) || snap.quarantine.length > 0, {
      timeoutMs: 5_000,
    });

    // Nothing reaches §3.15. The scan may classify the slot
    // `proven_unprocessed` and warrant a §3.17 migration. That is §3.13
    // working as designed, but no slot is left `historically_ambiguous`.
    expect(after.quarantine.some((entry) => entry.undecidable)).toBe(false);
    const entries = await db2.quarantine.list();
    expect(entries.some((e) => e.intent.recoveryClassification === "historically_ambiguous")).toBe(false);
  });
});
