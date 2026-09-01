/**
 * Protocol-agnostic compiled SQL. Liveness, `_weft_*` columns, and the
 * schema DSL belong to `kysely.ts` and `subscriptions.ts`.
 */

export interface CompiledQuery {
  readonly sql: string;
  /** Bind parameters; `SqlExecutor` converts them to driver values. */
  readonly parameters: readonly unknown[];
}

export interface QueryBuilderLike {
  compile(): CompiledQuery;
}

/**
 * Cache key for a compiled statement so equivalent callers share one
 * registration and execution.
 */
export function queryCacheKey(query: CompiledQuery): string {
  return JSON.stringify({ sql: query.sql, parameters: query.parameters });
}
