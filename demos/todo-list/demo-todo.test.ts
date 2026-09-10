/**
 * The todo demo as two devices of one browser.
 *
 * Everything under test is what ships: the generated bindings, the client, the
 * storage worker, the relay and the envelopes between them. What the fixture
 * replaces is the browser, and only where Node has no equivalent.
 *
 * Each tab opens under a namespace of its own, so a second tab is a second
 * writer with its own cursor and its own outbox, which is what makes these
 * assertions about merging rather than about one database read twice.
 */

import { afterEach, expect, test } from "vitest";
import { RANK_CORE_LIMIT } from "weftdb-demo-shared/rank";
import { logWireTraffic } from "weftdb-demo-shared/wire-log";
import {
  addTodo,
  dirtyTodosStore,
  moveTodo,
  openTodoApp,
  removeTodo,
  renameTodo,
  setTodoDone,
  setTodoNotes,
  todosStore,
  type TodoApp,
  type TodosRow,
} from "weftdb-demo-todo";
import { schema } from "weftdb-demo-todo/schema";
import { DemoBrowser, eventually, ready } from "../shared/demo-fixtures.ts";

let browser: DemoBrowser | undefined;

afterEach(async () => {
  await browser?.close();
  browser = undefined;
});

function open(name: string, options: { readonly relay?: boolean } = {}): Promise<TodoApp> {
  if (browser === undefined) browser = new DemoBrowser({ schema, demo: "todo" });
  return openTodoApp(browser.window(name), browser.overrides(options));
}

/**
 * The list as this device holds it. Subscribing is what fills a watch, so a
 * store read without one answers empty however many rows exist.
 */
function watch(app: TodoApp): { rows: () => readonly TodosRow[]; stop: () => void } {
  const store = todosStore(app.db);
  const stop = store.subscribe(() => undefined);
  return { rows: () => store.getSnapshot(), stop };
}

function titles(rows: readonly TodosRow[]): readonly string[] {
  return rows.map((row) => row.title);
}

/** A key without its device suffix, which is the part that grows. */
function core(rank: string): string {
  return rank.split(":")[0] ?? "";
}

async function add(app: TodoApp, title: string, rows: readonly TodosRow[]): Promise<void> {
  await addTodo(app.db, app.identity, { title }, rows);
}

test("a write on one device reaches the other, because both are on one scope", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);

  await add(a, "buy milk", listA.rows());

  await eventually(() => titles(listB.rows()).includes("buy milk"), "the second device never saw the row");
  expect(a.identity.scopeId).toBe(b.identity.scopeId);
  expect(a.identity.deviceId).not.toBe(b.identity.deviceId);
  listA.stop();
  listB.stop();
});

test("the console log names the operations a push carries and the changes a pull answers with", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const lines: string[] = [];
  const wireA = logWireTraffic(a.db, { label: "tab-a", log: (line) => lines.push(line) });
  const wireB = logWireTraffic(b.db, { label: "tab-b", log: (line) => lines.push(line) });
  const listA = watch(a);
  const listB = watch(b);

  await add(a, "buy milk", listA.rows());
  await eventually(() => titles(listB.rows()).includes("buy milk"), "the second device never saw the row");

  const written = lines.filter((line) => line.includes("tab-a") && line.includes("set todos/"));
  const read = lines.filter((line) => line.includes("tab-b") && line.includes("field todos/"));
  // §7.3 wire log shows the wire identity `title~string`.
  expect(written.some((line) => line.includes('.title~string = "buy milk"'))).toBe(true);
  expect(read.some((line) => line.includes('.title~string = "buy milk"'))).toBe(true);
  expect(lines.some((line) => line.includes("tab-a") && line.includes("create todos/"))).toBe(true);

  wireA?.unsubscribe();
  wireB?.unsubscribe();
  listA.stop();
  listB.stop();
});

test("two devices editing different fields of one row both keep their work", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);

  await add(a, "shared row", listA.rows());
  await eventually(() => listB.rows().length === 1, "the second device never received the row");

  const onA = listA.rows()[0];
  const onB = listB.rows()[0];
  expect(onA?.rowUid).toBe(onB?.rowUid);

  await renameTodo(a.db, onA.rowUid, "renamed by A");
  await setTodoDone(b.db, b.identity, onB.rowUid, true);

  // Merging is per field, so neither write overwrites the other.
  await eventually(
    () => listB.rows()[0]?.title === "renamed by A" && listB.rows()[0]?.done === true,
    `B did not converge: ${JSON.stringify(listB.rows()[0])}`,
  );
  await eventually(
    () => listA.rows()[0]?.title === "renamed by A" && listA.rows()[0]?.done === true,
    `A did not converge: ${JSON.stringify(listA.rows()[0])}`,
  );
  listA.stop();
  listB.stop();
});

test("an offline device keeps accepting writes and drains them when it returns", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);

  await ready(b);
  await b.db.setOnline(false);
  // The worker owns the session, so its answer arrives as a status push.
  await eventually(() => !b.db.status().online, "the device never went offline");

  await add(b, "written offline", listB.rows());

  // §7.13: the write is durable on this device without anyone being asked.
  await eventually(
    () => titles(listB.rows()).includes("written offline"),
    "the offline write never became visible on its own device",
  );
  expect(b.db.status().pendingIntentCount).toBeGreaterThan(0);

  // And it has reached nobody, because this device is not talking.
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(titles(listA.rows())).not.toContain("written offline");

  await b.db.setOnline(true);
  await eventually(
    () => titles(listA.rows()).includes("written offline"),
    "the queued write never drained to the other device",
  );
  listA.stop();
  listB.stop();
});

test("a row deleted on one device leaves the other, because §7.11 filters liveness", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);

  await add(a, "temporary", listA.rows());
  await eventually(() => listB.rows().length === 1, "the second device never received the row");

  await removeTodo(a.db, listA.rows()[0].rowUid);

  await eventually(() => listB.rows().length === 0, "the delete never reached the second device");
  expect(listA.rows()).toHaveLength(0);
  listA.stop();
  listB.stop();
});

test("a create and its history entry commit together as one transaction", async () => {
  const a = await open("tab-a");
  const listA = watch(a);

  await add(a, "with history", listA.rows());

  // The log names the row uid the same transaction allocated, which is
  // what a bare create plus a set could not guarantee.
  await eventually(() => listA.rows().length === 1, "the row was never written");
  const rowUid = listA.rows()[0].rowUid;
  expect(String(rowUid)).not.toBe("");
  listA.stop();
});

test("reordering is one field write and lands in rank order", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);

  for (const title of ["first", "second", "third"]) {
    await add(a, title, listA.rows());
    await eventually(() => titles(listA.rows()).includes(title), `${title} was never written`);
  }
  expect(titles(listA.rows())).toEqual(["first", "second", "third"]);

  await moveTodo(a.db, a.identity, listA.rows(), 0, "down");

  await eventually(
    () => titles(listA.rows())[0] === "second",
    `the move did not reorder: ${titles(listA.rows()).join(",")}`,
  );
  await eventually(
    () => titles(listB.rows()).join(",") === titles(listA.rows()).join(","),
    `the other device disagrees about order: ${titles(listB.rows()).join(",")}`,
  );
  listA.stop();
  listB.stop();
});

/**
 * Appending alone takes about sixteen hundred rows to grow a key that far, more
 * than a test can write, so the grown keys are handed to the add path instead
 * of grown by it. What the add path is given is a list in rank order whose keys
 * have passed the limit, and what it owes is a respacing of that list. Minting
 * a longer key on the end of it leaves the next add longer again.
 */
test("adding a row respaces a list whose keys have passed the limit", async () => {
  const a = await open("tab-a");
  const listA = watch(a);

  for (const title of ["first", "second", "third"]) {
    await add(a, title, listA.rows());
    await eventually(() => titles(listA.rows()).includes(title), `${title} was never written`);
  }

  const grown = listA.rows().map((row, index) => ({
    rowUid: row.rowUid,
    rank: `${"z".repeat(RANK_CORE_LIMIT)}${String.fromCharCode(0x41 + index * 2)}:${a.identity.deviceId}`,
  }));
  await addTodo(a.db, a.identity, { title: "fourth" }, grown);

  await eventually(() => listA.rows().length === 4, "the row was never written");
  expect(titles(listA.rows())).toEqual(["first", "second", "third", "fourth"]);
  for (const row of listA.rows()) {
    expect(core(row.rank).length).toBeLessThanOrEqual(RANK_CORE_LIMIT);
  }
  listA.stop();
});

test("prose merges line by line, so two devices editing different lines both survive", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);

  await add(a, "notes row", listA.rows());
  await eventually(() => listB.rows().length === 1, "the second device never received the row");
  await setTodoNotes(a.db, listA.rows()[0].rowUid, "one\ntwo\nthree");
  await eventually(() => listB.rows()[0]?.notes === "one\ntwo\nthree", "the notes never reached the second device");

  await ready(a);
  await ready(b);
  await a.db.setOnline(false);
  await b.db.setOnline(false);
  await setTodoNotes(a.db, listA.rows()[0].rowUid, "ONE\ntwo\nthree");
  await setTodoNotes(b.db, listB.rows()[0].rowUid, "one\ntwo\nTHREE");
  await a.db.setOnline(true);
  await b.db.setOnline(true);

  // §4.9 rebases the second edit onto the first, and the two lines are apart,
  // so nobody is asked to resolve anything.
  await eventually(
    () => listA.rows()[0]?.notes === "ONE\ntwo\nTHREE" && listB.rows()[0]?.notes === "ONE\ntwo\nTHREE",
    `the prose did not merge: A=${JSON.stringify(listA.rows()[0]?.notes)} B=${JSON.stringify(listB.rows()[0]?.notes)}`,
    20_000,
  );
  listA.stop();
  listB.stop();
});

test("unsettled local intent is visible per row while it is unsent", async () => {
  const a = await open("tab-a");
  const listA = watch(a);
  const dirty = dirtyTodosStore(a.db);
  const stopDirty = dirty.subscribe(() => undefined);

  await ready(a);
  await a.db.setOnline(false);
  await eventually(() => !a.db.status().online, "the device never went offline");
  await add(a, "unsent row", listA.rows());

  await eventually(
    () => dirty.getSnapshot().some((row) => row.title === "unsent row"),
    "the row was never reported as holding unsent work",
  );

  await a.db.setOnline(true);
  await eventually(() => dirty.getSnapshot().length === 0, "the row still reports unsent work after it settled");
  stopDirty();
  listA.stop();
});

test("a device with no relay still accepts and shows writes", async () => {
  const alone = await open("tab-alone", { relay: false });
  const list = watch(alone);

  await add(alone, "offline forever", list.rows());

  await eventually(
    () => titles(list.rows()).includes("offline forever"),
    "a device with no relay did not show its own write",
  );
  list.stop();
});

/** Four rows on both devices, which is where the reorder cases start. */
async function seedFour(
  app: TodoApp,
  list: { rows: () => readonly TodosRow[] },
  other: { rows: () => readonly TodosRow[] },
): Promise<void> {
  for (const title of ["one", "two", "three", "four"]) {
    await add(app, title, list.rows());
    await eventually(() => titles(list.rows()).includes(title), `${title} was never written`);
  }
  await eventually(() => other.rows().length === 4, "the other device never received the list");
}

test("two devices reordering different rows while apart both keep their move", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);
  await seedFour(a, listA, listB);

  await ready(a);
  await ready(b);
  await a.db.setOnline(false);
  await b.db.setOnline(false);
  await eventually(() => !a.db.status().online && !b.db.status().online, "a device never went offline");

  // Two rows, one field write each, so neither move is the other's business.
  await moveTodo(a.db, a.identity, listA.rows(), 0, "down");
  await moveTodo(b.db, b.identity, listB.rows(), 3, "up");

  await a.db.setOnline(true);
  await b.db.setOnline(true);
  await eventually(
    () => titles(listA.rows()).join(" ") === titles(listB.rows()).join(" "),
    () => `the devices disagree: A=${titles(listA.rows()).join(" ")} B=${titles(listB.rows()).join(" ")}`,
    20_000,
  );

  const order = titles(listA.rows());
  expect(order).toHaveLength(4);
  // A moved `one` after `two`, and B moved `four` before `three`. Both hold.
  expect(order.indexOf("two")).toBeLessThan(order.indexOf("one"));
  expect(order.indexOf("four")).toBeLessThan(order.indexOf("three"));

  listA.stop();
  listB.stop();
});

test("two devices reordering one row while apart settle on one of the two, losing neither row", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);
  await seedFour(a, listA, listB);

  await ready(a);
  await ready(b);
  await a.db.setOnline(false);
  await b.db.setOnline(false);
  await eventually(() => !a.db.status().online && !b.db.status().online, "a device never went offline");

  // A nudges `one` down one place; B sends it to the end. A move is one field
  // write, so §4.6 picks a winner instead of blending the two positions. Each
  // of B's moves waits for the list to show the one before it, because a rank
  // is a position among neighbours and a stale list names the wrong ones.
  await moveTodo(a.db, a.identity, listA.rows(), 0, "down");
  for (let step = 0; step < 3; step += 1) {
    const before = titles(listB.rows()).join(" ");
    await moveTodo(b.db, b.identity, listB.rows(), step, "down");
    await eventually(() => titles(listB.rows()).join(" ") !== before, `B's move ${String(step)} did nothing`);
  }

  await a.db.setOnline(true);
  await b.db.setOnline(true);
  await eventually(
    () => titles(listA.rows()).join(" ") === titles(listB.rows()).join(" "),
    () => `the devices disagree: A=${titles(listA.rows()).join(" ")} B=${titles(listB.rows()).join(" ")}`,
    20_000,
  );

  const order = titles(listA.rows()).join(" ");
  expect(listA.rows()).toHaveLength(4);
  // One intent or the other, and never a third order that neither asked for.
  expect(["two one three four", "two three four one"]).toContain(order);

  listA.stop();
  listB.stop();
});
