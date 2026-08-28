// DESIGN.md §9 "Convergence", the invariants that need a specific arrangement instead of a
// generated history. Commutativity, idempotence, snapshot equivalence, floor independence and
// stale-client safety. §9.3, §9.4, §9.8, §9.8a, §9.8b and §9.15 are checked continuously by the
// world model instead (property-invariants.ts).
import assert from "node:assert/strict";
import { test } from "vitest";
import fc from "fast-check";
import { fieldName, rowId, txnId, type RowId, type WeftOp } from "weftdb/core";
import { defineSchema, S, schemaHash } from "weftdb/schema";
import { inProcessTransport, WeftClient } from "weftdb/client";
import { WeftServer } from "weftdb/server";
import {
  at,
  createWorld,
  DAY_MS,
  deviceAt,
  localState,
  MODEL_ROWS,
  propertySchema,
  propertySchemaHash,
  propertyScope,
  quiesce,
  runWorld,
  serverRowFingerprints,
  SCENARIO_RUNS,
  STATUS,
  TASKS,
  TITLE,
  TOMBSTONE_FLOOR_MS,
  worldCommands,
  type PropertyWorld,
} from "./property-model.ts";

type Mutation =
  | { readonly kind: "update"; readonly row: number; readonly onTitle: boolean; readonly value: string }
  | { readonly kind: "delete"; readonly row: number }
  | { readonly kind: "restore"; readonly row: number; readonly value: string };

const mutationArb: fc.Arbitrary<Mutation> = fc.oneof(
  fc.record({
    kind: fc.constant("update" as const),
    row: fc.integer({ min: 0, max: MODEL_ROWS.length - 1 }),
    onTitle: fc.boolean(),
    value: fc.string({ minLength: 1, maxLength: 10 }),
  }),
  fc.record({ kind: fc.constant("delete" as const), row: fc.integer({ min: 0, max: MODEL_ROWS.length - 1 }) }),
  fc.record({
    kind: fc.constant("restore" as const),
    row: fc.integer({ min: 0, max: MODEL_ROWS.length - 1 }),
    value: fc.string({ minLength: 1, maxLength: 10 }),
  }),
);

const historyArb = fc.array(mutationArb, { minLength: 1, maxLength: 30 });
const permutationKeysArb = fc.array(fc.integer({ min: 0, max: 1_000 }), { minLength: 64, maxLength: 64 });

test("§9.1 any delivery order of the same op set yields identical state", async () => {
  await fc.assert(
    fc.asyncProperty(historyArb, permutationKeysArb, permutationKeysArb, async (history, leftKeys, rightKeys) => {
      const batches = await transactionsFor(history);
      assert.deepEqual(
        serverRowFingerprints(deliver(batches, leftKeys)),
        serverRowFingerprints(deliver(batches, rightKeys)),
      );
    }),
    { numRuns: SCENARIO_RUNS },
  );
});

test("§9.2 duplicate delivery of any op is a no-op", async () => {
  await fc.assert(
    fc.asyncProperty(historyArb, permutationKeysArb, async (history, keys) => {
      const batches = await transactionsFor(history);
      assert.deepEqual(
        serverRowFingerprints(deliver(batches, keys)),
        serverRowFingerprints(deliver(batches, keys, { duplicate: true })),
      );
    }),
    { numRuns: SCENARIO_RUNS },
  );
});

test("§9.5 snapshot plus outbox replay equals incremental pull plus outbox replay", async () => {
  await fc.assert(
    fc.asyncProperty(worldCommands(60), fc.string({ minLength: 1, maxLength: 10 }), async (commands, replayed) => {
      const world = await runWorld(commands);
      await quiesce(world);

      const snapshot = world.server.snapshot(world.scopeId);
      const incremental = world.server.pull(world.scopeId, 0);
      const fromSnapshot = freshClient(world);
      const fromPull = freshClient(world);
      await fromSnapshot.applySnapshot(snapshot);
      await fromPull.applyPull(incremental);

      if (incremental.tombstoneFloorSeq > 0) {
        // Purging destroys the records a from-zero stream would need, so the equivalence is
        // only claimed above the floor. Below it the client must resync instead (§1.5).
        assert.equal(fromPull.resyncRequired, true, "an unusable incremental stream was applied anyway");
        await fromPull.applySnapshot(snapshot);
      }
      for (const client of [fromSnapshot, fromPull]) await replayOutbox(client, replayed);

      assert.deepEqual(clientState(fromSnapshot), clientState(fromPull));
    }),
    { numRuns: SCENARIO_RUNS },
  );
});

test("§9.6 pruning tombstones leaves every device's live rows unchanged and takes the tombstone everywhere", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }), async (doomed) => {
      const world = createWorld(3);
      const owner = deviceAt(world, 0).client;
      const rows = doomed.map((_, index) => rowId(`floor-${index}`));
      for (const row of rows) await owner.create(TASKS, row, taskValues(String(row)), txnId(`create-${row}`));
      await quiesce(world);
      for (const [index, row] of rows.entries()) {
        if (at(doomed, index)) await owner.delete(TASKS, row, txnId(`delete-${row}`));
      }
      await quiesce(world);

      const cursors = world.devices.map((device) => device.client.lastServerSeq);
      const liveBefore = world.devices.map((device) => liveState(device.client));
      world.now += TOMBSTONE_FLOOR_MS + DAY_MS;
      world.server.pruneTombstones(world.scopeId);
      await quiesce(world);

      const floor = world.server.scopes.get(world.scopeId)?.tombstoneFloorSeq ?? 0;
      assert.equal(
        cursors.every((cursor) => cursor >= floor),
        true,
        "a device was below the floor",
      );
      // A prune takes a row the scope has forgotten, so nothing a device can still act on moves.
      assert.deepEqual(
        world.devices.map((device) => liveState(device.client)),
        liveBefore,
        "pruning moved a live row",
      );
      // And the tombstone goes on every device, whichever way it synced. A device that resynced
      // learns the row is gone from its absence in the snapshot and one that pulled incrementally
      // learns it from the floor, and a rule that reached only the first leaves the two holding
      // different rows for ever (§5.9).
      const purged = rows.filter((_, index) => at(doomed, index)).map((row) => `${TASKS}\0${row}`);
      for (const [index, device] of world.devices.entries()) {
        for (const key of purged) {
          assert.equal(device.client.rows.has(key), false, `device ${index} still holds purged ${key}`);
        }
      }
      const states = world.devices.map((device) => clientState(device.client));
      for (const state of states) assert.deepEqual(state, states[0], "the devices disagree about which rows exist");
    }),
    { numRuns: SCENARIO_RUNS },
  );
});

test("§9.7 a client one schema version behind cannot alter a newer field", async () => {
  const newerSchema = defineSchema(
    {
      tasks: S.collection({
        title: S.string(),
        status: S.string(),
        notes: S.string({ merge: "diff3" }),
        rank: S.string({ merge: "fracIndex" }),
        priority: S.number({ nullable: true }),
      }),
    },
    2,
  );
  const priority = fieldName("priority");

  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 9_000 }),
      fc.string({ minLength: 1, maxLength: 10 }),
      async (value, staleTitle) => {
        const world = createWorld(1);
        const stale = deviceAt(world, 0).client;
        const upgraded = new WeftClient(world.scopeId, stale.deviceId, newerSchema, () => world.now);
        const row = rowId("versioned");
        await upgraded.create(TASKS, row, { [TITLE]: "upgraded", [priority]: value }, txnId("upgraded"));
        await upgraded.syncWith(inProcessTransport(world.server), schemaHash(newerSchema));

        await stale.applyPull(world.server.pull(world.scopeId, 0));
        await stale.update(TASKS, row, { [TITLE]: staleTitle }, txnId("stale-write"));
        const outbox = JSON.stringify(stale.outbox);
        await stale.syncWith(inProcessTransport(world.server), propertySchemaHash);

        const stored = world.server
          .snapshot(world.scopeId)
          .fields.find((field) => field.rowId === row && field.field === priority);
        assert.equal(stored?.value, value, "a stale client altered a newer field");
        assert.equal(JSON.stringify(stale.outbox), outbox, "a blocked session moved the outbox");
      },
    ),
    { numRuns: SCENARIO_RUNS },
  );
});

/**
 * A valid local history from one device, captured as one op array per transaction. Only
 * `lww` fields take part. A `diff3` field makes acceptance depend on arrival order by
 * design (§5.4), which is the opposite of what commutativity asks about.
 */
async function transactionsFor(history: readonly Mutation[]): Promise<{
  readonly creates: readonly (readonly WeftOp[])[];
  readonly rest: readonly (readonly WeftOp[])[];
}> {
  const world = createWorld(1);
  const client = deviceAt(world, 0).client;
  const creates: WeftOp[][] = [];
  const rest: WeftOp[][] = [];
  let cursor = 0;
  const take = (): WeftOp[] => {
    const ops = client.outbox.slice(cursor).map((op) => ({ ...op }));
    cursor = client.outbox.length;
    return ops;
  };

  for (const row of MODEL_ROWS) {
    world.now += 1;
    await client.create(TASKS, row, taskValues(String(row)), txnId(`create-${row}`));
    creates.push(take());
  }
  for (const [index, mutation] of history.entries()) {
    world.now += 1;
    const row = at(MODEL_ROWS, mutation.row);
    const state = localState(client, TASKS, row);
    if (mutation.kind === "update" && state === "live") {
      await client.update(
        TASKS,
        row,
        { [mutation.onTitle ? TITLE : STATUS]: mutation.value },
        txnId(`update-${index}`),
      );
    } else if (mutation.kind === "delete" && state === "live") {
      await client.delete(TASKS, row, txnId(`delete-${index}`));
    } else if (mutation.kind === "restore" && state === "tombstoned") {
      await client.restore(TASKS, row, { [TITLE]: mutation.value }, txnId(`restore-${index}`));
    }
    const ops = take();
    if (ops.length > 0) rest.push(ops);
  }
  return { creates, rest };
}

function deliver(
  batches: { readonly creates: readonly (readonly WeftOp[])[]; readonly rest: readonly (readonly WeftOp[])[] },
  keys: readonly number[],
  options: { readonly duplicate?: boolean } = {},
): PropertyWorld {
  const world = createWorld(0);
  // Creating transactions land first, because delivering a `set` ahead of its `create` would
  // trigger `row_absent` by design (§5.9), which is not the kind of reordering this property
  // is about.
  for (const batch of permute(batches.creates, keys)) push(world.server, batch, keys, options.duplicate ?? false);
  for (const batch of permute(batches.rest, keys.slice(8))) push(world.server, batch, keys, options.duplicate ?? false);
  return world;
}

function push(server: WeftServer, batch: readonly WeftOp[], keys: readonly number[], duplicate: boolean): void {
  server.push(
    propertyScope,
    permute(batch, keys).map((op) => ({ ...op })),
  );
  if (duplicate)
    server.push(
      propertyScope,
      batch.map((op) => ({ ...op })),
    );
}

/** A generated permutation, sorted by the generated keys with ties broken by original position. */
function permute<T>(items: readonly T[], keys: readonly number[]): readonly T[] {
  return items
    .map((item, index) => ({ item, index, key: keys[index % keys.length] ?? index }))
    .sort((left, right) => left.key - right.key || left.index - right.index)
    .map((entry) => entry.item);
}

function freshClient(world: PropertyWorld): WeftClient {
  return new WeftClient(world.scopeId, deviceAt(world, 0).client.deviceId, propertySchema, () => world.now);
}

/** The same local writes on top of either sync path, standing in for an undrained outbox. */
async function replayOutbox(client: WeftClient, value: string): Promise<void> {
  // A deleted row keeps its key in `rows` (§5.9) and refuses a write like an absent one, so the
  // replay has to name a live row for the two sync paths to be given the same writes.
  const target = [...client.rows.entries()]
    .filter(([key, row]) => key.startsWith(`${TASKS}\0`) && row.internals.deletedHlc === null)
    .map(([key]) => key)
    .sort()[0];
  if (target === undefined) return;
  await client.update(TASKS, target.slice(`${TASKS}\0`.length) as RowId, { [TITLE]: value }, txnId("replayed"));
}

function clientState(client: WeftClient): readonly string[] {
  // The liveness register is part of the converged state, not a second structure beside it (§5.9),
  // so two devices that agree on every field and disagree about whether the row is gone are not
  // converged and this has to say so.
  return [...client.rows.entries()]
    .map(
      ([key, row]) =>
        `row:${key}:${row.internals.deletedHlc === null ? "live" : "deleted"}:${JSON.stringify(
          [...row.fields.entries()].sort(([left], [right]) => left.localeCompare(right)),
        )}`,
    )
    .sort();
}

/** The same state, restricted to the rows a query can still answer with (§9.21). */
function liveState(client: WeftClient): readonly string[] {
  return clientState(client).filter((entry) => !entry.includes(":deleted:"));
}

function taskValues(label: string): Record<string, string> {
  return {
    [TITLE]: `title-${label}`,
    [STATUS]: "open",
  };
}
