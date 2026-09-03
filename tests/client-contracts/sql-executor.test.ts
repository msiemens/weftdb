/**
 * Runs the shared `AsyncSqlExecutor` conformance suite against both backends
 * the client ships: `node:sqlite` and wa-sqlite.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { beforeAll } from "vitest";
import factory from "wa-sqlite/dist/wa-sqlite.mjs";
import { Factory } from "wa-sqlite";

import { asyncSqlExecutor } from "../../packages/weftdb/src/shared/sql/executor.ts";
import { openSqliteExecutor } from "../../packages/weftdb/src/relay/storage/node-sqlite.ts";
import {
  adoptWaSqlite,
  waSqliteExecutor,
  type WaSqliteApi,
} from "../../packages/weftdb/src/client/storage/wasm-sqlite.ts";
import { runSqlExecutorContract } from "./sql-executor.ts";

runSqlExecutorContract("node:sqlite", {
  open: async () => {
    const database = openSqliteExecutor(":memory:");
    return { executor: asyncSqlExecutor(database), close: () => Promise.resolve(database.close()) };
  },
});

const resolver = createRequire(import.meta.url);
let sqlite3: WaSqliteApi;

beforeAll(async () => {
  const binary = readFileSync(resolver.resolve("wa-sqlite/dist/wa-sqlite.wasm"));
  sqlite3 = adoptWaSqlite(Factory(await factory({ wasmBinary: binary })));
});

runSqlExecutorContract("wa-sqlite", {
  open: async () => {
    const handle = await sqlite3.open_v2(":memory:");
    const executor = waSqliteExecutor(sqlite3, handle);
    return {
      executor,
      close: async () => {
        await executor.release();
        await sqlite3.close(handle);
      },
    };
  },
});
