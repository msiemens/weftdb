/**
 * Fixture dev server. Playwright starts it with explicit
 * `--host`/`--port`/`--strictPort`, so no `server` block here.
 */
import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  optimizeDeps: {
    // wa-sqlite's Emscripten build cannot be walked by Vite's dep scanner.
    exclude: ["wa-sqlite"],
  },
  worker: { format: "es" },
  build: { target: "es2022" },
});
