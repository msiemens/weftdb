/**
 * Folds a draw list into a world run, checking every invariant and every
 * trace theorem after every step. A property that only looks at the final
 * state cannot tell which command broke it, and shrinking then yields a
 * short sequence whose last command is arbitrary.
 */

import {
  formatCommand,
  type WorldCommand,
  type WorldInvariant,
  type WorldInvariantFailure,
  type WorldModel,
  type WorldState,
} from "./world.ts";
import { initialHistory, stepHistory, type WorldHistory, type WorldHistoryFailure } from "./world.history.ts";
import { worldCommandGenerator, type Draw } from "./world.arbitraries.ts";
import type { DemoMutation } from "./world.fixtures.ts";

interface RunStep {
  readonly index: number;
  readonly command: WorldCommand<DemoMutation>;
  /** World after this step, so coverage witnesses see every reached state. */
  readonly world: WorldState;
  readonly traceNotes: readonly string[];
  readonly invariantFailures: readonly WorldInvariantFailure[];
  readonly historyFailures: readonly WorldHistoryFailure[];
}

export interface RunResult {
  readonly world: WorldState;
  readonly history: WorldHistory;
  readonly steps: readonly RunStep[];
  /** Index of the first step with any failure, or -1. */
  readonly firstFailureAt: number;
}

export function runDraws(
  model: WorldModel<DemoMutation>,
  invariants: readonly WorldInvariant[],
  initial: WorldState,
  draws: readonly Draw[],
  options: { readonly stopOnFailure?: boolean } = {},
): RunResult {
  const stopOnFailure = options.stopOnFailure ?? true;
  let world = initial;
  let history = initialHistory(initial);
  const steps: RunStep[] = [];
  let firstFailureAt = -1;

  // The initial state must satisfy every invariant; a broken fixture would
  // otherwise be blamed on the first command.
  const initialFailures = model.checkInvariants(world, invariants);
  if (initialFailures.length > 0) {
    steps.push({
      index: -1,
      command: { kind: "advance_time", byMs: 0 },
      world,
      traceNotes: ["<initial world state>"],
      invariantFailures: initialFailures,
      historyFailures: [],
    });
    return { world, history, steps, firstFailureAt: 0 };
  }

  for (let i = 0; i < draws.length; i += 1) {
    const command = worldCommandGenerator.next(world, draws[i]);
    const transition = model.step(world, command);
    const observed = stepHistory(
      history,
      world,
      command,
      transition.state,
      transition.traceNotes,
      transition.clientEffects,
    );

    const invariantFailures = model.checkInvariants(transition.state, invariants);
    steps.push({
      index: i,
      command,
      world: transition.state,
      traceNotes: transition.traceNotes,
      invariantFailures,
      historyFailures: observed.failures,
    });

    world = transition.state;
    history = observed.history;

    if (firstFailureAt === -1 && (invariantFailures.length > 0 || observed.failures.length > 0)) {
      firstFailureAt = i;
      if (stopOnFailure) break;
    }
  }

  return { world, history, steps, firstFailureAt };
}

export function runFailed(result: RunResult): boolean {
  return result.firstFailureAt !== -1;
}

/**
 * Readable counterexample. fast-check shrinks opaque draw integers; this
 * turns the shrunk list back into the command sequence and its breadcrumbs.
 */
export function formatRun(result: RunResult): string {
  const lines: string[] = [];
  for (const step of result.steps) {
    lines.push(`${String(step.index).padStart(3, " ")}  ${formatCommand(step.command)}`);
    for (const note of step.traceNotes) lines.push(`     | ${note}`);
    for (const failure of step.invariantFailures) {
      lines.push(`     X INVARIANT ${failure.name}`);
      lines.push(`       ${failure.detail}`);
    }
    for (const failure of step.historyFailures) {
      lines.push(`     X TRACE ${failure.name}`);
      lines.push(`       ${failure.detail}`);
    }
  }
  return lines.join("\n");
}
