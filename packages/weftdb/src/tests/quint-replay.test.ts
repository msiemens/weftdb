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
 *     not failed, when `quint` is unavailable.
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
} from "./quint-translate.ts";
import { quintReplayInitialWorld } from "./quint-translate.ts";
import { replayQuintTrace, summarizeCoverage } from "./quint-replay.ts";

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
  return path.resolve(here, "../../../../model");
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

describe.runIf(quintAvailable())("replayQuintTrace: real quint traces", () => {
  const cases: ReadonlyArray<{ readonly relation: "stepBenign" | "stepConflict"; readonly seed: number }> = [
    { relation: "stepBenign", seed: 1 },
    { relation: "stepBenign", seed: 2 },
    { relation: "stepConflict", seed: 1 },
    { relation: "stepConflict", seed: 2 },
  ];

  for (const { relation, seed } of cases) {
    test(`${relation} seed=${String(seed)}: translates and replays clean`, () => {
      const raw = generateItfTrace(relation, seed, 60);
      const trace = parseItfTrace(raw);
      const model = createQuintReplayModel();
      const result = replayQuintTrace(trace, { model, invariants: quintReplayInvariants });
      const summary = summarizeCoverage(result.entries);

      console.log(
        `[quint-replay] ${relation} seed=${String(seed)}: ${JSON.stringify(summary.byStatus)} ` +
          `families=${JSON.stringify(summary.byFamily)} disagreements=${String(summary.nameDisagreements.length)}`,
      );

      expect(summary.byStatus["unrecognized"] ?? 0).toBe(0);
      expect(result.invariantFailureAtStep).toBeNull();
      expect(result.historyFailureAtStep).toBeNull();
    });
  }
});

describe.runIf(!quintAvailable())("replayQuintTrace: quint not installed", () => {
  test.skip("skipped: quint binary not found on PATH", () => {});
});
