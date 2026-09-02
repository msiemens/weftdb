/**
 * Node SQLite connector. Separate from `./sqlite` so `node:sqlite` is not
 * imported into a browser bundle. `sqlite()` remains for callers that
 * already hold an executor.
 */

import { openSqliteExecutor } from "../../relay/storage/node-sqlite.ts";
import { asyncSqlExecutor } from "../../shared/sql/executor.ts";
import type { Connector } from "../database.ts";
import { sqlite, type SqliteConnectorOptions } from "../connectors/sqlite.ts";
import type { SchemaDefinition } from "../../codegen/dsl.ts";
import type { RelayTransport } from "../transport/relay.ts";
import type { TimerScheduler } from "../runtime.ts";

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
 */
export function nodeSqlite(options: NodeSqliteOptions): Connector {
  const database = openSqliteExecutor(options.file);
  // Synchronous underneath; the async port queues so transactions cannot interleave.
  const executor = asyncSqlExecutor(database);
  const connect = sqlite({
    executor,
    definition: options.definition,
    relay: options.relay,
    ...(options.sync === undefined ? {} : { sync: options.sync }),
    ...(options.timers === undefined ? {} : { timers: options.timers }),
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
  });

  let open = 0;
  return async (identity, schema, openOptions) => {
    const connection = await connect(identity, schema, openOptions);
    open += 1;
    return {
      ...connection,
      dispose: async () => {
        await connection.dispose();
        open -= 1;
        if (open === 0) database.close();
      },
    };
  };
}
