import { test, expect } from "@playwright/test";
import type { WebSocketRoute } from "@playwright/test";
import { REFRESH_QUARANTINE_SCOPE, fixtureUrl, relayWsPattern } from "./playwright.config.ts";

/**
 * Browser check that a note created before the first handshake is admitted
 * is not quarantined. The Node harness is
 * `e2e/node/refresh-quarantine.test.ts`.
 *
 * Hold only the first handshake response, then let the session continue.
 * Holding every `handshake_envelope` also swallows the second handshake
 * from a pull-refusal restart and hangs on `needs attention: resync_required`.
 *
 * `storage: "page"` is required: holding a handshake means having the
 * socket, and `routeWebSocket` cannot reach a SharedWorker.
 */
interface WireEnvelope {
  readonly kind?: string;
}

test("a note created before the first handshake is admitted is not quarantined", async ({ page }) => {
  const held: { message: string | null; route: WebSocketRoute | null; armed: boolean } = {
    message: null,
    route: null,
    armed: true, // only the first handshake response is held
  };

  await page.routeWebSocket(relayWsPattern, (wsRoute) => {
    held.route = wsRoute;
    const server = wsRoute.connectToServer();
    wsRoute.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (held.armed && typeof message === "string") {
        let parsed: WireEnvelope | null;
        try {
          parsed = JSON.parse(message) as WireEnvelope;
        } catch {
          parsed = null;
        }
        if (parsed?.kind === "handshake_envelope") {
          held.armed = false;
          held.message = message;
          return;
        }
      }
      wsRoute.send(message);
    });
  });

  await page.goto(fixtureUrl({ scope: REFRESH_QUARANTINE_SCOPE, storage: "page" }));

  // Before the held handshake admits, `writerEpoch` is still the bootstrap
  // sentinel. Status stays "syncing" (online, one outstanding phase).
  await expect(page.getByTestId("status")).toHaveText("syncing", { timeout: 15_000 });

  await page.getByTestId("add").click();
  await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(1);

  // Release the held handshake; the pull-refusal cascade (including its
  // own second handshake) runs from here.
  expect(held.message).not.toBeNull();
  held.route?.send(held.message as string);

  // Not quarantined: a brand-new client no longer sends a bootstrap
  // placeholder as `cursorEpoch` or as `shadowEpoch` at cursor zero.
  // Asserted on both surfaces: §7.11 status must not say quarantined, and
  // the §3.16 inbox must stay empty.
  await expect(page.getByTestId("status")).not.toContainText("quarantined", { timeout: 15_000 });
  await expect(page.getByTestId("quarantine-count")).toHaveText("0");
  await expect(page.getByTestId("quarantine-entry")).toHaveCount(0);

  // Stays on screen: the local overlay still owns the key; a §3.15
  // reclassification would have taken it away.
  await expect(page.getByTestId("notes").getByTestId("note")).toHaveCount(1);
});
