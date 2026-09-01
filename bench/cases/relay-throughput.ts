import { http, websocket } from "../../packages/weftdb/src/client/index.ts";
import type { RelayTransport } from "../../packages/weftdb/src/client/index.ts";
import {
  OPS_PER_CREATE,
  benchToken,
  httpExchange,
  liveRows,
  openRawSession,
  readyClient,
  seedInOneTransaction,
  startBenchRelay,
  startInProcessRelay,
  waitForSettled,
  waitUntil,
  type BenchClient,
} from "../fixtures.ts";
import { repeatAsync, throughput, type BenchConfig, type BenchGroup, type CaseResult } from "../harness.ts";

const GROUP = "Relay throughput";

export const relayThroughput: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => {
    const results: CaseResult[] = [];
    for (const ops of config.relayBatchOps) {
      results.push(await inProcessPush(config, ops));
      results.push(await httpPush(config, ops));
      results.push(await socketPush(config, ops));
      results.push(await httpPull(config, ops));
      results.push(await httpCatchUp(config, ops));
    }
    return results;
  },
};

export function rowsFor(ops: number): number {
  return Math.max(1, Math.floor(ops / OPS_PER_CREATE));
}

export async function queuedClient(client: BenchClient, ops: number): Promise<void> {
  await client.db.setOnline(false);
  await seedInOneTransaction(client.db, rowsFor(ops));
  if (client.db.status().pendingIntentCount !== 1) {
    throw new Error("the queued transaction did not become one unsettled intent");
  }
}

export async function drain(client: BenchClient): Promise<number> {
  const start = performance.now();
  await client.db.setOnline(true);
  await waitForSettled(client.db);
  return performance.now() - start;
}

async function inProcessPush(config: BenchConfig, ops: number): Promise<CaseResult> {
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    const relay = startInProcessRelay(1);
    await using client = await readyClient({
      file: ":memory:",
      namespace: `relay-inprocess-${ops}-${sample}`,
      relay: relay.transport(benchToken(0)),
      token: benchToken(0),
    });
    await queuedClient(client, ops);
    const elapsed = await drain(client);
    return elapsed;
  }, config.relayBudget);
  return throughput(
    {
      id: `relay.push.inProcess.${ops}`,
      group: GROUP,
      label: `Push ${ops.toLocaleString("en-US")} ops in process`,
      note: "no serialization and no socket; the floor the two transports below are measured against",
    },
    ops,
    samples,
  );
}

function httpPush(config: BenchConfig, ops: number): Promise<CaseResult> {
  return pushOverTransport(
    config,
    ops,
    "http",
    `relay.push.http.${ops}`,
    `Push ${ops.toLocaleString("en-US")} ops over HTTP`,
  );
}

function socketPush(config: BenchConfig, ops: number): Promise<CaseResult> {
  return pushOverTransport(
    config,
    ops,
    "ws",
    `relay.push.ws.${ops}`,
    `Push ${ops.toLocaleString("en-US")} ops over a WebSocket`,
  );
}

async function pushOverTransport(
  config: BenchConfig,
  ops: number,
  kind: "http" | "ws",
  id: string,
  label: string,
): Promise<CaseResult> {
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    await using relay = await startBenchRelay(2);
    const transport: RelayTransport = kind === "ws" ? websocket({ url: relay.socketUrl }) : http({ url: relay.url });
    await using client = await readyClient({
      file: ":memory:",
      namespace: `relay-${kind}-${ops}-${sample}`,
      relay: transport,
      token: benchToken(0),
    });
    await queuedClient(client, ops);
    const elapsed = await drain(client);
    return elapsed;
  }, config.relayBudget);
  return throughput(
    {
      id,
      group: GROUP,
      label,
      note: `one push of a ${ops}-op transaction into a fresh in-memory scope over 127.0.0.1, timed until the client has settled the receipt`,
    },
    ops,
    samples,
  );
}

async function httpPull(config: BenchConfig, ops: number): Promise<CaseResult> {
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    await using relay = await startBenchRelay(2);
    await using writer = await readyClient({
      file: ":memory:",
      namespace: `relay-pull-writer-${ops}-${sample}`,
      relay: http({ url: relay.url }),
      token: benchToken(0),
    });
    await queuedClient(writer, ops);
    await drain(writer);
    const session = await openRawSession(httpExchange(relay.url, benchToken(1)));
    const start = performance.now();
    const batch = await session.pull(0);
    const elapsed = performance.now() - start;
    const records = batch.fieldChanges.length + batch.rowChanges.length;
    const expected = rowsFor(ops) * OPS_PER_CREATE;
    if (records !== expected) throw new Error(`expected ${expected} records, pulled ${records}`);
    return elapsed;
  }, config.relayBudget);
  return throughput(
    {
      id: `relay.pull.http.${ops}`,
      group: GROUP,
      label: `Pull ${ops.toLocaleString("en-US")} records over HTTP`,
      note: "one POST of a pull envelope from a cursor of zero; the records are decoded but not applied",
    },
    ops,
    samples,
    "records/s",
  );
}

async function httpCatchUp(config: BenchConfig, ops: number): Promise<CaseResult> {
  let sample = 0;
  const rows = rowsFor(ops);
  const samples = await repeatAsync(async () => {
    sample += 1;
    await using relay = await startBenchRelay(2);
    await using writer = await readyClient({
      file: ":memory:",
      namespace: `relay-catchup-writer-${ops}-${sample}`,
      relay: http({ url: relay.url }),
      token: benchToken(0),
    });
    await queuedClient(writer, ops);
    await drain(writer);
    const start = performance.now();
    await using reader = await readyClient({
      file: ":memory:",
      namespace: `relay-catchup-reader-${ops}-${sample}`,
      relay: http({ url: relay.url }),
      token: benchToken(1),
      sync: { pollIntervalMs: 25 },
    });
    await waitUntil(() => liveRows(reader.db) === rows, "the reader did not catch up");
    return performance.now() - start;
  }, config.relayBudget);
  return throughput(
    {
      id: `relay.catchUp.http.${ops}`,
      group: GROUP,
      label: `Catch a device up on ${ops.toLocaleString("en-US")} records over HTTP`,
      note: "a full session on an empty device: open, handshake, admit the relay's records, and materialize every one of them locally",
    },
    ops,
    samples,
    "records/s",
  );
}
