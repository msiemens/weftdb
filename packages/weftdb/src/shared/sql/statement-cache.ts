/**
 * Bounded least-recently-used map from SQL text to whatever a driver compiled
 * from it. The map never touches a compiled statement; it reports the entry it
 * displaced so the driver can dispose of that entry itself.
 *
 * The statement set is not closed. `IN (?, ?)` lists, multi-row `VALUES`
 * tuples and `UPDATE ... SET` column subsets are all built per call, so an
 * unbounded map would grow with the workload.
 */

export interface StatementCache<Compiled> {
  /** Looks up `sql` and marks it most recently used. */
  take(sql: string): Compiled | undefined;
  /** Stores `sql`, returning the entry this displaced. */
  put(sql: string, compiled: Compiled): Compiled | undefined;
  drop(sql: string): Compiled | undefined;
  /** Empties the map and hands back everything it held. */
  clear(): readonly Compiled[];
  readonly size: number;
}

/** Statements one connection keeps compiled. Above this the oldest is displaced. */
export const PREPARED_STATEMENT_LIMIT = 128;

export function statementCache<Compiled>(limit: number = PREPARED_STATEMENT_LIMIT): StatementCache<Compiled> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("a statement cache holds a whole number of statements, at least one");
  }
  const entries = new Map<string, Compiled>();
  return {
    get size(): number {
      return entries.size;
    },
    take(sql: string): Compiled | undefined {
      const compiled = entries.get(sql);
      if (compiled === undefined) return undefined;
      entries.delete(sql);
      entries.set(sql, compiled);
      return compiled;
    },
    put(sql: string, compiled: Compiled): Compiled | undefined {
      entries.delete(sql);
      entries.set(sql, compiled);
      if (entries.size <= limit) return undefined;
      const oldest = entries.keys().next();
      if (oldest.done === true) return undefined;
      const evicted = entries.get(oldest.value);
      entries.delete(oldest.value);
      return evicted;
    },
    drop(sql: string): Compiled | undefined {
      const compiled = entries.get(sql);
      entries.delete(sql);
      return compiled;
    },
    clear(): readonly Compiled[] {
      const held = [...entries.values()];
      entries.clear();
      return held;
    },
  };
}
