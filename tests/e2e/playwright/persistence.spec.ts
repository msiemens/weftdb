import { test, expect } from "@playwright/test";
import { PERSIST_ONE_SCOPE, PERSIST_TWO_SCOPE, fixtureUrl, relayWsPattern } from "./playwright.config.ts";

/**
 * wa-sqlite over IndexedDB persisting across a reload: the one thing a
 * Node test cannot see (`node:sqlite` over a file always persists).
 *
 * Cut the relay with `page.routeWebSocket`, because
 * `context.setOffline(true)` blocks Vite's HTTP fetches and fails the
 * reload itself. `storage: "page"` is required for that cut, since
 * `routeWebSocket` cannot reach a SharedWorker's socket. The storage
 * layer is the same `browserSqlite` either way.
 */
test.describe("wa-sqlite/IndexedDB persistence across a reload", () => {
  test("a note created before a reload is still there after it, relay disconnected", async ({ page }) => {
    await page.routeWebSocket(relayWsPattern, (ws) => ws.close());
    await page.goto(fixtureUrl({ scope: PERSIST_ONE_SCOPE, storage: "page" }));
    await expect(page.getByTestId("status")).not.toHaveText("starting…");

    await page.getByTestId("add").click();
    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(1);
    const rowUidBefore = await page.getByTestId("note").getAttribute("data-rowuid");

    await page.reload();
    await expect(page.getByTestId("status")).not.toHaveText("starting…");

    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(1);
    const rowUidAfter = await page.getByTestId("note").getAttribute("data-rowuid");
    // Same physical row. A re-created note with the same title would have
    // a different `rowUid`.
    expect(rowUidAfter).toBe(rowUidBefore);
  });

  test("two notes and an edit all survive a reload", async ({ page }) => {
    await page.routeWebSocket(relayWsPattern, (ws) => ws.close());
    await page.goto(fixtureUrl({ scope: PERSIST_TWO_SCOPE, storage: "page" }));
    await expect(page.getByTestId("status")).not.toHaveText("starting…");

    await page.getByTestId("add").click();
    await page.getByTestId("add").click();
    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(2);
    // Two creates, both settled: baseline for the edit below.
    await expect(page.getByTestId("settled")).toHaveText("2");

    // Identify by rowUid, because SQLite has no order without ORDER BY and
    // `RowCache.prime()` after reload need not match the pre-reload order.
    // Read rowUid and title off the same `<li>` so they cannot resolve
    // against different re-renders.
    const targetNote = page.getByTestId("note").first();
    const editedRowUid = await targetNote.getAttribute("data-rowuid");
    await targetNote.getByTestId("note-title").fill("first, edited");
    // `set()` fires on blur, so a keystroke is not persisted until Tab.
    await page.keyboard.press("Tab");
    // Blur handler is fire-and-forget; wait for the settled counter before
    // reloading rather than racing the write.
    await expect(page.getByTestId("settled")).toHaveText("3");

    await page.reload();
    await expect(page.getByTestId("status")).not.toHaveText("starting…");

    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(2);
    const editedTitle = page.locator(`[data-rowuid="${String(editedRowUid)}"]`).getByTestId("note-title");
    await expect(editedTitle).toHaveValue("first, edited");
  });
});
