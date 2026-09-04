/**
 * §5.16 / §5.17: a transaction in the ordinary §5.5 `terminal_awaiting_cursor`
 * window survives an epoch replacement without being reclassified
 * `lineage_uncertain`.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { startTestRelay, HoldableTransport } from "../support/relay.ts";
import { openClient, restartClient, tempDatabaseFile, waitFor, waitForSteadyState } from "../support/client.ts";
import type { ClientId, Epoch } from "../../../packages/weftdb/src/core/protocol/index.ts";

describe("§5.16/§5.17 epoch replacement during the awaiting-visibility window", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("does not quarantine a transaction its own receipt already confirmed committed", async () => {
    const relay1 = startTestRelay({ epoch: "epoch:e1" as Epoch });
    relay1.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-epoch-replace-committed");
    cleanups.push(file.cleanup);

    const held: { current: HoldableTransport | null } = { current: null };
    const db1 = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: (ctx) => {
        const transport = new HoldableTransport(
          relay1.transportFor(randomUUID() as ClientId, "dev-token")(ctx),
          (envelope) => envelope.kind === "session_envelope" && envelope.body.kind === "pull",
        );
        held.current = transport;
        return transport;
      },
    });
    await waitForSteadyState(db1);

    held.current?.hold();
    const created = await db1.create("items", { title: "in flight", note: "", done: false });
    expect(created.held).toBe(false);

    await waitFor(
      async () => {
        const receipts = await relay1.store.readSnapshot((s) => Object.values(s.receipts));
        return receipts.some((r) => r.terminal);
      },
      { timeoutMs: 5_000 },
    );
    await waitFor(async () => (await db1.statusOf(created.handle)).kind !== "pending", { timeoutMs: 5_000 });
    const beforeReplacement = await db1.statusOf(created.handle);
    expect(beforeReplacement.kind).toBe("awaiting_visibility");

    const relay2 = startTestRelay({ epoch: "epoch:e2" as Epoch });
    relay2.authorize("dev-token", "dev-user", ["scope-a"]);
    const db2 = await restartClient(db1, {
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay2.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    cleanups.push(() => void db2.close());
    await waitForSteadyState(db2);

    // §5.17: the receipt already established this transaction committed in
    // the abandoned epoch, so it must not come back as an undecidable
    // quarantine.
    const afterReplacement = await db2.statusOf(created.handle);
    expect(afterReplacement.kind).not.toBe("quarantined");
    expect(db2.quarantine.count()).toBe(0);
  });
});
