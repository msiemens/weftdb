/**
 * Shared walk harness for the committed world fixture.
 *
 * `world.search.ts` hunts a named witness. `world.fuzz.ts` hunts any §8 /
 * trace-theorem violation. Both fold through this module's model, the same
 * `worldCommandGenerator.next(world, draw)`, and the same invariant/history
 * check as `runDraws`. Guidance lives only in which states are retained, so
 * every path replays and shrinking stays sound.
 *
 * A trace found against a locally tweaked config is not evidence about the
 * shipped one (the stale 168-draw artefact was found under `clientRetryLimit`
 * 3 and ends in a state a conforming client cannot reach under the committed
 * 2).
 */

import { createClientProtocol } from "../../packages/weftdb/src/core/client/index.ts";
import { createRelayProtocol } from "../../packages/weftdb/src/core/relay/index.ts";
import {
  createWorldModel,
  type WorldCommand,
  type WorldInvariant,
  type WorldInvariantFailure,
  type WorldState,
} from "./world.ts";
import {
  createInitialWorld,
  DEFAULT_WORLD_CONFIG,
  demoAuthoringConfig,
  demoLocalMutationModel,
  relayConfigFrom,
  type DemoMutation,
} from "./world.fixtures.ts";
import { createWorldInvariants } from "./world.invariants.ts";
import { stepHistory, type HistoryStep, type WorldHistory } from "./world.history.ts";
import { worldCommandGenerator, type Draw } from "./world.arbitraries.ts";
import { runDraws } from "./world.run.ts";

const clientCore = createClientProtocol({ authoring: demoAuthoringConfig });
const relayCore = createRelayProtocol(relayConfigFrom(DEFAULT_WORLD_CONFIG));

export const committedModel = createWorldModel<DemoMutation>({
  clientCore,
  relayCore,
  localMutationModel: demoLocalMutationModel,
});

export const committedInvariants = createWorldInvariants(DEFAULT_WORLD_CONFIG);

export function committedInitialWorld(): WorldState {
  return createInitialWorld((durable) => clientCore.hydrate(durable));
}

// ---------------------------------------------------------------------------
// Randomness. Local xorshift rather than `Math.random`, so a reported run is
// reproducible from its seed alone.
// ---------------------------------------------------------------------------

export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

/** Matches `drawArbitrary`'s ranges, so a found path is a legal fast-check value. */
export function drawFrom(r: () => number): Draw {
  return {
    pick: Math.floor(r() * 1000),
    a: Math.floor(r() * 64),
    b: Math.floor(r() * 64),
    c: Math.floor(r() * 64),
  };
}

/** Wall-clock is read every 64 steps; `Date.now()` per step is measurable. */
export const CLOCK_MASK = 63;

// ---------------------------------------------------------------------------
// One step. Same call, same arguments, same result as `runDraws` at this
// state: which is why a path from either walk replays.
// ---------------------------------------------------------------------------

export function foldDraw(
  world: WorldState,
  history: WorldHistory,
  draw: Draw,
  invariants: readonly WorldInvariant[] = committedInvariants,
): {
  readonly command: WorldCommand<DemoMutation>;
  readonly next: WorldState;
  readonly observed: HistoryStep;
  readonly invariantFailures: readonly WorldInvariantFailure[];
} {
  const command = worldCommandGenerator.next(world, draw);
  const transition = committedModel.step(world, command);
  const next = transition.state;
  const observed = stepHistory(history, world, command, next, transition.traceNotes, transition.clientEffects);
  const invariantFailures = committedModel.checkInvariants(next, invariants);
  return { command, next, observed, invariantFailures };
}

// ---------------------------------------------------------------------------
// Path recovery without copying arrays at every step.
// ---------------------------------------------------------------------------

export interface PathNode {
  readonly parent: PathNode | null;
  readonly draw: Draw;
}

export function pathOf(node: PathNode | null): Draw[] {
  const out: Draw[] = [];
  for (let p = node; p !== null; p = p.parent) out.push(p.draw);
  return out.reverse();
}

export interface WalkEntry {
  readonly world: WorldState;
  /**
   * Stored per entry, because `stepHistory` folds a linear run and a tree
   * search must keep each retained state's history beside it or the
   * theorems would be evaluated against the wrong prefix.
   */
  readonly history: WorldHistory;
  readonly node: PathNode | null;
  /** Commands from the initial world to here. The elitism key. */
  readonly depth: number;
}

// ---------------------------------------------------------------------------
// Coverage descriptors
// ---------------------------------------------------------------------------

/**
 * Archive cell used by `world.search.ts`.
 *
 * Reads only cardinalities and null-ness, never a string-literal union
 * member. The search is graded on those union members, so a descriptor that
 * read them would be a search told the answer.
 *
 * Twelve features: the count is the measured part. Adding features fills the
 * archive with one cell per state and nothing is re-expanded. The last two
 * (deepest open slot's retryable count, longest attempt chain) earn their
 * place: without them the search still climbs but stalls one level short.
 *
 * Do not add session/carrier bits here. That change was measured against
 * the staging climb; the fuzzer's quiet-restart split lives in `fuzzCell`.
 */
export function searchCell(world: WorldState): string {
  let maxRetryable = 0;
  let openSlots = 0;
  let ackLag = 0;
  for (const writer of Object.values(world.relay.writers)) {
    if (writer.openSlot !== null) {
      openSlots += 1;
      maxRetryable = Math.max(maxRetryable, writer.openSlot.retryableCount);
    }
    ackLag = Math.max(ackLag, Number(writer.processedTxnSeq) - Number(writer.acknowledgedReceiptSeq));
  }

  let maxPending = 0;
  let maxAttempts = 0;
  let quarantined = 0;
  let held = 0;
  let stalled = 0;
  let ungrounded = 0;
  for (const client of Object.values(world.clients)) {
    const durable = client.durable;
    const txns = Object.values(durable.pendingTransactions);
    maxPending = Math.max(maxPending, txns.length);
    for (const txn of txns) {
      maxAttempts = Math.max(maxAttempts, txn.attempts.length);
    }
    quarantined += Object.keys(durable.quarantine).length;
    held += Object.keys(durable.heldIntents).length;
    if (client.ephemeral.statusScan !== null) stalled += 1;
    if (durable.resyncRequired) stalled += 1;
    if (durable.blockedClock) stalled += 1;
    if (durable.schemaRefusal !== null) ungrounded += 1;
    if (durable.writerEpoch === null) ungrounded += 1;
  }

  let toRelay = 0;
  let toClient = 0;
  for (const message of world.network) {
    if (message.direction === "client_to_relay") toRelay += 1;
    else toClient += 1;
  }

  return [
    Math.min(Object.keys(world.clients).length, 4),
    Math.min(openSlots, 2),
    Math.min(ackLag, 2),
    Math.min(maxPending, 3),
    Math.min(quarantined, 2),
    Math.min(held, 1),
    Math.min(stalled, 2),
    Math.min(ungrounded, 2),
    Math.min(toRelay, 2),
    Math.min(toClient, 2),
    maxRetryable,
    Math.min(maxAttempts, 5),
  ].join(",");
}

/**
 * Archive cell used by `world.fuzz.ts`.
 *
 * `searchCell` plus two ephemeral cardinalities: clients with no session,
 * clients with an open carrier. A quiet `restart_client` keeps durable
 * state and the in-flight set, so `searchCell` (and `diversityKey`) can
 * collapse before/after into one cell and depth elitism would keep only
 * the pre-restart snapshot. §8.11 cares about the post-restart one.
 */
export function fuzzCell(world: WorldState): string {
  let noSession = 0;
  let withCarriers = 0;
  for (const client of Object.values(world.clients)) {
    if (client.ephemeral.sessionId === null) noSession += 1;
    if (Object.keys(client.ephemeral.carriers).length > 0) withCarriers += 1;
  }
  return `${searchCell(world)},${Math.min(noSession, 4)},${Math.min(withCarriers, 2)}`;
}

/**
 * Deduplication key: finer than the archive cell.
 *
 * Says "not literally the same situation again" (sequence numbers included);
 * `searchCell` / `fuzzCell` say "not the same behaviour again". Using the
 * cell for both would cap a reservoir at the number of occupied cells and
 * throw away the diversity a climb runs on.
 *
 * Intentionally omits ephemeral session identity so the search's measured
 * reservoir is unchanged. The fuzzer appends that itself.
 */
export function diversityKey(world: WorldState): string {
  const parts: string[] = [String(world.network.length)];
  for (const key of Object.keys(world.clients).sort()) {
    const durable = world.clients[key].durable;
    parts.push(
      `${Object.keys(durable.pendingTransactions).length}/${Object.keys(durable.shadow.fields).length}/${Object.keys(durable.quarantine).length}/${String(durable.lastRelaySeq)}`,
    );
  }
  for (const key of Object.keys(world.relay.writers).sort()) {
    const writer = world.relay.writers[key];
    parts.push(
      `${String(writer.processedTxnSeq)}:${writer.openSlot === null ? "-" : String(writer.openSlot.attemptNo)}`,
    );
  }
  return parts.join("|");
}

// ---------------------------------------------------------------------------
// Shrinking. Sound because the command at each position is re-derived from
// whatever state the shortened prefix reached.
// ---------------------------------------------------------------------------

/** Greedy chunk-then-element deletion, keeping `interesting` true throughout. */
export function shrinkBy(interesting: (draws: readonly Draw[]) => boolean, draws: readonly Draw[]): readonly Draw[] {
  let best = draws;
  let chunk = Math.max(1, Math.floor(best.length / 2));
  for (;;) {
    let improved = false;
    for (let start = 0; start + chunk <= best.length;) {
      const candidate = [...best.slice(0, start), ...best.slice(start + chunk)];
      if (candidate.length > 0 && interesting(candidate)) {
        best = candidate;
        improved = true;
      } else {
        start += chunk;
      }
    }
    if (chunk === 1) {
      if (!improved) return best;
    } else {
      chunk = Math.max(1, Math.floor(chunk / 2));
    }
  }
}

/** Same shrink, on "still breaks something" instead of "still reaches a target". */
export function shrinkViolation(
  draws: readonly Draw[],
  invariants: readonly WorldInvariant[] = committedInvariants,
): readonly Draw[] {
  return shrinkBy(
    (candidate) => runDraws(committedModel, invariants, committedInitialWorld(), candidate).firstFailureAt !== -1,
    draws,
  );
}

/** Shrunk trace as a paste-ready `[pick, a, b, c]` table for `world.fuzz.trace.ts`. */
export function tableOf(draws: readonly Draw[]): string {
  const cells = draws.map((d) => `[${d.pick}, ${d.a}, ${d.b}, ${d.c}]`);
  const lines: string[] = [];
  for (let i = 0; i < cells.length; i += 4) {
    lines.push(`  ${cells.slice(i, i + 4).join(", ")},`);
  }
  return lines.join("\n");
}
