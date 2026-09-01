import { MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import type { LocalRow } from "../../packages/weftdb/src/client/query/index.ts";
import type {
  WorkerMessage,
  WorkerRequest,
  WorkerWatchResult,
} from "../../packages/weftdb/src/client/worker/transport.ts";
import {
  TODOS,
  offlineDevice,
  seedInOneTransaction,
  startInProcessRelay,
  tempDirectory,
  type TempDirectory,
} from "../fixtures.ts";
import { duration, repeatAsync, type BenchConfig, type BenchGroup, type CaseResult } from "../harness.ts";

const GROUP = "Worker boundary";

const ANSWER_ROWS: readonly number[] = [1, 100];

const COMMITS_BEFORE_MEASURING = 5;

const NOT_A_BROWSER =
  "Node's structured clone and worker scheduling are not a browser's, so this is a control for the browser harness rather than a prediction of what a tab pays";

const EMPTY_REQUEST = (id: number): WorkerRequest => ({ id, type: "disconnect" });

export const workerBoundary: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => {
    using directory = tempDirectory();
    return [
      ...(await messageChannelCases(config)),
      await realWorkerCase(config),
      await brokeredPortCase(config),
      ...(await sqliteCommitCases(config, directory)),
    ];
  },
};

async function messageChannelCases(config: BenchConfig): Promise<readonly CaseResult[]> {
  const results: CaseResult[] = [
    duration(
      {
        id: "boundary.messagechannel.empty",
        group: GROUP,
        label: "Request/response over a MessageChannel, empty answer",
        note: `one WorkerRequest out and one response back with a null value, both ports on this thread; ${NOT_A_BROWSER}`,
      },
      await roundTripOverChannel(config, null),
    ),
  ];
  for (const rows of ANSWER_ROWS) {
    results.push(
      duration(
        {
          id: `boundary.messagechannel.rows.${rows}`,
          group: GROUP,
          label: `Request/response over a MessageChannel, ${rows.toLocaleString("en-US")}-row answer`,
          note: `the same hop, answered with the WorkerWatchResult a registered query returns, carrying ${rows} decoded six-field todo ${rows === 1 ? "row" : "rows"}; the difference from the empty case is the structured clone; ${NOT_A_BROWSER}`,
        },
        await roundTripOverChannel(config, await watchResult(rows)),
      ),
    );
  }
  return results;
}

async function roundTripOverChannel(config: BenchConfig, value: WorkerWatchResult | null): Promise<readonly number[]> {
  const channel = new MessageChannel();
  try {
    answerOn(channel.port2, value);
    return await askRepeatedly(config, channel.port1, value === null ? 0 : value.rows.length);
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
}

async function realWorkerCase(config: BenchConfig): Promise<CaseResult> {
  const worker = new Worker(WORKER_SOURCE, { eval: true });
  try {
    return duration(
      {
        id: "boundary.worker.empty",
        group: GROUP,
        label: "Request/response to a real worker thread, empty answer",
        note: `a node:worker_threads Worker echoes an empty response, so the number is the thread hop and not the query; ${NOT_A_BROWSER}`,
      },
      await askRepeatedly(config, worker, 0),
    );
  } finally {
    await worker.terminate();
  }
}

const WORKER_SOURCE = [
  'const { parentPort } = require("node:worker_threads");',
  "const answer = (port, request) => port.postMessage({ id: request.id, ok: true, value: null });",
  "const serve = (message, port) => {",
  '  if (message && message.weft === "connect") {',
  "    const opened = message.port;",
  '    opened.on("message", (request) => serve(request, opened));',
  "    return;",
  "  }",
  "  answer(port, message);",
  "};",
  'parentPort.on("message", (message) => serve(message, parentPort));',
].join("\n");

async function brokeredPortCase(config: BenchConfig): Promise<CaseResult> {
  const worker = new Worker(WORKER_SOURCE, { eval: true });
  const channel = new MessageChannel();
  try {
    worker.postMessage({ weft: "connect", port: channel.port2 }, [channel.port2]);
    return duration(
      {
        id: "boundary.brokered.roundtrip",
        group: GROUP,
        label: "Request/response from a tab that was handed a port to the worker",
        note: `a second tab's own MessagePort into the one worker thread, transferred to it through the broker; compare with boundary.worker.empty, which is what the tab that made the worker pays; ${NOT_A_BROWSER}`,
      },
      await askRepeatedly(config, channel.port1, 0),
    );
  } finally {
    channel.port1.close();
    await worker.terminate();
  }
}

async function sqliteCommitCases(config: BenchConfig, directory: TempDirectory): Promise<readonly CaseResult[]> {
  const results: CaseResult[] = [];
  for (const rows of config.persistenceSizes) {
    results.push(await sqliteCommitCase(config, rows, directory, startInProcessRelay(1)));
  }
  return results;
}

async function sqliteCommitCase(
  config: BenchConfig,
  rows: number,
  directory: TempDirectory,
  relay: ReturnType<typeof startInProcessRelay>,
): Promise<CaseResult> {
  await using client = await offlineDevice(`boundary-commit-${rows}`, directory.next(`commit-${rows}`), relay);
  const seeded = await seedInOneTransaction(client.db, rows);
  const rowUid = seeded[0];
  if (rowUid === undefined) throw new Error("the commit device created no row");
  let counter = 0;
  const commit = async (): Promise<void> => {
    counter += 1;
    await client.db.update(TODOS, rowUid, { title: `title ${counter}` });
  };
  for (let index = 0; index < COMMITS_BEFORE_MEASURING; index += 1) await commit();
  const samples = await repeatAsync(async () => {
    const start = performance.now();
    await commit();
    return performance.now() - start;
  }, config.heavyBudget);
  return duration(
    {
      id: `boundary.sqlite.commit.${rows}`,
      group: GROUP,
      label: `One mutation committed to SQLite, ${rows.toLocaleString("en-US")}-row database`,
      note: "the database is opened once and stays open across samples, so this is the steady-state per-mutation commit rather than the cold open persist.edit measures",
    },
    samples,
  );
}

function answerOn(port: MessagePort, value: WorkerWatchResult | null): void {
  port.on("message", (request: WorkerRequest) => {
    const response: WorkerMessage = { id: request.id, ok: true, value };
    port.postMessage(response);
  });
}

interface MessageEndpoint {
  postMessage(value: unknown): void;
  on(event: "message", listener: (value: WorkerMessage) => void): unknown;
}

async function askRepeatedly(
  config: BenchConfig,
  endpoint: MessageEndpoint,
  expectedRows: number,
): Promise<readonly number[]> {
  let id = 0;
  let settle: ((message: WorkerMessage) => void) | undefined;
  endpoint.on("message", (message: WorkerMessage) => {
    const resolve = settle;
    settle = undefined;
    resolve?.(message);
  });
  return repeatAsync(async () => {
    id += 1;
    const answered = new Promise<WorkerMessage>((resolve) => {
      settle = resolve;
    });
    const start = performance.now();
    endpoint.postMessage(EMPTY_REQUEST(id));
    const message = await answered;
    const elapsed = performance.now() - start;
    assertAnswered(message, id, expectedRows);
    return elapsed;
  }, config.latencyBudget);
}

function assertAnswered(message: WorkerMessage, id: number, expectedRows: number): void {
  if ("push" in message) throw new Error("the boundary answered a request with a push");
  if (message.id !== id) throw new Error("the boundary answered a request that was not the one asked");
  if (!message.ok) throw new Error(`the boundary rejected the request: ${message.error}`);
  const answer = message.value as WorkerWatchResult | null;
  const rows = answer === null ? 0 : answer.rows.length;
  if (rows !== expectedRows) throw new Error(`the boundary carried ${rows} rows, expected ${expectedRows}`);
  for (const row of answer?.rows ?? []) {
    if (row.fields.size === 0) throw new Error("a row crossed the boundary with no fields on it");
  }
}

async function watchResult(rows: number): Promise<WorkerWatchResult> {
  await using client = await offlineDevice(`boundary-watch-${rows}`);
  await seedInOneTransaction(client.db, rows);
  const local: LocalRow[] = [...client.db.query.rows.values()].filter((row) => String(row.tableName) === TODOS);
  if (local.length !== rows) throw new Error(`the watch device holds ${local.length} rows, expected ${rows}`);
  return { ids: local.map((row) => row.rowUid), rows: local };
}
