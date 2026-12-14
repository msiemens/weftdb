import { copyFileSync } from "node:fs";
import { openSqliteExecutor } from "../../packages/weftdb/src/relay/storage/node-sqlite.ts";
import { asyncSqlExecutor } from "../../packages/weftdb/src/shared/sql/executor.ts";
import { SqliteClientStore } from "../../packages/weftdb/src/client/persistence/sqlite.ts";
import {
  TODOS,
  benchToken,
  offlineDevice,
  readyClient,
  seedInOneTransaction,
  startInProcessRelay,
  tempDirectory,
  todoFields,
  waitForRowCount,
  waitForSettled,
  type InProcessRelay,
  type TempDirectory,
} from "../fixtures.ts";
import { consume, duration, repeatAsync, type BenchConfig, type BenchGroup, type CaseResult } from "../harness.ts";

const GROUP = "Persistence";

export const persistence: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => {
    using directory = tempDirectory();
    const results: CaseResult[] = [];
    for (const rows of config.persistenceSizes) {
      results.push(
        await createCase(config, rows, directory),
        await editCase(config, rows, directory),
        await hydrateCase(config, rows, directory),
      );
    }
    return results;
  },
};

let devices = 0;

interface PopulatedFile {
  readonly path: string;
  readonly relay: InProcessRelay;
}

async function populatedFile(directory: TempDirectory, rows: number, label: string): Promise<PopulatedFile> {
  const path = directory.next(label);
  const relay = startInProcessRelay(1);
  devices += 1;
  await using client = await readyClient({
    file: path,
    namespace: `persist-${label}-${devices}`,
    relay: relay.transport(benchToken(0)),
    token: benchToken(0),
  });
  await seedInOneTransaction(client.db, rows);
  await waitForSettled(client.db);
  return { path, relay };
}

async function createCase(config: BenchConfig, rows: number, directory: TempDirectory): Promise<CaseResult> {
  const source = await populatedFile(directory, rows, `create-${rows}`);
  const samples = await repeatAsync(async () => {
    devices += 1;
    await using client = await offlineDevice(
      `persist-create-${devices}`,
      copyOf(directory, source.path, devices),
      source.relay,
    );
    const start = performance.now();
    await client.db.create(TODOS, todoFields(rows + 1));
    return performance.now() - start;
  }, config.heavyBudget);
  return duration(
    {
      id: `persist.create.${rows}`,
      group: GROUP,
      label: `Create one row with a ${rows.toLocaleString("en-US")}-row database on disk`,
      note: "the row op, its six field sets, the durable protocol state and the domain columns, committed together in one SQLite transaction (§7.13)",
    },
    samples,
  );
}

async function editCase(config: BenchConfig, rows: number, directory: TempDirectory): Promise<CaseResult> {
  const source = await populatedFile(directory, rows, `edit-${rows}`);
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    devices += 1;
    await using client = await offlineDevice(
      `persist-edit-${devices}`,
      copyOf(directory, source.path, devices),
      source.relay,
    );
    await waitForRowCount(client.db, rows);
    const first = [...client.db.query.rows.values()].find((row) => String(row.tableName) === TODOS);
    if (first === undefined) throw new Error("the persisted device holds no todo row");
    const start = performance.now();
    await client.db.update(TODOS, first.rowUid, { title: `title ${sample}` });
    return performance.now() - start;
  }, config.heavyBudget);
  return duration(
    {
      id: `persist.edit.${rows}`,
      group: GROUP,
      label: `One edit with a ${rows.toLocaleString("en-US")}-row database on disk`,
      note: "a single field update on a database opened for this sample, so every statement it needs is prepared inside the measurement",
    },
    samples,
  );
}

async function hydrateCase(config: BenchConfig, rows: number, directory: TempDirectory): Promise<CaseResult> {
  const source = await populatedFile(directory, rows, `hydrate-${rows}`);
  const samples = await repeatAsync(async () => {
    using file = openSqliteExecutor(source.path);
    const store = new SqliteClientStore(asyncSqlExecutor(file));
    const start = performance.now();
    const hydrated = await store.load();
    const elapsed = performance.now() - start;
    if (Object.keys(hydrated.shadow.rows).length !== rows) {
      throw new Error(`the store hydrated ${Object.keys(hydrated.shadow.rows).length} rows, expected ${rows}`);
    }
    consume(Object.keys(hydrated.pendingTransactions).length);
    return elapsed;
  }, config.heavyBudget);
  return duration(
    {
      id: `persist.hydrate.${rows}`,
      group: GROUP,
      label: `Hydrate a ${rows.toLocaleString("en-US")}-row client from SQLite`,
      note: "every shadow record and overlay key is read back out of the four tables the client store keeps them in, and every pending transaction out of its document row",
    },
    samples,
  );
}

function copyOf(directory: TempDirectory, source: string, sample: number): string {
  const target = directory.file(`copy-${sample}.sqlite`);
  copyFileSync(source, target);
  return target;
}
