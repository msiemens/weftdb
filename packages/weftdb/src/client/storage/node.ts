/**
 * Node SQLite connector. Separate from `./sqlite` so `node:sqlite` is not
 * imported into a browser bundle. `sqlite()` remains for callers that
 * already hold an executor.
 */

import { createHash } from "node:crypto";
import { basename, dirname, extname, join } from "node:path";

import { openSqliteExecutor, type SqliteExecutor } from "../../relay/storage/node-sqlite.ts";
import { asyncSqlExecutor } from "../../shared/sql/executor.ts";
import type { Connector } from "../database.ts";
import { sqlite, type SqliteConnectorOptions } from "../connectors/sqlite.ts";
import type { SchemaDefinition } from "../../codegen/dsl.ts";
import type { RelayTransport } from "../transport/relay.ts";
import type { TimerScheduler } from "../runtime.ts";
import { weftDatabaseKey } from "./database-key.ts";
import { KeyedPool } from "../shared/keyed-pool.ts";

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

interface Opened {
  readonly database: SqliteExecutor;
  readonly connect: Connector;
}

/**
 * ```ts
 * export const client = configureClient({
 *   schema,
 *   storage: nodeSqlite({ file: "./app.db", relay: websocket({ url: "wss://…" }) }),
 * });
 * ```
 *
 * `_weft_client_doc` is a singleton row, so two scopes opened through one
 * `nodeSqlite()` call cannot share a physical file. `file` names the family and
 * `nodeSqliteFile` says where each scope lands, whatever order they open in.
 */
export function nodeSqlite(options: NodeSqliteOptions): Connector {
  const pool = new KeyedPool<Opened>();

  return async (identity, schema, openOptions) => {
    const path = nodeSqliteFile(options.file, identity.scopeId);
    const key = weftDatabaseKey(identity.scopeId, identity.namespace);

    const handle = await pool.acquire(
      key,
      async () => {
        const database = openSqliteExecutor(path);
        const connect = sqlite({
          executor: asyncSqlExecutor(database),
          definition: options.definition,
          relay: options.relay,
          ...(options.sync === undefined ? {} : { sync: options.sync }),
          ...(options.timers === undefined ? {} : { timers: options.timers }),
          ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
        });
        return { database, connect };
      },
      (opened) => {
        opened.database.close();
        return Promise.resolve();
      },
    );

    let connection: Awaited<ReturnType<Connector>>;
    try {
      connection = await handle.value.connect(identity, schema, openOptions);
    } catch (error) {
      // A refused runtime (or any other open failure) must not strand the
      // file handle when no other caller holds it.
      await handle.release();
      throw error;
    }

    return {
      ...connection,
      dispose: async () => {
        await connection.dispose();
        await handle.release();
      },
    };
  };
}

/**
 * Where `nodeSqlite({ file })` keeps one scope's database. `:memory:` is
 * itself; anything else names a family, and each scope gets a sibling of it.
 * Keyed on the scope alone: two namespaces are two connections to one
 * database, which is what `_weft_client_doc`'s single row describes.
 */
export function nodeSqliteFile(file: string, scopeId: string): string {
  if (file === ":memory:") return file;
  const hash = createHash("sha256").update(scopeId).digest("hex").slice(0, 16);
  const ext = extname(file);
  const stem = basename(file, ext);
  return join(dirname(file), `${stem}.${hash}${ext}`);
}
