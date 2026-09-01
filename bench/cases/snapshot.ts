import type { SnapshotResponse } from "../../packages/weftdb/src/core/protocol/index.ts";
import { sha256Hex } from "../../packages/weftdb/src/shared/sha256.ts";
import { toWireJson } from "../../packages/weftdb/src/shared/codec/envelope-json.ts";
import {
  OPS_PER_CREATE,
  benchToken,
  inProcessExchange,
  liveRows,
  openRawSession,
  readyClient,
  seedInOneTransaction,
  startInProcessRelay,
  waitForSettled,
  waitUntil,
  type InProcessRelay,
  type RawSession,
} from "../fixtures.ts";
import {
  consume,
  constant,
  duration,
  repeat,
  repeatAsync,
  type BenchConfig,
  type BenchGroup,
  type CaseResult,
} from "../harness.ts";

const GROUP = "Snapshot";

export const snapshot: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => {
    const results: CaseResult[] = [];
    for (const rows of config.snapshotSizes) {
      const relay = startInProcessRelay(2);
      await populate(relay, rows);
      const session = await openRawSession(inProcessExchange(relay.runtime, benchToken(1)));
      const built = await session.snapshot();
      const body = encode(built);
      if (built.rows.length !== rows) {
        throw new Error(`the relay holds ${built.rows.length} rows, expected ${rows}`);
      }
      results.push(
        await buildCase(config, rows, session),
        encodeCase(config, rows, built),
        digestCase(config, rows, body),
        await applyCase(config, rows, relay),
        sizeCase(rows, body),
      );
    }
    return results;
  },
};

async function populate(relay: InProcessRelay, rows: number): Promise<void> {
  await using writer = await readyClient({
    file: ":memory:",
    namespace: `snapshot-writer-${rows}-${Math.random()}`,
    relay: relay.transport(benchToken(0)),
    token: benchToken(0),
  });
  await seedInOneTransaction(writer.db, rows);
  await waitForSettled(writer.db);
}

async function buildCase(config: BenchConfig, rows: number, session: RawSession): Promise<CaseResult> {
  const samples = await repeatAsync(async () => {
    const start = performance.now();
    const built = await session.snapshot();
    const elapsed = performance.now() - start;
    consume(built.fields.length);
    return elapsed;
  }, config.heavyBudget);
  return duration(
    {
      id: `snapshot.build.${rows}`,
      group: GROUP,
      label: `Build a snapshot of ${rows.toLocaleString("en-US")} rows`,
      note: "one §5.13 snapshot request answered from the in-memory relay store, with no transport under it; the relay holds one scope, so the scan and the answer are the same size",
    },
    samples,
  );
}

function encodeCase(config: BenchConfig, rows: number, built: SnapshotResponse): CaseResult {
  const samples = repeat(() => {
    const start = performance.now();
    const body = encode(built);
    const elapsed = performance.now() - start;
    consume(body.length);
    return elapsed;
  }, config.heavyBudget);
  return duration(
    {
      id: `snapshot.encode.${rows}`,
      group: GROUP,
      label: `Encode a ${rows.toLocaleString("en-US")}-row snapshot for the wire`,
      note: "every field value is `CanonicalBytes`, so encoding base64s each one before the whole response is stringified",
    },
    samples,
  );
}

function digestCase(config: BenchConfig, rows: number, body: string): CaseResult {
  const samples = repeat(() => {
    const start = performance.now();
    const digest = sha256Hex(body);
    const elapsed = performance.now() - start;
    consume(digest.length);
    return elapsed;
  }, config.heavyBudget);
  return duration(
    {
      id: `snapshot.digest.${rows}`,
      group: GROUP,
      label: `Digest a ${rows.toLocaleString("en-US")}-row snapshot body`,
      note: "SHA-256 in portable TypeScript, so that a browser client and a Node relay agree without either taking a dependency",
    },
    samples,
  );
}

async function applyCase(config: BenchConfig, rows: number, relay: InProcessRelay): Promise<CaseResult> {
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    const start = performance.now();
    await using reader = await readyClient({
      file: ":memory:",
      namespace: `snapshot-reader-${rows}-${sample}`,
      relay: relay.transport(benchToken(1)),
      token: benchToken(1),
    });
    await waitUntil(() => liveRows(reader.db) === rows, `a fresh device never reached ${rows} rows`);
    return performance.now() - start;
  }, config.heavyBudget);
  return duration(
    {
      id: `snapshot.apply.${rows}`,
      group: GROUP,
      label: `Apply a ${rows.toLocaleString("en-US")}-row snapshot to an empty device`,
      note: "a fresh in-memory database opens, handshakes, admits the relay's set replacement, and materializes every record into its own domain columns",
    },
    samples,
  );
}

function sizeCase(rows: number, body: string): CaseResult {
  return constant(
    {
      id: `snapshot.bytes.${rows}`,
      group: GROUP,
      label: `Snapshot response for ${rows.toLocaleString("en-US")} rows`,
      note: `the encoded §5.13 response, uncompressed; ${OPS_PER_CREATE} records per row, each field value base64-tagged`,
    },
    "bytes",
    Buffer.byteLength(body),
  );
}

function encode(built: SnapshotResponse): string {
  return JSON.stringify(toWireJson(built));
}
