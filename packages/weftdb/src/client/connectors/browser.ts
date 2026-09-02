/// <reference path="../storage/wa-sqlite-modules.d.ts" />

/**
 * Browser SQLite connector: async wa-sqlite over an IndexedDB VFS, loaded
 * dynamically on first open. Separate from `./sqlite` so the binding is chosen
 * by which module is imported.
 *
 * Single-tab only. Multi-tab OPFS usage requires the SharedWorker connector:
 * `sqlite()` throws `SecondRuntimeError` for a second runtime against one
 * `(namespace, scopeId)`.
 */

import type { SchemaDefinition } from "../../codegen/dsl.ts";
import type { Connector } from "../database.ts";
import type { TimerScheduler } from "../runtime.ts";
import { adoptWaSqlite, openWebSqliteExecutor, type WebSqliteExecutor } from "../storage/wasm-sqlite.ts";
import { weftDatabaseKey } from "../storage/database-key.ts";
import { sqlite, type SqliteConnectorOptions } from "./sqlite.ts";
import type { RelayTransport } from "../transport/relay.ts";

type OpenExecutor = (name: string) => Promise<WebSqliteExecutor>;

export interface BrowserSqliteOptions {
  readonly definition: SchemaDefinition;
  readonly relay: RelayTransport;
  /**
   * Pins every identity to one database and VFS name. Use only with a single
   * `(namespace, scopeId)`: `_weft_client_doc` is a singleton row. When
   * omitted, `weftDatabaseKey` isolates each identity.
   */
  readonly name?: string;
  /** Forwarded to `sqlite`; unset leaves `DEFAULT_CLIENT_SYNC_CONFIG`. */
  readonly sync?: SqliteConnectorOptions["sync"];
  readonly timers?: TimerScheduler;
  readonly nowMs?: () => number;
}

export function browserSqlite(options: BrowserSqliteOptions): Connector {
  let building: Promise<OpenExecutor> | null = null;

  /**
   * Shares the compiled WASM module across process-local databases. Each
   * database registers its own VFS instance.
   */
  const build = async (): Promise<OpenExecutor> => {
    const [{ default: factory }, SQLite, { IDBBatchAtomicVFS }] = await Promise.all([
      import("wa-sqlite/dist/wa-sqlite-async.mjs"),
      import("wa-sqlite"),
      import("wa-sqlite/src/examples/IDBBatchAtomicVFS.js"),
    ]);
    const module = await factory();
    const sqlite3 = adoptWaSqlite(SQLite.Factory(module));
    return (name: string) =>
      openWebSqliteExecutor(
        { module, sqlite3, vfs: (mod, vfsName) => IDBBatchAtomicVFS.create(vfsName, mod) },
        { path: name, name },
      );
  };

  /**
   * One refcounted executor per `(namespace, scopeId)`. Distinct identities
   * must not share an executor: `_weft_client_doc` has one row, so a second
   * scope would overwrite the first's protocol state.
   */
  const shared = new Map<string, { readonly executor: Promise<WebSqliteExecutor>; count: number }>();

  return async (identity, schema, openOptions) => {
    building ??= build();
    const openExecutor = await building;
    const key = options.name ?? weftDatabaseKey(identity.scopeId, identity.namespace);

    const freshEntry = !shared.has(key);
    let entry = shared.get(key);
    if (entry === undefined) {
      entry = { executor: openExecutor(key), count: 0 };
      shared.set(key, entry);
    }
    const executor = await entry.executor;
    const connect = sqlite({
      executor,
      definition: options.definition,
      relay: options.relay,
      ...(options.sync === undefined ? {} : { sync: options.sync }),
      ...(options.timers === undefined ? {} : { timers: options.timers }),
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    });
    let connection: Awaited<ReturnType<typeof connect>>;
    try {
      connection = await connect(identity, schema, openOptions);
    } catch (error) {
      // A refused runtime (or any other open failure) must not strand a
      // freshly opened executor nobody else holds.
      if (freshEntry) {
        shared.delete(key);
        await executor.close();
      }
      throw error;
    }
    entry.count += 1;

    // This connector owns the executor; `sqlite` must not close it. Release
    // the handle and VFS on last close so HMR does not leak them.
    const owned = entry;
    return {
      ...connection,
      dispose: async () => {
        await connection.dispose();
        owned.count -= 1;
        if (owned.count === 0) {
          shared.delete(key);
          await executor.close();
        }
      },
    };
  };
}
