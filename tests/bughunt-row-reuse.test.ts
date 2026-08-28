// Bug: a client tombstone is never cleared once the server has hard-purged the row it
// shadows, so any device that saw the delete can never reuse that row id — while the server,
// and any device that never saw the row, accept the same `create` happily.
//
// Rule violated: §5.9's prune paragraph says that after a purge "the server has no memory of
// the row id at all", and §9.23d makes an explicit `create` the sanctioned way to bring an id
// back ("no op sequence recreates a purged row id without an explicit `create`" — the
// exception proving `create` is the one that may). Nothing in the design carves out the
// device that happened to issue the delete. Stated as a rule and proposed as a new number:
//
//   §9.23h  Once a row is purged below the tombstone floor, its id is free again on every
//           device. A device that saw the delete can create that id exactly as a device that
//           never saw the row can.
//
// Origin: `create` (client/index.ts:114) refuses when
// `this.rows.has(key) || this.tombstones.has(key)`, and `delete` (client/index.ts:189-206)
// writes the client tombstone. The only path that ever clears one is `applyBatch`'s live-row
// branch (client/index.ts:456-463), which fires when a *live* row record arrives on the wire
// — and a purged row appears nowhere, neither live nor tombstoned, because `prune`
// (server/index.ts:241-270) deletes the `rows` entry and every field row outright. So the
// tombstone has nothing left to be reconciled against and simply persists.
//
// It does not self-heal. `applySnapshot` (client/index.ts:413-428) reconciles `this.rows`
// against the snapshot and never inspects `this.tombstones`, so a full resync after the
// purge leaves the entry in place. It is also not confined to the deleting device: any
// device that synced the delete holds the same tombstone and is wedged the same way. A
// device that never saw the row succeeds.
//
// This needs an application that reuses row ids after deletion — a natural key such as a
// slug, a filename, an email address, or a fixed singleton id — rather than fresh UUIDs. It
// does not need multiple devices.
//
// Reproduce:
//   pnpm test -- tests/bughunt-row-reuse.test.ts
//   WEFT_PROPERTY_SEED=1 pnpm test -- tests/bughunt-row-reuse.test.ts
// Shrunk counterexample: one device creates, syncs, deletes, syncs; the server prunes; the
// same device's `create` on that id throws "local row already exists".
import assert from "node:assert/strict";
import { test } from "vitest";
import fc from "fast-check";
import { rowId, txnId } from "weftdb/core";
import { inProcessTransport } from "weftdb/client";
import {
  AUTO_DELETE_DAYS,
  BASE_NOTES,
  CONSUMED_AT,
  createWorld,
  DAY_MS,
  deviceAt,
  NOTES,
  propertySchemaHash,
  RANK,
  SCENARIO_RUNS,
  STATUS,
  TASKS,
  TITLE,
  TOMBSTONE_FLOOR_MS,
} from "./property-model.ts";

test("§9.23h a purged row id can be created again on every device, including the one that deleted it", async () => {
  await fc.assert(
    fc.asyncProperty(
      // Which device attempts the reuse: 0 deleted the row, 1 only ever synced the delete,
      // 2 is brought online after the purge and has never seen the row. The rule says all
      // three behave alike; today only the third does.
      fc.integer({ min: 0, max: 2 }),
      fc.boolean(),
      fc.string({ minLength: 1, maxLength: 10 }),
      async (reuser, resyncFirst, title) => {
        const world = createWorld(3);
        const owner = deviceAt(world, 0).client;
        const witness = deviceAt(world, 1).client;
        const newcomer = deviceAt(world, 2).client;
        const row = rowId("reused-id");

        await owner.create(
          TASKS,
          row,
          {
            [TITLE]: "first life",
            [STATUS]: "open",
            [NOTES]: BASE_NOTES,
            [RANK]: "a0:seed",
            [CONSUMED_AT]: world.now,
            [AUTO_DELETE_DAYS]: 30,
          },
          txnId("create"),
        );
        await owner.syncWith(inProcessTransport(world.server), propertySchemaHash);
        await witness.syncWith(inProcessTransport(world.server), propertySchemaHash);

        await owner.delete(TASKS, row, txnId("delete"));
        await owner.syncWith(inProcessTransport(world.server), propertySchemaHash);
        await witness.syncWith(inProcessTransport(world.server), propertySchemaHash);

        // Past the floor, so the server forgets the id entirely.
        world.now += TOMBSTONE_FLOOR_MS + DAY_MS;
        world.server.pruneTombstones(world.scopeId, TOMBSTONE_FLOOR_MS);

        const client = [owner, witness, newcomer][reuser] ?? owner;
        // A resync is the repair the design offers for a diverged client, so a fix that only
        // works after one still counts — but the wedge must not survive it.
        if (resyncFirst) await client.applySnapshot(world.server.snapshot(world.scopeId));

        await assert.doesNotReject(
          async () =>
            client.create(
              TASKS,
              row,
              {
                [TITLE]: title,
                [STATUS]: "open",
                [NOTES]: BASE_NOTES,
                [RANK]: "a1:seed",
                [CONSUMED_AT]: world.now,
                [AUTO_DELETE_DAYS]: 30,
              },
              txnId("recreate"),
            ),
          `device ${reuser} cannot reuse an id the server has purged` +
            `${resyncFirst ? ", even after a snapshot resync" : ""}`,
        );
      },
    ),
    { numRuns: SCENARIO_RUNS },
  );
});
