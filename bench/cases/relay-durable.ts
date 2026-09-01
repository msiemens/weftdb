import { http } from "../../packages/weftdb/src/client/index.ts";
import {
  OPS_PER_CREATE,
  benchToken,
  durableRelayStore,
  readyClient,
  seedInOneTransaction,
  startBenchRelay,
  tempDirectory,
  waitForSettled,
} from "../fixtures.ts";
import { drain, queuedClient, rowsFor } from "./relay-throughput.ts";
import { duration, repeatAsync, throughput, type BenchConfig, type BenchGroup, type CaseResult } from "../harness.ts";

const GROUP = "Durable relay";

const RESIDENT_RECORDS = [700, 3_500] as const;

export const relayDurable: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => {
    using directory = tempDirectory();
    const results: CaseResult[] = [];
    for (const ops of config.relayBatchOps) results.push(await bulkPush(config, ops, directory.next.bind(directory)));
    const sizes = config.mode === "quick" ? RESIDENT_RECORDS.slice(0, 1) : RESIDENT_RECORDS;
    for (const resident of sizes) {
      results.push(await incrementalPush(config, resident, directory.next.bind(directory)));
    }
    return results;
  },
};

async function bulkPush(config: BenchConfig, ops: number, nextPath: (prefix: string) => string): Promise<CaseResult> {
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    using durable = durableRelayStore(nextPath(`relay-bulk-${ops}`));
    await using relay = await startBenchRelay(1, durable.store);
    await using client = await readyClient({
      file: ":memory:",
      namespace: `durable-bulk-${ops}-${sample}`,
      relay: http({ url: relay.url }),
      token: benchToken(0),
    });
    await queuedClient(client, ops);
    const elapsed = await drain(client);
    return elapsed;
  }, config.heavyBudget);
  return throughput(
    {
      id: `relay.sqlite.push.${ops}`,
      group: GROUP,
      label: `Push ${ops.toLocaleString("en-US")} ops to a SQLite-backed relay`,
      note: "one push into an empty scope, committed to a SQLite file before the receipt is sent",
    },
    ops,
    samples,
  );
}

async function incrementalPush(
  config: BenchConfig,
  resident: number,
  nextPath: (prefix: string) => string,
): Promise<CaseResult> {
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    using durable = durableRelayStore(nextPath(`relay-incremental-${resident}`));
    await using relay = await startBenchRelay(2, durable.store);
    await using seeder = await readyClient({
      file: ":memory:",
      namespace: `durable-seed-${resident}-${sample}`,
      relay: http({ url: relay.url }),
      token: benchToken(0),
    });
    await queuedClient(seeder, resident);
    await drain(seeder);

    await using writer = await readyClient({
      file: ":memory:",
      namespace: `durable-writer-${resident}-${sample}`,
      relay: http({ url: relay.url }),
      token: benchToken(1),
    });
    await waitForSettled(writer.db);
    await writer.db.setOnline(false);
    await seedInOneTransaction(writer.db, 1, rowsFor(resident) + 1);
    const elapsed = await drain(writer);
    return elapsed;
  }, config.heavyBudget);
  return duration(
    {
      id: `relay.sqlite.push.oneRow.scope${resident}`,
      group: GROUP,
      label: `Push one new row into a durable scope holding ${resident.toLocaleString("en-US")} records`,
      note: `${OPS_PER_CREATE} ops on the wire either way; only the size of the scope around them differs`,
    },
    samples,
  );
}
