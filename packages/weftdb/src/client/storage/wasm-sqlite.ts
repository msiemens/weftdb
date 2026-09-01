/**
 * Browser `AsyncSqlExecutor` over wa-sqlite. Interfaces are restated
 * structurally so this module has no wa-sqlite package dependency and stays
 * importable on a server that never loads WASM.
 */
import {
  serializeAsyncSql,
  type AsyncSqlExecutor,
  type SqlParameters,
  type SqlRow,
  type SqlStatement,
  type SqlValue,
} from "../../shared/sql/executor.ts";
import { statementCache } from "../../shared/sql/statement-cache.ts";

/** SQLite `SQLITE_ROW`: a statement step produced a row. */
const SQLITE_ROW = 100;

/** NUL terminator; wa-sqlite would silently truncate at it. */
const NUL = String.fromCodePoint(0);

/**
 * Rejects string parameters that contain NUL. `bind_collection` skips an
 * `undefined`, which on a reused statement would leave the previous call's
 * value bound, so absence becomes an explicit NULL here.
 */
function checked(parameters: SqlParameters): SqlValue[] {
  const bound: SqlValue[] = [];
  for (const value of parameters) {
    if (typeof value === "string" && value.includes(NUL)) {
      throw new Error(
        "a text value that contains a NUL cannot be stored: SQLite would read it up to the NUL and no further",
      );
    }
    bound.push(value ?? null);
  }
  return bound;
}

/** Compiled Emscripten module for wa-sqlite. */
type WaSqliteModule = object;

/** Registered VFS. */
interface WaSqliteVfs {
  close(): unknown;
}

/** Subset of the wa-sqlite API this executor uses. */
export interface WaSqliteApi {
  vfs_register(vfs: WaSqliteVfs, makeDefault?: boolean): number;
  open_v2(filename: string, flags?: number, zVfs?: string): Promise<number>;
  close(db: number): Promise<number>;
  /** `unscoped` leaves the compiled statements to the caller to finalize. */
  statements(db: number, sql: string, options?: { readonly unscoped?: boolean }): AsyncIterable<number>;
  bind_collection(statement: number, bindings: SqlValue[]): number;
  step(statement: number): Promise<number>;
  reset(statement: number): Promise<number>;
  finalize(statement: number): Promise<number>;
  row(statement: number): readonly SqlValue[];
  column_names(statement: number): readonly string[];
}

/**
 * Narrows a wa-sqlite API to `WaSqliteApi`. Upstream types `row()` as
 * `number[]`; this module only reads text, numbers, or JSON.
 */
export function adoptWaSqlite(api: unknown): WaSqliteApi {
  return api as WaSqliteApi;
}

/**
 * Compiled SQLite module and VFS adapter. An IDB-backed VFS uses `name` as
 * a dedicated IndexedDB database so applications do not collide.
 */
export interface WaSqliteBuild {
  readonly sqlite3: WaSqliteApi;
  readonly module: WaSqliteModule;
  readonly vfs: (module: WaSqliteModule, name: string) => Promise<WaSqliteVfs>;
}

export interface WebSqliteOptions {
  /** Database name within the VFS. */
  readonly path: string;
  /** VFS name this file lives in. */
  readonly name: string;
  /** Cache size in kibibytes. Defaults to 16,384 (16 MiB). */
  readonly cacheSizeKib?: number;
}

const DEFAULT_CACHE_KIB = 16_384;

export interface WebSqliteExecutor extends AsyncSqlExecutor {
  close(): Promise<void>;
}

/** Registers the VFS and opens a SQLite connection. */
export async function openWebSqliteExecutor(
  build: WaSqliteBuild,
  options: WebSqliteOptions,
): Promise<WebSqliteExecutor> {
  const vfs = await build.vfs(build.module, options.name);
  build.sqlite3.vfs_register(vfs, false);
  const database = await build.sqlite3.open_v2(options.path, undefined, options.name);
  const executor = waSqliteExecutor(build.sqlite3, database);
  await executor.run({ sql: "PRAGMA foreign_keys = ON", parameters: [] });
  // Negative PRAGMA cache_size is kibibytes, not pages.
  await executor.run({
    sql: `PRAGMA cache_size = -${String(options.cacheSizeKib ?? DEFAULT_CACHE_KIB)}`,
    parameters: [],
  });
  return {
    ...executor,
    close: async () => {
      // `sqlite3_close` answers SQLITE_BUSY while a compiled statement is alive.
      await executor.release();
      await build.sqlite3.close(database);
      vfs.close();
    },
  };
}

/** One SQL text compiled against the open connection. */
interface CompiledSql {
  readonly handles: readonly number[];
  /** A call is stepping these handles right now. */
  busy: boolean;
  /** The cache still holds this entry, so a returner resets instead of finalizing. */
  cached: boolean;
}

export interface CompilingSqlExecutor extends AsyncSqlExecutor {
  /** Finalizes every compiled statement, which `sqlite3_close` requires. */
  release(): Promise<void>;
}

/**
 * Wraps an open wa-sqlite connection as an `AsyncSqlExecutor`.
 *
 * Compiled statements are held in a bounded cache keyed on the SQL text.
 * `sqlite3_reset` reports the error the previous step raised, so a statement
 * that threw is finalized instead of returned to the cache, and column names
 * are read after the first step because `prepare_v2` recompiles a statement
 * whose schema changed only when that step runs.
 */
export function waSqliteExecutor(sqlite3: WaSqliteApi, database: number): CompilingSqlExecutor {
  const cache = statementCache<CompiledSql>();

  const finalizeAll = async (handles: readonly number[]): Promise<void> => {
    for (const handle of handles) await sqlite3.finalize(handle);
  };

  const borrow = async (sql: string): Promise<CompiledSql> => {
    const hit = cache.take(sql);
    if (hit !== undefined && !hit.busy) {
      hit.busy = true;
      return hit;
    }
    const handles: number[] = [];
    for await (const handle of sqlite3.statements(database, sql, { unscoped: true })) handles.push(handle);
    const entry: CompiledSql = { handles, busy: true, cached: hit === undefined };
    if (hit === undefined) {
      const evicted = cache.put(sql, entry);
      if (evicted !== undefined) {
        evicted.cached = false;
        if (!evicted.busy) await finalizeAll(evicted.handles);
      }
    }
    return entry;
  };

  const giveBack = async (entry: CompiledSql): Promise<void> => {
    entry.busy = false;
    if (!entry.cached) return finalizeAll(entry.handles);
    for (const handle of entry.handles) await sqlite3.reset(handle);
  };

  const discard = async (sql: string, entry: CompiledSql): Promise<void> => {
    entry.busy = false;
    if (entry.cached) cache.drop(sql);
    entry.cached = false;
    await finalizeAll(entry.handles);
  };

  const each = async (
    statement: { readonly sql: string; readonly parameters: SqlParameters },
    visit: (handle: number, columns: readonly string[]) => void,
  ): Promise<void> => {
    const entry = await borrow(statement.sql);
    try {
      for (const handle of entry.handles) {
        // `bind_collection` throws when there are no placeholders.
        if (statement.parameters.length > 0) sqlite3.bind_collection(handle, checked(statement.parameters));
        let columns: readonly string[] | null = null;
        while ((await sqlite3.step(handle)) === SQLITE_ROW) {
          columns ??= sqlite3.column_names(handle);
          visit(handle, columns);
        }
      }
    } catch (error) {
      await discard(statement.sql, entry);
      throw error;
    }
    await giveBack(entry);
  };

  const keyed = (handle: number, columns: readonly string[]): SqlRow => {
    const values = sqlite3.row(handle);
    const row: Record<string, SqlValue> = {};
    for (const [index, name] of columns.entries()) row[name] = values[index] ?? null;
    return row;
  };

  const executor = serializeAsyncSql(
    {
      async all<Decoded>(statement: SqlStatement<Decoded>): Promise<readonly Decoded[]> {
        const rows: Decoded[] = [];
        await each(statement, (handle, columns) => rows.push(statement.decode(keyed(handle, columns))));
        return rows;
      },
      async get<Decoded>(statement: SqlStatement<Decoded>): Promise<Decoded | undefined> {
        let decoded: Decoded | undefined;
        let seen = false;
        await each(statement, (handle, columns) => {
          if (seen) return;
          seen = true;
          decoded = statement.decode(keyed(handle, columns));
        });
        return decoded;
      },
      async run(statement: { readonly sql: string; readonly parameters: SqlParameters }): Promise<void> {
        await each(statement, () => undefined);
      },
    },
    (sql) => each({ sql, parameters: [] }, () => undefined),
  );

  return {
    ...executor,
    release: async () => {
      for (const entry of cache.clear()) {
        entry.cached = false;
        await finalizeAll(entry.handles);
      }
    },
  };
}
