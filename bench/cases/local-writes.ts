import { OPS_PER_CREATE, TODOS, notesFor, offlineDevice, seedRows, todoFields, type TodoFields } from "../fixtures.ts";
import { repeatAsync, throughput, type BenchConfig, type BenchGroup, type CaseResult } from "../harness.ts";

const GROUP = "Local writes";

const CREATES_PER_SAMPLE = 100;
const UPDATES_PER_SAMPLE = 25;
const BACKLOG_UPDATES_PER_SAMPLE = 25;
const UPDATE_DATASET_ROWS = 200;

type MeasuredField = "title" | "notes";

export const localWrites: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => {
    const results: CaseResult[] = [
      await createThroughput(config),
      await updateThroughput(config, "title", "local.update.lww", "Local update, last-writer-wins field"),
      await updateThroughput(config, "notes", "local.update.diff3", "Local update, diff3 prose field"),
    ];
    for (const backlog of config.backlogIntents) results.push(await backlogUpdateThroughput(config, backlog));
    return results;
  },
};

async function createThroughput(config: BenchConfig): Promise<CaseResult> {
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    await using client = await offlineDevice(`local-create-${sample}`);
    const start = performance.now();
    for (let index = 0; index < CREATES_PER_SAMPLE; index += 1) {
      await client.db.create(TODOS, todoFields(index));
    }
    const elapsed = performance.now() - start;
    if (client.db.status().pendingIntentCount !== CREATES_PER_SAMPLE) {
      throw new Error("an offline create did not become unsettled local intent");
    }
    return elapsed;
  }, config.budget);
  return throughput(
    {
      id: "local.create",
      group: GROUP,
      label: "Local create (row with six fields)",
      note: `${CREATES_PER_SAMPLE} creates per sample into a fresh in-memory SQLite database with the transport offline; each create is one writer slot carrying ${OPS_PER_CREATE} protocol ops, committed durably before it returns`,
    },
    CREATES_PER_SAMPLE,
    samples,
  );
}

async function updateThroughput(
  config: BenchConfig,
  field: MeasuredField,
  id: string,
  label: string,
): Promise<CaseResult> {
  await using client = await offlineDevice(`local-update-${id}`);
  const rows = (await seedRows(client.db, UPDATE_DATASET_ROWS)).slice(0, UPDATES_PER_SAMPLE);
  let counter = 0;
  const samples = await repeatAsync(async () => {
    counter += 1;
    const start = performance.now();
    for (const [index, rowUid] of rows.entries()) {
      await client.db.update(TODOS, rowUid, edit(field, counter, index));
    }
    return performance.now() - start;
  }, config.budget);
  return throughput(
    {
      id,
      group: GROUP,
      label,
      note: `${UPDATES_PER_SAMPLE} updates per sample across distinct rows of a ${UPDATE_DATASET_ROWS}-row offline device; each update is one writer slot and one durable commit`,
    },
    UPDATES_PER_SAMPLE,
    samples,
  );
}

async function backlogUpdateThroughput(config: BenchConfig, backlog: number): Promise<CaseResult> {
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    await using client = await offlineDevice(`local-backlog-${backlog}-${sample}`);
    const rows = await seedRows(client.db, 1);
    const rowUid = rows[0];
    if (rowUid === undefined) throw new Error("the backlog device created no row");
    for (let index = 0; index < backlog; index += 1) {
      await client.db.update(TODOS, rowUid, { done: index % 2 === 0 });
    }
    const start = performance.now();
    for (let index = 0; index < BACKLOG_UPDATES_PER_SAMPLE; index += 1) {
      await client.db.update(TODOS, rowUid, { title: `title ${sample}-${index}` });
    }
    const elapsed = performance.now() - start;
    const expected = backlog + BACKLOG_UPDATES_PER_SAMPLE + 1;
    if (client.db.status().pendingIntentCount !== expected) {
      throw new Error(
        `the backlog device holds ${client.db.status().pendingIntentCount} intents, expected ${expected}`,
      );
    }
    return elapsed;
  }, config.budget);
  return throughput(
    {
      id: `local.update.offline.${backlog}intents`,
      group: GROUP,
      label: `Local update with ${backlog.toLocaleString("en-US")} unsent intents queued`,
      note: `${BACKLOG_UPDATES_PER_SAMPLE} updates per sample to one field of one row, behind ${backlog} unsettled local transactions on an offline device`,
    },
    BACKLOG_UPDATES_PER_SAMPLE,
    samples,
  );
}

function edit(field: MeasuredField, counter: number, index: number): Partial<TodoFields> {
  if (field === "notes") return { notes: `${notesFor(index)}\nedit ${counter}` };
  return { title: `title ${counter}-${index}` };
}
