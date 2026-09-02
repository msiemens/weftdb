/**
 * Browser-only coverage: wa-sqlite/IndexedDB across a reload, live render
 * of mutations, SharedWorker, and refresh-quarantine under real timing.
 * Protocol-state and edge-case sync live in `tests/e2e/node/`.
 *
 * Drives `fixture/`. `examples/browser/` is a demo and has none of these
 * hooks. The fixture is a real Weft app with test affordances: required
 * `?storage=` and `?scope=`, optional `?retryLimit=`, and a
 * settled-mutation counter in the DOM.
 *
 * Starts a real relay and Vite `webServer` on fixed non-default ports
 * (not 8787/5173). Ports cannot be discovered dynamically: this module is
 * evaluated independently in every Playwright worker, so `freePort()` would
 * pick a different port per worker than the orchestrator's `webServer`s.
 */
import { defineConfig, devices } from "@playwright/test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

export const RELAY_PORT = 18_787;
export const VITE_PORT = 15_173;
const RELAY_URL = `ws://127.0.0.1:${String(RELAY_PORT)}`;
const BASE_URL = `http://127.0.0.1:${String(VITE_PORT)}`;

export const TOKEN = "dev-token";
export const SUBJECT = "dev-user";

/**
 * One scope per test, listed here so `WEFT_TOKENS` authorizes every one.
 * A scope the token does not name looks like a handshake that never admits
 * (status frozen on "syncing"). The page has no separate auth-error
 * state.
 *
 * Distinct scopes are required because:
 * 1. The relay `webServer` is one process for the whole run; its in-memory
 *    state accumulates. Absolute counts (`toHaveCount(2)`) are only safe
 *    against a scope this test alone writes.
 * 2. A SharedWorker runtime outlives any page, so two tests sharing a
 *    scope share a database (`browserSqlite` names storage by
 *    `(namespace, scopeId)`).
 */
export const BASIC_ONE_SCOPE = "basic-one";
export const BASIC_SEVERAL_SCOPE = "basic-several";
export const PERSIST_ONE_SCOPE = "persist-one";
export const PERSIST_TWO_SCOPE = "persist-two";
export const PERSIST_VOLUME_SCOPE = "persist-volume";
export const PERSIST_MIDWRITE_SCOPE = "persist-midwrite";
export const EDIT_TITLE_SCOPE = "edit-title";
export const EDIT_ARCHIVE_SCOPE = "edit-archive";
export const OFFLINE_ONLINE_SCOPE = "offline-online";
export const OFFLINE_ONLINE_VOLUME_SCOPE = "offline-online-volume";
export const QUARANTINE_SCOPE = "quarantine";
export const QUARANTINE_RECOVER_SCOPE = "quarantine-recover";
export const REFRESH_QUARANTINE_SCOPE = "refresh-quarantine";
export const MULTI_CLIENT_SCOPE = "multi-client";
export const MULTI_CLIENT_DELETE_SCOPE = "multi-client-delete";
export const MULTI_CLIENT_BURST_SCOPE = "multi-client-burst";
export const MULTI_CLIENT_COLLISION_SCOPE = "multi-client-collision";
export const MULTI_CLIENT_FIELDS_SCOPE = "multi-client-fields";
export const MULTI_CLIENT_CONFLICT_SCOPE = "multi-client-conflict";
export const SHARED_WORKER_SOLO_SCOPE = "sw-solo";
export const SHARED_WORKER_TWO_TABS_SCOPE = "sw-two-tabs";
export const SHARED_WORKER_CLOSE_SCOPE = "sw-close-tab";
export const SHARED_WORKER_CHURN_SCOPE = "sw-churn";

const ALL_SCOPES = [
  BASIC_ONE_SCOPE,
  BASIC_SEVERAL_SCOPE,
  PERSIST_ONE_SCOPE,
  PERSIST_TWO_SCOPE,
  PERSIST_VOLUME_SCOPE,
  PERSIST_MIDWRITE_SCOPE,
  EDIT_TITLE_SCOPE,
  EDIT_ARCHIVE_SCOPE,
  OFFLINE_ONLINE_SCOPE,
  OFFLINE_ONLINE_VOLUME_SCOPE,
  QUARANTINE_SCOPE,
  QUARANTINE_RECOVER_SCOPE,
  REFRESH_QUARANTINE_SCOPE,
  MULTI_CLIENT_SCOPE,
  MULTI_CLIENT_DELETE_SCOPE,
  MULTI_CLIENT_BURST_SCOPE,
  MULTI_CLIENT_COLLISION_SCOPE,
  MULTI_CLIENT_FIELDS_SCOPE,
  MULTI_CLIENT_CONFLICT_SCOPE,
  SHARED_WORKER_SOLO_SCOPE,
  SHARED_WORKER_TWO_TABS_SCOPE,
  SHARED_WORKER_CLOSE_SCOPE,
  SHARED_WORKER_CHURN_SCOPE,
];

/**
 * Storage arrangement, required at `page.goto` (`fixture/config.ts` refuses
 * to default).
 *
 * - `"shared-worker"`: one runtime per origin; the worker owns the transport.
 * - `"page"`: `browserSqlite` in the page, so the page owns the WebSocket.
 *   `page.routeWebSocket` cannot intercept a SharedWorker's socket, so every
 *   spec that severs, holds, or forges relay traffic must use this.
 *   Applications use `"shared-worker"`.
 */
export type Arrangement = "page" | "shared-worker";

export interface FixtureUrlOptions {
  readonly scope: string;
  readonly storage: Arrangement;
  /** §3.20's durable client retry budget. Omit to keep codegen's default (5). */
  readonly retryLimit?: number;
}

/** Fixture URL; specs must not hand-concatenate the query string. */
export function fixtureUrl(options: FixtureUrlOptions): string {
  const params = new URLSearchParams({ scope: options.scope, storage: options.storage });
  if (options.retryLimit !== undefined) params.set("retryLimit", String(options.retryLimit));
  return `/?${params.toString()}`;
}

/** Match the relay socket for specs that intercept transport. */
export const relayWsPattern = new RegExp(`^ws://127\\.0\\.0\\.1:${String(RELAY_PORT)}`);

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts/,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: false, // one relay/dev-server pair, shared across this file's tests
  workers: 1, // WebSocket route interception is simplest at one worker
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "npx tsx packages/weftdb/src/relay/main.ts",
      cwd: repoRoot,
      env: {
        WEFT_PORT: String(RELAY_PORT),
        // `token:subject:scope1|scope2|...` (`relay/http/serve.ts`).
        WEFT_TOKENS: `${TOKEN}:${SUBJECT}:${ALL_SCOPES.join("|")}`,
      },
      port: RELAY_PORT,
      reuseExistingServer: false,
      timeout: 20_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      // `--host 127.0.0.1`: Vite's default binds whatever `localhost`
      // resolves first (IPv6 `::1` here), which `http://127.0.0.1:<port>`
      // cannot reach. Without this, every `page.goto` is
      // `ERR_CONNECTION_REFUSED` even though the port shows ready.
      command:
        `npx tsx tests/e2e/playwright/fixture/generate.ts && ` +
        `npx vite --config tests/e2e/playwright/fixture/vite.config.ts --host 127.0.0.1 --port ${String(VITE_PORT)} --strictPort`,
      cwd: repoRoot,
      env: { VITE_RELAY_URL: RELAY_URL },
      port: VITE_PORT,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
    },
  ],
});
