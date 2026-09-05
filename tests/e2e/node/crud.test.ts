/**
 * Create/edit/delete/restore over a real client, SQLite, and in-process
 * relay. Asserts on domain columns a second SQLite connection reads. A
 * missing materialization or a hardcoded index on a dropped column shows
 * up as a missing row or column mismatch. Those failures stay in the
 * assertion; they do not throw from the client.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";

import { MutationError } from "../../../packages/weftdb/src/client/index.ts";
import { startTestRelay } from "../support/relay.ts";
import { openClient, readDomainRows, tempDatabaseFile, waitForSteadyState } from "../support/client.ts";
import type { ClientId } from "../../../packages/weftdb/src/core/protocol/index.ts";

describe("domain-column CRUD", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  async function harness() {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const file = tempDatabaseFile("weft-crud");
    cleanups.push(file.cleanup);
    const db = await openClient({
      file: file.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    cleanups.push(() => void db.close());
    await waitForSteadyState(db);
    return { db, file: file.path };
  }

  it("a create is visible in the domain columns", async () => {
    const { db, file } = await harness();
    const created = await db.create("items", { title: "first item", note: "", done: false });
    expect(created.held).toBe(false);
    expect(created.rowUid).not.toBeNull();

    const rows = readDomainRows(file, "scope-a", "items");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["_weft_row_uid"]).toBe(String(created.rowUid));
    expect(rows[0]?.["title"]).toBe("first item");
    expect(rows[0]?.["done"]).toBe(0); // stored as SQLite boolean (0/1)
    expect(rows[0]?.["_weft_liveness_state"]).toBe("live");
  });

  it("a create leaving a nullable field absent (§2.10) reads back null", async () => {
    const { db, file } = await harness();
    // `archivedAt` is omitted (§2.10 absence). The field is not defaulted.
    const created = await db.create("items", { title: "no archive date", note: "", done: false });
    expect(created.held).toBe(false);

    const rows = readDomainRows(file, "scope-a", "items");
    expect(rows[0]?.["archivedAt"]).toBeNull();
  });

  it("a Temporal.Instant archivedAt materializes as its canonical string in the TEXT column", async () => {
    const { db, file } = await harness();
    const archivedAt = Temporal.Instant.from("2024-01-01T00:00:00Z");
    const created = await db.create("items", { title: "archived", note: "", done: false, archivedAt });
    expect(created.held).toBe(false);

    const rows = readDomainRows(file, "scope-a", "items");
    expect(rows[0]?.["archivedAt"]).toBe(archivedAt.toString());
  });

  it("set() updates the field the domain column reads", async () => {
    const { db, file } = await harness();
    const created = await db.create("items", { title: "before", note: "", done: false });
    expect(created.rowUid).not.toBeNull();
    if (created.rowUid === null) throw new Error("unreachable");

    const result = await db.set("items", created.rowUid, "title", "after");
    expect(result.held).toBe(false);

    const rows = readDomainRows(file, "scope-a", "items");
    expect(rows[0]?.["title"]).toBe("after");
  });

  it("delete() flips visible liveness (§7.11) without erasing the row", async () => {
    const { db, file } = await harness();
    const created = await db.create("items", { title: "to be archived", note: "", done: false });
    expect(created.rowUid).not.toBeNull();
    if (created.rowUid === null) throw new Error("unreachable");

    const before = readDomainRows(file, "scope-a", "items");
    expect(before[0]?.["_weft_liveness_state"]).toBe("live");

    const result = await db.delete("items", created.rowUid);
    expect(result.held).toBe(false);

    const after = readDomainRows(file, "scope-a", "items");
    expect(after).toHaveLength(1); // liveness tombstone; the row stays
    expect(after[0]?.["_weft_liveness_state"]).toBe("deleted");
    expect(after[0]?.["title"]).toBe("to be archived"); // field survives the tombstone
  });

  it("restore() (§4.14) flips visible liveness back to live", async () => {
    const { db, file } = await harness();
    const created = await db.create("items", { title: "roundtrip", note: "", done: false });
    expect(created.rowUid).not.toBeNull();
    if (created.rowUid === null) throw new Error("unreachable");
    await db.delete("items", created.rowUid);
    expect(readDomainRows(file, "scope-a", "items")[0]?.["_weft_liveness_state"]).toBe("deleted");

    const restored = await db.restore("items", created.rowUid);
    expect(restored.held).toBe(false);
    expect(readDomainRows(file, "scope-a", "items")[0]?.["_weft_liveness_state"]).toBe("live");
  });

  it("a diff3 field (note) round-trips through set()", async () => {
    const { db, file } = await harness();
    const created = await db.create("items", { title: "t", note: "v1", done: false });
    expect(created.rowUid).not.toBeNull();
    if (created.rowUid === null) throw new Error("unreachable");
    await db.set("items", created.rowUid, "note", "v2");
    expect(readDomainRows(file, "scope-a", "items")[0]?.["note"]).toBe("v2");
  });

  it("set() on an unknown field throws MutationError", async () => {
    const { db } = await harness();
    const created = await db.create("items", { title: "t", note: "", done: false });
    expect(created.rowUid).not.toBeNull();
    if (created.rowUid === null) throw new Error("unreachable");
    // Undeclared field: local refusal path (§1.3), cast the way schema
    // drift between two builds would.
    await expect(db.set("items", created.rowUid, "nonexistentField" as never, "x" as never)).rejects.toSatisfy(
      (error: unknown) => error instanceof MutationError && error.refusal.kind === "schema_violation",
    );
  });
});
