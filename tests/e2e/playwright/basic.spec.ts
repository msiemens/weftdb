import { test, expect } from "@playwright/test";
import { BASIC_ONE_SCOPE, BASIC_SEVERAL_SCOPE, fixtureUrl, relayWsPattern } from "./playwright.config.ts";

/**
 * The page renders rows and a mutation appears through the live-query
 * subscription, without a manual refresh (`watchNotes` over wa-sqlite).
 *
 * The relay is cut off even though this file is not about sync: the relay
 * `webServer` is one process for the whole run, so a client left online
 * pushes its note and the next test's fresh client pulls it back. A fresh
 * browser context empties IndexedDB but not the relay.
 *
 * `storage: "page"` because `routeWebSocket` cannot reach a SharedWorker's
 * socket. The live-query path is arrangement-independent;
 * `shared-worker.spec.ts` covers the other arrangement.
 */
test.describe("fixture page live render", () => {
  test("adding a note shows it in the list without a reload", async ({ page }) => {
    await page.routeWebSocket(relayWsPattern, (ws) => ws.close());
    await page.goto(fixtureUrl({ scope: BASIC_ONE_SCOPE, storage: "page" }));
    await expect(page.getByTestId("status")).not.toHaveText("starting…");

    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(0);
    await page.getByTestId("add").click();

    // No reload or re-query: the live subscription must make this appear.
    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(1);
    await expect(page.getByTestId("note-title")).toHaveValue("New note");
  });

  /**
   * 30 creates cover volume, with the count checked after every one of
   * them. A live-query bug that drops or coalesces an update partway
   * through could still leave the final count looking right.
   */
  test("adding several notes renders all of them", async ({ page }) => {
    await page.routeWebSocket(relayWsPattern, (ws) => ws.close());
    await page.goto(fixtureUrl({ scope: BASIC_SEVERAL_SCOPE, storage: "page" }));
    await expect(page.getByTestId("status")).not.toHaveText("starting…");

    const total = 30;
    for (let i = 0; i < total; i += 1) {
      await page.getByTestId("add").click();
      await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(i + 1);
    }

    const rowUids = await page
      .getByTestId("note")
      .evaluateAll((elements) => elements.map((el) => el.getAttribute("data-rowuid")));
    expect(rowUids).toHaveLength(total);
    // Every row uid is distinct, so the row cache neither folded two
    // creates into one entry nor handed out the same identity twice.
    expect(new Set(rowUids).size).toBe(total);
  });
});
