import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

const here = import.meta.dirname;

/**
 * Every workspace package's subpath exports, pointed at the source files beside *this config*.
 *
 * A mutation run copies the project into a sandbox and mutates the copy. The tests import
 * `weftdb/client`, which pnpm links by absolute path back into the real checkout, so without this
 * the sandbox's mutated source is never the source that loads, every mutant survives, and the run
 * reports a confident 0%. Aliasing by the package's own `exports` map means the list cannot drift
 * from the package: it is read from the same file the resolver would have read.
 *
 * `import.meta.dirname` is what makes it work. This config is copied into the sandbox and run from
 * there, so in a sandbox the aliases point at the sandbox, and at the real tree otherwise.
 */
function workspaceAliases(): Array<{ find: RegExp; replacement: string }> {
  const roots = ["packages", "demos"].flatMap((group) =>
    readdirSync(path.join(here, group), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(group, entry.name)),
  );

  return roots.flatMap((root) => {
    const manifest = path.join(here, root, "package.json");
    let parsed: { name?: string; exports?: Record<string, string> };
    try {
      parsed = JSON.parse(readFileSync(manifest, "utf8")) as typeof parsed;
    } catch {
      return [];
    }
    const { name, exports } = parsed;
    if (name === undefined || exports === undefined) return [];
    return Object.entries(exports)
      .filter(([, target]) => typeof target === "string")
      .map(([subpath, target]) => ({
        find: subpath === "." ? new RegExp(`^${name}$`, "u") : new RegExp(`^${name}/${subpath.slice(2)}$`, "u"),
        replacement: path.join(here, root, target),
      }));
  });
}

/**
 * Every test that constrains `core/**`: the world model, and the drivers that reach the protocol
 * through a real runtime. A survivor here is a change no protocol test detects.
 *
 * SQLite, codegen, CLI, React, demo and store-differential suites are left out. They exercise
 * layers outside `core/**` and their cost is paid once per mutant.
 *
 * This does not extend `vitest.config.ts`. That one composes projects, and a merge would append to
 * them where this needs to replace them.
 */
export default defineConfig({
  resolve: { alias: workspaceAliases() },
  test: {
    root: ".",
    include: [
      "tests/*.test.ts",
      "tests/world/world.test.ts",
      "tests/quint/quint-replay.test.ts",
      "packages/weftdb/src/relay/http/handler.test.ts",
      "packages/weftdb/src/relay/socket/hub.test.ts",
    ],
    exclude: [
      "**/node_modules/**",
      "tests/client-runtime.test.ts",
      "tests/client-store-agreement.test.ts",
      "tests/codegen.test.ts",
      "tests/relay-serve.test.ts",
      "tests/relay-store-agreement.test.ts",
    ],
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
