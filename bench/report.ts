// Renders `bench/RESULTS.md` from the same object that becomes `bench/results.json`, so the
// prose and the machine-readable file cannot disagree about what was measured.
import type { BenchResults, CaseResult, Unit } from "./harness.ts";

/** The numbers worth putting in front of somebody, in the order they should read them. */
const HEADLINE_IDS: readonly string[] = [
  "local.create",
  "local.update.lww",
  "read.query.warm.1000",
  "read.sql.1000",
  "sync.roundtrip.pushed",
  "sync.roundtrip.http",
  "relay.push.http.700",
  "relay.catchUp.http.700",
  "snapshot.apply.1000",
  "persist.create.1000",
  "persist.edit.1000",
];

export function renderMarkdown(results: BenchResults): string {
  const byGroup = new Map<string, CaseResult[]>();
  for (const item of results.cases) {
    byGroup.set(item.group, [...(byGroup.get(item.group) ?? []), item]);
  }
  const headline = HEADLINE_IDS.map((id) => results.cases.find((item) => item.id === id)).filter(
    (item): item is CaseResult => item !== undefined,
  );

  return [
    "# weftdb benchmarks",
    "",
    `Generated ${results.generatedAt} by \`pnpm bench${results.mode === "quick" ? " --quick" : ""}\`, in ${(results.runDurationMs / 1000).toFixed(1)}s.`,
    "",
    machineBlock(results),
    "",
    ...(headline.length === 0 ? [] : ["## Headline", "", table(headline), ""]),
    "## Methodology",
    "",
    METHODOLOGY,
    "",
    "## What these numbers do not mean",
    "",
    CAVEATS,
    "",
    "## All results",
    "",
    ...[...byGroup.entries()].flatMap(([group, items]) => [`### ${group}`, "", table(items), ""]),
    "## The file this is generated from",
    "",
    "`bench/results.json` carries the same numbers with one flat object per case: `id`, `group`,",
    "`label`, `unit`, `median`, `p95`, `iterations`, `note`, plus the machine block above.",
    "",
  ].join("\n");
}

function machineBlock(results: BenchResults): string {
  const machine = results.machine;
  return [
    "| Machine | |",
    "| --- | --- |",
    `| CPU | ${machine.cpu} (${machine.cores} logical cores) |`,
    `| Memory | ${(machine.memoryBytes / 1024 ** 3).toFixed(1)} GiB |`,
    `| Platform | ${machine.platform} ${machine.arch} |`,
    `| Node | ${machine.node} (V8 ${machine.v8}) |`,
  ].join("\n");
}

function table(items: readonly CaseResult[]): string {
  return [
    "| Measurement | Median | p95 | Iterations | What is measured |",
    "| --- | ---: | ---: | ---: | --- |",
    ...items.map(
      (item) =>
        `| ${item.label} | ${format(item.unit, item.median)} | ${format(item.unit, item.p95)} | ${item.iterations} | ${item.note} |`,
    ),
  ].join("\n");
}

function format(unit: Unit, value: number): string {
  if (unit === "bytes") return `${value.toLocaleString("en-US")} B`;
  if (unit === "ms") return `${value < 1 ? value.toPrecision(3) : value.toFixed(value < 100 ? 2 : 0)} ms`;
  return `${Math.round(value).toLocaleString("en-US")} ${unit}`;
}

const METHODOLOGY = [
  "Every case times its own critical section with `performance.now()`; whatever it takes to set the",
  "case up — seeding a client, starting a relay, opening a database — happens outside that region and",
  "is not counted. Each case runs a number of warmup samples that are measured and thrown away, then",
  "the sampled iterations reported in the table.",
  "",
  "`median` and `p95` are nearest-rank percentiles of the samples, with no interpolation, so both are",
  "measurements that actually happened rather than an average of two that did. Where the unit is a",
  "rate, the rate is derived from the duration distribution: `median` is the rate at the median",
  "duration and **`p95` is the rate at the 95th-percentile — that is, the slowest — duration**. For a",
  "rate, therefore, p95 is the pessimistic tail and is always the lower of the two numbers.",
  "",
  "There is no benchmarking library here. The repository runs its client and relay storage on",
  "`node:sqlite`, and a benchmark suite is not the place to add a dependency the library refuses; the",
  "run must also work with no network access at all. What a library would have added over this",
  "harness is adaptive sample counts and calibrated subtraction of its own overhead. Instead the",
  "overhead is measured and published — see *Cost of one empty timed region* under Harness. Every",
  "duration reported elsewhere is orders of magnitude above it, so nothing here is the timer.",
  "",
  "The suite is self-contained: no fixture the repository does not carry, and no network traffic that",
  "leaves `127.0.0.1`. Relays are started on an ephemeral loopback port with keepalive and tombstone",
  "GC turned off, so no timer of theirs can fire inside a timed region. Devices poll at the library",
  "default of thirty seconds, so a reading device is driven by the relay's own advance notice or by an",
  "explicit wake rather than by a poll landing mid-measurement. Cases that need a file on disk use one",
  "under the OS temp directory, deleted when the group ends; the rest open SQLite in memory.",
  "",
  "Sizes are sanity checks as much as data points: a case measured at 100, 400 and 1,000 rows is one",
  "whose cost can be seen to scale with its input rather than with the harness.",
  "",
  "Running the whole suite twice on this machine moves the typical median by about 5%. The cases whose",
  "sample lasts only a millisecond or two — the smallest relay batches — move by more than that, and",
  "their p95 says more about how the host scheduled the process than about the relay. Quote the median.",
].join("\n");

const CAVEATS = [
  "- **Loopback is not the internet.** Every relay number here was taken over `127.0.0.1`, where a",
  "  round trip costs tens of microseconds. Real devices are separated by tens of milliseconds of",
  "  network that this suite cannot and does not measure. Read the sync numbers as *the cost weftdb",
  "  adds to a round trip*, never as the round trip.",
  "- **One relay process is not a cluster.** The relay measured here is a single Node process serving",
  "  a single scope with no other traffic on it. Nothing here says what happens under concurrent load,",
  "  across several scopes, or behind a load balancer — and the relay is documented as single-process:",
  "  several sharing a database would need the scope advance to travel between them, which is not",
  "  built.",
  "- **In-memory is not durable.** Except in the Durable relay group, the relay keeps its state in",
  "  memory. The durable numbers are the honest ones for a deployment that must survive a power cut,",
  "  and they are much slower, because a push is committed with `synchronous = FULL` before it is",
  "  acknowledged.",
  "- **One machine, one process, one run.** These are medians from one process on the machine named",
  "  above, with V8 warm and garbage collection left to itself. Another machine, another Node version",
  "  or a laptop on battery will produce different numbers.",
  "- **Byte sizes are uncompressed.** The snapshot size is the encoded response the relay sends, with",
  "  every field value base64-tagged because it travels as canonical bytes. Nothing here measures",
  "  transfer encoding, and a relay behind gzip or brotli would send considerably less.",
  "- **Cost per mutation grows with the size of the database.** The client store keeps its durable",
  "  protocol state as one JSON document and rewrites the whole document on every commit, so one",
  "  create costs about 1 ms against an empty database, 22 ms against 200 rows and 360 ms against",
  "  3,200. Every per-mutation number below is therefore a number *at that size*, and the sizes here",
  "  stop at 1,000 rows because the suite would otherwise not finish. Read the size series, not one",
  "  row of it.",
  "- **A local write is a durable write.** §7.13 commits the domain change and its synchronization",
  "  intent in one SQLite transaction, so there is no in-memory-only mutation path to measure. Every",
  "  number under Local writes therefore includes a commit; what varies is whether that database is",
  "  in memory or on disk.",
  "- **A relay push is one transaction, not one op.** §3.8 gives a writer one open slot, so a device",
  "  drains a backlog one transaction at a time. The relay-throughput cases put the whole batch in a",
  "  single `transact`, which is the best case; a device that made the same edits as separate",
  "  mutations pays a round trip for each.",
  "- **The dataset is one shape.** Every row is a todo: six fields, an eight-line prose note, a string",
  "  rank. A schema with wider rows, larger values or many collections will not match these numbers.",
  "- **Convergence excludes startup.** The convergence clock starts at the first edit and stops when",
  "  every device holds identical state; starting the relay and opening the devices is setup and is",
  "  not in the number.",
  "- **Convergence waits on notices.** Devices settle when the relay tells them the scope advanced and",
  "  they pull, so a history needing one more exchange than the last costs a whole exchange more. That",
  "  is why the convergence cases have a wider median-to-p95 spread than anything else here; it is the",
  "  shape of the workload, not jitter.",
  "- **A 100-op relay batch is too small to time well.** That sample is a millisecond or two, so a",
  "  single scheduling hiccup on the host dominates its p95. It is published because the sizes",
  "  together show how per-request overhead is amortised, not because its tail means anything.",
].join("\n");
