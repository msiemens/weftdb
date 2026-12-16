/**
 * Coverage-guided fuzzer for the world model.
 *
 * Hunts any §8 invariant or trace theorem violation without naming witnesses.
 * The archive `fuzzCell` holds every axis the descriptor can see (retryable
 * count, quarantine, ungrounded epoch, in-flight traffic, live session,
 * open carriers, ...) as a cell the search can return to. Independent random
 * traces (`world.test.ts`'s sweep) cannot.
 *
 * A quiet `restart_client` is a branch, not a wasted climb: `fuzzCell`
 * splits "session live" from "session gone, in-flight kept" so §8.11 is
 * reachable from a retained post-restart seed.
 *
 * Archive: one shortest path per cell, hard cap on occupied cells. Energy
 * is per-retryable-bin (the same shape as `searchToward`'s levels): most
 * rollouts start from the deepest occupied rung, preferring shallow
 * snapshots in that bin. Inverse-expand is a minority slice so new cells
 * cannot starve a climb.
 *
 * At the cap, a new cell replaces a snapshot in the most populous bin
 * below the current retryable peak (deepest first). Unexpanded cells are
 * eligible: under a cap, immortal `expands === 0` fills the archive with
 * untouched handshake and evicts every seed that was actually walked
 * (`expands` max 0, thousands of evictions/s). Rare peak tails (a handful
 * of stalled / quarantine / held / extra-ungrounded cells) stay. The
 * common `restartInFlight` bit does not — it was "frontier" for most of
 * the archive. The cell currently being rolled out is never the victim.
 *
 * `retryableCount` is a depth signal, not the fuzzer's goal. The goal is
 * any §8 / trace-theorem violation. `pnpm run search` hunts named rungs.
 *
 *     pnpm fuzz              # 60s, seed 1
 *     pnpm fuzz [seconds] [seed] [--campaign retry|broad] [--corpus <file>]
 *
 * The retry campaign favors the deepest retryable bin. The broad campaign
 * lowers that preference and alternates between live-session and
 * no-session-with-in-flight-traffic cells.
 *
 * Named-witness hunting is `pnpm run search <target>`.
 *
 * Hard constraint: `worldCommandGenerator.next(world, draw)` stays a pure
 * function of `(world, draw)`. Guidance lives only in which states are
 * retained. Exhausting the budget without a violation is a clean run.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import type { Draw } from "./world.arbitraries.ts";
import { formatCommand, type WorldInvariant, type WorldInvariantFailure, type WorldState } from "./world.ts";
import {
  CLOCK_MASK,
  committedInitialWorld,
  committedInvariants,
  committedModel,
  drawFrom,
  foldDraw,
  fuzzCell,
  pathOf,
  type PathNode,
  rng,
  shrinkViolation,
  type WalkEntry,
} from "./world.harness.ts";
import { initialHistory, type WorldHistoryFailure } from "./world.history.ts";
import { formatRun, runDraws } from "./world.run.ts";

export interface FuzzOptions {
  /** Archive-selection campaign. Defaults to the retry-focused campaign. */
  readonly campaign?: FuzzCampaign;
  readonly seed?: number;
  readonly maxMs?: number;
  readonly maxSteps?: number;
  readonly rolloutLength?: number;
  /** Max occupied `fuzzCell`s. One snapshot each, the shortest path. */
  readonly cellCap?: number;
  readonly invariants?: readonly WorldInvariant[];
  readonly onCell?: (cells: number, steps: number, elapsedMs: number) => void;
  /** An earlier campaign's archive, replayed into this one before it starts walking. */
  readonly corpus?: FuzzCorpus;
}

/**
 * An archive as its path tree. Each node is `[parent, pick, a, b, c, d, e]`,
 * `parent` -1 for a draw from the initial world; `entries` are the nodes the
 * archive held. Paths share prefixes, so the tree is far smaller than one
 * draw list per cell, and replaying it folds each node once.
 */
export interface FuzzCorpus {
  readonly nodes: readonly (readonly number[])[];
  readonly entries: readonly number[];
  /** Hashes of every cell and every cell-to-cell edge any campaign on this corpus has reached. */
  readonly seenCells?: readonly number[];
  readonly seenEdges?: readonly number[];
}

export type FuzzCampaign = "retry" | "broad";

export interface FuzzStats {
  readonly campaign: FuzzCampaign;
  readonly steps: number;
  readonly elapsedMs: number;
  readonly stepsPerSecond: number;
  readonly cells: number;
  readonly edges: number;
  /** Cells and edges no campaign on the incoming corpus had reached. */
  readonly newCells: number;
  readonly newEdges: number;
  /** Cells and edges reached by this campaign and every one before it on the corpus. */
  readonly seenCells: number;
  readonly seenEdges: number;
  /** Retained snapshots. Equals `cells`: one shortest path per cell. */
  readonly corpus: number;
  /** Cells admitted by evicting another after `cellCap`. */
  readonly evictions: number;
  /** Diagnostic: deepest open-slot `retryableCount` seen. */
  readonly maxRetryable: number;
}

export interface FuzzBinRow {
  readonly retryable: number;
  readonly cells: number;
  readonly minDepth: number;
  readonly p50Depth: number;
  readonly maxDepth: number;
  readonly meanExpands: number;
}

export interface FuzzDiagnostics {
  readonly picks: {
    readonly bestBin: number;
    readonly otherBin: number;
    readonly inverse: number;
  };
  readonly retryableBins: readonly FuzzBinRow[];
  readonly expands: {
    readonly min: number;
    readonly p50: number;
    readonly p90: number;
    readonly max: number;
    /** Cells never chosen as a rollout seed. At cap, high zero + max 0 means walked seeds were evicted. */
    readonly zero: number;
  };
  readonly evictReasons: {
    readonly overcrowded: number;
    readonly fallback: number;
    readonly refused: number;
  };
  readonly depths: {
    readonly min: number;
    readonly p50: number;
    readonly p90: number;
    readonly max: number;
  };
  readonly frontierCells: {
    readonly retryable: number;
    readonly stalled: number;
    readonly ungrounded: number;
    readonly quarantined: number;
    readonly held: number;
    readonly restartInFlight: number;
  };
  readonly peaks: {
    readonly retryable: number;
    readonly stalled: number;
    readonly ungrounded: number;
    readonly quarantined: number;
    readonly held: number;
    readonly restartInFlight: number;
  };
}

export type FuzzResult =
  | {
      readonly kind: "violation";
      readonly draws: readonly Draw[];
      readonly command: string;
      readonly invariantFailures: readonly WorldInvariantFailure[];
      readonly historyFailures: readonly WorldHistoryFailure[];
      readonly stats: FuzzStats;
      readonly diagnostics: FuzzDiagnostics;
      readonly corpus: FuzzCorpus;
    }
  | {
      readonly kind: "exhausted";
      readonly reason: "time" | "steps";
      readonly stats: FuzzStats;
      readonly diagnostics: FuzzDiagnostics;
      readonly corpus: FuzzCorpus;
    };

/**
 * Shorter than the witness search's 40: there is no procedure to finish,
 * and returning to the selector is how under-expanded cells get energy.
 */
const DEFAULT_ROLLOUT_LENGTH = 24;
/** Bounds RAM. One world per cell; 16k is a soak, 96k was a heap. */
const DEFAULT_CELL_CAP = 16_384;
/** Same idea as `searchToward`'s `bestLevelShare`: stay on the deepest rung. */
const RETRY_BEST_BIN_SHARE = 0.65;
/** Remainder of non-inverse rollouts: a uniformly chosen occupied rung. */
const RETRY_OTHER_BIN_SHARE = 0.2;
/** Broad exploration still climbs, but does not let the deepest rung own the run. */
const BROAD_BEST_BIN_SHARE = 0.35;
const BROAD_OTHER_BIN_SHARE = 0.25;

interface CampaignPolicy {
  readonly bestBinShare: number;
  readonly otherBinShare: number;
  readonly balanceRestart: boolean;
}

const CAMPAIGN_POLICIES: Readonly<Record<FuzzCampaign, CampaignPolicy>> = {
  retry: {
    bestBinShare: RETRY_BEST_BIN_SHARE,
    otherBinShare: RETRY_OTHER_BIN_SHARE,
    balanceRestart: false,
  },
  broad: {
    bestBinShare: BROAD_BEST_BIN_SHARE,
    otherBinShare: BROAD_OTHER_BIN_SHARE,
    balanceRestart: true,
  },
};
/**
 * A peak axis is "rare" only while this many cells sit on it. Wider than
 * that it is the bulk of the archive, not a tail to protect. Boolean
 * `restartInFlight` hits this immediately.
 */
const RARE_FRONTIER = 64;

interface FrontierAxes {
  readonly retryable: number;
  readonly stalled: number;
  readonly ungrounded: number;
  readonly quarantined: number;
  readonly held: number;
  /** 1 when some client has no session and the network is non-empty. */
  readonly restartInFlight: number;
}

interface CellBucket {
  entry: WalkEntry;
  expands: number;
  axes: FrontierAxes;
}

function maxRetryableOf(world: WorldState): number {
  let rc = 0;
  for (const writer of Object.values(world.relay.writers)) {
    if (writer.openSlot !== null) {
      rc = Math.max(rc, writer.openSlot.retryableCount);
    }
  }
  return rc;
}

function frontierAxes(world: WorldState): FrontierAxes {
  let stalled = 0;
  let ungrounded = 0;
  let quarantined = 0;
  let held = 0;
  let noSession = 0;
  for (const client of Object.values(world.clients)) {
    const durable = client.durable;
    quarantined += Object.keys(durable.quarantine).length;
    held += Object.keys(durable.heldIntents).length;
    if (client.ephemeral.statusScan !== null) stalled += 1;
    if (durable.resyncRequired) stalled += 1;
    if (durable.blockedClock) stalled += 1;
    if (durable.writerEpoch === null) ungrounded += 1;
    if (client.ephemeral.sessionId === null) noSession += 1;
  }
  return {
    retryable: maxRetryableOf(world),
    stalled,
    ungrounded,
    quarantined,
    held,
    restartInFlight: noSession > 0 && world.network.length > 0 ? 1 : 0,
  };
}

function peakAxes(archive: Map<string, CellBucket>): FrontierAxes {
  let retryable = 0;
  let stalled = 0;
  let ungrounded = 0;
  let quarantined = 0;
  let held = 0;
  let restartInFlight = 0;
  for (const bucket of archive.values()) {
    const a = bucket.axes;
    if (a.retryable > retryable) retryable = a.retryable;
    if (a.stalled > stalled) stalled = a.stalled;
    if (a.ungrounded > ungrounded) ungrounded = a.ungrounded;
    if (a.quarantined > quarantined) quarantined = a.quarantined;
    if (a.held > held) held = a.held;
    if (a.restartInFlight > restartInFlight) restartInFlight = a.restartInFlight;
  }
  return { retryable, stalled, ungrounded, quarantined, held, restartInFlight };
}

function pickWeighted(
  buckets: readonly CellBucket[],
  r: () => number,
  weight: (bucket: CellBucket) => number,
): CellBucket {
  let total = 0;
  let last: CellBucket | undefined;
  for (const bucket of buckets) {
    last = bucket;
    total += weight(bucket);
  }
  if (last === undefined) {
    throw new Error("pickWeighted: empty archive");
  }
  let n = r() * total;
  for (const bucket of buckets) {
    n -= weight(bucket);
    if (n <= 0) return bucket;
  }
  return last;
}

function onRareFrontier(axes: FrontierAxes, peaks: FrontierAxes, rare: FrontierAxes): boolean {
  return (
    (rare.retryable > 0 && peaks.retryable > 0 && axes.retryable === peaks.retryable) ||
    (rare.stalled > 0 && peaks.stalled > 0 && axes.stalled === peaks.stalled) ||
    (rare.ungrounded > 0 && peaks.ungrounded > 0 && axes.ungrounded === peaks.ungrounded) ||
    (rare.quarantined > 0 && peaks.quarantined > 0 && axes.quarantined === peaks.quarantined) ||
    (rare.held > 0 && peaks.held > 0 && axes.held === peaks.held) ||
    (rare.restartInFlight > 0 && peaks.restartInFlight > 0 && axes.restartInFlight === peaks.restartInFlight)
  );
}

/** The broad campaign keeps archive occupancy from collapsing into one session mode. */
function overrepresentedSession(archive: Map<string, CellBucket>): 0 | 1 | null {
  let live = 0;
  let restart = 0;
  for (const bucket of archive.values()) {
    if (bucket.axes.restartInFlight === 0) live += 1;
    else restart += 1;
  }
  if (live === restart) return null;
  return live > restart ? 0 : 1;
}

type EvictReason = "overcrowded" | "fallback";

interface EvictCounters {
  overcrowded: number;
  fallback: number;
  refused: number;
}

/**
 * Cell to drop when the cap is full. Prefers the deepest snapshot in the
 * largest bin below the retryable peak — including never-walked cells.
 * `keepKey` is the rollout seed; deleting it mid-walk is how expands
 * maxed at 0: the only expanded cell was the one just picked, and the
 * old fallback evicted it because every other cell was `expands === 0`.
 */
function pickVictim(
  archive: Map<string, CellBucket>,
  keepKey: string | null,
  cellCap: number,
  campaign: FuzzCampaign,
): { readonly key: string; readonly reason: EvictReason } | null {
  const peaks = peakAxes(archive);
  const binSize = new Map<number, number>();
  const onPeak = {
    retryable: 0,
    stalled: 0,
    ungrounded: 0,
    quarantined: 0,
    held: 0,
    restartInFlight: 0,
  };
  for (const bucket of archive.values()) {
    const a = bucket.axes;
    binSize.set(a.retryable, (binSize.get(a.retryable) ?? 0) + 1);
    if (peaks.retryable > 0 && a.retryable === peaks.retryable) onPeak.retryable += 1;
    if (peaks.stalled > 0 && a.stalled === peaks.stalled) onPeak.stalled += 1;
    if (peaks.ungrounded > 0 && a.ungrounded === peaks.ungrounded) {
      onPeak.ungrounded += 1;
    }
    if (peaks.quarantined > 0 && a.quarantined === peaks.quarantined) {
      onPeak.quarantined += 1;
    }
    if (peaks.held > 0 && a.held === peaks.held) onPeak.held += 1;
    if (peaks.restartInFlight > 0 && a.restartInFlight === peaks.restartInFlight) {
      onPeak.restartInFlight += 1;
    }
  }
  const rare: FrontierAxes = {
    retryable: onPeak.retryable > 0 && onPeak.retryable <= RARE_FRONTIER ? 1 : 0,
    stalled: onPeak.stalled > 0 && onPeak.stalled <= RARE_FRONTIER ? 1 : 0,
    ungrounded: onPeak.ungrounded > 0 && onPeak.ungrounded <= RARE_FRONTIER ? 1 : 0,
    quarantined: onPeak.quarantined > 0 && onPeak.quarantined <= RARE_FRONTIER ? 1 : 0,
    held: onPeak.held > 0 && onPeak.held <= RARE_FRONTIER ? 1 : 0,
    restartInFlight: onPeak.restartInFlight > 0 && onPeak.restartInFlight <= RARE_FRONTIER ? 1 : 0,
  };

  const peakReserved = Math.max(8, cellCap >> 2);
  const peakSize = binSize.get(peaks.retryable) ?? 0;
  let victimRc = -1;
  let victimBinSize = -1;
  for (const [rc, n] of binSize) {
    if (rc === peaks.retryable && peakSize <= peakReserved) continue;
    if (n > victimBinSize) {
      victimBinSize = n;
      victimRc = rc;
    }
  }
  if (victimRc < 0) victimRc = peaks.retryable;

  let overcrowdedKey: string | null = null;
  let overcrowdedDepth = -1;
  let overcrowdedExpands = -1;
  let fallbackKey: string | null = null;
  let fallbackDepth = -1;
  let fallbackExpands = -1;
  let broadKey: string | null = null;
  let broadDepth = -1;
  let broadExpands = -1;
  const broadVictimSession = campaign === "broad" ? overrepresentedSession(archive) : null;
  let lastKey: string | null = null;
  for (const [key, bucket] of archive) {
    if (key === keepKey) continue;
    lastKey = key;
    if (onRareFrontier(bucket.axes, peaks, rare)) continue;
    const depth = bucket.entry.depth;
    const expands = bucket.expands;
    if (depth > fallbackDepth || (depth === fallbackDepth && expands > fallbackExpands)) {
      fallbackDepth = depth;
      fallbackExpands = expands;
      fallbackKey = key;
    }
    if (
      broadVictimSession !== null &&
      bucket.axes.restartInFlight === broadVictimSession &&
      (bucket.axes.retryable !== peaks.retryable || peakSize > peakReserved) &&
      (depth > broadDepth || (depth === broadDepth && expands > broadExpands))
    ) {
      broadDepth = depth;
      broadExpands = expands;
      broadKey = key;
    }
    if (bucket.axes.retryable !== victimRc) continue;
    if (depth > overcrowdedDepth || (depth === overcrowdedDepth && expands > overcrowdedExpands)) {
      overcrowdedDepth = depth;
      overcrowdedExpands = expands;
      overcrowdedKey = key;
    }
  }
  if (broadKey !== null) return { key: broadKey, reason: "overcrowded" };
  if (overcrowdedKey !== null) return { key: overcrowdedKey, reason: "overcrowded" };
  if (fallbackKey !== null) return { key: fallbackKey, reason: "fallback" };
  if (lastKey !== null) return { key: lastKey, reason: "fallback" };
  return null;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[i];
}

function summary(values: readonly number[]): {
  readonly min: number;
  readonly p50: number;
  readonly p90: number;
  readonly max: number;
} {
  if (values.length === 0) {
    return { min: 0, p50: 0, p90: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    min: sorted[0],
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    max: sorted[sorted.length - 1],
  };
}

function collectDiagnostics(
  archive: Map<string, CellBucket>,
  picks: FuzzDiagnostics["picks"],
  evictReasons: EvictCounters,
): FuzzDiagnostics {
  const peaks = peakAxes(archive);
  const frontierCells = {
    retryable: 0,
    stalled: 0,
    ungrounded: 0,
    quarantined: 0,
    held: 0,
    restartInFlight: 0,
  };
  const byRetryable = new Map<number, CellBucket[]>();
  const expands: number[] = [];
  const depths: number[] = [];
  let zero = 0;
  for (const bucket of archive.values()) {
    expands.push(bucket.expands);
    if (bucket.expands === 0) zero += 1;
    depths.push(bucket.entry.depth);
    const a = bucket.axes;
    if (peaks.retryable > 0 && a.retryable === peaks.retryable) {
      frontierCells.retryable += 1;
    }
    if (peaks.stalled > 0 && a.stalled === peaks.stalled) {
      frontierCells.stalled += 1;
    }
    if (peaks.ungrounded > 0 && a.ungrounded === peaks.ungrounded) {
      frontierCells.ungrounded += 1;
    }
    if (peaks.quarantined > 0 && a.quarantined === peaks.quarantined) {
      frontierCells.quarantined += 1;
    }
    if (peaks.held > 0 && a.held === peaks.held) frontierCells.held += 1;
    if (peaks.restartInFlight > 0 && a.restartInFlight === peaks.restartInFlight) {
      frontierCells.restartInFlight += 1;
    }
    const bin = byRetryable.get(a.retryable);
    if (bin === undefined) byRetryable.set(a.retryable, [bucket]);
    else bin.push(bucket);
  }
  const retryableBins: FuzzBinRow[] = [...byRetryable.entries()]
    .sort((x, y) => x[0] - y[0])
    .map(([retryable, bin]) => {
      const ds = bin.map((b) => b.entry.depth).sort((a, b) => a - b);
      let exp = 0;
      for (const b of bin) exp += b.expands;
      return {
        retryable,
        cells: bin.length,
        minDepth: ds[0] ?? 0,
        p50Depth: percentile(ds, 50),
        maxDepth: ds[ds.length - 1] ?? 0,
        meanExpands: bin.length === 0 ? 0 : Math.round((exp / bin.length) * 10) / 10,
      };
    });
  return {
    picks,
    retryableBins,
    expands: { ...summary(expands), zero },
    evictReasons: { ...evictReasons },
    depths: summary(depths),
    frontierCells,
    peaks,
  };
}

/**
 * @returns whether `cell` is now occupied and was not already (including
 * after an eviction). False for a shallower update of an existing cell, or
 * when the cap is full and no victim exists.
 */
function admit(
  archive: Map<string, CellBucket>,
  cell: string,
  entry: WalkEntry,
  cellCap: number,
  keepKey: string | null,
  campaign: FuzzCampaign,
  evictReasons: EvictCounters,
): boolean {
  const existing = archive.get(cell);
  if (existing !== undefined) {
    if (entry.depth < existing.entry.depth) {
      existing.entry = entry;
      existing.axes = frontierAxes(entry.world);
    }
    return false;
  }
  const bucket: CellBucket = {
    entry,
    expands: 0,
    axes: frontierAxes(entry.world),
  };
  if (archive.size < cellCap) {
    archive.set(cell, bucket);
    return true;
  }
  const victim = pickVictim(archive, keepKey, cellCap, campaign);
  if (victim === null) {
    evictReasons.refused += 1;
    return false;
  }
  if (victim.reason === "overcrowded") evictReasons.overcrowded += 1;
  else evictReasons.fallback += 1;
  archive.delete(victim.key);
  archive.set(cell, bucket);
  return true;
}

type PickKind = "best_bin" | "other_bin" | "inverse";

function pickShallowish(bin: readonly CellBucket[], r: () => number): CellBucket {
  const first = bin[0];
  if (first === undefined) {
    throw new Error("pickShallowish: empty bin");
  }
  let minD = first.entry.depth;
  for (let i = 1; i < bin.length; i += 1) {
    const d = bin[i].entry.depth;
    if (d < minD) minD = d;
  }
  // Relative to the bin's shortest path. Absolute 1/(1+depth) is almost
  // uniform once retryable=2 lives at depth 400.
  let total = 0;
  for (const bucket of bin) total += 1 / (1 + (bucket.entry.depth - minD));
  let n = r() * total;
  for (const bucket of bin) {
    n -= 1 / (1 + (bucket.entry.depth - minD));
    if (n <= 0) return bucket;
  }
  return bin[bin.length - 1];
}

function pickBucketFrom(
  candidates: readonly CellBucket[],
  r: () => number,
  policy: CampaignPolicy,
): { readonly bucket: CellBucket; readonly kind: PickKind } {
  const bins = new Map<number, CellBucket[]>();
  let bestRc = 0;
  for (const bucket of candidates) {
    const rc = bucket.axes.retryable;
    if (rc > bestRc) bestRc = rc;
    const arr = bins.get(rc);
    if (arr === undefined) bins.set(rc, [bucket]);
    else arr.push(bucket);
  }
  const occupied = [...bins.keys()];
  const roll = r();
  if (roll < policy.bestBinShare) {
    const bin = bins.get(bestRc);
    if (bin !== undefined && bin.length > 0) {
      return { bucket: pickShallowish(bin, r), kind: "best_bin" };
    }
  } else if (roll < policy.bestBinShare + policy.otherBinShare) {
    const rc = occupied[Math.floor(r() * occupied.length)];
    const bin = bins.get(rc);
    if (bin !== undefined && bin.length > 0) {
      return { bucket: pickShallowish(bin, r), kind: "other_bin" };
    }
  }
  return {
    bucket: pickWeighted(candidates, r, (b) => 1 / (1 + Math.sqrt(b.expands))),
    kind: "inverse",
  };
}

function pickBucket(
  archive: Map<string, CellBucket>,
  r: () => number,
  campaign: FuzzCampaign,
): { readonly bucket: CellBucket; readonly kind: PickKind } {
  const policy = CAMPAIGN_POLICIES[campaign];
  if (!policy.balanceRestart) {
    return pickBucketFrom([...archive.values()], r, policy);
  }

  const byRestart = [[], []] as [CellBucket[], CellBucket[]];
  for (const bucket of archive.values()) {
    byRestart[bucket.axes.restartInFlight].push(bucket);
  }
  const occupied = byRestart.filter((group) => group.length > 0);
  const candidates = occupied[Math.floor(r() * occupied.length)] ?? [...archive.values()];
  return pickBucketFrom(candidates, r, policy);
}

/**
 * Coverage-guided search from `committedInitialWorld()` for any invariant
 * or trace-theorem failure. Exhausted budget with no violation is a clean
 * run, not a failed hunt.
 */
/** FNV-1a. A collision only undercounts the new cells or edges a campaign reports. */
function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function corpusOf(archive: Map<string, CellBucket>): FuzzCorpus {
  const index = new Map<PathNode, number>();
  const nodes: number[][] = [];
  const entries: number[] = [];
  for (const bucket of archive.values()) {
    const leaf = bucket.entry.node;
    if (leaf === null) continue;
    const unindexed: PathNode[] = [];
    for (let p: PathNode | null = leaf; p !== null && !index.has(p); p = p.parent) unindexed.push(p);
    for (const node of unindexed.reverse()) {
      const parent = node.parent === null ? -1 : (index.get(node.parent) ?? -1);
      const { pick, a, b, c, d, e } = node.draw;
      index.set(node, nodes.length);
      nodes.push([parent, pick, a, b, c, d ?? 0, e ?? 0]);
    }
    entries.push(index.get(leaf) ?? -1);
  }
  return { nodes, entries };
}

interface CorpusViolation {
  readonly draws: readonly Draw[];
  readonly command: string;
  readonly invariantFailures: readonly WorldInvariantFailure[];
  readonly historyFailures: readonly WorldHistoryFailure[];
}

function replayCorpus(
  corpus: FuzzCorpus,
  root: WalkEntry,
  invariants: readonly WorldInvariant[],
  onEntry: (entry: WalkEntry) => void,
): { steps: number; violation: CorpusViolation | null } {
  const children = new Map<number, number[]>();
  for (const [i, node] of corpus.nodes.entries()) {
    const parent = node[0] ?? -1;
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [i]);
    else siblings.push(i);
  }
  const isEntry = new Set(corpus.entries);
  const stack: { index: number; from: WalkEntry }[] = (children.get(-1) ?? []).map((index) => ({ index, from: root }));
  let steps = 0;
  while (stack.length > 0) {
    const { index, from } = stack.pop() as { index: number; from: WalkEntry };
    const [, pick = 0, a = 0, b = 0, c = 0, d = 0, e = 0] = corpus.nodes[index] ?? [];
    const draw: Draw = { pick, a, b, c, d, e };
    const { command, next, observed, invariantFailures } = foldDraw(from.world, from.history, draw, invariants);
    steps += 1;
    const node: PathNode = { parent: from.node, draw };
    if (invariantFailures.length > 0 || observed.failures.length > 0) {
      return {
        steps,
        violation: {
          draws: pathOf(node),
          command: formatCommand(command),
          invariantFailures,
          historyFailures: observed.failures,
        },
      };
    }
    const entry: WalkEntry = { world: next, history: observed.history, node, depth: from.depth + 1 };
    if (isEntry.has(index)) onEntry(entry);
    for (const child of children.get(index) ?? []) stack.push({ index: child, from: entry });
  }
  return { steps, violation: null };
}

export function fuzz(options: FuzzOptions = {}): FuzzResult {
  const campaign = options.campaign ?? "retry";
  const seed = options.seed ?? 1;
  const maxMs = options.maxMs ?? 60_000;
  const maxSteps = options.maxSteps ?? Number.POSITIVE_INFINITY;
  const rolloutLength = options.rolloutLength ?? DEFAULT_ROLLOUT_LENGTH;
  const cellCap = Math.max(1, options.cellCap ?? DEFAULT_CELL_CAP);
  const invariants = options.invariants ?? committedInvariants;

  const r = rng(seed);
  const initial = committedInitialWorld();
  const root: WalkEntry = {
    world: initial,
    history: initialHistory(initial),
    node: null,
    depth: 0,
  };

  const initialFailures = committedModel.checkInvariants(initial, invariants);
  const emptyPicks = { bestBin: 0, otherBin: 0, inverse: 0 };
  const emptyEvict: EvictCounters = { overcrowded: 0, fallback: 0, refused: 0 };
  if (initialFailures.length > 0) {
    const archive = new Map<string, CellBucket>();
    admit(archive, fuzzCell(initial), root, cellCap, null, campaign, emptyEvict);
    return {
      kind: "violation",
      draws: [],
      command: "<initial world state>",
      invariantFailures: initialFailures,
      historyFailures: [],
      stats: {
        campaign,
        steps: 0,
        elapsedMs: 1,
        stepsPerSecond: 0,
        cells: 1,
        edges: 0,
        newCells: 0,
        newEdges: 0,
        seenCells: 0,
        seenEdges: 0,
        corpus: 1,
        evictions: 0,
        maxRetryable: maxRetryableOf(initial),
      },
      diagnostics: collectDiagnostics(archive, emptyPicks, emptyEvict),
      corpus: { nodes: [], entries: [] },
    };
  }

  const archive = new Map<string, CellBucket>();
  const edges = new Set<string>();
  const seenCells = new Set(options.corpus?.seenCells ?? []);
  const seenEdges = new Set(options.corpus?.seenEdges ?? []);
  let newCells = 0;
  let newEdges = 0;
  const evictReasons: EvictCounters = { overcrowded: 0, fallback: 0, refused: 0 };
  admit(archive, fuzzCell(initial), root, cellCap, null, campaign, evictReasons);

  let steps = 0;
  let evictions = 0;
  let maxRetryable = maxRetryableOf(initial);
  const picks = { bestBin: 0, otherBin: 0, inverse: 0 };
  const startedAt = Date.now();

  const replayed =
    options.corpus === undefined
      ? { steps: 0, violation: null }
      : replayCorpus(options.corpus, root, invariants, (entry) => {
          admit(archive, fuzzCell(entry.world), entry, cellCap, null, campaign, evictReasons);
          maxRetryable = Math.max(maxRetryable, maxRetryableOf(entry.world));
        });
  steps += replayed.steps;

  const stats = (): FuzzStats => {
    const elapsedMs = Math.max(Date.now() - startedAt, 1);
    return {
      campaign,
      steps,
      elapsedMs,
      stepsPerSecond: Math.round((steps / elapsedMs) * 1000),
      cells: archive.size,
      edges: edges.size,
      newCells,
      newEdges,
      seenCells: seenCells.size,
      seenEdges: seenEdges.size,
      corpus: archive.size,
      evictions,
      maxRetryable,
    };
  };

  const done = (): { stats: FuzzStats; diagnostics: FuzzDiagnostics; corpus: FuzzCorpus } => ({
    stats: stats(),
    diagnostics: collectDiagnostics(archive, picks, evictReasons),
    corpus: { ...corpusOf(archive), seenCells: [...seenCells], seenEdges: [...seenEdges] },
  });

  if (replayed.violation !== null) {
    return { kind: "violation", ...replayed.violation, ...done() };
  }

  for (;;) {
    if (steps >= maxSteps) {
      return { kind: "exhausted", reason: "steps", ...done() };
    }
    if (Date.now() - startedAt >= maxMs) {
      return { kind: "exhausted", reason: "time", ...done() };
    }

    const chosen = pickBucket(archive, r, campaign);
    if (chosen.kind === "best_bin") picks.bestBin += 1;
    else if (chosen.kind === "other_bin") picks.otherBin += 1;
    else picks.inverse += 1;
    const bucket = chosen.bucket;
    bucket.expands += 1;
    const start = bucket.entry;
    const keepKey = fuzzCell(start.world);

    let world = start.world;
    let history = start.history;
    let node = start.node;
    let depth = start.depth;
    let cellBefore = fuzzCell(world);

    for (let k = 0; k < rolloutLength; k += 1) {
      const draw = drawFrom(r);
      const { command, next, observed, invariantFailures } = foldDraw(world, history, draw, invariants);

      steps += 1;
      node = { parent: node, draw };
      depth += 1;

      if (invariantFailures.length > 0 || observed.failures.length > 0) {
        return {
          kind: "violation",
          draws: pathOf(node),
          command: formatCommand(command),
          invariantFailures,
          historyFailures: observed.failures,
          ...done(),
        };
      }

      const cellAfter = fuzzCell(next);
      const wasOccupied = archive.has(cellAfter);
      const edge = `${cellBefore}>${command.kind}>${cellAfter}`;
      if (!edges.has(edge)) edges.add(edge);
      const cellHash = hash32(cellAfter);
      if (!seenCells.has(cellHash)) {
        seenCells.add(cellHash);
        newCells += 1;
      }
      const edgeHash = hash32(edge);
      if (!seenEdges.has(edgeHash)) {
        seenEdges.add(edgeHash);
        newEdges += 1;
      }

      const rc = maxRetryableOf(next);
      if (rc > maxRetryable) maxRetryable = rc;

      const sizeBefore = archive.size;
      const admitted = admit(
        archive,
        cellAfter,
        { world: next, history: observed.history, node, depth },
        cellCap,
        keepKey,
        campaign,
        evictReasons,
      );
      if (admitted && wasOccupied === false && archive.size === sizeBefore) {
        evictions += 1;
      }
      if (admitted) {
        options.onCell?.(archive.size, steps, Date.now() - startedAt);
      }

      world = next;
      history = observed.history;
      cellBefore = cellAfter;

      if ((steps & CLOCK_MASK) === 0 && Date.now() - startedAt >= maxMs) break;
      if (steps >= maxSteps) break;
    }
  }
}

export function formatFuzzResult(result: FuzzResult): string {
  const s = result.stats;
  const d = result.diagnostics;
  const bins = d.retryableBins.map((b) => `${b.retryable}:${b.cells}~${b.meanExpands}`).join(" ");
  const head =
    `campaign ${s.campaign}, ${s.steps} steps in ${s.elapsedMs}ms (${s.stepsPerSecond}/s), ` +
    `cells ${s.cells}, edges ${s.edges}, corpus ${s.corpus}, ` +
    `new cells ${s.newCells} of ${s.seenCells} seen, new edges ${s.newEdges} of ${s.seenEdges} seen, ` +
    `evictions ${s.evictions}, maxRetryable ${s.maxRetryable}\n` +
    `  bins ${bins || "(empty)"}  picks best=${d.picks.bestBin} other=${d.picks.otherBin} inverse=${d.picks.inverse}\n` +
    `  depth p50=${d.depths.p50} p90=${d.depths.p90}  expands p50=${d.expands.p50} p90=${d.expands.p90} max=${d.expands.max} zero=${d.expands.zero}\n` +
    `  evict overcrowded=${d.evictReasons.overcrowded} fallback=${d.evictReasons.fallback} refused=${d.evictReasons.refused}`;
  switch (result.kind) {
    case "violation":
      return (
        `VIOLATION after ${head}\n` +
        `by ${result.command}\n` +
        [
          ...result.invariantFailures.map((f) => `  INVARIANT ${f.name}: ${f.detail}`),
          ...result.historyFailures.map((f) => `  TRACE ${f.name}: ${f.detail}`),
        ].join("\n") +
        `\npath ${result.draws.length} draws\nDRAWS: ${JSON.stringify(result.draws)}`
      );
    default:
      return `NO VIOLATION (${result.reason} budget) after ${head}`;
  }
}

export interface FuzzCliOptions {
  readonly seconds: number;
  readonly seed: number;
  readonly campaign: FuzzCampaign;
  /** Read before the campaign if it exists, written after it. */
  readonly corpus: string | null;
}

/** Parses positional budget/seed arguments plus `--campaign retry|broad` and `--corpus <file>`. */
export function parseFuzzArgs(argv: readonly string[]): FuzzCliOptions | null {
  const positional: string[] = [];
  let campaign: FuzzCampaign = "retry";
  let corpus: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--corpus") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return null;
      corpus = value;
      i += 1;
      continue;
    }
    if (arg === "--campaign") {
      const value = argv[i + 1];
      if (value !== "retry" && value !== "broad") return null;
      campaign = value;
      i += 1;
      continue;
    }
    if (arg?.startsWith("--campaign=")) {
      const value = arg.slice("--campaign=".length);
      if (value !== "retry" && value !== "broad") return null;
      campaign = value;
      continue;
    }
    if (arg === undefined || arg.startsWith("--")) return null;
    positional.push(arg);
  }
  if (positional.length > 2 || positional.some((arg) => !/^\d+(\.\d+)?$/.test(arg))) {
    return null;
  }
  const seconds = Number(positional[0] ?? 60);
  const seed = Number(positional[1] ?? 1);
  if (!Number.isFinite(seconds) || seconds < 0 || !Number.isFinite(seed)) return null;
  return { seconds, seed, campaign, corpus };
}

function main(argv: readonly string[]): void {
  const parsed = parseFuzzArgs(argv);
  if (parsed === null) {
    const first = argv[0];
    const detail =
      first !== undefined && !first.startsWith("-")
        ? `\n  "${first}" looks like a witness name; hunt it with pnpm run search ${first} [seconds] [seed]`
        : "";
    console.error(`usage: pnpm fuzz [seconds] [seed] [--campaign retry|broad] [--corpus <file>]${detail}`);
    process.exitCode = 2;
    return;
  }
  const { seconds, seed, campaign, corpus } = parsed;
  console.error(
    `fuzz ${seconds}s, seed ${seed}, campaign ${campaign}\n  coverage-guided search for any §8 / trace-theorem violation`,
  );
  const loaded =
    corpus !== null && existsSync(corpus) ? (JSON.parse(readFileSync(corpus, "utf8")) as FuzzCorpus) : undefined;
  if (loaded !== undefined) {
    console.error(`  replaying ${loaded.entries.length} archived cells (${loaded.nodes.length} nodes) from ${corpus}`);
  }
  let lastProgressMs = Number.NEGATIVE_INFINITY;
  const result = fuzz({
    campaign,
    seed,
    maxMs: seconds * 1000,
    ...(loaded === undefined ? {} : { corpus: loaded }),
    onCell: (cells, steps, ms) => {
      if (ms - lastProgressMs < 5_000) return;
      lastProgressMs = ms;
      console.error(`  ${cells} cells at ${steps} steps / ${ms}ms`);
    },
  });
  console.log(formatFuzzResult(result));
  if (corpus !== null) {
    writeFileSync(corpus, JSON.stringify(result.corpus));
    console.error(`wrote ${result.corpus.entries.length} archived cells to ${corpus}`);
  }
  const report = {
    seed,
    seconds,
    campaign,
    kind: result.kind,
    reason: result.kind === "exhausted" ? result.reason : undefined,
    stats: result.stats,
    diagnostics: result.diagnostics,
  };
  writeFileSync("fuzz-report.json", `${JSON.stringify(report, null, 2)}\n`);
  console.error("wrote fuzz-report.json");
  if (result.kind !== "violation") {
    process.exitCode = 0;
    return;
  }
  const shrunk = shrinkViolation(result.draws);
  const replayed = runDraws(committedModel, committedInvariants, committedInitialWorld(), shrunk);
  console.log(
    `\nshrunk violation ${result.draws.length} -> ${shrunk.length} draws, ` +
      `reproduced through runDraws at step ${replayed.firstFailureAt}\n` +
      `${formatRun(replayed)}\n\nDRAWS: ${JSON.stringify(shrunk)}`,
  );
  process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
