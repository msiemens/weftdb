import { http, websocket } from "../../packages/weftdb/src/client/index.ts";
import type { RowUid } from "../../packages/weftdb/src/core/protocol/index.ts";
import {
  TITLE,
  TODOS,
  benchToken,
  fieldOf,
  handshake,
  handshakeEnvelope,
  httpExchange,
  liveRows,
  readyClient,
  seedRows,
  socketExchange,
  startBenchRelay,
  startInProcessRelay,
  waitForSettled,
  waitUntil,
  type BenchClient,
} from "../fixtures.ts";
import { duration, repeatAsync, type BenchConfig, type BenchGroup, type CaseResult } from "../harness.ts";

const GROUP = "Sync round trip";

const HTTP_POLL_MS = 25;

export const syncLatency: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => [
    await inProcessRoundTrip(config),
    ...(await httpCases(config)),
    ...(await socketCases(config)),
  ],
};

async function inProcessRoundTrip(config: BenchConfig): Promise<CaseResult> {
  const relay = startInProcessRelay(2);
  await using alpha = await readyClient({
    file: ":memory:",
    namespace: "latency-inprocess-a",
    relay: relay.transport(benchToken(0)),
    token: benchToken(0),
  });
  await using beta = await readyClient({
    file: ":memory:",
    namespace: "latency-inprocess-b",
    relay: relay.transport(benchToken(1)),
    token: benchToken(1),
  });
  const rowUid = await sharedRow(alpha, beta);
  return duration(
    {
      id: "sync.roundtrip.inProcess",
      group: GROUP,
      label: "Edit visible on a second device, in process",
      note: "both devices share a heap and call the relay runtime directly, with no serialization and no socket; device B is told the scope advanced and pulls, the same §5.22 path a subscribed browser tab takes",
    },
    await measureRoundTrip(config, alpha, beta, rowUid),
  );
}

async function httpCases(config: BenchConfig): Promise<readonly CaseResult[]> {
  await using relay = await startBenchRelay(2);
  const sync = { pollIntervalMs: HTTP_POLL_MS };
  await using alpha = await readyClient({
    file: ":memory:",
    namespace: "latency-http-a",
    relay: http({ url: relay.url }),
    token: benchToken(0),
    sync,
  });
  await using beta = await readyClient({
    file: ":memory:",
    namespace: "latency-http-b",
    relay: http({ url: relay.url }),
    token: benchToken(1),
    sync,
  });
  const rowUid = await sharedRow(alpha, beta);

  const exchange = httpExchange(relay.url, benchToken(0));
  await handshake(exchange);

  const request = duration(
    {
      id: "sync.request.http",
      group: GROUP,
      label: "One HTTP request to the relay (handshake)",
      note: "a single POST of a handshake envelope over 127.0.0.1, answered by the in-memory relay on a connection the pool already holds open",
    },
    await repeatAsync(async () => {
      const start = performance.now();
      await exchange(handshakeEnvelope());
      return performance.now() - start;
    }, config.latencyBudget),
  );

  const roundTrip = duration(
    {
      id: "sync.roundtrip.http",
      group: GROUP,
      label: "Edit visible on a second device over HTTP",
      note: `HTTP carries no relay-initiated notice and no public call forces a pull, so device B learns of the edit on its next poll; both devices poll every ${HTTP_POLL_MS} ms here and the number therefore includes up to one poll of pure waiting`,
    },
    await measureRoundTrip(config, alpha, beta, rowUid),
  );

  return [request, roundTrip];
}

async function socketCases(config: BenchConfig): Promise<readonly CaseResult[]> {
  await using relay = await startBenchRelay(2);
  await using alpha = await readyClient({
    file: ":memory:",
    namespace: "latency-ws-a",
    relay: websocket({ url: relay.socketUrl }),
    token: benchToken(0),
  });
  await using beta = await readyClient({
    file: ":memory:",
    namespace: "latency-ws-b",
    relay: websocket({ url: relay.socketUrl }),
    token: benchToken(1),
  });
  const rowUid = await sharedRow(alpha, beta);

  const socket = await socketExchange(relay.socketUrl, benchToken(0));
  try {
    const request = duration(
      {
        id: "sync.request.ws",
        group: GROUP,
        label: "One WebSocket request to the relay (handshake)",
        note: "the same handshake over an already-open socket, so no connection is set up per request",
      },
      await repeatAsync(async () => {
        const start = performance.now();
        await socket.exchange(handshakeEnvelope());
        return performance.now() - start;
      }, config.latencyBudget),
    );

    const pushed = duration(
      {
        id: "sync.roundtrip.pushed",
        group: GROUP,
        label: "Edit visible on a second device, pushed by the relay",
        note: "device B holds a socket, so §5.22 tells it the scope advanced and it pulls unasked at the library's default poll interval; timing ends when B's own domain columns hold the edit",
      },
      await measureRoundTrip(config, alpha, beta, rowUid),
    );

    return [request, pushed];
  } finally {
    socket.close();
  }
}

async function sharedRow(alpha: BenchClient, beta: BenchClient): Promise<RowUid> {
  const rows = await seedRows(alpha.db, 1);
  const rowUid = rows[0];
  if (rowUid === undefined) throw new Error("device A created no row");
  await waitForSettled(alpha.db);
  await waitUntil(() => liveRows(beta.db) === 1, "device B never received the seeded row");
  return rowUid;
}

async function measureRoundTrip(
  config: BenchConfig,
  alpha: BenchClient,
  beta: BenchClient,
  rowUid: RowUid,
): Promise<readonly number[]> {
  let counter = 0;
  return repeatAsync(async () => {
    counter += 1;
    const expected = `title ${counter}`;
    const start = performance.now();
    await alpha.db.update(TODOS, rowUid, { title: expected });
    await waitUntil(() => fieldOf(beta.db, String(rowUid), TITLE) === expected, "the edit never reached device B");
    const elapsed = performance.now() - start;
    await waitForSettled(alpha.db);
    return elapsed;
  }, config.latencyBudget);
}
