import { executorRowSelect } from "../../packages/weftdb/src/client/query/index.ts";
import type { AsyncSqlExecutor } from "../../packages/weftdb/src/shared/sql/executor.ts";
import { offlineDevice, seedRows, todosQuery } from "../fixtures.ts";
import { duration, repeatAsync, type BenchConfig, type BenchGroup, type CaseResult } from "../harness.ts";

const GROUP = "Local reads";

export const localReads: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => {
    const results: CaseResult[] = [];
    for (const rows of config.readSizes) {
      await using client = await offlineDevice(`local-reads-${rows}`);
      await seedRows(client.db, rows);
      results.push(await sqlSelect(config, rows, client.executor));
    }
    return results;
  },
};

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
