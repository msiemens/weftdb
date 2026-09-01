// Verifies demo reset clears only per-demo identity and storage.
import assert from "node:assert/strict";
import { test } from "vitest";
import { tabIdentity } from "weftdb-demo-shared/identity";
import { resetDemoData, type DatabaseRegistry, type EnumerableStorage } from "weftdb-demo-shared/reset";

const DEMO = "todo";

test("a reset leaves the visitor a scope and a device they have never used", async () => {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  const before = await tabIdentity(session, local, { demo: DEMO });

  await reset(local, session);

  const after = await tabIdentity(session, local, { demo: DEMO });
  assert.notEqual(after.scopeId, before.scopeId, "the visitor came back to the scope they just cleared");
  assert.notEqual(after.deviceId, before.deviceId, "the tab came back as the device that wrote the outbox");
});

test("a reset takes only the keys of the demo it was asked for", async () => {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  const chat = await tabIdentity(session, local, { demo: "chat" });
  await tabIdentity(session, local, { demo: DEMO });

  local.setItem("theme", "dark");

  await reset(local, session);

  assert.equal(
    (await tabIdentity(session, local, { demo: "chat" })).scopeId,
    chat.scopeId,
    "the other demo was cleared",
  );
  assert.equal(local.getItem("theme"), "dark", "the host page's own key was cleared");
});

test("a reset drops the databases this demo's namespaces named", async () => {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  const identity = await tabIdentity(session, local, { demo: DEMO });

  const mine = `weft-${encodeURIComponent(`weftdb-demo/${DEMO}/${identity.deviceId}`)}`;
  const theirs = `weft-${encodeURIComponent("weftdb-demo/chat/tab-1-a")}`;
  const databases = new MemoryDatabases([mine, theirs, "some-other-app"]);

  await reset(local, session, databases);

  assert.deepEqual(databases.deleted, [mine], "the wrong databases were deleted");
});

test("a reset tells the other tabs before it reloads", async () => {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  await tabIdentity(session, local, { demo: DEMO });
  const order: string[] = [];

  await resetDemoData({
    demo: DEMO,
    local,
    session,
    announce: () => order.push("announce"),
    reload: () => order.push("reload"),
  });

  assert.deepEqual(order, ["announce", "reload"], "the other tabs were told after this one had gone");
});

async function reset(
  local: EnumerableStorage,
  session: EnumerableStorage,
  databases?: DatabaseRegistry,
): Promise<void> {
  await resetDemoData({
    demo: DEMO,
    local,
    session,
    ...(databases === undefined ? {} : { databases }),
    announce: () => {},
    reload: () => {},
  });
}

class MemoryStorage implements EnumerableStorage {
  readonly #entries = new Map<string, string>();

  get length(): number {
    return this.#entries.size;
  }

  key(index: number): string | null {
    return [...this.#entries.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    return this.#entries.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.#entries.set(key, value);
  }

  removeItem(key: string): void {
    this.#entries.delete(key);
  }
}

class MemoryDatabases {
  readonly deleted: string[] = [];
  readonly #names: readonly string[];

  constructor(names: readonly string[]) {
    this.#names = names;
  }

  databases(): Promise<{ name?: string }[]> {
    return Promise.resolve(this.#names.map((name) => ({ name })));
  }

  deleteDatabase(name: string): void {
    this.deleted.push(name);
  }
}
