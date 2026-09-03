/**
 * Pins epoch negotiation for an ordinary bootstrapped client.
 *
 * A first handshake that sends the bootstrap sentinel as `cursorEpoch` is
 * answered `epoch_changed`; `admitSnapshot` then zeros `writerFence` as if
 * this were a genuine §3.18 replacement, and nothing restores it until the
 * session drops, so a mutation after startup is never pushed.
 *
 * Even after a reconnect restores the fence, `authoredEpoch` is stamped
 * from `durable.writerEpoch`, which must be adopted from the handshake
 * (`admitHandshake`). If it stays the sentinel, `relayPush` refuses every
 * push `epoch_changed` for the writer's lifetime.
 *
 * Distinct from `refresh-quarantine.test.ts` (mutation pending at snapshot
 * admission). World-model fixtures construct `ClientDurableState` with an
 * epoch already agreed, so they never exercise a live handshake.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { startTestRelay } from "../support/relay.ts";
import {
  inspect,
  inspectSettled,
  openClient,
  restartClient,
  seedNegotiatedIdentity,
  tempDatabaseFile,
  waitForInspect,
  waitForSteadyState,
} from "../support/client.ts";
import type { ClientId } from "../../../packages/weftdb/src/core/protocol/index.ts";

function pushRejection(
  events: readonly { readonly bodyKind: string; readonly summary: { readonly disposition?: unknown } }[],
) {
  return events.find((e) => e.bodyKind === "push_protocol_error")?.summary.disposition ?? null;
}

describe("ordinary client epoch negotiation", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("a mutation authored right after startup keeps its fence and is pushed", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-writer-epoch-defect-a");
    cleanups.push(file.cleanup);

    const db = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
      debug: true,
    });
    cleanups.push(() => void db.close());
    // Past the first handshake and its snapshot: the window where a lost
    // fence would stay null for the rest of the session.
    await waitForSteadyState(db);

    const grounded = await inspect(db);
    expect(grounded.identity.writerEpoch).not.toBeNull();
    expect(grounded.identity.writerFence).not.toBeNull();
    expect(grounded.identity.schemaGeneration).not.toBeNull();
    expect(grounded.session.authoringPaused).toBe(false);

    const created = await db.create("items", { title: "never even sent", note: "", done: false });
    expect(created.held).toBe(false);

    // The fence must survive startup so this write is transmitted. If the
    // first handshake is answered `epoch_changed`, `admitSnapshot` zeros
    // `writerFence` as for a genuine epoch replacement and nothing restores
    // it short of a session restart.
    const settled = await waitForInspect(db, inspectSettled, { timeoutMs: 5_000 });
    const authored = settled.pending.find((txn) => txn.logicalIntentId === created.handle.logicalIntentId);
    expect(authored?.authoredEpoch).toBe(grounded.identity.writerEpoch);
    expect(authored?.slot).toBe("terminal_finalized");

    const log = await db.debug!.wireLog();
    expect(log.some((e) => e.direction === "out" && e.bodyKind === "push")).toBe(true);
    expect(pushRejection(log)).toBeNull();
  });

  it("a reconnected client authors in the negotiated epoch and its push is accepted", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-writer-epoch-defect-b");
    cleanups.push(file.cleanup);

    let db = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
      debug: true,
    });
    await waitForSteadyState(db);
    // Reconnect with nothing pending: the handshake gets a normal
    // disposition (shadow epoch already negotiated on disk), so
    // `writerFence` comes back, isolating authoredEpoch from the fence.
    db = await restartClient(db, {
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
      debug: true,
    });
    cleanups.push(() => void db.close());
    await waitForSteadyState(db);

    const grounded = await inspect(db);
    expect(grounded.identity.writerFence).not.toBeNull();
    expect(grounded.identity.writerEpoch).not.toBeNull();

    const created = await db.create("items", { title: "refused despite a valid fence", note: "", done: false });
    expect(created.held).toBe(false);

    // `admitHandshake` adopts the relay's epoch into `writerEpoch` when the
    // writer was fenced, so the attempt is authored in the epoch `relayPush`
    // checks. Wait on overlay-clear, because the receipt exists the
    // moment the push commits, while §5.5 finalizes only once an admitted
    // pull advances the cursor to `outcomeRelaySeq`.
    const settled = await waitForInspect(db, inspectSettled, { timeoutMs: 5_000 });
    expect(settled.pending.find((txn) => txn.logicalIntentId === created.handle.logicalIntentId)?.authoredEpoch).toBe(
      grounded.identity.writerEpoch,
    );
    expect(pushRejection(await db.debug!.wireLog())).toBeNull();
    expect(await relay.store.readSnapshot((s) => Object.keys(s.receipts).length)).toBe(1);
  });

  it("seeding a negotiated epoch up front lets the same kind of push succeed", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-writer-epoch-seeded");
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

    const grounded = await inspect(db);
    expect(grounded.identity.writerEpoch).not.toBeNull();
    expect(grounded.identity.writerFence).not.toBeNull();
    expect(grounded.identity.schemaGeneration).not.toBeNull();

    const created = await db.create("items", { title: "syncs fine once seeded", note: "", done: false });
    expect(created.held).toBe(false);
    const settled = await waitForInspect(db, inspectSettled, { timeoutMs: 5_000 });
    expect(settled.pending.find((txn) => txn.logicalIntentId === created.handle.logicalIntentId)?.authoredEpoch).toBe(
      grounded.identity.writerEpoch,
    );

    const receiptCount = await relay.store.readSnapshot((s) => Object.keys(s.receipts).length);
    expect(receiptCount).toBe(1);
  });
});
