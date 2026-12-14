/**
 * Node SQLite connector. Separate from `./sqlite` so `node:sqlite` is not
 * imported into a browser bundle. `sqlite()` remains for callers that
 * already hold an executor.
 */

import { createHash } from "node:crypto";
import { basename, dirname, extname, join } from "node:path";

import { openSqliteExecutor, type SqliteExecutor } from "../../relay/storage/node-sqlite.ts";
import { asyncSqlExecutor } from "../../shared/sql/executor.ts";
import type { Connector } from "../host.ts";
import { sqlite, type SqliteConnectorOptions } from "../connectors/sqlite.ts";
import type { SchemaDefinition } from "../../codegen/dsl.ts";
import type { RelayTransport } from "../transport/relay.ts";
import type { TimerScheduler } from "../runtime.ts";
import { DEFAULT_NAMESPACE, weftDatabaseKey } from "./database-key.ts";
import { KeyedPool } from "../shared/keyed-pool.ts";
import { pooledConnector } from "../shared/pooled-connector.ts";

export interface NodeSqliteOptions {
  /** Database file. `:memory:` for a throwaway. */
  readonly file: string;
  /** Schema definition; DDL is installed before first use. */
  readonly definition: SchemaDefinition;
  /** `websocket({ url })` or any `RelayTransport`. */
  readonly relay: RelayTransport;
  readonly sync?: SqliteConnectorOptions["sync"];
  readonly timers?: TimerScheduler;
  readonly nowMs?: () => number;
}

/**
 * ```ts
 * export const client = configureClient({
 *   schema,
 *   storage: nodeSqlite({ file: "./app.db", relay: websocket({ url: "wss://…" }) }),
 * });
 * ```
 *
 * `_weft_client_doc` is a singleton row, so each `(namespace, scopeId)` opened
 * through one `nodeSqlite()` call has a physical file of its own. `file` names
 * the family and `nodeSqliteFile` says where each one lands.
 */
export function nodeSqlite(options: NodeSqliteOptions): Connector {
  const pool = new KeyedPool<SqliteExecutor>();

  return async (identity, schema, openOptions) => {
    const path = nodeSqliteFile(options.file, identity.scopeId, identity.namespace);
    const key = weftDatabaseKey(identity.scopeId, identity.namespace);

    return pooledConnector(
      pool,
      key,
      async () => openSqliteExecutor(path),
      (database) => {
        database.close();
        return Promise.resolve();
      },
      (database) =>
        sqlite({
          executor: asyncSqlExecutor(database),
          definition: options.definition,
          relay: options.relay,
          ...(options.sync === undefined ? {} : { sync: options.sync }),
          ...(options.timers === undefined ? {} : { timers: options.timers }),
          ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
        }),
    )(identity, schema, openOptions);
  };
}

/**
 * Where `nodeSqlite({ file })` keeps one `(namespace, scopeId)` database.
 * `:memory:` is itself; anything else names a family, and each database gets
 * a sibling of it, keyed like the runtime lock.
 */
export function nodeSqliteFile(file: string, scopeId: string, namespace: string = DEFAULT_NAMESPACE): string {
  if (file === ":memory:") return file;
  const hash = createHash("sha256").update(weftDatabaseKey(scopeId, namespace)).digest("hex").slice(0, 16);
  const ext = extname(file);
  const stem = basename(file, ext);
  return join(dirname(file), `${stem}.${hash}${ext}`);
}
