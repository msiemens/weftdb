import { test, expect } from "@playwright/test";
import { EDIT_ARCHIVE_SCOPE, EDIT_TITLE_SCOPE, fixtureUrl, relayWsPattern } from "./playwright.config.ts";

/**
 * Local create/edit/archive against what the page renders. The relay is cut
 * off (`storage: "page"` so `routeWebSocket` can reach the socket) to
 * isolate the materialize/re-render path from sync.
 *
 * A local `delete()`/`restore()` must notify the live row cache from
 * `overlay.rows`. `shadow.rows` is the last admitted relay state, so
 * notifying from the shadow alone leaves the list stale until reload.
 */
test.describe("editing and archiving a note", () => {
  test("editing the title (on blur) persists the new value", async ({ page }) => {
    await page.routeWebSocket(relayWsPattern, (ws) => ws.close());
    await page.goto(fixtureUrl({ scope: EDIT_TITLE_SCOPE, storage: "page" }));
    await expect(page.getByTestId("status")).not.toHaveText("starting…");

    await page.getByTestId("add").click();
    const title = page.getByTestId("note-title");
    await expect(title).toHaveValue("New note");
    await expect(page.getByTestId("settled")).toHaveText("1");

    await title.fill("Renamed note");
    // `set()` fires on blur. Wait for the settled counter: the blur
    // handler is fire-and-forget.
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("settled")).toHaveText("2");

    // Re-render keeps the new value once the write lands.
    await expect(page.getByTestId("note-title")).toHaveValue("Renamed note");

    // Survives a reload because the domain column was persisted, so a
    // remounted input shows the same value.
    await page.reload();
    await expect(page.getByTestId("status")).not.toHaveText("starting…");
    await expect(page.getByTestId("note-title")).toHaveValue("Renamed note");
  });

  test("archiving a note removes it from the live list, immediately and after a reload", async ({ page }) => {
    await page.routeWebSocket(relayWsPattern, (ws) => ws.close());
    await page.goto(fixtureUrl({ scope: EDIT_ARCHIVE_SCOPE, storage: "page" }));
    await expect(page.getByTestId("status")).not.toHaveText("starting…");

    await page.getByTestId("add").click();
    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(1);
    await expect(page.getByTestId("settled")).toHaveText("1");

    // Archive click is fire-and-forget; wait for the settled counter.
    await page.getByTestId("note-archive").click();
    await expect(page.getByTestId("settled")).toHaveText("2");

    // §7.11: archiving is a tombstone, but the live-filtered list drops it immediately.
    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(0);

    // Stays gone across a reload (`RowCache.prime()` agrees with the incremental path).
    await page.reload();
    await expect(page.getByTestId("status")).not.toHaveText("starting…");
    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(0);
  });
});
