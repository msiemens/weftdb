/**
 * SQL execution used under `AtomicStore` (client) and `LinearizableStore`
 * (relay). Those contracts do not mention SQL.
 *
 * `SqlExecutor` (`node:sqlite`) and `AsyncSqlExecutor` (wa-sqlite) share one
 * statement shape so both stores write against the same vocabulary.
 */

export type SqlValue = string | number | bigint | Uint8Array<ArrayBuffer> | null;
export type SqlParameters = readonly SqlValue[];
export type SqlRow = Readonly<Record<string, SqlValue>>;

export interface SqlStatement<Decoded> {
  readonly sql: string;
  readonly parameters: SqlParameters;
  readonly decode: (row: SqlRow) => Decoded;
}

export interface SqlExecutor {
  all<Decoded>(statement: SqlStatement<Decoded>): readonly Decoded[];
  get<Decoded>(statement: SqlStatement<Decoded>): Decoded | undefined;
  run(statement: { readonly sql: string; readonly parameters: SqlParameters }): void;
  transaction<Result>(body: () => Result): Result;
}

/** Shared async statement methods for connections and transactions. */
export interface AsyncSqlStatements {
  all<Decoded>(statement: SqlStatement<Decoded>): Promise<readonly Decoded[]>;
  get<Decoded>(statement: SqlStatement<Decoded>): Promise<Decoded | undefined>;
  run(statement: { readonly sql: string; readonly parameters: SqlParameters }): Promise<void>;
}

/** Open async transaction. Nested `transaction` calls reuse this scope. */
export interface AsyncSqlTransaction extends AsyncSqlStatements {
  transaction<Result>(body: (tx: AsyncSqlTransaction) => Result | PromiseLike<Result>): Promise<Result>;
}

/** Async SQL port used by the client and worker. */
export interface AsyncSqlExecutor extends AsyncSqlStatements {
  transaction<Result>(body: (tx: AsyncSqlTransaction) => Result | PromiseLike<Result>): Promise<Result>;
}

export function asyncSqlExecutor(executor: SqlExecutor): AsyncSqlExecutor {
  const statements: AsyncSqlStatements = {
    all: async (statement) => executor.all(statement),
    get: async (statement) => executor.get(statement),
    run: async (statement) => {
      executor.run(statement);
    },
  };
  // Issue BEGIN/COMMIT as ordinary statements: an async body can return
  // before its statements run, so a sync `transaction` would commit first.
  return serializeAsyncSql(statements, (sql) => {
    executor.run({ sql, parameters: [] });
  });
}

/**
 * Serializes async SQL: statements outside a transaction wait on the
 * connection; statements inside one run immediately.
 *
 * `boundary` issues `BEGIN`/`COMMIT`/`ROLLBACK` on that same connection.
 */
export function serializeAsyncSql(
  statements: AsyncSqlStatements,
  boundary: (sql: string) => void | Promise<void>,
): AsyncSqlExecutor {
  let chain: Promise<unknown> = Promise.resolve();

  const open: AsyncSqlTransaction = {
    ...statements,
    transaction: async (body) => body(open),
  };

  const queue = <Result>(work: () => Promise<Result>): Promise<Result> => {
    const result = chain.then(work, work);
    chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  return {
    all: async (statement) => queue(async () => statements.all(statement)),
    get: async (statement) => queue(async () => statements.get(statement)),
    run: async (statement) => queue(async () => statements.run(statement)),
    transaction: async <Result>(body: (tx: AsyncSqlTransaction) => Result | PromiseLike<Result>): Promise<Result> =>
      queue(async () => {
        await boundary("BEGIN");
        try {
          const result = await body(open);
          await boundary("COMMIT");
          return result;
        } catch (error) {
          await boundary("ROLLBACK");
          throw error;
        }
      }),
  };
}
