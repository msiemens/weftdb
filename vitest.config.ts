import { defineConfig } from "vitest/config";

/**
 * One run covers both suites, the integration tests here and the library's own.
 *
 * `weftdb`'s exports map points at `.ts`, so both run against source with no
 * build step. `pnpm test:e2e` keeps `e2e/` separate, because it opens SQLite
 * files and drives a relay.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "integration",
          root: ".",
          include: ["tests/*.test.ts"],
          exclude: ["**/node_modules/**"],
          // A process per file. Several spawn children, open SQLite bindings,
          // or lean on `BroadcastChannel` and Web Locks, which do not all
          // behave like themselves in a thread.
          pool: "forks",
          // Some files run for tens of seconds. The crash properties spawn a
          // process per generated history, and the model checkers walk a
          // state space.
          testTimeout: 300_000,
          hookTimeout: 300_000,
        },
      },
      {
        test: {
          name: "scripts",
          root: ".",
          include: ["scripts/*.test.mjs"],
          exclude: ["**/node_modules/**"],
        },
      },
      "./packages/weftdb/src/vitest.config.ts",
    ],
  },
});
