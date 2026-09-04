import { diff3 } from "../../packages/weftdb/src/client/diff3.ts";
import { TODOS, benchToken, seedRows, startInProcessRelay, waitForSettled, readyClient } from "../fixtures.ts";
import {
  consume,
  repeat,
  repeatAsync,
  throughput,
  type BenchConfig,
  type BenchGroup,
  type CaseResult,
} from "../harness.ts";

const GROUP = "Merge";

const MERGES_PER_SAMPLE = 2_000;
const WRITES_PER_SAMPLE = 500;
const DOCUMENT_LINES = 20;

export const merge: BenchGroup = {
  name: GROUP,
  run: async (config: BenchConfig): Promise<readonly CaseResult[]> => [
    diff3Case(config, "disjoint"),
    diff3Case(config, "conflicting"),
    await lwwFieldWrite(config),
  ],
};

function diff3Case(config: BenchConfig, kind: "disjoint" | "conflicting"): CaseResult {
  const base = document();
  const local = replaceLine(base, 3, "the local device rewrote this line");
  const remote = replaceLine(base, kind === "disjoint" ? 12 : 3, "the remote device rewrote this line");
  const samples = repeat(() => {
    const start = performance.now();
    for (let index = 0; index < MERGES_PER_SAMPLE; index += 1) consume(diff3(base, local, remote).value.length);
    return performance.now() - start;
  }, config.budget);
  const conflicted = diff3(base, local, remote).conflicted;
  if (conflicted !== (kind === "conflicting")) throw new Error(`the ${kind} diff3 case did not merge as described`);
  return throughput(
    {
      id: `merge.diff3.${kind}`,
      group: GROUP,
      label: `diff3 prose merge, ${kind} edits`,
      note: `${DOCUMENT_LINES}-line document, one line changed on each side, ${MERGES_PER_SAMPLE} merges per sample`,
    },
    MERGES_PER_SAMPLE,
    samples,
  );
}

async function lwwFieldWrite(config: BenchConfig): Promise<CaseResult> {
  let sample = 0;
  const samples = await repeatAsync(async () => {
    sample += 1;
    const relay = startInProcessRelay(1);
    await using client = await readyClient({
      file: ":memory:",
      namespace: `merge-lww-${sample}`,
      relay: relay.transport(benchToken(0)),
      token: benchToken(0),
    });
    const rows = await seedRows(client.db, 1);
    const rowUid = rows[0];
    if (rowUid === undefined) throw new Error("the merge device created no row");
    await waitForSettled(client.db);
    await client.db.setOnline(false);
    await client.db.transact(async (tx) => {
      for (let index = 0; index < WRITES_PER_SAMPLE; index += 1) {
        await tx.set(TODOS, rowUid, "title", `title ${sample}-${index}`);
      }
    });
    const start = performance.now();
    await client.db.setOnline(true);
    await waitForSettled(client.db);
    const elapsed = performance.now() - start;
    const relayFields = await relay.store.readSnapshot((state) =>
      Object.values(state.scopes).reduce((total, scope) => total + Object.keys(scope.fields).length, 0),
    );
    if (relayFields === 0) throw new Error("no field reached the relay");
    return elapsed;
  }, config.relayBudget);

  return throughput(
    {
      id: "merge.lww.relayField",
      group: GROUP,
      label: "Last-writer-wins field write through the relay",
      note: `${WRITES_PER_SAMPLE} ordered writes to one register in one attempt, pushed to an in-process relay and timed until the client has settled the receipt; no serialization and no socket`,
    },
    WRITES_PER_SAMPLE,
    samples,
  );
}

function document(): string {
  return Array.from(
    { length: DOCUMENT_LINES },
    (_unused, line) => `line ${line}: what the note said before either device touched it`,
  ).join("\n");
}

function replaceLine(text: string, line: number, replacement: string): string {
  const lines = text.split("\n");
  lines[line] = replacement;
  return lines.join("\n");
}
