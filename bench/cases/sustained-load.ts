import { http } from "../../packages/weftdb/src/client/index.ts";
import type { RowUid } from "../../packages/weftdb/src/core/protocol/index.ts";
import {
  TODOS,
  benchScope,
  benchToken,
  readyClient,
  seedRows,
  startBenchScopeRelay,
  waitForSettled,
  type BenchClient,
} from "../fixtures.ts";
import { duration, repeatAsync, throughput, type BenchConfig, type BenchGroup, type CaseResult } from "../harness.ts";

const GROUP = "Sustained modest load";

const EDITS_PER_SCOPE = 20;
const MIN_GAP_MS = 10;
const MAX_GAP_MS = 30;

export const sustainedLoad: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => {
    const results: CaseResult[] = [];
    const uncontended = await sustainedWorkload(config, 1);
    results.push(uncontended.latency, uncontended.throughput);
    for (const scopes of config.deviceCounts) {
      const measured = await sustainedWorkload(config, scopes);
      results.push(measured.latency, measured.throughput);
    }
    return results;
  },
};

async function sustainedWorkload(
  config: BenchConfig,
  scopes: number,
): Promise<{ latency: CaseResult; throughput: CaseResult }> {
  const noun = scopes === 1 ? "scope" : "scopes";
  const latenciesMs: number[] = [];
  let sample = 0;
  const wallClockSamples = await repeatAsync(async () => {
    sample += 1;
    const measured = sample > config.heavyBudget.warmup;
    await using relay = await startBenchScopeRelay(scopes);
    const clients: BenchClient[] = [];
    const rowUids: RowUid[] = [];
    try {
      for (let index = 0; index < scopes; index += 1) {
        const client = await readyClient({
          file: ":memory:",
          namespace: `sustained-${scopes}-${sample}-${index}`,
          relay: http({ url: relay.url }),
          token: benchToken(index),
          scopeId: benchScope(index),
        });
        clients.push(client);
        const rows = await seedRows(client.db, 1);
        const rowUid = rows[0];
        if (rowUid === undefined) throw new Error("a sustained-load scope created no seed row");
        rowUids.push(rowUid);
      }

      const start = performance.now();
      await Promise.all(
        clients.map((client, index) => {
          const rowUid = rowUids[index];
          if (rowUid === undefined) throw new Error("a sustained-load scope has no seed row to edit");
          return runScope(client, rowUid, measured, latenciesMs);
        }),
      );
      return performance.now() - start;
    } finally {
      for (const client of clients) await client.close();
    }
  }, config.heavyBudget);

  return {
    latency: duration(
      {
        id: `sustained.latency.${scopes}scopes`,
        group: GROUP,
        label: `Own write settle latency, ${scopes} ${noun} active`,
        note: `each of ${scopes} ${noun} independently updates one field of its own row, with an independently drawn ${MIN_GAP_MS}-${MAX_GAP_MS} ms gap before every edit and ${EDITS_PER_SCOPE} edits per scope per sample; timed from the update call to the moment the relay has fully settled that edit`,
      },
      latenciesMs,
    ),
    throughput: throughput(
      {
        id: `sustained.throughput.${scopes}scopes`,
        group: GROUP,
        label: `Aggregate settled throughput, ${scopes} ${noun} active`,
        note: `combined settle rate of ${scopes} ${noun} writing independently on their own schedules, ${EDITS_PER_SCOPE} edits per scope per sample`,
      },
      scopes * EDITS_PER_SCOPE,
      wallClockSamples,
    ),
  };
}

async function runScope(client: BenchClient, rowUid: RowUid, measured: boolean, sink: number[]): Promise<void> {
  for (let index = 0; index < EDITS_PER_SCOPE; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, MIN_GAP_MS + Math.random() * (MAX_GAP_MS - MIN_GAP_MS)));
    const start = performance.now();
    await client.db.update(TODOS, rowUid, { title: `title ${index}` });
    await waitForSettled(client.db);
    const elapsed = performance.now() - start;
    if (measured) sink.push(elapsed);
  }
}
