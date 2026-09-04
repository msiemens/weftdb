/**
 * Application-visible client transactions: several mutators, one slot;
 * throw/rollback leave nothing durable; `update` is one slot.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { MutationError } from "../../../packages/weftdb/src/client/index.ts";
import { startTestRelay } from "../support/relay.ts";
import {
  inspect,
  inspectSettled,
  openClient,
  readDomainRows,
  tempDatabaseFile,
  waitForInspect,
  waitForSteadyState,
} from "../support/client.ts";
import type { ClientId } from "../../../packages/weftdb/src/core/protocol/index.ts";

describe("client transactions", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  async function harness() {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-transact");
    cleanups.push(file.cleanup);
    const db = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
      debug: true,
    });
    cleanups.push(() => void db.close());
    await waitForSteadyState(db);
    return { db, file: file.path };
  }

  it("two sets inside transact are one slot", async () => {
    const { db, file } = await harness();
    const created = await db.create("items", { title: "before", note: "", done: false });
    expect(created.rowUid).not.toBeNull();
    if (created.rowUid === null) throw new Error("unreachable");
    await waitForInspect(db, inspectSettled, { timeoutMs: 5_000 });

    const result = await db.transact(async (tx) => {
      await tx.set("items", created.rowUid!, "title", "after");
      await tx.set("items", created.rowUid!, "done", true);
    });
    expect(result.kind).toBe("authored");
    const after = await inspect(db);
    expect(after.pending.filter((txn) => txn.slot !== "terminal_finalized")).toHaveLength(1);
    expect(after.held).toEqual([]);

    const rows = readDomainRows(file, "scope-a", "items");
    expect(rows[0]?.["title"]).toBe("after");
    expect(rows[0]?.["done"]).toBe(1);
  });

  it("two sets outside transact are two slots", async () => {
    const { db } = await harness();
    const created = await db.create("items", { title: "before", note: "", done: false });
    expect(created.rowUid).not.toBeNull();
    if (created.rowUid === null) throw new Error("unreachable");
    await waitForInspect(db, inspectSettled, { timeoutMs: 5_000 });
    await db.setOnline(false);

    const first = await db.set("items", created.rowUid, "title", "after");
    const second = await db.set("items", created.rowUid, "done", true);
    expect(first.handle.localTxnRecordId).not.toBe(second.handle.localTxnRecordId);
    const queued = await inspect(db);
    expect(queued.pending.filter((txn) => txn.slot !== "terminal_finalized")).toHaveLength(2);
    expect(queued.held).toEqual([]);
  });

  it("throw mid-transact rolls back: no domain row, no pending intent", async () => {
    const { db, file } = await harness();
    const before = await inspect(db);

    await expect(
      db.transact(async (tx) => {
        const uid = await tx.create("items", { title: "ghost", note: "", done: false });
        await tx.set("items", uid, "nonexistentField" as never, "x" as never);
      }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof MutationError && error.refusal.kind === "schema_violation",
    );

    expect(readDomainRows(file, "scope-a", "items")).toHaveLength(0);
    const after = await inspect(db);
    expect(after.held).toEqual(before.held);
    expect(after.pending.map((txn) => txn.logicalIntentId)).toEqual(before.pending.map((txn) => txn.logicalIntentId));
  });

  it("tx.rollback() returns rolled_back and leaves no row", async () => {
    const { db, file } = await harness();
    const result = await db.transact(async (tx) => {
      await tx.create("items", { title: "nope", note: "", done: false });
      tx.rollback();
    });
    expect(result.kind).toBe("rolled_back");
    expect(readDomainRows(file, "scope-a", "items")).toHaveLength(0);
    const after = await inspect(db);
    expect(after.held).toEqual([]);
    expect(after.pending.every((txn) => txn.slot === "terminal_finalized")).toBe(true);
  });

  it("empty transact is empty, not a slot", async () => {
    const { db } = await harness();
    const pending = (await inspect(db)).pending.map((txn) => txn.logicalIntentId);
    const result = await db.transact(async () => "ok");
    expect(result).toEqual({ kind: "empty", value: "ok" });
    expect((await inspect(db)).pending.map((txn) => txn.logicalIntentId)).toEqual(pending);
  });

  it("update two fields outside transact is one slot", async () => {
    const { db, file } = await harness();
    const created = await db.create("items", { title: "before", note: "", done: false });
    expect(created.rowUid).not.toBeNull();
    if (created.rowUid === null) throw new Error("unreachable");
    await waitForInspect(db, inspectSettled, { timeoutMs: 5_000 });

    const updated = await db.update("items", created.rowUid, { title: "after", done: true });
    expect(updated.held).toBe(false);
    const after = await inspect(db);
    expect(after.pending.filter((txn) => txn.slot !== "terminal_finalized")).toHaveLength(1);
    expect(readDomainRows(file, "scope-a", "items")[0]?.["title"]).toBe("after");
    expect(readDomainRows(file, "scope-a", "items")[0]?.["done"]).toBe(1);
  });

  it("nested transact throws transaction_open", async () => {
    const { db } = await harness();
    await expect(
      db.transact(async () => {
        await db.transact(async () => "inner");
      }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof MutationError && error.refusal.kind === "transaction_open",
    );
  });

  it("genesis transact is held, not refused", async () => {
    const file = tempDatabaseFile("weft-transact-genesis");
    cleanups.push(file.cleanup);
    const unreachable = () => ({
      send: async (): Promise<void> => {
        throw new Error("connection refused");
      },
      subscribe: () => () => {},
    });
    const db = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: unreachable,
      debug: true,
    });
    cleanups.push(() => void db.close());

    const result = await db.transact(async (tx) => {
      return tx.create("items", { title: "held", note: "", done: false });
    });
    expect(result.kind).toBe("held");
    if (result.kind !== "held") throw new Error("unreachable");
    expect(result.materialized).toBe(true);
    expect(result.createdRowUids[0]).not.toBeNull();
    const snap = await inspect(db);
    expect(snap.held).toHaveLength(1);
    expect(snap.pending).toEqual([]);
    expect(snap.session.authoringPaused).toBe(true);
    expect(readDomainRows(file.path, "scope-a", "items")).toHaveLength(1);
  });

  it("create then set on the returned uid in one transact", async () => {
    const { db, file } = await harness();
    const result = await db.transact(async (tx) => {
      const uid = await tx.create("items", { title: "draft", note: "", done: false });
      await tx.set("items", uid, "title", "ready");
      const snapshot = await tx.get("items", uid);
      expect(snapshot?.title).toBe("ready");
      return uid;
    });
    expect(result.kind).toBe("authored");
    if (result.kind !== "authored") throw new Error("unreachable");
    expect(result.createdRowUids).toEqual([result.value]);
    const after = await inspect(db);
    expect(after.pending.filter((txn) => txn.slot !== "terminal_finalized")).toHaveLength(1);

    const rows = readDomainRows(file, "scope-a", "items");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["_weft_row_uid"]).toBe(String(result.value));
    expect(rows[0]?.["title"]).toBe("ready");
  });
});
