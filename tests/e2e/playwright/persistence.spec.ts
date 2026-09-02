import { test, expect } from "@playwright/test";
import {
  PERSIST_MIDWRITE_SCOPE,
  PERSIST_ONE_SCOPE,
  PERSIST_TWO_SCOPE,
  PERSIST_VOLUME_SCOPE,
  fixtureUrl,
  relayWsPattern,
} from "./playwright.config.ts";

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

  /**
   * A dozen rows, edited across both a plain `title` (LWW) and a `diff3`
   * `body` field, get checked field by field after the reload.
   * `RowCache.prime()` must reproduce exactly the state the incremental
   * path left, for every row and every field.
   */
  test("a dozen notes, each edited in title and body, all survive a reload intact", async ({ page }) => {
    await page.routeWebSocket(relayWsPattern, (ws) => ws.close());
    await page.goto(fixtureUrl({ scope: PERSIST_VOLUME_SCOPE, storage: "page" }));
    await expect(page.getByTestId("status")).not.toHaveText("starting…");

    const total = 12;
    for (let i = 0; i < total; i += 1) {
      await page.getByTestId("add").click();
    }
    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(total);
    await expect(page.getByTestId("settled")).toHaveText(String(total));

    const notes = page.getByTestId("note");
    let settledSoFar = total;
    const expected = new Map<string, { title: string; body: string }>();
    for (let i = 0; i < total; i += 1) {
      const note = notes.nth(i);
      const rowUid = await note.getAttribute("data-rowuid");
      if (rowUid === null) throw new Error("expected a rowUid");
      const title = `title ${String(i)}`;
      const body = `body ${String(i)}\nline two`;
      await note.getByTestId("note-title").fill(title);
      await page.keyboard.press("Tab");
      settledSoFar += 1;
      await expect(page.getByTestId("settled")).toHaveText(String(settledSoFar));
      await note.getByTestId("note-body").fill(body);
      await page.keyboard.press("Tab");
      settledSoFar += 1;
      await expect(page.getByTestId("settled")).toHaveText(String(settledSoFar));
      expected.set(rowUid, { title, body });
    }

    await page.reload();
    await expect(page.getByTestId("status")).not.toHaveText("starting…");
    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(total);

    for (const [rowUid, { title, body }] of expected) {
      const row = page.locator(`[data-rowuid="${rowUid}"]`);
      await expect(row.getByTestId("note-title")).toHaveValue(title);
      await expect(row.getByTestId("note-body")).toHaveValue(body);
    }
  });

  /**
   * A reload fired immediately after a write, without waiting for `settled`
   * to confirm the local commit landed, covers lifecycle under load.
   * `db.set` resolves once the write is durable, but nothing here waits for
   * that resolution before navigating, so the reload can land on either
   * side of it. Both outcomes are legitimate; what must never happen is a
   * duplicate row or a title that is neither the old nor the new value.
   */
  test("a reload fired mid-write leaves the note in a well-defined state", async ({ page }) => {
    await page.routeWebSocket(relayWsPattern, (ws) => ws.close());
    await page.goto(fixtureUrl({ scope: PERSIST_MIDWRITE_SCOPE, storage: "page" }));
    await expect(page.getByTestId("status")).not.toHaveText("starting…");

    await page.getByTestId("add").click();
    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(1);
    const rowUidBefore = await page.getByTestId("note").getAttribute("data-rowuid");
    const oldTitle = await page.getByTestId("note-title").inputValue();

    await page.getByTestId("note-title").fill("racing the reload");
    await page.keyboard.press("Tab");
    await page.reload();

    await expect(page.getByTestId("status")).not.toHaveText("starting…");
    await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(1);
    const rowUidAfter = await page.getByTestId("note").getAttribute("data-rowuid");
    expect(rowUidAfter).toBe(rowUidBefore);
    const titleAfter = await page.getByTestId("note-title").inputValue();
    expect([oldTitle, "racing the reload"]).toContain(titleAfter);
  });
});
