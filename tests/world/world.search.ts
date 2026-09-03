/**
 * Goal-directed, coverage-guided search for a named world-model witness.
 *
 * The witness sweep cannot assemble some states (e.g. §3.20's retry budget
 * running out). Point `searchToward` at a witness name; it produces a
 * replayable draw list or reports it could not within the budget. On-demand:
 *
 *     pnpm run search w_quarantine_retry_exhausted 180
 *     pnpm run search <target> [seconds] [seed]
 *
 * Bug-finding (any §8 / trace-theorem violation, no named target) is
 * `world.fuzz.ts` / `pnpm fuzz`.
 *
 * Every step checks every §8 invariant and every trace theorem, same as
 * `world.run.ts`. A violation is a third outcome and stops the search.
 *
 * Hard constraint: `worldCommandGenerator.next(world, draw)` stays a pure
 * function of `(world, draw)`. Guidance lives only in which state a draw is
 * folded against and which resulting states are retained, so every path
 * replays through `runDraws` and shrinking stays sound.
 *
 * Measured design constraints:
 *   - The behavioural descriptor must stay coarse, or every state is its own
 *     cell and nothing is re-expanded.
 *   - Depth elitism (keep the shallowest representatives per cell) is the
 *     most important knob under a wall-clock budget.
 *   - Edge novelty `(cell_before, command_kind, cell_after)` beats node
 *     novelty.
 *   - A single "best level so far" frontier poisons itself; use per-level
 *     reservoirs plus partial sampling of lower levels.
 *   - Do not combine `retryableCount` with attempt-chain length: the attempt
 *     term lets a level "improve" without the count the target is a threshold on.
 */

import { pathToFileURL } from "node:url";

import { ABORT_REASON_RETRY_EXHAUSTED, hasPendingDependents } from "../../packages/weftdb/src/core/client/retry.ts";
import type { Draw } from "./world.arbitraries.ts";
import { demoAuthoringConfig } from "./world.fixtures.ts";
import { quiescentSequenceHole } from "./world.invariants.ts";
import {
  CLOCK_MASK,
  committedInitialWorld,
  committedInvariants,
  committedModel,
  diversityKey,
  drawFrom,
  foldDraw,
  pathOf,
  rng,
  searchCell,
  shrinkBy,
  shrinkViolation,
  tableOf,
  type WalkEntry,
} from "./world.harness.ts";
import { initialHistory, type WorldHistoryFailure } from "./world.history.ts";
import { formatRun, runDraws } from "./world.run.ts";
import { formatCommand, type WorldInvariantFailure, type WorldState } from "./world.ts";

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

/**
 * A goal. Same shape as `world.test.ts`'s `Witness.hit`, so a witness can be
 * handed to the search unchanged. The `beyondSweep` witnesses import their
 * predicates from `BEYOND_SWEEP_TARGETS` below.
 */
export interface SearchTarget {
  readonly name: string;
  readonly detail: string;
  readonly hit: (world: WorldState) => boolean;
  /**
   * Staging ordinal: a monotone "how close is this state" integer. Optional;
   * `retryableDepth` is the fallback.
   *
   * Unlike `searchCell` (a coverage metric that must not know the answer),
   * a staging ordinal is part of the question and may name progress toward
   * the goal, including enum members.
   */
  readonly level?: (world: WorldState) => number;
}

/**
 * Witnesses the sweep declares it cannot reach.
 *
 * `world.test.ts` marks these `beyondSweep` and imports the predicates from
 * here, so the search and the sweep cannot ask different questions about
 * the same name.
 *
 * Under the committed config (`clientRetryLimit` 2, strictly below
 * `maxRetryableReceiptsPerSlot` 3) only the first is reachable through a
 * conforming client: §3.20 declines before §3.11's ceiling is charged
 * (§3.10). The others stay pointable-at so "searched and unreachable" is
 * distinct from "never asked".
 *
 * `w_writer_sequence_wedge` names a state `inv_converged` forbids, so a search
 * that gets there returns a violation and not a hit. Pointing at it is how a
 * liveness break too deep for a fuzz run to stumble into becomes a replayable
 * draw list.
 */
export const BEYOND_SWEEP_TARGETS: Readonly<Record<string, SearchTarget>> = {
  w_quarantine_retry_exhausted: {
    name: "w_quarantine_retry_exhausted",
    detail:
      "§3.20's budget ran out and the intent was quarantined retry_exhausted: the client-side end of the retry ladder",
    level: retryLadderDepth,
    hit: (w) =>
      Object.values(w.clients).some((c) =>
        Object.values(c.durable.quarantine).some((q) => q.reason === "retry_exhausted"),
      ),
  },
  w_writer_sequence_wedge: {
    name: "w_writer_sequence_wedge",
    detail:
      "§2.3's wedge: a client consumed a device_txn_seq of its current writer, the relay never terminalized it, and no record holds it any more, so every later slot is refused missing_predecessor for as long as that writer lives",
    level: writerSequenceWedgeDepth,
    hit: (w) => quiescentSequenceHole(w) !== null,
  },
  w_relay_retry_cap: {
    name: "w_relay_retry_cap",
    detail: "§3.11's structural ceiling terminalized an attempt (protocol_retry_cap_exceeded): the relay-side end",
    // Must be `retryableDepth`: this is the target the relay's per-slot
    // retryable count thresholds; the client-ladder target above is not.
    level: retryableDepth,
    hit: (w) =>
      Object.values(w.relay.receipts).some(
        (r) => r.outcome.kind === "rejected" && r.outcome.disposition === "protocol_retry_cap_exceeded",
      ),
  },
};

// ---------------------------------------------------------------------------
// The staging ordinal
// ---------------------------------------------------------------------------

/**
 * How many retryable receipts the deepest open slot currently holds
 * (§3.11 `retryableCount`).
 *
 * Default staging ordinal: both ends of the retry ladder: §3.20's client
 * budget and §3.11's relay ceiling: are thresholds on this count. A pure
 * cardinality, never an enum member, so the search can aim at "deeper"
 * without being aimed at the answer. Do not combine with attempt-chain
 * length: that term lets the level improve without the count moving.
 */
export function retryableDepth(world: WorldState): number {
  let rc = 0;
  for (const writer of Object.values(world.relay.writers)) {
    if (writer.openSlot !== null) {
      rc = Math.max(rc, writer.openSlot.retryableCount);
    }
  }
  return rc;
}

/**
 * §3.20's ladder, staged. The ordinal for `w_quarantine_retry_exhausted`.
 *
 * Climb the client's retry counters. Under the committed config §3.20
 * declines first, so driving the relay count (`retryableDepth`) to the
 * ceiling never produces a quarantine.
 *
 * `abortSlot` tests `rebaseAttempts` and `skewAttempts` separately (a chain
 * alternating merge_required and clock_skew advances neither to the limit),
 * so the ladder is the larger of the two, plus four rungs the counter
 * cannot see:
 *
 *   0..L   the client's retry counter, L = clientRetryLimit
 *   L+1    an exhausted slot is abort-eligible: retryable, and no unresolved
 *          PENDING dependent (§3.19: abort waits, or refs are re-pointed)
 *   L+2    §3.19's abort is authored onto the slot
 *   L+3    the relay stored the abort's terminal receipt
 *   L+4    (the target) §5.5's cursor caught up and the intent was quarantined
 */
export function retryLadderDepth(world: WorldState): number {
  const limit = demoAuthoringConfig.clientRetryLimit;
  let best = 0;
  for (const client of Object.values(world.clients)) {
    for (const [id, txn] of Object.entries(client.durable.pendingTransactions)) {
      const counter = Math.min(Math.max(txn.rebaseAttempts, txn.skewAttempts), limit);
      best = Math.max(best, counter);
      if (counter >= limit && txn.slotState.kind === "retryable" && !hasPendingDependents(client.durable, id)) {
        best = Math.max(best, limit + 1);
      }
      const latest = txn.attempts[txn.attempts.length - 1];
      if (
        latest !== undefined &&
        latest.semanticBody.kind === "abort" &&
        latest.semanticBody.reason === ABORT_REASON_RETRY_EXHAUSTED
      ) {
        best = Math.max(best, limit + 2);
      }
    }
  }
  for (const receipt of Object.values(world.relay.receipts)) {
    if (receipt.outcome.kind === "aborted" && receipt.outcome.reason === ABORT_REASON_RETRY_EXHAUSTED) {
      best = Math.max(best, limit + 3);
    }
  }
  return best;
}

/**
 * The staging ordinal for `w_writer_sequence_wedge`.
 *
 * A record leaves with its slot open through §2.13's cascade, where one
 * transaction is reconciled away and a second, authored on its ops, can never
 * execute. The rungs are that assembly:
 *
 *   0    nothing
 *   1    the client holds work of its current writer
 *   2    one record names another's op PENDING (§2.13)
 *   3    the named record holds a terminal outcome that is not a commit, so
 *        §5.19 is about to reconcile it away
 *   4    a record was withdrawn and keeps its slot for §3.19's abort
 *   5    (the target) a consumed number no record holds
 *
 * Rung 4 is the shape the client core produces today, and it sits beside the
 * path to the target. Reaching 3 and then dropping the dependent is what
 * wedges the writer.
 */
export function writerSequenceWedgeDepth(world: WorldState): number {
  let best = 0;
  for (const client of Object.values(world.clients)) {
    const durable = client.durable;
    const own = Object.values(durable.pendingTransactions).filter(
      (txn) => String(txn.writerId) === String(durable.writerId),
    );
    if (own.length === 0) continue;
    best = Math.max(best, 1);
    for (const txn of own) {
      if (txn.withdrawnTo !== null) best = Math.max(best, 4);
      for (const meta of txn.opMetadata) {
        const source = meta.baseSource;
        if (source === null || source.kind !== "pending") continue;
        best = Math.max(best, 2);
        const key = String(source.localTxnRecordId);
        if (!Object.prototype.hasOwnProperty.call(durable.pendingTransactions, key)) continue;
        const slot = durable.pendingTransactions[key].slotState;
        if (slot.kind === "terminal_awaiting_cursor" && slot.receipt.outcome.kind !== "committed") {
          best = Math.max(best, 3);
        }
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// The search
// ---------------------------------------------------------------------------

interface Level {
  readonly reps: WalkEntry[];
  readonly seen: Set<string>;
}

export interface SearchOptions {
  /** Reproducibility: a run is a pure function of this and the options below. */
  readonly seed?: number;
  /** Wall-clock budget in ms. `Infinity` to bound by steps alone. */
  readonly maxMs?: number;
  /** Step budget. `Infinity` to bound by wall time alone. */
  readonly maxSteps?: number;
  /** Overrides the target's own ordinal; falls back to `retryableDepth`. */
  readonly level?: (world: WorldState) => number;
  /** Commands per rollout from a chosen frontier state. */
  readonly rolloutLength?: number;
  /** Reservoir size per level. */
  readonly levelCap?: number;
  /** Share of rollouts started from the deepest level reached. */
  readonly bestLevelShare?: number;
  /** Called once per level improvement; for a CLI progress line. */
  readonly onLevel?: (level: number, steps: number, elapsedMs: number) => void;
}

export interface SearchStats {
  readonly steps: number;
  readonly elapsedMs: number;
  readonly stepsPerSecond: number;
  /** Deepest value of the staging ordinal reached. */
  readonly bestLevel: number;
  /** Reservoir occupancy, deepest level first. */
  readonly levelSizes: readonly (readonly [number, number])[];
  readonly cells: number;
  readonly edges: number;
}

export type SearchResult =
  | {
      readonly kind: "reached";
      readonly target: string;
      /** Replays through `runDraws` from `committedInitialWorld()`. */
      readonly draws: readonly Draw[];
      /** Search steps before the hit. Distinct from the length of `draws`. */
      readonly stats: SearchStats;
    }
  | {
      /**
       * `draws` is a counterexample: replay through `runDraws` and
       * `firstFailureAt` lands on its last step.
       */
      readonly kind: "violation";
      readonly target: string;
      readonly draws: readonly Draw[];
      readonly command: string;
      readonly invariantFailures: readonly WorldInvariantFailure[];
      readonly historyFailures: readonly WorldHistoryFailure[];
      readonly stats: SearchStats;
    }
  | {
      readonly kind: "exhausted";
      readonly target: string;
      readonly reason: "time" | "steps";
      readonly stats: SearchStats;
    };

/**
 * Defaults, all measured.
 *
 * `rolloutLength` 40: long enough to complete a multi-round-trip procedure
 * from one frontier state, short enough that the budget returns to the
 * selector often.
 *
 * `levelCap` 800 with 0.15 random churn: wide enough that one poisoned
 * lineage cannot own a level.
 *
 * `bestLevelShare` 0.7: mostly the deepest level, never only it: "only it"
 * is the self-poisoning frontier.
 */
const DEFAULT_ROLLOUT_LENGTH = 40;
const DEFAULT_LEVEL_CAP = 800;
const DEFAULT_BEST_LEVEL_SHARE = 0.7;
const ELITISM_CHURN = 0.15;

/**
 * Search from `committedInitialWorld()` for a state matching `target`, checking
 * every invariant and trace theorem after every step.
 * Returns a replayable draw list, a violation with its counterexample, or
 * an exhausted budget.
 */
export function searchToward(target: SearchTarget, options: SearchOptions = {}): SearchResult {
  const seed = options.seed ?? 1;
  const maxMs = options.maxMs ?? 60_000;
  const maxSteps = options.maxSteps ?? Number.POSITIVE_INFINITY;
  const level = options.level ?? target.level ?? retryableDepth;
  const rolloutLength = options.rolloutLength ?? DEFAULT_ROLLOUT_LENGTH;
  const levelCap = options.levelCap ?? DEFAULT_LEVEL_CAP;
  const bestLevelShare = options.bestLevelShare ?? DEFAULT_BEST_LEVEL_SHARE;

  const r = rng(seed);
  const initial = committedInitialWorld();
  const root: WalkEntry = {
    world: initial,
    history: initialHistory(initial),
    node: null,
    depth: 0,
  };

  const levels = new Map<number, Level>();
  const cells = new Set<string>();
  const edges = new Set<string>();
  let bestLevel = level(initial);
  let steps = 0;
  const startedAt = Date.now();

  const stats = (): SearchStats => {
    const elapsedMs = Math.max(Date.now() - startedAt, 1);
    return {
      steps,
      elapsedMs,
      stepsPerSecond: Math.round((steps / elapsedMs) * 1000),
      bestLevel,
      levelSizes: [...levels.entries()].map(([lv, l]) => [lv, l.reps.length] as const).sort((x, y) => y[0] - x[0]),
      cells: cells.size,
      edges: edges.size,
    };
  };

  const admit = (lv: number, entry: WalkEntry, key: string): void => {
    let bucket = levels.get(lv);
    if (bucket === undefined) {
      bucket = { reps: [], seen: new Set() };
      levels.set(lv, bucket);
    }
    if (bucket.seen.has(key)) return;
    bucket.seen.add(key);
    if (bucket.reps.length < levelCap) {
      bucket.reps.push(entry);
      return;
    }
    // Depth elitism: keep the cheapest states that reach this level, with a
    // little random churn so it still drifts. Without it, representatives
    // drift deeper every generation and throughput collapses.
    let worst = 0;
    for (let i = 1; i < bucket.reps.length; i += 1) {
      if (bucket.reps[i].depth > bucket.reps[worst].depth) worst = i;
    }
    if (entry.depth < bucket.reps[worst].depth) bucket.reps[worst] = entry;
    else if (r() < ELITISM_CHURN) {
      bucket.reps[Math.floor(r() * bucket.reps.length)] = entry;
    }
  };

  cells.add(searchCell(initial));
  admit(bestLevel, root, diversityKey(initial));

  if (target.hit(initial)) {
    return { kind: "reached", target: target.name, draws: [], stats: stats() };
  }

  for (;;) {
    if (steps >= maxSteps) {
      return { kind: "exhausted", target: target.name, reason: "steps", stats: stats() };
    }
    if (Date.now() - startedAt >= maxMs) {
      return { kind: "exhausted", target: target.name, reason: "time", stats: stats() };
    }

    const occupied = [...levels.keys()];
    const chosen = r() < bestLevelShare ? bestLevel : occupied[Math.floor(r() * occupied.length)];
    const bucket = levels.get(chosen) ?? levels.get(bestLevel);
    if (bucket === undefined || bucket.reps.length === 0) {
      return { kind: "exhausted", target: target.name, reason: "steps", stats: stats() };
    }
    const start = bucket.reps[Math.floor(r() * bucket.reps.length)];

    let world = start.world;
    let history = start.history;
    let node = start.node;
    let depth = start.depth;
    let cellBefore = searchCell(world);
    let levelBefore = level(world);

    for (let k = 0; k < rolloutLength; k += 1) {
      const draw = drawFrom(r);
      const folded = foldDraw(world, history, draw);
      const { command, next, observed, invariantFailures } = folded;

      steps += 1;
      node = { parent: node, draw };
      depth += 1;

      if (invariantFailures.length > 0 || observed.failures.length > 0) {
        return {
          kind: "violation",
          target: target.name,
          draws: pathOf(node),
          command: formatCommand(command),
          invariantFailures,
          historyFailures: observed.failures,
          stats: stats(),
        };
      }

      if (target.hit(next)) {
        return {
          kind: "reached",
          target: target.name,
          draws: pathOf(node),
          stats: stats(),
        };
      }

      const cellAfter = searchCell(next);
      const nextLevel = level(next);

      const cellIsNew = !cells.has(cellAfter);
      if (cellIsNew) cells.add(cellAfter);
      const edge = `${cellBefore}>${command.kind}>${cellAfter}`;
      const edgeIsNew = !edges.has(edge);
      if (edgeIsNew) edges.add(edge);

      if (nextLevel > bestLevel) {
        bestLevel = nextLevel;
        options.onLevel?.(nextLevel, steps, Date.now() - startedAt);
      }
      if (nextLevel > levelBefore || cellIsNew || edgeIsNew) {
        admit(nextLevel, { world: next, history: observed.history, node, depth }, diversityKey(next));
      }

      world = next;
      history = observed.history;
      cellBefore = cellAfter;
      levelBefore = nextLevel;

      if ((steps & CLOCK_MASK) === 0 && Date.now() - startedAt >= maxMs) break;
      if (steps >= maxSteps) break;
    }
  }
}

/**
 * Replays a draw list through the committed runner and says whether the
 * target is reached at any step with no invariant or trace-theorem failure.
 * Every trace this module reports has been through `runDraws` first; the
 * search's own loop is not the judge.
 */
export function traceReaches(target: SearchTarget, draws: readonly Draw[]): boolean {
  const result = runDraws(committedModel, committedInvariants, committedInitialWorld(), draws, {
    stopOnFailure: false,
  });
  if (result.firstFailureAt !== -1) return false;
  return result.steps.some((step) => target.hit(step.world));
}

/**
 * Greedy delta-debugging on the draw list. Sound because the command at each
 * position is re-derived from whatever state the shortened prefix reached, so
 * deleting draws yields another valid sequence. That is what
 * `worldCommandGenerator.next` being a pure function of `(world, draw)` buys,
 * and why the search may not smuggle guidance into the fold.
 */
export function shrinkTrace(target: SearchTarget, draws: readonly Draw[]): readonly Draw[] {
  return shrinkBy((candidate) => traceReaches(target, candidate), draws);
}

export function formatSearchResult(result: SearchResult): string {
  const s = result.stats;
  const head =
    `${s.steps} steps in ${s.elapsedMs}ms (${s.stepsPerSecond}/s), ` +
    `best level ${s.bestLevel}, cells ${s.cells}, edges ${s.edges}, ` +
    `levels ${s.levelSizes.map(([lv, n]) => `${lv}:${n}`).join(" ")}`;
  switch (result.kind) {
    case "reached":
      return (
        `REACHED ${result.target} after ${head}\n` +
        `path ${result.draws.length} draws\n` +
        `DRAWS: ${JSON.stringify(result.draws)}`
      );
    case "violation":
      return (
        `VIOLATION while hunting ${result.target} after ${head}\n` +
        `by ${result.command}\n` +
        [
          ...result.invariantFailures.map((f) => `  INVARIANT ${f.name}: ${f.detail}`),
          ...result.historyFailures.map((f) => `  TRACE ${f.name}: ${f.detail}`),
        ].join("\n") +
        `\npath ${result.draws.length} draws\nDRAWS: ${JSON.stringify(result.draws)}`
      );
    default:
      return `NOT REACHED (${result.reason} budget) ${result.target} after ${head}`;
  }
}

function main(argv: readonly string[]): void {
  const name = argv[0] ?? "w_quarantine_retry_exhausted";
  const seconds = Number(argv[1] ?? 60);
  const seed = Number(argv[2] ?? 1);
  const target = BEYOND_SWEEP_TARGETS[name];
  if (target === undefined) {
    console.error(`unknown target ${name}; known: ${Object.keys(BEYOND_SWEEP_TARGETS).join(", ")}`);
    process.exitCode = 2;
    return;
  }
  console.error(`searchToward ${target.name}, ${seconds}s, seed ${seed}\n  ${target.detail}`);
  const result = searchToward(target, {
    seed,
    maxMs: seconds * 1000,
    onLevel: (lv, steps, ms) => console.error(`  level ${lv} at ${steps} steps / ${ms}ms`),
  });
  console.log(formatSearchResult(result));
  if (result.kind === "violation") {
    const shrunk = shrinkViolation(result.draws);
    const replayed = runDraws(committedModel, committedInvariants, committedInitialWorld(), shrunk);
    console.log(
      `\nshrunk violation ${result.draws.length} -> ${shrunk.length} draws, ` +
        `reproduced through runDraws at step ${replayed.firstFailureAt}\n` +
        `${formatRun(replayed)}\n\nDRAWS: ${JSON.stringify(shrunk)}`,
    );
    process.exitCode = 1;
    return;
  }
  if (result.kind !== "reached") {
    process.exitCode = 1;
    return;
  }
  console.error(`  verifying and shrinking ${result.draws.length} draws...`);
  if (!traceReaches(target, result.draws)) {
    console.error("  REPLAY DISAGREED with the search: this is a harness bug");
    process.exitCode = 3;
    return;
  }
  const shrunk = shrinkTrace(target, result.draws);
  console.log(
    `\nshrunk ${result.draws.length} -> ${shrunk.length} draws, replay verified\n` +
      `SHRUNK: ${JSON.stringify(shrunk)}\n\nTABLE:\n${tableOf(shrunk)}`,
  );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
