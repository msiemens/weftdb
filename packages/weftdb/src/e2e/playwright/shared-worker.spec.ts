import { test, expect, type Page } from "@playwright/test";
import { SHARED_WORKER_SOLO_SCOPE, SHARED_WORKER_TWO_TABS_SCOPE, fixtureUrl } from "./playwright.config.ts";

/**
 * SharedWorker end to end: `startWeftWorker` from a real
 * `SharedWorkerGlobalScope.onconnect` in a real browser. Unit tests cover
 * the pieces over fakes and a `MessageChannel`.
 *
 * Assertions are delta-based: `page.routeWebSocket` cannot intercept a
 * SharedWorker's socket, so this worker is online against the
 * shared relay. Dedicated scopes keep counts honest.
 *
 * `ready()` waits for "idle": a create before the first handshake admits is
 * held (§2.1/§2.12) and does not reach the live query cache.
 */

async function ready(page: Page): Promise<void> {
  await expect(page.getByTestId("status")).toHaveText("idle", { timeout: 15_000 });
}

function noteCount(page: Page) {
  return page.getByTestId("notes").getByTestId("note");
}

async function rowUids(page: Page): Promise<Set<string>> {
  const uids = await noteCount(page).evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-rowuid")),
  );
  return new Set(uids.filter((uid): uid is string => uid !== null));
}

test.describe("SharedWorker arrangement", () => {
  test("a tab opens a database through the worker, creates a note, and sees it", async ({ page }) => {
    await page.goto(fixtureUrl({ scope: SHARED_WORKER_SOLO_SCOPE, storage: "shared-worker" }));
    await ready(page);

    const before = await noteCount(page).count();
    await page.getByTestId("add").click();

    // No reload or re-query: live subscription through a `MessagePort`,
    // same contract as `basic.spec.ts`.
    await expect(noteCount(page)).toHaveCount(before + 1);
    await expect(page.getByTestId("note-title").last()).toHaveValue("New note");
  });

  test("two tabs, one worker, one database: a write in one appears in the other live", async ({ context }) => {
    const scope = SHARED_WORKER_TWO_TABS_SCOPE;
    const pageA = await context.newPage();
    const pageB = await context.newPage();

    // Same browser context: two contexts would each get their own
    // SharedWorker (identity is per storage partition). That case is
    // `multi-client.spec.ts`.
    //
    // Identical URLs: `SharedWorker` identity is `(url, name)`, and
    // `workerUrl` puts `?retryLimit=` on the worker URL, so differing
    // fixture params would spawn two workers.
    await pageA.goto(fixtureUrl({ scope, storage: "shared-worker" }));
    await pageB.goto(fixtureUrl({ scope, storage: "shared-worker" }));
    await ready(pageA);
    await ready(pageB);

    // Both tabs proxy the same `SharedDatabase` as soon as they hydrate.
    const baseline = await rowUids(pageA);
    await expect.poll(() => rowUids(pageB)).toEqual(baseline);
    const baseCount = baseline.size;

    // Write in A, observed by B with no reload or action on B: one
    // `ClientRuntime`, one outbox, fanned out by `SharedDatabase.#broadcast`.
    await pageA.getByTestId("add").click();
    await expect(noteCount(pageA)).toHaveCount(baseCount + 1);
    await expect(noteCount(pageB)).toHaveCount(baseCount + 1);
    const afterA = await rowUids(pageA);
    await expect.poll(() => rowUids(pageB)).toEqual(afterA);

    // Reverse direction: `connect`/`#broadcast` treat every connection
    // identically, but only exercising both directions proves that.
    await pageB.getByTestId("add").click();
    await expect(noteCount(pageA)).toHaveCount(baseCount + 2);
    await expect(noteCount(pageB)).toHaveCount(baseCount + 2);
    await expect.poll(() => rowUids(pageA)).toEqual(await rowUids(pageB));

    // Archive is a liveness-only change (§7.11); check it over the
    // worker's broadcast. A local cache on B would already know B's
    // own click.
    const anyNote = pageB.getByTestId("note").first();
    await anyNote.getByTestId("note-archive").click();
    // B's settled counter: its add, then this archive.
    await expect(pageB.getByTestId("settled")).toHaveText("2");
    await expect(noteCount(pageA)).toHaveCount(baseCount + 1);
    await expect(noteCount(pageB)).toHaveCount(baseCount + 1);
  });

  test("a tab can inspect the worker runtime and see its socket log", async ({ page }) => {
    // `page.routeWebSocket` cannot see a SharedWorker socket. Inspect and
    // wireLog are how a tab reads that runtime.
    await page.goto(fixtureUrl({ scope: SHARED_WORKER_SOLO_SCOPE, storage: "shared-worker" }));
    await ready(page);

    const view = await page.evaluate(async () => {
      const debug = (
        window as unknown as {
          weftDebug?: {
            inspect: () => Promise<{
              identity: {
                writerEpoch: string | null;
                writerFence: number | null;
                schemaGeneration: number | null;
              };
              session: { authoringPaused: boolean };
            }>;
            wireLog: () => Promise<readonly { direction: string; bodyKind: string }[]>;
          };
        }
      ).weftDebug;
      if (debug === undefined) return null;
      const snap = await debug.inspect();
      const log = await debug.wireLog();
      return {
        writerEpoch: snap.identity.writerEpoch,
        writerFence: snap.identity.writerFence,
        schemaGeneration: snap.identity.schemaGeneration,
        authoringPaused: snap.session.authoringPaused,
        handshakeOut: log.some((e) => e.direction === "out" && e.bodyKind === "handshake"),
        handshakeIn: log.some((e) => e.direction === "in" && e.bodyKind === "handshake"),
      };
    });

    expect(view).not.toBeNull();
    expect(view!.writerEpoch).not.toBeNull();
    expect(view!.writerFence).not.toBeNull();
    expect(view!.schemaGeneration).not.toBeNull();
    expect(view!.authoringPaused).toBe(false);
    expect(view!.handshakeOut).toBe(true);
    expect(view!.handshakeIn).toBe(true);
  });
});
