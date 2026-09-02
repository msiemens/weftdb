import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * Independent of the root Vitest config: `pnpm test:e2e`.
 * `root` is this directory. `--config e2e/vitest.config.ts` from the repo
 * root would otherwise resolve against the CLI cwd.
 */
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    include: ["node/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
