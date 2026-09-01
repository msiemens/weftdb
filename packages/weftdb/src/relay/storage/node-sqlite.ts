import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { SqlExecutor, SqlParameters, SqlRow, SqlStatement } from "../../shared/sql/executor.ts";
import { statementCache } from "../../shared/sql/statement-cache.ts";

export interface SqliteExecutor extends SqlExecutor, Disposable {
  readonly path: string;
  close(): void;
}

/**
 * Opens a synchronous `node:sqlite` executor.
 * Nested `transaction` calls share one root transaction via a depth counter.
 *
 * Compiled statements are held in a bounded cache keyed on the SQL text. A
 * `StatementSync` belongs to the handle it was compiled against, so `close`
 * empties the cache first and a later call prepares against the closed handle
 * and fails as it always did.
 */
export function openSqliteExecutor(path: string): SqliteExecutor {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode = WAL");
  // FULL: durable commits if the host crashes.
  database.exec("PRAGMA synchronous = FULL");
  database.exec("PRAGMA foreign_keys = ON");
  let depth = 0;

  // `prepare_v2` recompiles a cached statement when DDL changes the schema
  // under it, so an additive column reaches a statement compiled before it.
  const cache = statementCache<StatementSync>();
  const prepared = (sql: string): StatementSync => {
    const hit = cache.take(sql);
    if (hit !== undefined) return hit;
    const statement = database.prepare(sql);
    cache.put(sql, statement);
    return statement;
  };

  const release = (): void => {
    cache.clear();
  };

  return {
    path,
    all<Decoded>(statement: SqlStatement<Decoded>): readonly Decoded[] {
      return prepared(statement.sql)
        .all(...bind(statement.parameters))
        .map((row) => statement.decode(row as SqlRow));
    },
    get<Decoded>(statement: SqlStatement<Decoded>): Decoded | undefined {
      const row = prepared(statement.sql).get(...bind(statement.parameters));
      return row === undefined ? undefined : statement.decode(row);
    },
    run(statement: { readonly sql: string; readonly parameters: SqlParameters }): void {
      prepared(statement.sql).run(...bind(statement.parameters));
    },
    transaction<Result>(body: () => Result): Result {
      if (depth > 0) {
        depth += 1;
        try {
          return body();
        } finally {
          depth -= 1;
        }
      }
      database.exec("BEGIN");
      depth = 1;
      try {
        const result = body();
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      } finally {
        depth = 0;
      }
    },
    close(): void {
      release();
      database.close();
    },
    [Symbol.dispose](): void {
      release();
      database.close();
    },
  };
}

/** SQLite bindings reject `undefined`; map it to `null`. */
function bind(parameters: SqlParameters): readonly (string | number | bigint | Uint8Array | null)[] {
  return parameters.map((value) => (value === undefined ? null : value));
}
