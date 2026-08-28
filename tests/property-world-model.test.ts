// The model-based half of the DESIGN.md §9 suite. fast-check generates histories over the
// world model in property-model.ts, and every invariant in property-invariants.ts is
// asserted after each command and again once the history has settled.
import { test } from "vitest";
import fc from "fast-check";
import { fieldName, rowId, txnId } from "weftdb/core";
import {
  AUTO_DELETE_DAYS,
  BASE_NOTES,
  CONSUMED_AT,
  createWorld,
  deviceAt,
  disagreements,
  EVENTS,
  localState,
  NOTES,
  propertySchemaHash,
  quiesce,
  RANK,
  runWorld,
  STATUS,
  TASKS,
  TITLE,
  TOMBSTONE_FLOOR_MS,
  WORLD_RUNS,
  worldCommands,
} from "./property-model.ts";
import {
  assertSettledInvariants,
  assertWorldInvariants,
  STEP_INVARIANTS,
  SETTLED_INVARIANTS,
} from "./property-invariants.ts";
import { inProcessTransport } from "weftdb/client";

test("generated histories uphold every continuously-checked §9 invariant", async () => {
  await fc.assert(
    fc.asyncProperty(worldCommands(120), async (commands) => {
      const world = await runWorld(commands);
      await quiesce(world);
      await assertSettledInvariants(world);
    }),
    { numRuns: WORLD_RUNS },
  );
});

test("generated histories converge with more devices than partitions", async () => {
  await fc.assert(
    fc.asyncProperty(worldCommands(80), async (commands) => {
      const world = await runWorld(commands, 5);
      await quiesce(world);
      await assertSettledInvariants(world);
    }),
    { numRuns: WORLD_RUNS },
  );
});

test("the invariant registry covers the world-checkable §9 invariants", async () => {
  const covered = new Set([...STEP_INVARIANTS, ...SETTLED_INVARIANTS].map((invariant) => invariant.id));
  const expected = [
    "§9.3",
    "§9.4",
    "§9.5",
    "§9.8",
    "§9.8a",
    "§9.8b",
    "§9.14",
    "§9.15",
    "§9.18",
    "§9.20",
    "§9.21",
    "§9.23",
    "§9.23a",
    "§9.23b",
    "§9.23c",
    "§9.23f",
    "§9.24",
    "§9.25",
    "§9.30",
    "§9.31",
    // Continuously checkable properties outside the numbered §9 rules: an unsent write must
    // survive a pull, a revision must not run backwards, and quarantining must move work
    // instead of copying it.
    "§5.8.unsent",
    "§8.2.rev",
    "§5.5.move",
    // The kind a device queues to open a row, and the class the relay stamps from it.
    "§5.3.kind",
    "§5.3.class",
    // A row's liveness, where the device has been told everything the relay has to say about it.
    "§5.9.register",
  ];
  for (const id of expected) {
    if (!covered.has(id)) throw new Error(`the world model no longer checks ${id}`);
  }
});

test("a restore competing with an independent create of the same id settles without a false alarm", async () => {
  // The arrangement three generated histories shrank to, written out so it does not depend on
  // a seed. Two devices make the same id independently; only the first push wins the id, and
  // the loser's create is quarantined as `row_exists` (§5.5). Its queued delete and restore are
  // separate transactions, so they go on to apply to the row that did win, and the restore's
  // opening title arrives concurrent with, and stamped below, the title the winning create
  // gave the row.
  //
  // The server keeps the higher-stamped value, which is §5.9: a restore moves the liveness
  // register and leaves field values in place, so the id's field history survives the round
  // trip instead of starting over. A §5.1.acked replay that treated every row op as a new life
  // of the row would read that as a write accepted and then lost. Only `create` and `append`
  // start a new life of a row; `restore` does not, and this history exists to keep the two apart.
  const world = createWorld(5);
  const row = rowId("row-0");
  const loser = deviceAt(world, 3).client;
  const winner = deviceAt(world, 0).client;
  const values = (title: string, rank: string) => ({
    [TITLE]: title,
    [STATUS]: "open",
    [NOTES]: BASE_NOTES,
    [RANK]: rank,
    [CONSUMED_AT]: world.now,
    [AUTO_DELETE_DAYS]: 30,
  });

  await loser.create(TASKS, row, values("loser-title", "a:loser"), txnId("create-loser"));
  // Enough for the two creates to be told apart by their stamps, and no more. The restore that
  // follows is emitted in this same millisecond, which is what puts it under the winning create.
  world.now += 1;
  await winner.create(TASKS, row, values("winner-title", "a:winner"), txnId("create-winner"));
  await loser.delete(TASKS, row, txnId("delete-loser"));
  await loser.restore(TASKS, row, { [TITLE]: "restored-title" }, txnId("restore-loser"));
  await winner.syncWith(inProcessTransport(world.server), propertySchemaHash);

  await quiesce(world);
  await assertSettledInvariants(world);
});

test("an edit written while the row's own create is set aside rebases against what the create carries", async () => {
  // The arrangement a generated history shrank to, written out so it does not depend on a seed.
  // One device, so `tasks.notes` is written by nothing else in the world.
  //
  // §5.4 has a push carry `hash(_weft_base_notes)` and the relay fast-forward on a match. The
  // ancestor of a diff3 field on a row made here is the value the create carries, which a create
  // waiting in quarantine is still holding, so an edit written while it waits claims that value.
  // An edit that claims an absent ancestor instead earns `merge_required` against prose the same
  // device wrote, and once the row has been deleted here there is nothing left to merge from, so
  // the edit is set aside for good and the relay keeps the text it was typed over.
  const world = createWorld(1);
  const row = rowId("row-0");
  const device = deviceAt(world, 0).client;
  const transport = inProcessTransport(world.server);
  const edited = "edited\nbravo\ncharlie\ndelta";

  await device.create(
    TASKS,
    row,
    {
      [TITLE]: "a task",
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: "a:only",
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    },
    txnId("create"),
  );
  // A snapshot taken before the create was pushed does not name the row, and everything queued
  // for it is dirty, so the whole transaction is set aside as `row_absent` (§5.5).
  await device.applySnapshot(world.server.snapshot(world.scopeId));
  await device.update(TASKS, row, { [NOTES]: edited }, txnId("edit"));
  // The edit is addressed to a row the relay has never been given, so it joins the create in
  // quarantine. Retrying the create is what puts the row, and the prose the edit was written
  // against, on the relay.
  await device.syncWith(transport, propertySchemaHash);
  await device.retryQuarantinedTxn(txnId("create"));
  await device.syncWith(transport, propertySchemaHash);

  await device.delete(TASKS, row, txnId("delete"));
  await device.retryQuarantinedTxn(txnId("edit"));

  await quiesce(world);
  await assertSettledInvariants(world);
  const notes = world.server
    .snapshot(world.scopeId)
    .fields.find((record) => record.rowId === row && record.field === NOTES)?.value;
  if (notes !== edited) throw new Error(`the scope holds ${JSON.stringify(notes)} for prose only one device wrote`);
});

test("a prose edit after a restore rebases against the version the relay kept through the delete", async () => {
  // The arrangement a generated history shrank to at seed 1705897141, written out so it does not
  // depend on a seed. One device, so `tasks.notes` is written by nothing else in the world.
  //
  // A delete leaves every field value in place on the relay (§5.9), so the version this device
  // last synced is still the one the relay compares the next write against once the row is back,
  // and the row's own `_weft_base_notes` is what holds it through the delete. An edit that claims
  // an absent ancestor instead earns `merge_required` against prose the same device wrote, and
  // with the row deleted here again there is nothing left to merge from, so the edit is set aside
  // for good and the relay keeps the text it was typed over.
  const world = createWorld(1);
  const row = rowId("row-0");
  const device = deviceAt(world, 0).client;
  const transport = inProcessTransport(world.server);
  const edited = "edited\nbravo\ncharlie\ndelta";

  await device.create(
    TASKS,
    row,
    {
      [TITLE]: "a task",
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: "a:only",
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    },
    txnId("create"),
  );
  await device.syncWith(transport, propertySchemaHash);
  await device.delete(TASKS, row, txnId("delete"));
  await device.restore(TASKS, row, { [TITLE]: "brought back" }, txnId("restore"));
  await device.update(TASKS, row, { [NOTES]: edited }, txnId("edit"));
  await device.delete(TASKS, row, txnId("delete-again"));

  await quiesce(world);
  await assertSettledInvariants(world);
  const notes = world.server
    .snapshot(world.scopeId)
    .fields.find((record) => record.rowId === row && record.field === NOTES)?.value;
  if (notes !== edited) throw new Error(`the scope holds ${JSON.stringify(notes)} for prose only one device wrote`);
});

test("a row the relay rebuilds comes back carrying the writes this device has yet to send", async () => {
  // The arrangement a generated history shrank to at seed -404451066, written out so it does not
  // depend on a seed. Two devices make the same id, and the one that loses it holds an edit to the
  // prose in a transaction of its own.
  //
  // Discarding the losing creation takes its row (§5.5), and the edit is in a transaction the
  // person did not discard, so it stays queued. The snapshot that follows builds the row again from
  // what the relay holds, and §5.7 has the outbox replay on top of it. Applying the relay's copy
  // and stopping there leaves the field holding nothing at all, so a row that reads as dirty for an
  // edit shows the person no sign of it.
  const world = createWorld(2);
  const row = rowId("row-0");
  const winner = deviceAt(world, 0).client;
  const loser = deviceAt(world, 1).client;
  const transport = () => inProcessTransport(world.server);
  const edited = "edited\nbravo\ncharlie\ndelta";
  const values = (title: string, rank: string) => ({
    [TITLE]: title,
    [STATUS]: "open",
    [NOTES]: BASE_NOTES,
    [RANK]: rank,
    [CONSUMED_AT]: world.now,
    [AUTO_DELETE_DAYS]: 30,
  });

  await winner.create(TASKS, row, values("winner", "a:winner"), txnId("create-winner"));
  await loser.create(TASKS, row, values("loser", "a:loser"), txnId("create-loser"));
  await winner.syncWith(transport(), propertySchemaHash);
  await loser.update(TASKS, row, { [NOTES]: edited }, txnId("edit"));
  // The relay already holds the id, so the losing creation is set aside as `row_exists` (§5.5)
  // while the edit, which is its own transaction, stays queued behind it.
  await loser.syncWith(transport(), propertySchemaHash);
  await loser.discardQuarantinedTxn(txnId("create-loser"));
  await loser.applySnapshot(world.server.snapshot(world.scopeId));

  await assertWorldInvariants(world, "rebuilding a row an unsent edit is waiting on");
  if (loser.getRow(TASKS, row)?.fields.get(NOTES) !== edited) {
    throw new Error("the rebuilt row lost the edit the outbox is still holding");
  }

  await quiesce(world);
  await assertSettledInvariants(world);
});

test("a row's created column is the created field it carries, while its own create is queued", async () => {
  // The arrangement a generated history shrank to at seed -1206986825, written out because a seed
  // stops naming this one the next time a command is added to the generator's list.
  //
  // A device makes a row under an id the relay already holds. Its create is refused as
  // `row_exists`, and the write to `created` behind it would be refused as a base field on a row
  // the relay already has (§9.24), so the value the scope holds is the only one this row can carry.
  // A row that shows the queued write in its field map and the scope's value in the column a store
  // writes from disagrees with itself, and the disagreement surfaces as a hydrate that looks like
  // it lost a write.
  const world = createWorld(2);
  const row = rowId("row-0");
  const first = deviceAt(world, 0).client;
  const late = deviceAt(world, 1);
  const values = (rank: string) => ({
    [TITLE]: "a task",
    [STATUS]: "open",
    [NOTES]: BASE_NOTES,
    [RANK]: rank,
    [CONSUMED_AT]: world.now,
    [AUTO_DELETE_DAYS]: 30,
  });

  await first.create(TASKS, row, values("a:first"), txnId("first-create"));
  await first.syncWith(inProcessTransport(world.server), propertySchemaHash);

  // A millisecond of skew is what makes the two copies differ as strings. Stamped in the same
  // millisecond they disagree invisibly.
  late.skewMs = 1;
  await late.client.create(TASKS, row, values("a:late"), txnId("late-create"));
  await late.client.applyPull(world.server.pull(world.scopeId, late.client.lastServerSeq));

  const held = late.client.rows.get(`${TASKS}\0${row}`);
  if (held === undefined) throw new Error("the late device lost the row");
  if (held.created !== held.fields.get(fieldName("created"))) {
    throw new Error(
      `the row's created column is ${JSON.stringify(held.created)} and its created field is ` +
        `${JSON.stringify(held.fields.get(fieldName("created")))}`,
    );
  }
});

test("a set-aside edit is not demanded of a life of the row it was never made to", async () => {
  // The arrangement a second generated history shrank to. `device-1` holds an edit to the prose
  // that was set aside when the delete arrived (§9.22), brings the row back, and the relay purges
  // the id under it, so the restore is set aside too.
  //
  // Discarding the restore takes the row with it, because the restore is the whole of this
  // device's claim that the row is there, and the edit left in quarantine would otherwise keep the
  // row dirty for as long as it sits there, which is what stops a snapshot from taking it away
  // (§5.7). The edit stays for the person to decide about (§5.5). When another device makes the id,
  // the edit still carries the `first_seen_at` of the row it was written to and the new life
  // carries its own (§5.8), so `applyField` leaves the relay's prose on the row it named.
  const world = createWorld(3);
  const row = rowId("row-0");
  const author = deviceAt(world, 0).client;
  const reader = deviceAt(world, 1).client;
  const stranger = deviceAt(world, 2).client;
  const transport = () => inProcessTransport(world.server);

  await author.create(
    TASKS,
    row,
    {
      [TITLE]: "a task",
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: "a:author",
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    },
    txnId("create"),
  );
  await author.syncWith(transport(), propertySchemaHash);
  await reader.syncWith(transport(), propertySchemaHash);

  await reader.update(TASKS, row, { [NOTES]: "reader\nbravo\ncharlie\ndelta" }, txnId("edit"));
  await author.delete(TASKS, row, txnId("delete"));
  await author.syncWith(transport(), propertySchemaHash);
  // The reader's edit is addressed to a row the scope reports deleted, so it is set aside for the
  // person to decide about (§9.22) and the row leaves the device.
  await reader.applyPull(world.server.pull(world.scopeId, reader.lastServerSeq));
  await reader.restore(TASKS, row, { [TITLE]: "brought back" }, txnId("restore"));

  world.now += TOMBSTONE_FLOOR_MS;
  world.server.pruneTombstones(world.scopeId, TOMBSTONE_FLOOR_MS);
  await reader.applySnapshot(world.server.snapshot(world.scopeId));
  await reader.discardQuarantinedTxn(txnId("restore"));

  await assertWorldInvariants(world, "discarding the restore");
  if (reader.rows.has(`${TASKS}\0${row}`)) throw new Error("a discarded restore left its row on the device");
  if (!reader.quarantine.some((op) => op.txnId === txnId("edit"))) throw new Error("the edit left quarantine");

  const remade = "stranger\nbravo\ncharlie\ndelta";
  await stranger.syncWith(transport(), propertySchemaHash);
  await stranger.create(
    TASKS,
    row,
    {
      [TITLE]: "made again",
      [STATUS]: "open",
      [NOTES]: remade,
      [RANK]: "a:stranger",
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    },
    txnId("remake"),
  );
  await stranger.syncWith(transport(), propertySchemaHash);
  await reader.syncWith(transport(), propertySchemaHash);

  await assertWorldInvariants(world, "reading a life of the id the edit was never made to");
  if (reader.getRow(TASKS, row)?.fields.get(NOTES) !== remade) {
    throw new Error("a life the relay named was given an edit written to another");
  }
  if (!reader.quarantine.some((op) => op.txnId === txnId("edit"))) throw new Error("the edit left quarantine");
});

test("a rebase leaves its merge in a row an older edit is still set aside against", async () => {
  // The arrangement the generated history at seed -1615572367 shrank to, written out so it does
  // not depend on a seed. One device holds a prose edit a snapshot set aside, and edits the prose
  // again after the row reaches the relay and the other device has moved it on.
  //
  // The second edit claims the version the create carried, the relay is holding the other device's
  // line instead, and §5.4 has the client merge locally and re-push. Both edits rewrote line 0, so
  // §6 has that merge carry markers. The row shows the merge, a value neither device typed, and the
  // first edit stays in quarantine for the person to decide about (§5.5).
  const world = createWorld(2);
  const row = rowId("row-0");
  const author = deviceAt(world, 0).client;
  const other = deviceAt(world, 1).client;
  const transport = () => inProcessTransport(world.server);

  await author.create(
    TASKS,
    row,
    {
      [TITLE]: "a task",
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: "a:author",
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    },
    txnId("create"),
  );
  await author.update(TASKS, row, { [NOTES]: "first\nbravo\ncharlie\ndelta" }, txnId("early-edit"));
  // A snapshot taken before the create was pushed does not name the row, and everything queued for
  // it is dirty, so both transactions are set aside as `row_absent` (§5.5). Retrying the create is
  // what puts the row on the relay and leaves the edit behind it in quarantine.
  await author.applySnapshot(world.server.snapshot(world.scopeId));
  await author.retryQuarantinedTxn(txnId("create"));
  await author.syncWith(transport(), propertySchemaHash);

  await other.syncWith(transport(), propertySchemaHash);
  await other.update(TASKS, row, { [NOTES]: "theirs\nbravo\ncharlie\ndelta" }, txnId("other-edit"));
  await other.syncWith(transport(), propertySchemaHash);

  await author.update(TASKS, row, { [NOTES]: "mine\nbravo\ncharlie\ndelta" }, txnId("late-edit"));
  await author.syncWith(transport(), propertySchemaHash);

  await assertWorldInvariants(world, "merging a prose edit an older one is set aside behind");
  const merged = "<<<<<<< WEFT_LOCAL\nmine\n=======\ntheirs\n>>>>>>> WEFT_REMOTE\nbravo\ncharlie\ndelta";
  if (author.getRow(TASKS, row)?.fields.get(NOTES) !== merged) {
    throw new Error(`the row holds ${JSON.stringify(author.getRow(TASKS, row)?.fields.get(NOTES))} for merged prose`);
  }
  if (!author.quarantine.some((op) => op.txnId === txnId("early-edit"))) {
    throw new Error("the edit the snapshot set aside left quarantine");
  }

  await quiesce(world);
  await assertSettledInvariants(world);
});

test("a pull does not settle a field a set-aside write of this device's is still holding", async () => {
  // The same arrangement, stopping at the pull instead of writing again, which is what §5.8.unsent
  // is watching for. Disabling the branch of `applyField` that keeps the set-aside value leaves a
  // default run of the generated histories green, so the case is written out.
  //
  // The write is unsent for good and the value it left in the row is the divergence the person has
  // to decide about (§5.5), so the scope's copy does not get to settle it.
  const world = createWorld(2);
  const row = rowId("row-0");
  const author = deviceAt(world, 0).client;
  const other = deviceAt(world, 1).client;
  const transport = () => inProcessTransport(world.server);
  const edited = "mine\nbravo\ncharlie\ndelta";

  await author.create(
    TASKS,
    row,
    {
      [TITLE]: "a task",
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: "a:author",
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    },
    txnId("create"),
  );
  await author.update(TASKS, row, { [NOTES]: edited }, txnId("edit"));
  await author.applySnapshot(world.server.snapshot(world.scopeId));
  await author.retryQuarantinedTxn(txnId("create"));
  await author.syncWith(transport(), propertySchemaHash);

  await other.syncWith(transport(), propertySchemaHash);
  await other.update(TASKS, row, { [NOTES]: "theirs\nbravo\ncharlie\ndelta" }, txnId("other-edit"));
  await other.syncWith(transport(), propertySchemaHash);

  await author.applyPull(world.server.pull(world.scopeId, author.lastServerSeq));

  await assertWorldInvariants(world, "pulling a field a set-aside write is holding");
  if (author.getRow(TASKS, row)?.fields.get(NOTES) !== edited) {
    throw new Error(`the pull settled the row on ${JSON.stringify(author.getRow(TASKS, row)?.fields.get(NOTES))}`);
  }
});

test("an append stamps the row it names when a create shares its transaction", async () => {
  // A `create` and an `append` threaded through one transaction, which is what the generated
  // mutators invite by taking a caller's `transaction`. The relay stamps `rows.class` from the kind
  // of the op that opened the row (§5.3), and an append-class row is refused every `set`, `delete`
  // and `restore` from every device for the rest of its life (§9.23), so a class landing on the
  // wrong row of a transaction closes a task to editing and leaves the event log open to it.
  const world = createWorld(1);
  const device = deviceAt(world, 0).client;
  const task = rowId("row-0");
  const event = rowId("event-0");
  const shared = txnId("bulk");

  await device.create(
    TASKS,
    task,
    {
      [TITLE]: "a task",
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: "a:only",
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    },
    shared,
  );
  await device.append(EVENTS, event, { [fieldName("task_id")]: task, [STATUS]: "open" }, shared);
  await device.syncWith(inProcessTransport(world.server), propertySchemaHash);

  const stamped = world.server.snapshot(world.scopeId).rows;
  const eventClass = stamped.find((record) => record.tableName === EVENTS && record.rowId === event)?.class;
  const taskClass = stamped.find((record) => record.tableName === TASKS && record.rowId === task)?.class;
  if (eventClass !== "append") throw new Error(`the relay holds the event log row as class ${eventClass}`);
  if (taskClass !== "row") throw new Error(`the relay holds the task as class ${taskClass}`);

  // What the misplaced class costs. A task stamped append-class is closed to every later write, so
  // the edit comes back as a rejection instead of reaching the scope.
  await device.update(TASKS, task, { [STATUS]: "done" }, txnId("later-edit"));
  await device.syncWith(inProcessTransport(world.server), propertySchemaHash);
  if (device.quarantine.length !== 0) {
    throw new Error(`a later edit to the task was set aside as ${device.quarantine[0]?.reason}`);
  }

  await quiesce(world);
  await assertSettledInvariants(world);
});

test("every save of an appended row describes it as append-class", async () => {
  // A save that describes the row's opening op as a `create` is a crash window. The outbox on disk
  // would open the row as an ordinary row on the relay, and the kind of the op that opens a row is
  // what stamps its class for the rest of its life (§5.3, §9.23).
  const world = createWorld(1);
  const device = deviceAt(world, 0).client;
  const event = rowId("event-0");
  const saved: string[][] = [];
  device.persistence = {
    save: async (client) => {
      saved.push(client.outbox.filter((op) => op.tableName === EVENTS && op.rowId === event).map((op) => op.kind));
    },
  };

  await device.append(EVENTS, event, { [fieldName("task_id")]: rowId("row-0"), [STATUS]: "open" }, txnId("append"));

  if (saved.length === 0) throw new Error("appending a row never reached the store");
  for (const kinds of saved) {
    if (kinds.includes("create")) throw new Error(`a save described the event log row's outbox as ${kinds.join(",")}`);
  }
});

test("discarding a transaction takes away every row it opened, the event log included", async () => {
  // The history `createWithEvent(d1, r2, create first), create(d0, r2), injectRejection` shrank to,
  // written out because it needs no rejection to reach. A `create` and an `append` under one
  // transaction, set aside whole by a snapshot (§5.5, §9.14), and then discarded.
  //
  // Discarding is "drop the local change and re-pull" (§5.5), and the transaction never reached
  // the relay, so neither row is in the scope under any id. A row left behind here is on this
  // device and nowhere else for the rest of the history, which is the divergence §9.3 forbids.
  // §9.18 keeps the relay's event rows, and a row whose opening transaction was discarded was
  // never one of them.
  const world = createWorld(2);
  const device = deviceAt(world, 0).client;
  const task = rowId("row-0");
  const event = rowId("event-0");
  const shared = txnId("shared");

  await device.create(
    TASKS,
    task,
    {
      [TITLE]: "a task",
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: "a:only",
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    },
    shared,
  );
  await device.append(EVENTS, event, { [fieldName("task_id")]: task, [STATUS]: "open" }, shared);

  await device.applySnapshot(world.server.snapshot(world.scopeId));
  if (!device.quarantine.some((op) => op.tableName === EVENTS && op.kind === "append")) {
    throw new Error("the snapshot left the append out of the transaction it set aside");
  }
  await device.discardQuarantinedTxn(shared);

  if (device.getRow(TASKS, task) !== undefined) throw new Error("the discarded task stayed on the device");
  if (device.getRow(EVENTS, event) !== undefined) {
    throw new Error("the discarded event log row stayed on the device");
  }

  await quiesce(world);
  const left = disagreements(world);
  if (left.length !== 0) throw new Error(`a discarded transaction left ${left.join(", ")}`);
});

test("a restore handed no values at all comes back holding every field the row had", async () => {
  // The only restore path a browser tab has. `WorkerHost` reads a restore off the wire as a row id
  // and nothing else, so the values the row comes back holding are entirely the tombstone's.
  //
  // §5.9 has the delete leave every field value in place, and the relay re-stamps them on the
  // restore so an incrementally-pulling client gets the row back whole. That pull is what used to
  // cover this, and it happens after `restore` has already awaited `persist()`, so a row rebuilt
  // from the restore's own values reaches the store holding its base fields alone.
  const world = createWorld(1);
  const row = rowId("row-0");
  const device = deviceAt(world, 0).client;
  const values = {
    [TITLE]: "a task",
    [STATUS]: "open",
    [NOTES]: BASE_NOTES,
    [RANK]: "a:only",
    [CONSUMED_AT]: world.now,
    [AUTO_DELETE_DAYS]: 30,
  };

  await device.create(TASKS, row, values, txnId("create"));
  await device.syncWith(inProcessTransport(world.server), propertySchemaHash);
  const held = [...(device.getRow(TASKS, row)?.fields.keys() ?? [])].sort();
  const createdAt = device.getRow(TASKS, row)?.fields.get(fieldName("created"));

  // A millisecond, so a `created` invented here reads as a different string from the relay's.
  world.now += 1;
  await device.delete(TASKS, row, txnId("delete"));
  await device.restore(TASKS, row, {}, txnId("restore"));

  // §9.24 has the relay refuse a write to a base field of a row it is holding, so the value the
  // row was inserted with is the only one it can carry, and a restore that stamps `created` from
  // this device's clock shows a date the scope will never agree with.
  if (device.getRow(TASKS, row)?.fields.get(fieldName("created")) !== createdAt) {
    throw new Error(
      `the row was created at ${JSON.stringify(createdAt)} and came back created at ` +
        `${JSON.stringify(device.getRow(TASKS, row)?.fields.get(fieldName("created")))}`,
    );
  }
  if (device.rows.get(`${TASKS}\0${row}`)?.created !== createdAt) {
    throw new Error("the row's created column and its created field disagree after a restore");
  }

  await assertWorldInvariants(world, "restoring a row without naming a field");
  const back = [...(device.getRow(TASKS, row)?.fields.keys() ?? [])].sort();
  if (back.join(",") !== held.join(",")) {
    throw new Error(`the row held ${held.join(",")} at deletion and came back holding ${back.join(",")}`);
  }
  for (const [field, value] of Object.entries(values)) {
    if (device.getRow(TASKS, row)?.fields.get(fieldName(field)) !== value) {
      throw new Error(
        `${field} came back as ${JSON.stringify(device.getRow(TASKS, row)?.fields.get(fieldName(field)))}`,
      );
    }
  }

  await quiesce(world);
  await assertSettledInvariants(world);
});

test("a device that has heard its own delete back from the relay still restores the row whole", async () => {
  // A subscribed socket is told about a delete by the same relay that is still answering the push
  // that carried it, so a row record for a key this device has already tombstoned is routine, and
  // applying it must move the register and leave the fields where they are (§5.9).
  //
  // The generated histories reach this as create, delete, sync, restore, which is what the §9.23c
  // registration first shrank to.
  const world = createWorld(1);
  const row = rowId("row-0");
  const device = deviceAt(world, 0).client;
  const transport = () => inProcessTransport(world.server);

  await device.create(
    TASKS,
    row,
    {
      [TITLE]: "a task",
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: "a:only",
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    },
    txnId("create"),
  );
  await device.syncWith(transport(), propertySchemaHash);
  const held = [...(device.getRow(TASKS, row)?.fields.keys() ?? [])].sort();

  await device.delete(TASKS, row, txnId("delete"));
  // The push drains the delete and the pull behind it hands the same delete back as a row record.
  await device.syncWith(transport(), propertySchemaHash);
  if (localState(device, TASKS, row) !== "tombstoned") throw new Error("the delete left the row live");

  await device.restore(TASKS, row, { [TITLE]: "brought back" }, txnId("restore"));

  await assertWorldInvariants(world, "restoring after the relay reported the delete back");
  const back = [...(device.getRow(TASKS, row)?.fields.keys() ?? [])].sort();
  if (back.join(",") !== held.join(",")) {
    throw new Error(`the row held ${held.join(",")} at deletion and came back holding ${back.join(",")}`);
  }
  if (device.getRow(TASKS, row)?.fields.get(NOTES) !== BASE_NOTES) {
    throw new Error("the prose the relay kept through the delete did not come back");
  }

  await quiesce(world);
  await assertSettledInvariants(world);
});

test("discarding the transaction that appended an event row takes the row with it", async () => {
  // §9.18 protects an event-log row the scope has named. A row this device appended and never had
  // acknowledged is in no log, and exempting it from the discard leaves the device holding a row
  // the relay has never had and no sync can take away, which §9.3 has converging.
  //
  // The relay refuses a `set` against an append-class row outside its creating transaction (§5.9),
  // so a second append under the same id is what puts the opening transaction in quarantine.
  const world = createWorld(1);
  const device = deviceAt(world, 0).client;
  const acknowledged = rowId("event-acknowledged");
  const abandoned = rowId("event-abandoned");
  const contended = rowId("row-contended");
  const shared = txnId("one-transaction");

  await device.append(
    EVENTS,
    acknowledged,
    { [fieldName("task_id")]: rowId("row-0"), [STATUS]: "open" },
    txnId("append-acknowledged"),
  );
  await device.syncWith(inProcessTransport(world.server), propertySchemaHash);

  // The scope takes the task id first, so this device's `create` of it comes back `row_exists`.
  // Rejection's unit is the transaction (§5.5), so the append beside it is set aside too, and the
  // event row's own id is one the scope has never seen.
  world.server.push(world.scopeId, [
    {
      scopeId: world.scopeId,
      tableName: TASKS,
      rowId: contended,
      kind: "create",
      hlc: device.clock.next(),
      txnId: txnId("elsewhere"),
    },
    {
      scopeId: world.scopeId,
      tableName: TASKS,
      rowId: contended,
      kind: "set",
      field: TITLE,
      value: "made elsewhere",
      hlc: device.clock.next(),
      txnId: txnId("elsewhere"),
    },
  ]);

  await device.create(
    TASKS,
    contended,
    {
      [TITLE]: "made here",
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: "a:one",
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    },
    shared,
  );
  await device.append(EVENTS, abandoned, { [fieldName("task_id")]: contended, [STATUS]: "open" }, shared);
  await device.syncWith(inProcessTransport(world.server), propertySchemaHash);

  if (!device.quarantine.some((op) => op.txnId === shared)) {
    throw new Error("the refused transaction never reached quarantine");
  }
  await device.discardQuarantinedTxn(shared);

  if (device.rows.has(`${EVENTS}\0${abandoned}`)) {
    throw new Error("a discarded append left an event row the scope has never named");
  }
  // And the other direction. An acknowledged event row is what §9.18 is for, and no path takes it.
  if (!device.rows.has(`${EVENTS}\0${acknowledged}`)) throw new Error("an acknowledged event row was removed");

  await quiesce(world);
  await assertSettledInvariants(world);
  if (disagreements(world).length !== 0) {
    throw new Error(`a discarded append left the device disagreeing: ${disagreements(world).join("; ")}`);
  }
});

test("a snapshot keeps the event rows the scope has named and sets aside the ones it has not", async () => {
  // The same exemption one step over. §9.18 is what stops a snapshot omitting an old event row
  // from removing it, and applying that by collection kind exempts a row this device appended and
  // never pushed, which the scope has no record of and no later snapshot can settle.
  const world = createWorld(1);
  const device = deviceAt(world, 0).client;
  const named = rowId("event-named");
  const unsent = rowId("event-unsent");
  const fields = { [fieldName("task_id")]: rowId("row-0"), [STATUS]: "open" };

  await device.append(EVENTS, named, fields, txnId("append-named"));
  await device.syncWith(inProcessTransport(world.server), propertySchemaHash);
  await device.append(EVENTS, unsent, fields, txnId("append-unsent"));

  await device.applySnapshot(world.server.snapshot(world.scopeId));

  // The acknowledged row survives a snapshot that names it, which is what §9.18 protects.
  if (!device.rows.has(`${EVENTS}\0${named}`)) throw new Error("a snapshot removed an acknowledged event row");
  // The unsent one is the person's work against a row the scope has never held, so §5.5 has it
  // surfaced rather than left queued against an absence nothing will resolve.
  if (!device.quarantine.some((op) => op.rowId === unsent)) {
    throw new Error("an unsent append against a row the scope never had was left queued");
  }

  await quiesce(world);
  await assertSettledInvariants(world);
});

test("a delete restamped for skew lands above the register a restore left behind", async () => {
  // The arrangement the generated history at seed -37007993 shrank to, written out so it does not
  // depend on a seed. `skewClock(d0, 300001ms)` is one millisecond over the relay's threshold, so
  // the push is refused for skew and re-stamped, which is the whole of what makes the two stamps
  // meet.
  //
  // `restampAfterSkew` re-stamps to one above the highest stamp the device has been told was
  // accepted, and the relay's liveness register is not among them unless the row record's
  // `registerHlc` is read. A restore leaves `deletedHlc` null, so a device reading the stamp off
  // that folds in nothing and re-stamps onto the register's own wall clock and counter, losing the
  // comparison on device id alone. The relay applies a losing register op by doing nothing at all,
  // so no `serverSeq` advances, the push is acknowledged, and this device's cursor is already past
  // the row: it holds the row gone, the scope and every peer hold it live, and nothing is queued
  // to say so (§9.3).
  const world = createWorld(3);
  const row = rowId("row-0");
  const buryer = deviceAt(world, 0);
  const restorer = deviceAt(world, 1);
  const transport = () => inProcessTransport(world.server);

  await buryer.client.create(
    TASKS,
    row,
    {
      [TITLE]: "a task",
      [STATUS]: "open",
      [NOTES]: BASE_NOTES,
      [RANK]: "a:buryer",
      [CONSUMED_AT]: world.now,
      [AUTO_DELETE_DAYS]: 30,
    },
    txnId("create"),
  );
  await buryer.client.syncWith(transport(), buryer.schemaHash);
  await restorer.client.syncWith(transport(), restorer.schemaHash);

  // The register ends up standing at the restore's stamp while the row reads live, which is the
  // one state a device cannot read off `deletedHlc`.
  await restorer.client.delete(TASKS, row, txnId("bury"));
  await restorer.client.restore(TASKS, row, { [TITLE]: "brought back" }, txnId("back"));
  await restorer.client.syncWith(transport(), restorer.schemaHash);

  // Caught up to the row's head, so a record the relay does not send is a record that never comes.
  await buryer.client.applyPull(world.server.pull(world.scopeId, buryer.client.lastServerSeq));
  if (localState(buryer.client, TASKS, row) !== "live") throw new Error("the restore never reached the buryer");

  buryer.skewMs = 300_001;
  await buryer.client.delete(TASKS, row, txnId("gone"));
  await buryer.client.syncWith(transport(), buryer.schemaHash);

  if (buryer.client.outbox.length !== 0 || buryer.client.quarantine.length !== 0) {
    throw new Error("the re-stamped delete was neither sent nor set aside");
  }
  const record = world.server.snapshot(world.scopeId).rows.find((held) => held.rowId === row);
  if (record?.deletedHlc === null) {
    throw new Error("the relay dropped a delete stamped after every register move the device had seen");
  }

  await assertWorldInvariants(world, "burying a row the relay's register was restored under");
  await quiesce(world);
  await assertSettledInvariants(world);
});

test("a settled world reports no disagreements for a trivially empty history", async () => {
  const world = await runWorld([]);
  await quiesce(world);
  if (disagreements(world).length !== 0) throw new Error("an empty history disagreed with itself");
});
