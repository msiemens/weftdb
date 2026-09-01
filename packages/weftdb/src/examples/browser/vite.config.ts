import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  server: { port: 5173 },
  optimizeDeps: {
    // wa-sqlite's Emscripten build cannot be walked by Vite's dep scanner.
    exclude: ["wa-sqlite"],
  },
  worker: { format: "es" },
  build: { target: "es2022" },
});
