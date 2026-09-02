import { test, expect, type Page } from "@playwright/test";
import { MULTI_CLIENT_DELETE_SCOPE, MULTI_CLIENT_SCOPE, fixtureUrl } from "./playwright.config.ts";

/**
 * Two independent browser contexts converging through one relay. Distinct
 * from `shared-worker.spec.ts` (two tabs, one worker): a fresh
 * `BrowserContext` has its own storage partition, so each gets its own
 * SharedWorker, IndexedDB, writer identity, and `ClientRuntime`.
 *
 * `storage: "shared-worker"` because nothing here touches the socket.
 * Independence comes from the two contexts, not from where the runtime lives.
 *
 * Convergence is observed after a reload: there is no relay-initiated push,
 * and an idle client has no path back to "check again" except the 30s poll.
 * `page.reload()` is this suite's `restartClient`: a handshake that reports
 * the relay's current head.
 *
 * `ready()` waits for "idle": a create before the first handshake admits is
 * held (§2.1/§2.12) and does not reach the live query cache.
 */

async function ready(page: Page): Promise<void> {
  await expect(page.getByTestId("status")).toHaveText("idle", { timeout: 15_000 });
}

test("two independent clients each see the other's note, after each reconnects", async ({ browser }) => {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();

  const url = fixtureUrl({ scope: MULTI_CLIENT_SCOPE, storage: "shared-worker" });
  await pageA.goto(url);
  await pageB.goto(url);
  await ready(pageA);
  await ready(pageB);

  // Independent clients, not two views of one database. Writer id is not
  // on the DOM; a fresh `BrowserContext` cannot share IndexedDB, and
  // `browserSqlite` mints a writer identity per database.

  await pageA.getByTestId("add").click();
  await pageB.getByTestId("add").click();

  // Each write must have round-tripped (not only committed locally, §7.13)
  // before a reload handshake can report a head that includes it. Do not
  // assert a count of 1 first: the loop may pull the peer's note while
  // settling, so it can already be visible before either reload.
  await expect(pageA.getByTestId("pending")).toHaveText("0");
  await expect(pageB.getByTestId("pending")).toHaveText("0");

  await pageA.reload();
  await pageB.reload();
  await ready(pageA);
  await ready(pageB);

  // Both notes, on both sides.
  await expect(pageA.getByTestId("notes").getByTestId("note")).toHaveCount(2);
  await expect(pageB.getByTestId("notes").getByTestId("note")).toHaveCount(2);

  await contextA.close();
  await contextB.close();
});

test("a delete by one client becomes visible to the other, once it reconnects", async ({ browser }) => {
  const url = fixtureUrl({ scope: MULTI_CLIENT_DELETE_SCOPE, storage: "shared-worker" });
  const contextA = await browser.newContext();
  const pageA = await contextA.newPage();
  await pageA.goto(url);
  await ready(pageA);

  await pageA.getByTestId("add").click();
  await expect(pageA.getByTestId("notes").getByTestId("note")).toHaveCount(1);
  await expect(pageA.getByTestId("pending")).toHaveText("0");

  const contextB = await browser.newContext();
  const pageB = await contextB.newPage();
  await pageB.goto(url);
  await ready(pageB);
  // B opens after A's create already committed, so B's first handshake
  // already includes it. No restart needed here.
  await expect(pageB.getByTestId("notes").getByTestId("note")).toHaveCount(1);

  // Archive click is fire-and-forget; wait for the settled counter
  // (create + this archive).
  await pageA.getByTestId("note-archive").click();
  await expect(pageA.getByTestId("settled")).toHaveText("2");
  await expect(pageA.getByTestId("notes").getByTestId("note")).toHaveCount(0);
  await expect(pageA.getByTestId("pending")).toHaveText("0");

  // B has been idle since before the delete; reload so its handshake
  // reports the relay's now-current head (see module header).
  await pageB.reload();
  await ready(pageB);
  await expect(pageB.getByTestId("notes").getByTestId("note")).toHaveCount(0);

  await contextA.close();
  await contextB.close();
});
