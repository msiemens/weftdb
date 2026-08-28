// The stored row is what the relay last said, and this device's unacknowledged work is the outbox
// (§9.5). These are the cases where the two are in conflict, so a client that merged them into one
// record answers with the wrong one.
import { describe, expect, test } from "vitest";
import { rowId, txnId, type FieldName, type WireValue } from "weftdb/core";
import { inProcessTransport } from "weftdb/client";
import {
  AUTO_DELETE_DAYS,
  BASE_NOTES,
  CONSUMED_AT,
  createWorld,
  deviceAt,
  NOTES,
  propertySchemaHash,
  RANK,
  STATUS,
  TASKS,
  TITLE,
  TOMBSTONE_FLOOR_MS,
} from "./property-model.ts";
import { assertWorldInvariants } from "./property-invariants.ts";

function taskValues(world: { now: number }, title: string, rank: string): Record<FieldName, WireValue> {
  return {
    [TITLE]: title,
    [STATUS]: "open",
    [NOTES]: BASE_NOTES,
    [RANK]: rank,
    [CONSUMED_AT]: world.now,
    [AUTO_DELETE_DAYS]: 30,
  };
}

describe("the relay's row and the device's outbox", () => {
  test("a discarded delete leaves the row buried on a device the relay holds it live for", async () => {
    const world = createWorld(2);
    const victim = rowId("row-victim");
    const aged = rowId("row-aged");
    const author = deviceAt(world, 0).client;
    const reader = deviceAt(world, 1).client;
    const transport = () => inProcessTransport(world.server);
    const values = (title: string, rank: string) => ({
      [TITLE]: title,
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: rank,
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    });

    await author.create(TASKS, victim, values("victim", "a:victim"), txnId("create-victim"));
    await author.syncWith(transport(), propertySchemaHash);
    await author.create(TASKS, aged, values("aged", "a:aged"), txnId("create-aged"));
    await author.delete(TASKS, aged, txnId("delete-aged"));
    await author.syncWith(transport(), propertySchemaHash);
    await reader.syncWith(transport(), propertySchemaHash);
    await reader.delete(TASKS, victim, txnId("delete-victim"));

    world.now += TOMBSTONE_FLOOR_MS;
    world.server.pruneTombstones(world.scopeId, TOMBSTONE_FLOOR_MS);
    await reader.applyPull(world.server.pull(world.scopeId, reader.lastServerSeq));
    await reader.discardQuarantinedTxn(txnId("delete-victim"));

    await assertWorldInvariants(world, "discarding a delete the floor set aside");
  });

  test("a queued delete moves the relay's register only once the relay has taken it", async () => {
    const world = createWorld(2);
    const victim = rowId("row-victim");
    const author = deviceAt(world, 0).client;
    const reader = deviceAt(world, 1).client;
    const transport = () => inProcessTransport(world.server);

    await author.create(TASKS, victim, taskValues(world, "victim", "a:victim"), txnId("create-victim"));
    await author.syncWith(transport(), propertySchemaHash);
    await reader.syncWith(transport(), propertySchemaHash);
    await reader.delete(TASKS, victim, txnId("delete-victim"));

    const held = reader.rows.get(`${TASKS}\0${victim}`);
    expect(held?.deletedHlc).not.toBeNull();
    expect(held?.relay.deletedHlc).toBeNull();

    // Pushed and pulled, never `syncWith`, which is the only path a snapshot is reached from. A
    // device driven by a socket's batches takes this one, so the acknowledgement is where it
    // learns the register moved.
    await reader.flushWith(transport());
    expect(held?.relay.deletedHlc).not.toBeNull();
    await reader.applyPull(world.server.pull(world.scopeId, reader.lastServerSeq));

    expect(reader.resyncRequired).toBe(false);
    expect(reader.isRowLive(TASKS, victim)).toBe(false);
    expect(reader.listQuarantine()).toEqual([]);
  });

  test("a delete the relay refuses on the register leaves the row where the relay holds it", async () => {
    const world = createWorld(2);
    const victim = rowId("row-victim");
    const author = deviceAt(world, 0).client;
    const reader = deviceAt(world, 1).client;
    const transport = () => inProcessTransport(world.server);

    await author.create(TASKS, victim, taskValues(world, "victim", "a:victim"), txnId("create-victim"));
    await author.syncWith(transport(), propertySchemaHash);
    await reader.syncWith(transport(), propertySchemaHash);

    // Stamped before the register moves, and held back while it does. §5.9 has the relay carry out
    // a losing register op by doing nothing at all, so no row record follows to correct the device
    // and the acknowledgement is the only thing that can.
    await reader.delete(TASKS, victim, txnId("delete-victim"));
    await author.delete(TASKS, victim, txnId("delete-author"));
    await author.syncWith(transport(), propertySchemaHash);
    await author.restore(TASKS, victim, {}, txnId("restore-author"));
    await author.syncWith(transport(), propertySchemaHash);

    await reader.flushWith(transport());

    expect(reader.isRowLive(TASKS, victim)).toBe(true);
    const held = reader.rows.get(`${TASKS}\0${victim}`);
    expect(held?.relay.deletedHlc).toBeNull();
    // The stamp the author's restore left on the register, which the reader never pulled. The
    // acknowledgement is the only thing that carried it here.
    expect(held?.relay.registerHlc).not.toBeNull();
    await assertWorldInvariants(world, "a register op the relay refused");
  });

  test("a delete this device has not had acknowledged does not shield its row from the floor", async () => {
    const world = createWorld(2);
    const victim = rowId("row-victim");
    const aged = rowId("row-aged");
    const author = deviceAt(world, 0).client;
    const reader = deviceAt(world, 1).client;
    const transport = () => inProcessTransport(world.server);
    const values = (title: string, rank: string) => ({
      [TITLE]: title,
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: rank,
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    });

    await author.create(TASKS, victim, values("victim", "a:victim"), txnId("create-victim"));
    await author.syncWith(transport(), propertySchemaHash);
    await author.create(TASKS, aged, values("aged", "a:aged"), txnId("create-aged"));
    await author.delete(TASKS, aged, txnId("delete-aged"));
    await author.syncWith(transport(), propertySchemaHash);
    await reader.syncWith(transport(), propertySchemaHash);
    await reader.delete(TASKS, victim, txnId("delete-victim"));

    world.now += TOMBSTONE_FLOOR_MS;
    world.server.pruneTombstones(world.scopeId, TOMBSTONE_FLOOR_MS);
    await reader.applyPull(world.server.pull(world.scopeId, reader.lastServerSeq));

    // The floor covers `aged` and says nothing about `victim`, which the relay holds live at a
    // sequence the floor has passed. §5.5 has every quarantine reason shown to the person, and
    // `row_absent` against a row the scope is holding is a reason that is false.
    expect(reader.listQuarantine()).toEqual([]);
    expect(reader.rows.has(`${TASKS}\0${aged}`)).toBe(false);
  });
});
