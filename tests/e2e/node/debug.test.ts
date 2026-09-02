/**
 * Assembled-runtime inspect: slot kinds, overlay vs shadow, writer identity
 * fields, and the envelope log. World-model tests already have
 * `ClientDurableState`; this is the live `ClientRuntime` projection.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { startTestRelay, HoldableTransport } from "../support/relay.ts";
import {
  inspect,
  inspectSettled,
  openClient,
  restartClient,
  seedNegotiatedIdentity,
  tempDatabaseFile,
  waitFor,
  waitForInspect,
  waitForSteadyState,
} from "../support/client.ts";
import type { ClientId } from "../../../packages/weftdb/src/core/protocol/index.ts";

describe("debug inspect on the assembled client", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("leaves debug unset when the opt-in is absent", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-debug-off");
    cleanups.push(file.cleanup);
    await seedNegotiatedIdentity(file.path, "scope-a");

    const db = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    cleanups.push(() => void db.close());
    expect(db.debug).toBeUndefined();
  });

  it("separates writerEpoch, writerFence, and schemaGeneration after handshake", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-debug-identity");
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

    const snap = await db.debug!.inspect();
    expect(snap.identity.writerEpoch).not.toBeNull();
    expect(snap.identity.writerFence).not.toBeNull();
    expect(snap.identity.schemaGeneration).not.toBeNull();
    expect(snap.session.authoringPaused).toBe(false);
    expect(snap.session.transmissionPaused).toBe(false);
    expect(snap.held).toEqual([]);
    expect(snap.pending).toEqual([]);
  });

  it("shows overlayDiff while a create is unsettled, then clears it", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-debug-overlay");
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

    const created = await db.create("items", { title: "inspect me", note: "", done: false });
    expect(created.held).toBe(false);

    const afterCreate = await db.debug!.inspect();
    expect(afterCreate.pending.length).toBeGreaterThan(0);
    expect(afterCreate.pending[0]?.logicalIntentId).toBe(created.handle.logicalIntentId);
    expect(afterCreate.pending[0]?.slot).not.toBe("diverged");
    const titleDiff = afterCreate.overlayDiff.find((d) => d.field === "title");
    expect(titleDiff?.overlay).toBe("inspect me");
    expect(afterCreate.overlayRows.length).toBeGreaterThan(0);

    await waitForInspect(db, inspectSettled, { timeoutMs: 5_000 });
    const settled = await inspect(db);
    expect(settled.held).toEqual([]);
    expect(settled.overlayDiff).toEqual([]);
    expect(settled.overlayRows).toEqual([]);
    expect(settled.pending.every((txn) => txn.slot === "terminal_finalized")).toBe(true);
  });

  it("keeps held intent as held across restart when the relay is unreachable", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-debug-held");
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
    const created = await db1.create("items", { title: "offline only", note: "", done: false });
    expect(created.held).toBe(true);

    const before = await db1.debug!.inspect();
    expect(before.held).toHaveLength(1);
    expect(before.held[0]?.logicalIntentId).toBe(created.handle.logicalIntentId);
    expect(before.pending).toEqual([]);
    expect(before.session.authoringPaused).toBe(true);
    expect(before.overlayDiff.find((d) => d.field === "title")?.overlay).toBe("offline only");

    const db2 = await restartClient(db1, {
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: unreachable,
      debug: true,
    });
    cleanups.push(() => void db2.close());

    const after = await db2.debug!.inspect();
    expect(after.held.map((h) => h.logicalIntentId)).toEqual([created.handle.logicalIntentId]);
    expect(after.pending).toEqual([]);
    expect(after.quarantine).toEqual([]);
  });

  it("records handshake envelopes on the wire log", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-debug-wire");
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

    const events = await db.debug!.wireLog();
    const handshakeOut = events.find((e) => e.direction === "out" && e.bodyKind === "handshake");
    const handshakeIn = events.find((e) => e.direction === "in" && e.bodyKind === "handshake");
    expect(handshakeOut).toBeDefined();
    expect(handshakeIn).toBeDefined();
    expect(handshakeOut?.summary.acquireWriterFence).toBe(true);
    expect(handshakeIn?.summary.disposition).toBe("normal");
  });

  it("observeInspect fires after a local mutation", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-debug-observe");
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

    const seen: number[] = [];
    const sub = db.debug!.observeInspect((snap) => {
      seen.push(snap.pending.length + snap.held.length);
    });
    await db.create("items", { title: "watched", note: "", done: false });
    await waitFor(() => seen.some((n) => n > 0), { timeoutMs: 5_000 });
    sub.unsubscribe();
  });

  it("a restart status scan pauses transmission while authoring stays open", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-debug-scan-axes");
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
    await db1.setOnline(false);
    const created = await db1.create("items", { title: "queued", note: "", done: false });
    expect(created.held).toBe(false);

    const held: { current: HoldableTransport | null } = { current: null };
    const db2 = await restartClient(db1, {
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: (ctx) => {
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
    cleanups.push(() => void db2.close());

    await waitFor(() => db2.status().outstandingPhases.includes("handshake"));
    const duringScan = await inspect(db2);
    expect(duringScan.session.authoringPaused).toBe(false);
    expect(duringScan.session.transmissionPaused).toBe(true);
    expect(duringScan.pending.some((txn) => txn.logicalIntentId === created.handle.logicalIntentId)).toBe(true);
    expect(db2.status().writerPaused).toBe(true);

    held.current?.release();
    await waitForInspect(
      db2,
      (snap) => snap.session.transmissionPaused === false && snap.session.authoringPaused === false,
      { timeoutMs: 5_000 },
    );
  });

  it("observeWire reports a push summary without the envelope", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-debug-observe-wire");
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

    const pushes: string[] = [];
    const sub = db.debug!.observeWire((event) => {
      if (event.direction === "out" && event.bodyKind === "push") {
        pushes.push(String(event.summary.attemptHash ?? ""));
      }
    });
    await db.create("items", { title: "on the wire", note: "", done: false });
    await waitFor(() => pushes.length > 0, { timeoutMs: 5_000 });
    expect(pushes[0]?.startsWith("sha256:")).toBe(true);
    sub.unsubscribe();
  });
});
