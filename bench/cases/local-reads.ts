import { SubscriptionEngine, executorRowSelect, queryKey } from "../../packages/weftdb/src/client/query/index.ts";
import type { AsyncSqlExecutor } from "../../packages/weftdb/src/shared/sql/executor.ts";
import { TODOS, offlineDevice, schema, seedRows, todosQuery, type BenchDatabase } from "../fixtures.ts";
import {
  consume,
  duration,
  repeat,
  repeatAsync,
  type BenchConfig,
  type BenchGroup,
  type CaseResult,
} from "../harness.ts";

const GROUP = "Local reads";

type ListKey = Parameters<SubscriptionEngine["getSnapshot"]>[0];

export const localReads: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => {
    const results: CaseResult[] = [];
    for (const rows of config.readSizes) {
      const key = queryKey(schema, "todos", { orderBy: "rank" });
      await using client = await offlineDevice(`local-reads-${rows}`);
      await seedRows(client.db, rows);
      results.push(
        warmQuery(config, rows, key, client.db),
        coldQuery(config, rows, key, client.db),
        await queryAfterEdit(config, rows, key, client.db),
        await sqlSelect(config, rows, client.executor),
      );
    }
    return results;
  },
};

function warmQuery(config: BenchConfig, rows: number, key: ListKey, db: BenchDatabase): CaseResult {
  const engine = new SubscriptionEngine();
  const samples = repeat(() => {
    const start = performance.now();
    const snapshot = engine.getSnapshot(key, db.query.rows.values());
    const elapsed = performance.now() - start;
    consume(snapshot.rows.length);
    return elapsed;
  }, config.budget);
  return duration(
    {
      id: `read.query.warm.${rows}`,
      group: GROUP,
      label: `Query ${rows.toLocaleString("en-US")} rows, unchanged (cached result)`,
      note: "the subscription engine still filters and sorts every cached row before it can tell the result is unchanged",
    },
    samples,
  );
}

function coldQuery(config: BenchConfig, rows: number, key: ListKey, db: BenchDatabase): CaseResult {
  const samples = repeat(() => {
    const engine = new SubscriptionEngine();
    const start = performance.now();
    const snapshot = engine.getSnapshot(key, db.query.rows.values());
    const elapsed = performance.now() - start;
    consume(snapshot.rows.length);
    return elapsed;
  }, config.budget);
  return duration(
    {
      id: `read.query.cold.${rows}`,
      group: GROUP,
      label: `Query ${rows.toLocaleString("en-US")} rows, cold engine`,
      note: "a fresh subscription engine per sample, so every row is filtered, sorted and materialized",
    },
    samples,
  );
}

async function queryAfterEdit(config: BenchConfig, rows: number, key: ListKey, db: BenchDatabase): Promise<CaseResult> {
  const engine = new SubscriptionEngine();
  const first = [...db.query.rows.values()].find((row) => String(row.tableName) === TODOS);
  if (first === undefined) throw new Error("the read dataset holds no todo row");
  let counter = 0;
  consume(engine.getSnapshot(key, db.query.rows.values()).rows.length);
  const samples = await repeatAsync(async () => {
    counter += 1;
    await db.update(TODOS, first.rowUid, { title: `title ${counter}` });
    const start = performance.now();
    const snapshot = engine.getSnapshot(key, db.query.rows.values());
    const elapsed = performance.now() - start;
    consume(snapshot.delta.changed.length);
    return elapsed;
  }, config.budget);
  return duration(
    {
      id: `read.query.afterEdit.${rows}`,
      group: GROUP,
      label: `Re-query ${rows.toLocaleString("en-US")} rows after one row changed`,
      note: "the cached result no longer matches, so the engine rebuilds the result and computes the delta against it",
    },
    samples,
  );
}

async function sqlSelect(config: BenchConfig, rows: number, executor: AsyncSqlExecutor): Promise<CaseResult> {
  const query = todosQuery();
  const select = executorRowSelect(executor);
  const samples = await repeatAsync(async () => {
    const start = performance.now();
    const ids = await select(query);
    const elapsed = performance.now() - start;
    if (ids.length !== rows) throw new Error(`the statement matched ${ids.length} rows, expected ${rows}`);
    return elapsed;
  }, config.budget);
  return duration(
    {
      id: `read.sql.${rows}`,
      group: GROUP,
      label: `Run the list statement over ${rows.toLocaleString("en-US")} rows`,
      note: "one compiled SELECT of every live row uid in rank order, executed against the client's own SQLite database",
    },
    samples,
  );
}
