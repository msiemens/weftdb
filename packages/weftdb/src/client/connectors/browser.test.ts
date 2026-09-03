/**
 * `browserSqlite`'s module-load memoization. The real wa-sqlite modules are
 * mocked out; only the retry-after-rejection behaviour of `building` is
 * under test.
 */
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ factoryCalls: 0, failNextCall: true }));

vi.mock("wa-sqlite/dist/wa-sqlite-async.mjs", () => ({
  default: async () => {
    state.factoryCalls += 1;
    if (state.failNextCall) {
      state.failNextCall = false;
      throw new Error("wasm instantiation failed");
    }
    return {};
  },
}));
vi.mock("wa-sqlite", () => ({ Factory: () => ({}) }));
vi.mock("wa-sqlite/src/examples/IDBBatchAtomicVFS.js", () => ({
  IDBBatchAtomicVFS: { create: async () => ({}) },
}));
vi.mock("../storage/wasm-sqlite.ts", () => ({
  adoptWaSqlite: (value: unknown) => value,
  openWebSqliteExecutor: async () => ({ close: async () => undefined }),
}));
vi.mock("./sqlite.ts", () => ({
  sqlite: () => async () => ({ host: {}, query: {}, dispose: async () => undefined }),
}));

const { browserSqlite } = await import("./browser.ts");

describe("browserSqlite", () => {
  it("retries the module load after one rejection instead of failing forever", async () => {
    const connect = browserSqlite({
      definition: {} as never,
      relay: {} as never,
      name: "test-db",
    });

    await expect(connect({} as never, {} as never, {})).rejects.toThrow("wasm instantiation failed");

    const connection = await connect({} as never, {} as never, {});
    expect(connection).toBeDefined();
    expect(state.factoryCalls).toBe(2);
  });
});
