import { defineConfig } from "vitest/config";

/**
 * One run covers every suite. `weftdb`'s exports map points at `.ts`, so all of
 * them run against source with no build step. `pnpm test:e2e` and
 * `pnpm test:e2e:browser` keep `tests/e2e/` separate.
 *
 * A test lives with what it tests: beside its module for a unit test, in its
 * package for a package test, and in `tests/` when it drives the library across
 * modules. `tests/world/` and `tests/quint/` hold harnesses.
 *
 * `pool: "forks"` is for the four files that spawn a child process. SQLite
 * bindings run under threads elsewhere in this config, so they are not a
 * reason to fork.
 */
const SPAWNS_A_PROCESS = [
  "tests/relay-serve.test.ts",
  "tests/relay-store-agreement.test.ts",
  "tests/quint/quint-replay.test.ts",
  "packages/weftdb-cli/*.test.ts",
];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "integration",
          root: ".",
          include: [
            "tests/*.test.ts",
            "tests/world/*.test.ts",
            "tests/quint/*.test.ts",
            "tests/client-contracts/*.test.ts",
          ],
          exclude: ["**/node_modules/**", ...SPAWNS_A_PROCESS],
          // The world model walks a state space and the crash properties
          // generate a history per case.
          testTimeout: 300_000,
          hookTimeout: 300_000,
        },
      },
      {
        test: {
          name: "isolated",
          root: ".",
          include: SPAWNS_A_PROCESS,
          exclude: ["**/node_modules/**"],
          pool: "forks",
          testTimeout: 300_000,
          hookTimeout: 300_000,
        },
      },
      {
        test: {
          name: "demos",
          root: ".",
          include: ["demos/*/*.test.ts"],
          exclude: ["**/node_modules/**"],
          testTimeout: 300_000,
          hookTimeout: 300_000,
        },
      },
      {
        test: {
          name: "packages",
          root: ".",
          include: ["packages/weftdb-react/*.test.ts"],
          exclude: ["**/node_modules/**"],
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
