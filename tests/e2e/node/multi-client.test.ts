/**
 * Two independent clients (separate SQLite files and writer identities)
 * against one relay and one scope, converging both ways.
 *
 * Convergence is checked after a restart: there is no relay-initiated
 * broadcast, and `planNextRequest` only pulls when the client's own
 * bookkeeping says it is behind or has local work. `wake()` re-runs that
 * same decision and does not force a fresh check. A restart handshake
 * reports the relay's current head, so it observes convergence without
 * waiting out the 30s poll timer.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { copyFileSync } from "node:fs";

import { startTestRelay } from "../support/relay.ts";
import {
  openClient,
  readDomainRows,
  restartClient,
  seedNegotiatedIdentity,
  tempDatabaseFile,
  waitFor,
  waitForSteadyState,
} from "../support/client.ts";
import { nodeSqliteFile } from "../../../packages/weftdb/src/client/storage/node.ts";
import type { ClientId } from "../../../packages/weftdb/src/core/protocol/index.ts";

describe("two independent clients converging through one relay", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("each client eventually sees the other's create, once each reconnects", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const fileA = tempDatabaseFile("weft-multi-a");
    const fileB = tempDatabaseFile("weft-multi-b");
    cleanups.push(fileA.cleanup, fileB.cleanup);
    await seedNegotiatedIdentity(fileA.path, "scope-a");
    await seedNegotiatedIdentity(fileB.path, "scope-a");

    let dbA = await openClient({
      file: fileA.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    let dbB = await openClient({
      file: fileB.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    await waitForSteadyState(dbA);
    await waitForSteadyState(dbB);

    expect(dbA.status().writerId).not.toBe(dbB.status().writerId);

    const fromA = await dbA.create("items", { title: "from A", note: "", done: false });
    const fromB = await dbB.create("items", { title: "from B", note: "", done: false });
    expect(fromA.held).toBe(false);
    expect(fromB.held).toBe(false);

    await waitFor(() => dbA.status().pendingIntentCount === 0, { timeoutMs: 5_000 });
    await waitFor(() => dbB.status().pendingIntentCount === 0, { timeoutMs: 5_000 });

    // Reconnect both: a restart handshake reports the current head;
    // `wake()` does not force a fresh check (see module doc).
    dbA = await restartClient(dbA, {
      file: fileA.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    cleanups.push(() => void dbA.close());
    dbB = await restartClient(dbB, {
      file: fileB.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    cleanups.push(() => void dbB.close());
    await waitForSteadyState(dbA);
    await waitForSteadyState(dbB);

    await waitFor(() => readDomainRows(fileA.path, "scope-a", "items").length === 2, { timeoutMs: 5_000 });
    await waitFor(() => readDomainRows(fileB.path, "scope-a", "items").length === 2, { timeoutMs: 5_000 });

    const titlesInA = readDomainRows(fileA.path, "scope-a", "items")
      .map((r) => r["title"])
      .sort();
    const titlesInB = readDomainRows(fileB.path, "scope-a", "items")
      .map((r) => r["title"])
      .sort();
    expect(titlesInA).toEqual(["from A", "from B"]);
    expect(titlesInB).toEqual(["from A", "from B"]);
  });

  it("a delete is visible to the other client as a liveness change after reconnect", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);
    const fileA = tempDatabaseFile("weft-multi-delete-a");
    const fileB = tempDatabaseFile("weft-multi-delete-b");
    cleanups.push(fileA.cleanup, fileB.cleanup);
    await seedNegotiatedIdentity(fileA.path, "scope-a");
    await seedNegotiatedIdentity(fileB.path, "scope-a");

    const dbA = await openClient({
      file: fileA.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    cleanups.push(() => void dbA.close());
    await waitForSteadyState(dbA);
    const created = await dbA.create("items", { title: "shared row", note: "", done: false });
    if (created.rowUid === null) throw new Error("unreachable");
    await waitFor(() => dbA.status().pendingIntentCount === 0, { timeoutMs: 5_000 });

    let dbB = await openClient({
      file: fileB.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    // B opens after A's create already committed, so B's first handshake
    // already includes it. No restart needed here.
    await waitForSteadyState(dbB);
    await waitFor(() => readDomainRows(fileB.path, "scope-a", "items").length === 1, { timeoutMs: 5_000 });

    await dbA.delete("items", created.rowUid);
    await waitFor(() => dbA.status().pendingIntentCount === 0, { timeoutMs: 5_000 });

    // B has been idle since before the delete; reconnect so its handshake
    // reports the relay's now-current head.
    dbB = await restartClient(dbB, {
      file: fileB.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    cleanups.push(() => void dbB.close());
    await waitForSteadyState(dbB);

    await waitFor(() => readDomainRows(fileB.path, "scope-a", "items")[0]?.["_weft_liveness_state"] === "deleted", {
      timeoutMs: 5_000,
    });
  });
});

// §1.4 client database cloning; §3.8/§3.9/§3.13/§3.17 conflict/divergence/recovery; §5.6 session lifetime.
describe("two clones sharing one writer identity", () => {
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("diverges, retires the writer, and re-handshakes for its replacement", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);

    const fileOriginal = tempDatabaseFile("weft-clone-original");
    const fileClone = tempDatabaseFile("weft-clone-copy");
    cleanups.push(fileOriginal.cleanup, fileClone.cleanup);

    const dbSeed = await openClient({
      file: fileOriginal.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    await waitForSteadyState(dbSeed);
    await dbSeed.create("items", { title: "seed", note: "", done: false });
    await waitFor(() => dbSeed.status().pendingIntentCount === 0, { timeoutMs: 5_000 });
    await dbSeed.close();

    copyFileSync(
      nodeSqliteFile(fileOriginal.path, "scope-a", fileOriginal.path),
      nodeSqliteFile(fileClone.path, "scope-a", fileClone.path),
    );

    const dbOriginal = await openClient({
      file: fileOriginal.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    cleanups.push(() => void dbOriginal.close());
    await waitForSteadyState(dbOriginal);

    const dbClone = await openClient({
      file: fileClone.path,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    cleanups.push(() => void dbClone.close());
    await waitForSteadyState(dbClone);

    const sharedWriterId = dbOriginal.status().writerId;
    expect(dbClone.status().writerId).toBe(sharedWriterId);

    await dbClone.create("items", { title: "from clone", note: "", done: false });
    await waitFor(() => dbClone.status().pendingIntentCount === 0, { timeoutMs: 5_000 });

    await dbOriginal.create("items", { title: "from original", note: "", done: false });

    await waitFor(() => dbOriginal.status().writerId !== sharedWriterId, { timeoutMs: 5_000 });
    const replacementWriterId = dbOriginal.status().writerId;
    expect(replacementWriterId).not.toBe(sharedWriterId);

    await dbOriginal.create("items", { title: "after rotation", note: "", done: false });

    await waitFor(() => dbOriginal.status().pendingIntentCount === 0, { timeoutMs: 5_000 });
  });
});
