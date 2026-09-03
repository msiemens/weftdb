/**
 * Bridge between the Quint model (`model/weft.qnt`) and the world simulator
 * (notes/quint-design.md). Two suites:
 *
 *   - Translator unit tests: synthetic ITF states, no `quint` binary
 *     required. Cover the `noRelay` misattribution (§1 Uncertainty) and the
 *     delete/restore disambiguation.
 *   - Replay integration test: shells out to `quint run --mbt --out-itf`
 *     when the binary is on PATH, translates the result, and replays it
 *     through `WorldModel.step` / `checkInvariants` / `stepHistory`. Skipped,
 *     not failed, when `quint` is unavailable, unless `WEFT_QUINT_REQUIRED`
 *     says otherwise. `WEFT_QUINT_SEEDS`, `WEFT_QUINT_TRACES`, and
 *     `WEFT_QUINT_STEPS` widen the sample beyond CI's default.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

import type { ItfValue, QuintItfState } from "./quint-itf.ts";
import { parseItfTrace } from "./quint-itf.ts";
import {
  classifyStep,
  createQuintReplayModel,
  quintReplayInvariants,
  translateQuintStep,
  QuintRowRegistry,
  type TranslateStatus,
} from "./quint-translate.ts";
import { quintReplayInitialWorld } from "./quint-translate.ts";
import { replayQuintTrace, summarizeCoverage, type CoverageSummary } from "./quint-replay.ts";

// ===========================================================================
// Synthetic ITF states, built by hand so the translator unit tests need no
// `quint` binary.
// ===========================================================================

function some(value: ItfValue): { readonly some: true; readonly value: ItfValue } {
  return { some: true, value };
}

function state(
  index: number,
  actionTaken: string,
  picks: Record<string, { readonly some: boolean; readonly value: ItfValue }>,
  vars: Record<string, ItfValue>,
): QuintItfState {
  return { index, actionTaken, picks, vars };
}

function clientsMap(entries: ReadonlyArray<readonly [string, ItfValue]>): ItfValue {
  return { kind: "map", entries };
}

function rowRef(table: string, creator: number, cseq: number): ItfValue {
  return { kind: "record", fields: { table, creator, cseq } };
}

describe("classifyStep: the noRelay hazard (notes/quint-design.md §1 Uncertainty)", () => {
  test("a clientTxnCreateP-shaped step named 'noRelay' resolves to authoring_create, and the disagreement is recorded", () => {
    const prev = state(0, "init", {}, { clients: clientsMap([]) });
    const cur = state(
      1,
      "noRelay",
      {
        cid: some("c2"),
        tbl: some("t"),
        f: some("notes"),
        v: some("b"),
        wall: some(1000),
      },
      { clients: clientsMap([]) },
    );
    const classification = classifyStep(prev, cur);
    expect(classification.family).toBe("authoring_create");
    expect(classification.nameDisagreement).not.toBeNull();
    expect(classification.nameDisagreement?.actionTaken).toBe("noRelay");
    expect(classification.nameDisagreement?.shapeFamily).toBe("authoring_create");
  });

  test("a clientTxnSetP-shaped step named 'noRelay' resolves to authoring_set", () => {
    const prev = state(0, "init", {}, { clients: clientsMap([]) });
    const cur = state(
      1,
      "noRelay",
      {
        cid: some("c1"),
        row: some(rowRef("t", 1, 1)),
        f: some("title"),
        v: some("a"),
        wall: some(1000),
      },
      { clients: clientsMap([]) },
    );
    const classification = classifyStep(prev, cur);
    expect(classification.family).toBe("authoring_set");
    expect(classification.nameDisagreement?.actionTaken).toBe("noRelay");
  });

  test("a correctly named relayHandlePull step is not flagged as a disagreement", () => {
    const prev = state(0, "init", {}, { clients: clientsMap([]) });
    const cur = state(
      1,
      "relayHandlePull",
      { cid: some("c3"), q: some({ kind: "record", fields: { from: "c2", requestId: 2 } }) },
      { clients: clientsMap([]) },
    );
    const classification = classifyStep(prev, cur);
    expect(classification.family).toBe("deliver_pull");
    expect(classification.nameDisagreement).toBeNull();
  });

  test("an unrecognized name with an unrecognized shape is reported, not silently guessed", () => {
    const prev = state(0, "init", {}, { clients: clientsMap([]) });
    const cur = state(1, "someBrandNewAction", { cid: some("c1"), zzz: some(1) }, { clients: clientsMap([]) });
    const classification = classifyStep(prev, cur);
    expect(classification.family).toBe("unrecognized");
  });
});

describe("classifyStep: delete vs restore disambiguation", () => {
  function clientWithShadowRow(live: boolean): ItfValue {
    return {
      kind: "record",
      fields: {
        shadowRows: {
          kind: "map",
          entries: [[rowRef("t", 1, 1), { kind: "record", fields: { live } }]],
        },
      },
    };
  }

  test("a live shadow row resolves to authoring_delete", () => {
    const prev = state(0, "init", {}, { clients: clientsMap([["c1", clientWithShadowRow(true)]]) });
    const cur = state(
      1,
      "clientTxnDelete",
      { cid: some("c1"), row: some(rowRef("t", 1, 1)), wall: some(1000) },
      { clients: clientsMap([]) },
    );
    expect(classifyStep(prev, cur).family).toBe("authoring_delete");
  });

  test("a dead shadow row resolves to authoring_restore", () => {
    const prev = state(0, "init", {}, { clients: clientsMap([["c1", clientWithShadowRow(false)]]) });
    const cur = state(
      1,
      "clientTxnRestore",
      { cid: some("c1"), row: some(rowRef("t", 1, 1)), wall: some(1000) },
      { clients: clientsMap([]) },
    );
    expect(classifyStep(prev, cur).family).toBe("authoring_restore");
  });
});

describe("classifyStep: out-of-scope ts* scaffolding", () => {
  test("tsClientForgeAttempt is out_of_scope, never translated", () => {
    const prev = state(0, "init", {}, { clients: clientsMap([]) });
    const cur = state(1, "tsClientForgeAttempt", { cid: some("c1"), d: some(1) }, { clients: clientsMap([]) });
    expect(classifyStep(prev, cur).family).toBe("out_of_scope_ts");
  });
});

describe("translateQuintStep: authoring_create", () => {
  test("an unmapped field (label) is untranslatable, not silently dropped or substituted", () => {
    const model = createQuintReplayModel();
    const world = quintReplayInitialWorld(model);
    const registry = new QuintRowRegistry();
    const prev = state(
      0,
      "init",
      {},
      { clients: clientsMap([["c1", { kind: "record", fields: { writerId: 1, nextRowSeq: 1 } }]]) },
    );
    const cur = state(
      1,
      "noRelay",
      { cid: some("c1"), tbl: some("t"), f: some("label"), v: some("a"), wall: some(1000) },
      { clients: clientsMap([]) },
    );
    const classification = classifyStep(prev, cur);
    const outcome = translateQuintStep(world, registry, prev, cur, classification);
    expect(outcome.status).toBe("untranslatable");
    expect(outcome.commands).toHaveLength(0);
  });

  test("a mapped field builds one local_mutation command targeting the world's fixed table", () => {
    const model = createQuintReplayModel();
    const world = quintReplayInitialWorld(model);
    const registry = new QuintRowRegistry();
    const prev = state(
      0,
      "init",
      {},
      { clients: clientsMap([["c1", { kind: "record", fields: { writerId: 1, nextRowSeq: 1 } }]]) },
    );
    const cur = state(
      1,
      "noRelay",
      { cid: some("c1"), tbl: some("t"), f: some("title"), v: some("alpha"), wall: some(1000) },
      { clients: clientsMap([]) },
    );
    const classification = classifyStep(prev, cur);
    const outcome = translateQuintStep(world, registry, prev, cur, classification);
    expect(outcome.status).toBe("translated");
    expect(outcome.commands).toHaveLength(1);
    expect(outcome.registerRowAfter).toBeDefined();
  });
});

describe("translateQuintStep: authoring_set on an unknown row", () => {
  test("a row never registered by a prior create is untranslatable", () => {
    const model = createQuintReplayModel();
    const world = quintReplayInitialWorld(model);
    const registry = new QuintRowRegistry();
    const prev = state(0, "init", {}, { clients: clientsMap([]) });
    const cur = state(
      1,
      "noRelay",
      { cid: some("c1"), row: some(rowRef("t", 999, 999)), f: some("title"), v: some("a"), wall: some(1000) },
      { clients: clientsMap([]) },
    );
    const classification = classifyStep(prev, cur);
    const outcome = translateQuintStep(world, registry, prev, cur, classification);
    expect(outcome.status).toBe("untranslatable");
  });
});

// ===========================================================================
// Replay integration test: real `quint run --mbt --out-itf` output, when the
// binary is present.
// ===========================================================================

function quintAvailable(): boolean {
  try {
    execFileSync("quint", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function modelDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../model");
}

function generateItfTrace(stepRelation: "stepBenign" | "stepConflict", seed: number, maxSteps: number): unknown {
  const dir = mkdtempSync(path.join(tmpdir(), "quint-replay-"));
  const outPath = path.join(dir, "trace.itf.json");
  try {
    execFileSync(
      "quint",
      [
        "run",
        "weft.qnt",
        "--main=weftSmall",
        `--step=${stepRelation}`,
        "--invariant=allInvariants",
        `--max-steps=${String(maxSteps)}`,
        "--max-samples=1",
        `--seed=${String(seed)}`,
        "--mbt",
        "--out-itf",
        outPath,
      ],
      { cwd: modelDir(), stdio: "ignore" },
    );
    return JSON.parse(readFileSync(outPath, "utf8")) as unknown;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseRequiredPositiveInt(name: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name}="${raw}" is not a positive integer`);
  return n;
}

function parsePositiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  return parseRequiredPositiveInt(name, raw);
}

function parseSeeds(raw: string | undefined, fallback: readonly number[]): readonly number[] {
  if (raw === undefined || raw === "") return fallback;
  return raw.split(",").map((entry) => parseRequiredPositiveInt("WEFT_QUINT_SEEDS", entry.trim()));
}

const STEP_RELATIONS = ["stepBenign", "stepConflict"] as const;
const BASE_SEEDS = parseSeeds(process.env["WEFT_QUINT_SEEDS"], [1, 2]);
const TRACES_PER_SEED = parsePositiveInt("WEFT_QUINT_TRACES", process.env["WEFT_QUINT_TRACES"], 1);
const MAX_STEPS = parsePositiveInt("WEFT_QUINT_STEPS", process.env["WEFT_QUINT_STEPS"], 60);
const QUINT_REQUIRED = process.env["WEFT_QUINT_REQUIRED"] === "1" || process.env["WEFT_QUINT_REQUIRED"] === "true";

const MIN_TRANSLATED_STEPS_PER_TRACE = 5;
const MIN_AGGREGATE_TRANSLATED_RATIO: Readonly<Record<(typeof STEP_RELATIONS)[number], number>> = {
  stepBenign: 0.3,
  stepConflict: 0.15,
};

function aggregateStatus(summaries: readonly CoverageSummary[], status: TranslateStatus): number {
  return summaries.reduce((total, summary) => total + (summary.byStatus[status] ?? 0), 0);
}

if (quintAvailable()) {
  describe("replayQuintTrace: real quint traces", () => {
    const coverageByRelation: Record<(typeof STEP_RELATIONS)[number], CoverageSummary[]> = {
      stepBenign: [],
      stepConflict: [],
    };

    for (const relation of STEP_RELATIONS) {
      for (const baseSeed of BASE_SEEDS) {
        for (let traceIndex = 0; traceIndex < TRACES_PER_SEED; traceIndex += 1) {
          const quintSeed = baseSeed * 1000 + traceIndex;
          test(`${relation} seed=${String(baseSeed)} trace=${String(traceIndex)}: translates and replays clean`, () => {
            const raw = generateItfTrace(relation, quintSeed, MAX_STEPS);
            const trace = parseItfTrace(raw);
            const model = createQuintReplayModel();
            const result = replayQuintTrace(trace, { model, invariants: quintReplayInvariants });
            const summary = summarizeCoverage(result.entries);
            coverageByRelation[relation].push(summary);

            console.log(
              `[quint-replay] ${relation} seed=${String(baseSeed)} trace=${String(traceIndex)}: ` +
                `${JSON.stringify(summary.byStatus)} families=${JSON.stringify(summary.byFamily)} ` +
                `disagreements=${String(summary.nameDisagreements.length)}`,
            );

            expect(summary.byStatus["unrecognized"] ?? 0).toBe(0);
            expect(result.invariantFailureAtStep).toBeNull();
            expect(result.historyFailureAtStep).toBeNull();
            expect(summary.byStatus["translated"] ?? 0).toBeGreaterThanOrEqual(MIN_TRANSLATED_STEPS_PER_TRACE);
          });
        }
      }
    }

    for (const relation of STEP_RELATIONS) {
      test(`${relation}: the run's pooled translated ratio holds the floor`, () => {
        const summaries = coverageByRelation[relation];
        const translated = aggregateStatus(summaries, "translated");
        const partial = aggregateStatus(summaries, "partial");
        const untranslatable = aggregateStatus(summaries, "untranslatable");
        const denominator = translated + partial + untranslatable;
        const ratio = denominator === 0 ? 0 : translated / denominator;

        console.log(
          `[quint-replay] ${relation} pooled over ${String(summaries.length)} traces: ` +
            `translated=${String(translated)} partial=${String(partial)} untranslatable=${String(untranslatable)} ` +
            `ratio=${ratio.toFixed(3)}`,
        );

        expect(summaries.length).toBe(BASE_SEEDS.length * TRACES_PER_SEED);
        expect(ratio).toBeGreaterThanOrEqual(MIN_AGGREGATE_TRANSLATED_RATIO[relation]);
      });
    }
  });
} else if (QUINT_REQUIRED) {
  describe("replayQuintTrace: quint required but not found", () => {
    test("WEFT_QUINT_REQUIRED is set, but the quint binary was not found on PATH", () => {
      throw new Error("WEFT_QUINT_REQUIRED is set, but the quint binary was not found on PATH");
    });
  });
} else {
  describe("replayQuintTrace: quint not installed", () => {
    test.skip("skipped: quint binary not found on PATH", () => {});
  });
}
