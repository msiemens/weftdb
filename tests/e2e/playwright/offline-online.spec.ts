import { test, expect } from "@playwright/test";
import { OFFLINE_ONLINE_SCOPE, OFFLINE_ONLINE_VOLUME_SCOPE, fixtureUrl, relayWsPattern } from "./playwright.config.ts";

/**
 * Offline and back via the real browser socket (`client/transport/socket.ts`).
 * The fixture never calls `setOnline()`; it only calls `db.start()`. Cut the
 * relay by `connectToServer()` then closing that side. A synthetic
 * `ws.close()` without `connectToServer()` never reached the socket "close"
 * listener.
 *
 * `storage: "page"` is required because `routeWebSocket` intercepts page
 * sockets and cannot reach a SharedWorker's. `observeStatus` must fire on
 * `transport_online`/`transport_offline`, because a listener that only
 * sees data changes leaves the status line frozen on its first paint.
 */
test.describe("going offline and back", () => {
  test("the status line reflects the relay becoming unreachable, then reachable again", async ({ page }) => {
    await page.routeWebSocket(relayWsPattern, (ws) => {
      const server = ws.connectToServer();
      void server.close();
    });
    await page.goto(fixtureUrl({ scope: OFFLINE_ONLINE_SCOPE, storage: "page" }));

    await expect(page.getByTestId("status")).toContainText("offline", { timeout: 10_000 });

    // Replace the route so new sockets pass through. The dead connection
    // stays dead; only a new one from reconnect backoff matters.
    await page.unrouteAll();
    await page.routeWebSocket(relayWsPattern, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => server.send(message));
      server.onMessage((message) => ws.send(message));
    });

    // Reconnect backoff finds its way back; the status line must repaint.
    await expect(page.getByTestId("status")).not.toContainText("offline", { timeout: 15_000 });
  });

  /**
   * Several writes made while genuinely offline cover lifecycle under
   * load, with `pendingIntentCount` climbing as evidence they queued. A
   * reconnect must then drain every one of them and get them to a second,
   * independent client.
   */
  test("writes made while offline all drain on reconnect and reach a second client", async ({ page, browser }) => {
    await page.routeWebSocket(relayWsPattern, (ws) => {
      const server = ws.connectToServer();
      void server.close();
    });
    await page.goto(fixtureUrl({ scope: OFFLINE_ONLINE_VOLUME_SCOPE, storage: "page" }));
    await expect(page.getByTestId("status")).toContainText("offline", { timeout: 10_000 });

    const total = 5;
    for (let i = 0; i < total; i += 1) {
      await page.getByTestId("add").click();
      await expect(page.getByTestId("pending")).toHaveText(String(i + 1));
    }

    const firstTitle = page.getByTestId("note").first().getByTestId("note-title");
    await firstTitle.fill("edited while offline");
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("pending")).toHaveText(String(total + 1));

    await page.unrouteAll();
    await page.routeWebSocket(relayWsPattern, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => server.send(message));
      server.onMessage((message) => ws.send(message));
    });

    await expect(page.getByTestId("status")).not.toContainText("offline", { timeout: 15_000 });
    await expect(page.getByTestId("pending")).toHaveText("0", { timeout: 15_000 });

    const context2 = await browser.newContext();
    const page2 = await context2.newPage();
    await page2.goto(fixtureUrl({ scope: OFFLINE_ONLINE_VOLUME_SCOPE, storage: "page" }));
    await expect(page2.getByTestId("status")).not.toHaveText("starting…");
    await expect(page2.getByTestId("notes").getByTestId("note")).toHaveCount(total);

    const titles = await page2
      .getByTestId("note-title")
      .evaluateAll((elements) => (elements as HTMLInputElement[]).map((el) => el.value));
    expect(titles).toContain("edited while offline");
    expect(titles.filter((title) => title === "New note")).toHaveLength(total - 1);

    await context2.close();
  });
});
