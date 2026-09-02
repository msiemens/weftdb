import { test, expect, type Page } from "@playwright/test";
import {
  MULTI_CLIENT_COLLISION_SCOPE,
  MULTI_CLIENT_CONFLICT_SCOPE,
  MULTI_CLIENT_DELETE_SCOPE,
  MULTI_CLIENT_FIELDS_SCOPE,
  MULTI_CLIENT_SCOPE,
  fixtureUrl,
} from "./playwright.config.ts";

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

async function rowUidsOf(page: Page): Promise<Set<string>> {
  const uids = await page
    .getByTestId("notes")
    .getByTestId("note")
    .evaluateAll((elements) => elements.map((el) => el.getAttribute("data-rowuid")));
  return new Set(uids.filter((uid): uid is string => uid !== null));
}

/**
 * Both clients fire a burst of creates with no `await` between the two
 * sides, so the relay receives genuinely interleaved writes from two
 * writers while each burst is still in flight.
 */
test("two independent clients each see the other's burst of notes, after each reconnects", async ({ browser }) => {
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

  const perSide = 5;
  const clicks: Promise<void>[] = [];
  for (let i = 0; i < perSide; i += 1) {
    clicks.push(pageA.getByTestId("add").click());
    clicks.push(pageB.getByTestId("add").click());
  }
  await Promise.all(clicks);

  // Each write must have round-tripped (not only committed locally, §7.13)
  // before a reload handshake can report a head that includes it. Asserting
  // a count too early risks the loop pulling a peer's notes in while
  // settling, making some already visible before either reload.
  await expect(pageA.getByTestId("pending")).toHaveText("0");
  await expect(pageB.getByTestId("pending")).toHaveText("0");

  await pageA.reload();
  await pageB.reload();
  await ready(pageA);
  await ready(pageB);

  // All notes from both writers, on both sides, with no identity collision
  // between the two independently-minted writers.
  const total = perSide * 2;
  await expect(pageA.getByTestId("notes").getByTestId("note")).toHaveCount(total);
  await expect(pageB.getByTestId("notes").getByTestId("note")).toHaveCount(total);
  const uidsA = await rowUidsOf(pageA);
  const uidsB = await rowUidsOf(pageB);
  expect(uidsA.size).toBe(total);
  expect(uidsA).toEqual(uidsB);

  await contextA.close();
  await contextB.close();
});

/**
 * Both clients fill and blur the *same* field of the *same* row before
 * either awaits the other, so the relay sees a genuine collision on one
 * register while both writes are still in flight. §4.5's LWW resolution
 * must leave both sides agreeing on one value once they reconnect.
 */
test("two clients editing the same field of the same row at once converge to one value", async ({ browser }) => {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();

  const url = fixtureUrl({ scope: MULTI_CLIENT_COLLISION_SCOPE, storage: "shared-worker" });
  await pageA.goto(url);
  await ready(pageA);
  await pageA.getByTestId("add").click();
  await expect(pageA.getByTestId("pending")).toHaveText("0");

  // B opens after A's create already committed, so B's first handshake
  // already includes it (see `multi-client-delete` above).
  await pageB.goto(url);
  await ready(pageB);
  await expect(pageB.getByTestId("notes").getByTestId("note")).toHaveCount(1);

  const titleA = pageA.getByTestId("note-title");
  const titleB = pageB.getByTestId("note-title");
  await Promise.all([titleA.fill("from A"), titleB.fill("from B")]);
  await Promise.all([pageA.keyboard.press("Tab"), pageB.keyboard.press("Tab")]);

  await expect(pageA.getByTestId("pending")).toHaveText("0");
  await expect(pageB.getByTestId("pending")).toHaveText("0");

  await pageA.reload();
  await pageB.reload();
  await ready(pageA);
  await ready(pageB);

  const finalA = await pageA.getByTestId("note-title").inputValue();
  const finalB = await pageB.getByTestId("note-title").inputValue();
  // Both sides land on the same one of the two written values.
  expect(["from A", "from B"]).toContain(finalA);
  expect(finalB).toBe(finalA);

  await contextA.close();
  await contextB.close();
});

/**
 * Two clients writing *different* fields of the *same* row at once. LWW is
 * per-field (`concepts/merge-model.md`), so neither write should be lost to
 * the other even though they land on the relay in whichever order the two
 * concurrent pushes arrive.
 */
test("two clients editing different fields of the same row at once both land", async ({ browser }) => {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();

  const url = fixtureUrl({ scope: MULTI_CLIENT_FIELDS_SCOPE, storage: "shared-worker" });
  await pageA.goto(url);
  await ready(pageA);
  await pageA.getByTestId("add").click();
  await expect(pageA.getByTestId("pending")).toHaveText("0");

  await pageB.goto(url);
  await ready(pageB);
  await expect(pageB.getByTestId("notes").getByTestId("note")).toHaveCount(1);

  await Promise.all([
    pageA.getByTestId("note-title").fill("A's title"),
    pageB.getByTestId("note-body").fill("B's body"),
  ]);
  await Promise.all([pageA.keyboard.press("Tab"), pageB.keyboard.press("Tab")]);

  await expect(pageA.getByTestId("pending")).toHaveText("0");
  await expect(pageB.getByTestId("pending")).toHaveText("0");

  await pageA.reload();
  await pageB.reload();
  await ready(pageA);
  await ready(pageB);

  // Both fields land correctly on both sides, each write keeping the other's value intact.
  for (const page of [pageA, pageB]) {
    await expect(page.getByTestId("note-title")).toHaveValue("A's title");
    await expect(page.getByTestId("note-body")).toHaveValue("B's body");
  }

  await contextA.close();
  await contextB.close();
});

/**
 * Both clients change the *same* line of a shared `diff3` `body`
 * differently, at once. `concepts/merge-model.md` §"Prose merge with
 * diff3": a line changed differently on both sides is wrapped in
 * `WEFT_LOCAL`/`WEFT_REMOTE` markers, and the merge is automatic
 * (`db.set` never rejects for this). Both clients must land on the exact
 * same merged text, conflict markers included, once they reconnect.
 */
test("two clients editing the same line of a diff3 body at once converge on one conflict-marked value", async ({
  browser,
}) => {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();

  const url = fixtureUrl({ scope: MULTI_CLIENT_CONFLICT_SCOPE, storage: "shared-worker" });
  await pageA.goto(url);
  await ready(pageA);
  await pageA.getByTestId("add").click();
  await pageA.getByTestId("note-body").fill("line1\nline2");
  await pageA.keyboard.press("Tab");
  await expect(pageA.getByTestId("pending")).toHaveText("0");

  await pageB.goto(url);
  await ready(pageB);
  await expect(pageB.getByTestId("note-body")).toHaveValue("line1\nline2");

  await Promise.all([
    pageA.getByTestId("note-body").fill("line1\nA changed this"),
    pageB.getByTestId("note-body").fill("line1\nB changed this"),
  ]);
  await Promise.all([pageA.keyboard.press("Tab"), pageB.keyboard.press("Tab")]);

  // The losing side's exact-base set is refused `merge_required` and
  // repaired automatically; give that round trip room to finish.
  await expect(pageA.getByTestId("pending")).toHaveText("0", { timeout: 15_000 });
  await expect(pageB.getByTestId("pending")).toHaveText("0", { timeout: 15_000 });

  await pageA.reload();
  await pageB.reload();
  await ready(pageA);
  await ready(pageB);

  const bodyA = await pageA.getByTestId("note-body").inputValue();
  const bodyB = await pageB.getByTestId("note-body").inputValue();
  expect(bodyB).toBe(bodyA);
  expect(bodyA).toContain("A changed this");
  expect(bodyA).toContain("B changed this");
  expect(bodyA).toContain("<<<<<<< WEFT_LOCAL");
  expect(bodyA).toContain(">>>>>>> WEFT_REMOTE");
  await expect(pageA.getByTestId("note-conflict")).toHaveCount(1);
  await expect(pageB.getByTestId("note-conflict")).toHaveCount(1);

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
