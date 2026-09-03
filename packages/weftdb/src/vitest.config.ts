import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Unit tests, each beside the module it covers. Anything spanning modules
    // lives in `tests/protocol/`, and the world harness in `tests/world/`.
    include: [
      "core/**/*.test.ts",
      "client/**/*.test.ts",
      "relay/**/*.test.ts",
      "codegen/**/*.test.ts",
      "shared/**/*.test.ts",
    ],
    exclude: ["**/node_modules/**"],
  },
});
