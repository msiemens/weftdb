/**
 * §5.5: the relay has answered the push with a committed receipt, but the
 * client's cursor has not yet reached `outcomeRelaySeq`. Domain columns still
 * hold the optimistic value and `IntentStatus` is `awaiting_visibility`,
 * distinct from `settled`.
 *
 * `HoldableTransport` lets the push response through and withholds pulls, so
 * the window is deterministic rather than raced.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { startTestRelay, HoldableTransport } from "../support/relay.ts";
import {
  inspect,
  inspectSettled,
  openClient,
  seedNegotiatedIdentity,
  tempDatabaseFile,
  waitFor,
  waitForInspect,
  waitForSteadyState,
} from "../support/client.ts";
import type { ClientId } from "../../../packages/weftdb/src/core/protocol/index.ts";

describe("§5.5 awaiting-visibility window", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("holds at awaiting_visibility while the cursor-advancing pull is withheld, then settles", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-awaiting-visibility");
    cleanups.push(file.cleanup);
    await seedNegotiatedIdentity(file.path, "scope-a");

    const held: { current: HoldableTransport | null } = { current: null };
    const db = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: (ctx) => {
        const transport = new HoldableTransport(
          relay.transportFor(randomUUID() as ClientId, "dev-token")(ctx),
          (envelope) => envelope.kind === "session_envelope" && envelope.body.kind === "pull",
        );
        held.current = transport;
        return transport;
      },
      debug: true,
    });
    cleanups.push(() => void db.close());
    await waitForSteadyState(db);

    // Handshake/snapshot is done. Hold every subsequent PULL; push receipts
    // still pass.
    held.current?.hold();

    const created = await db.create("items", { title: "in flight", note: "", done: false });
    expect(created.held).toBe(false);
    if (created.rowUid === null) throw new Error("unreachable");

    // Wait until the relay has a terminal receipt. The push response is a
    // session_envelope but not a pull, so it is not held.
    await waitFor(
      async () => {
        const receipts = await relay.store.readSnapshot((s) => Object.values(s.receipts));
        return receipts.some((r) => r.terminal);
      },
      { timeoutMs: 5_000 },
    );

    // The client has admitted the push receipt, so the slot is terminal,
    // but the pull that would advance the cursor to `outcomeRelaySeq` is
    // withheld, so it cannot finalize.
    await waitFor(async () => (await db.statusOf(created.handle)).kind !== "pending", { timeoutMs: 5_000 });
    const duringHold = await db.statusOf(created.handle);
    expect(duringHold.kind).toBe("awaiting_visibility");
    expect(db.status().awaitingVisibilityCount).toBe(1);

    const awaiting = await inspect(db);
    const slot = awaiting.pending.find((txn) => txn.logicalIntentId === created.handle.logicalIntentId);
    expect(slot?.slot).toBe("terminal_awaiting_cursor");
    expect(awaiting.overlayDiff.find((d) => d.field === "title")?.overlay).toBe("in flight");
    expect(awaiting.held).toEqual([]);

    held.current?.release();

    const settled = await waitForInspect(db, inspectSettled, { timeoutMs: 5_000 });
    expect(settled.pending.find((txn) => txn.logicalIntentId === created.handle.logicalIntentId)?.slot).toBe(
      "terminal_finalized",
    );
    expect(await db.statusOf(created.handle)).toMatchObject({ kind: "settled" });
    expect(db.status().awaitingVisibilityCount).toBe(0);
  });
});
