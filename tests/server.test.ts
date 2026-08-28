import assert from "node:assert/strict";
import { test } from "vitest";
import { deviceId, encodeHlc, fieldName, rowId, scopeId, tableName, txnId } from "weftdb/core";
import { defineSchema, S, schemaHash } from "weftdb/schema";
import { inProcessTransport, WeftClient } from "weftdb/client";
import { WeftServer } from "weftdb/server";
import { contentAddressSnapshot, snapshotDigest } from "weftdb/server/snapshot";
import { authContext, createRelayHandler, staticTokenVerifier } from "weftdb/server/relay";

const schema = defineSchema({
  tasks: S.collection({
    title: S.string(),
  }),
});

test("snapshot content address is stable for unchanged snapshot", async () => {
  const scope = scopeId("snapshot-scope");
  const server = new WeftServer(() => 1_000);
  const client = new WeftClient(scope, deviceId("device"), schema, () => 1_000);
  await client.create(tableName("tasks"), rowId("task"), { [fieldName("title")]: "title" }, txnId("txn"));
  await client.syncWith(inProcessTransport(server), schemaHash(schema));

  const snapshot = server.snapshot(scope);
  assert.equal(snapshotDigest(snapshot), snapshotDigest(snapshot));
  const addressed = contentAddressSnapshot(snapshot);
  assert.equal(addressed.digest, snapshotDigest(snapshot));
  assert.match(addressed.body, /"type":"header"/u);
});

test("relay authenticates token, enforces token scope, and updates devices", async () => {
  const scope = scopeId("relay-scope");
  const server = new WeftServer(() => 1_000);
  const handler = createRelayHandler({
    server,
    verifier: staticTokenVerifier(new Map([["token", authContext(scope, "relay-device")]])),
  });

  const unauthorized = await handler(new Request("https://weft.test/handshake", { method: "POST" }));
  assert.equal(unauthorized.status, 401);

  const mismatch = await handler(
    new Request("https://weft.test/handshake", {
      method: "POST",
      headers: { authorization: "Bearer token" },
      body: JSON.stringify({
        scopeId: scopeId("other"),
        schemaHash: schemaHash(schema),
        schemaVersion: 1,
        lastServerSeq: 0,
      }),
    }),
  );
  assert.equal(mismatch.status, 403);

  const ok = await handler(
    new Request("https://weft.test/handshake", {
      method: "POST",
      headers: { authorization: "Bearer token" },
      body: JSON.stringify({
        scopeId: scope,
        schemaHash: schemaHash(schema),
        schemaVersion: 1,
        lastServerSeq: 0,
      }),
    }),
  );
  assert.equal(ok.status, 200);
  assert.equal(server.devices.size, 1);

  const snapshot = await handler(
    new Request("https://weft.test/snapshot", {
      method: "GET",
      headers: { authorization: "Bearer token" },
    }),
  );
  assert.equal(snapshot.status, 200);
  assert.equal(typeof ((await snapshot.json()) as { readonly digest: string }).digest, "string");
});

test("prune leaves no tombstone at or below the floor it raises", async () => {
  const scope = scopeId("prune-scope");
  const DAY = 24 * 60 * 60 * 1000;
  const now = 500 * DAY;
  const server = new WeftServer(() => now);
  const tasks = tableName("tasks");
  const client = new WeftClient(scope, deviceId("device"), schema, () => now);
  for (const id of ["fresh", "aged"]) {
    await client.create(tasks, rowId(id), { [fieldName("title")]: id }, txnId(`create-${id}`));
  }
  await client.syncWith(inProcessTransport(server), schemaHash(schema));

  // The delete that arrives first is stamped now, and the one behind it is stamped by a device
  // whose clock runs a year behind. Arrival order and wall-clock age disagree, which is the only
  // way a tombstone the cutoff does not name can sit below the floor the cutoff raises.
  const push = (id: string, wallMs: number, counter: number): void => {
    const rejection = server.push(scope, [
      {
        scopeId: scope,
        tableName: tasks,
        rowId: rowId(id),
        kind: "delete",
        hlc: encodeHlc({ wallMs, counter, deviceId: deviceId("device") }),
        txnId: txnId(`delete-${id}`),
      },
    ]);
    assert.equal(rejection.ok, true, `the relay refused the delete of ${id}`);
  };
  push("fresh", now, 1);
  push("aged", now - 365 * DAY, 2);

  const seqOf = (id: string): number =>
    [...server.rows.values()].find((row) => row.scopeId === scope && row.rowId === rowId(id))?.serverSeq ?? 0;
  const freshSeq = seqOf("fresh");
  const agedSeq = seqOf("aged");
  assert.equal(agedSeq > freshSeq, true, "the aged delete did not arrive second");

  server.pruneTombstones(scope);

  const floor = server.scopes.get(scope)?.tombstoneFloorSeq ?? 0;
  assert.equal(floor, agedSeq);
  // A device drops its own tombstone by comparing that row's sequence against the floor (§5.9),
  // so one the relay still holds at or below the floor is a row every device has already
  // forgotten and only the relay would answer for.
  for (const row of server.rows.values()) {
    if (row.scopeId !== scope || row.deletedHlc === null) continue;
    assert.equal(row.serverSeq > floor, true, `${row.rowId} is a tombstone the floor already covers`);
  }
  assert.equal(seqOf("fresh"), 0, "the relay kept a row below the floor");
});
