import { test, expect } from "@playwright/test";
import { OFFLINE_ONLINE_SCOPE, fixtureUrl, relayWsPattern } from "./playwright.config.ts";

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
});
