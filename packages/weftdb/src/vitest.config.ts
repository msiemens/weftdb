import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Directory globs, because a filename glob stops matching when the file it
    // names moves and the suite stays green.
    include: [
      "tests/**/*.test.ts",
      "core/**/*.test.ts",
      "client/**/*.test.ts",
      "relay/**/*.test.ts",
      "codegen/**/*.test.ts",
      "shared/**/*.test.ts",
    ],
    // `e2e/` has its own config. Those tests open SQLite files and drive a
    // relay, and `pnpm test:e2e` runs them.
    exclude: ["**/node_modules/**", "e2e/**"],
    // Property traces evaluate every invariant after every step and exceed
    // the 5s default; keep the timeout high so shrinking still finds a
    // minimal counterexample.
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
