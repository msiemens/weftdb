/**
 * §5.22 advance notification, end to end.
 *
 * The poll interval is set far longer than these tests wait, so a row that
 * arrives inside the window arrived because the relay said so. §5.6's clause 3
 * is what would otherwise deliver it, and leaving it long is the only way to
 * tell the two apart.
 */

import { afterEach, expect, test } from "vitest";
import { addTodo, openTodoApp, todosStore, type TodoApp, type TodosRow } from "weftdb-demo-todo";
import { schema } from "weftdb-demo-todo/schema";
import { DemoBrowser, eventually, ready } from "../shared/demo-fixtures.ts";

/** Long enough that no test here reaches it. */
const NEVER_POLLS = 600_000;

let browser: DemoBrowser | undefined;

afterEach(async () => {
  await browser?.close();
  browser = undefined;
});

function open(name: string): Promise<TodoApp> {
  browser ??= new DemoBrowser({ schema, demo: "todo", pollIntervalMs: NEVER_POLLS });
  return openTodoApp(browser.window(name), browser.overrides());
}

function watch(app: TodoApp) {
  const store = todosStore(app.db);
  const stop = store.subscribe(() => undefined);
  return { rows: () => store.getSnapshot() ?? [], stop };
}

const titles = (rows: readonly TodosRow[]): readonly string[] => rows.map((row) => row.title);

test("a peer's write arrives without waiting out the poll interval", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);
  await ready(a);
  await ready(b);

  await addTodo(a.db, a.identity, { title: "notified" }, listA.rows());

  await eventually(
    () => titles(listB.rows()).includes("notified"),
    "the peer never heard about the write, so §5.22 delivered nothing",
    15_000,
  );
  listA.stop();
  listB.stop();
});

test("a scope that did not advance produces no notice, so an idle peer stays idle", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);
  await ready(a);
  await ready(b);

  // A handshake allocates no sequence (§4.1), so it owes no notification.
  const before = b.db.status().cursor;
  await a.db.wake();
  await new Promise((resolve) => setTimeout(resolve, 500));

  expect(b.db.status().cursor).toBe(before);
  listA.stop();
  listB.stop();
});

test("two advances before the peer pulls cost it one pull, because the notice is level-triggered", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);
  await ready(a);
  await ready(b);

  await addTodo(a.db, a.identity, { title: "first" }, listA.rows());
  await addTodo(a.db, a.identity, { title: "second" }, listA.rows());

  await eventually(
    () => titles(listB.rows()).includes("first") && titles(listB.rows()).includes("second"),
    () => `the peer did not converge: ${titles(listB.rows()).join(",")}`,
    15_000,
  );
  listA.stop();
  listB.stop();
});

test("an offline peer misses the notice and still converges when it returns", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const listA = watch(a);
  const listB = watch(b);
  await ready(a);
  await ready(b);

  await b.db.setOnline(false);
  await eventually(() => !b.db.status().online, "the peer never went offline");

  await addTodo(a.db, a.identity, { title: "while away" }, listA.rows());
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(titles(listB.rows())).not.toContain("while away");

  // Coming back is a handshake, which refreshes the known relay head, so the
  // client is behind and pulls without any notice being replayed.
  await b.db.setOnline(true);
  await eventually(
    () => titles(listB.rows()).includes("while away"),
    "the peer never caught up after coming back",
    15_000,
  );
  listA.stop();
  listB.stop();
});
