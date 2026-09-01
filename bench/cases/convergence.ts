import { websocket } from "../../packages/weftdb/src/client/index.ts";
import type { RowUid } from "../../packages/weftdb/src/core/protocol/index.ts";
import {
  TODOS,
  benchToken,
  fingerprint,
  liveRows,
  readyClient,
  seedRows,
  startBenchRelay,
  waitUntil,
  type BenchClient,
} from "../fixtures.ts";
import { duration, repeatAsync, type BenchConfig, type BenchGroup, type CaseResult } from "../harness.ts";

const GROUP = "Convergence";

const BACKSTOP_POLL_MS = 500;

export const convergence: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => {
    const results: CaseResult[] = [];
    for (const devices of config.deviceCounts) {
      results.push(await disjointConvergence(config, devices));
      results.push(await contendedConvergence(config, devices));
    }
    return results;
  },
};

interface World extends AsyncDisposable {
  readonly clients: readonly BenchClient[];
  close(): Promise<void>;
}

async function openWorld(url: string, devices: number, label: string): Promise<World> {
  const clients: BenchClient[] = [];
  for (let index = 0; index < devices; index += 1) {
    clients.push(
      await readyClient({
        file: ":memory:",
        namespace: `converge-${label}-${index}`,
        relay: websocket({ url }),
        token: benchToken(index),
        sync: { pollIntervalMs: BACKSTOP_POLL_MS },
      }),
    );
  }
  const close = async (): Promise<void> => {
    for (const client of clients) await client.close();
  };
  return { clients, close, [Symbol.asyncDispose]: close };
}

async function settle(world: World, expectedRows: number): Promise<void> {
  const first = world.clients[0];
  if (first === undefined) return;
  await waitUntil(() => {
    const reference = fingerprint(first.db);
    return world.clients.every(
      (client) =>
        liveRows(client.db) === expectedRows &&
        client.db.status().pendingIntentCount === 0 &&
        client.db.status().awaitingVisibilityCount === 0 &&
        fingerprint(client.db) === reference,
    );
  }, "the devices never converged");
}

async function disjointConvergence(config: BenchConfig, devices: number): Promise<CaseResult> {
  const edits = config.editsPerDevice;
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    await using relay = await startBenchRelay(devices);
    await using world = await openWorld(relay.socketUrl, devices, `disjoint-${devices}-${sample}`);
    const start = performance.now();
    await Promise.all(world.clients.map((client, index) => seedRows(client.db, edits, index * edits)));
    await settle(world, devices * edits);
    return performance.now() - start;
  }, config.heavyBudget);
  return duration(
    {
      id: `converge.disjoint.${devices}devices`,
      group: GROUP,
      label: `${devices} devices, ${edits} new rows each, converge`,
      note: "each device creates its own rows at the same moment; the clock stops once every device holds identical state and none has anything left to send",
    },
    samples,
  );
}

async function contendedConvergence(config: BenchConfig, devices: number): Promise<CaseResult> {
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    await using relay = await startBenchRelay(devices);
    await using world = await openWorld(relay.socketUrl, devices, `contended-${devices}-${sample}`);
    const [first] = world.clients;
    if (first === undefined) throw new Error("a convergence world needs at least one device");
    const rows = await seedRows(first.db, 1);
    const rowUid: RowUid | undefined = rows[0];
    if (rowUid === undefined) throw new Error("the first device created no row");
    await settle(world, 1);

    const start = performance.now();
    await Promise.all(
      world.clients.map((client, index) => client.db.update(TODOS, rowUid, { title: `title from device ${index}` })),
    );
    await settle(world, 1);
    return performance.now() - start;
  }, config.heavyBudget);
  return duration(
    {
      id: `converge.contended.${devices}devices`,
      group: GROUP,
      label: `${devices} devices editing one field, converge`,
      note: "every device writes the same field of the same row at once; the highest stamp wins and the rest learn it",
    },
    samples,
  );
}
