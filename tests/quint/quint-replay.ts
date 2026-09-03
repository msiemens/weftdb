/**
 * Runner: feeds one translated Quint trace through `WorldModel.step`,
 * `checkInvariants`, and `stepHistory` (notes/quint-design.md §3 "Which
 * direction"), and emits a coverage report of what translated and what did
 * not.
 */

import type { WorldCommand, WorldInvariant, WorldInvariantFailure, WorldModel, WorldState } from "../world/world.ts";
import { latestBody, TABLE } from "../world/world.fixtures.ts";
import type { WorldHistory, WorldHistoryFailure } from "../world/world.history.ts";
import { initialHistory, stepHistory } from "../world/world.history.ts";
import type { RowAddress } from "../../packages/weftdb/src/core/protocol/index.ts";
import type { QuintItfTrace } from "./quint-itf.ts";
import {
  classifyStep,
  clientToRelayCandidates,
  isHandshakeEnvelope,
  QuintRowRegistry,
  quintReplayInitialWorld,
  relayToClientCandidates,
  translateQuintStep,
  type QuintReplayMutation,
  type StepClassification,
  type TranslateStatus,
  type TranslationFamily,
} from "./quint-translate.ts";

export interface CoverageEntry {
  readonly quintStepIndex: number;
  readonly actionTaken: string;
  readonly family: TranslationFamily;
  readonly status: TranslateStatus;
  readonly reason?: string;
  readonly nameDisagreement: StepClassification["nameDisagreement"];
  readonly commandsApplied: number;
}

export interface ReplayResult {
  readonly finalWorld: WorldState;
  readonly entries: readonly CoverageEntry[];
  readonly invariantFailureAtStep: number | null;
  readonly invariantFailures: readonly WorldInvariantFailure[];
  readonly historyFailureAtStep: number | null;
  readonly historyFailures: readonly WorldHistoryFailure[];
}

/** After applying an `authoring_create`'s command, find the row it made. */
function extractCreatedRow(before: WorldState, after: WorldState, clientId: string): RowAddress | null {
  const beforeClient = before.clients[clientId];
  const afterClient = after.clients[clientId];
  if (beforeClient === undefined || afterClient === undefined) return null;
  const beforeKeys = new Set(Object.keys(beforeClient.durable.pendingTransactions));
  for (const key of Object.keys(afterClient.durable.pendingTransactions)) {
    if (beforeKeys.has(key)) continue;
    const body = latestBody(afterClient.durable.pendingTransactions[key]);
    if (body === null || body.kind !== "mutation") continue;
    for (const op of body.ops) {
      if (op.kind === "create") return { table: TABLE, rowUid: op.rowUid };
    }
  }
  return null;
}

/**
 * Applies one command, checking every invariant and trace theorem
 * immediately after.
 */
function applyChecked(
  model: WorldModel<QuintReplayMutation>,
  invariants: readonly WorldInvariant[],
  world: WorldState,
  history: WorldHistory,
  command: WorldCommand<QuintReplayMutation>,
): {
  readonly world: WorldState;
  readonly history: WorldHistory;
  readonly invariantFailures: readonly WorldInvariantFailure[];
  readonly historyFailures: readonly WorldHistoryFailure[];
} {
  const transition = model.step(world, command);
  const observed = stepHistory(history, world, command, transition.state, transition.traceNotes);
  const invariantFailures = model.checkInvariants(transition.state, invariants);
  return {
    world: transition.state,
    history: observed.history,
    invariantFailures,
    historyFailures: observed.failures,
  };
}

function pickedCid(cur: {
  readonly picks: Readonly<Record<string, { readonly some: boolean; readonly value: unknown }>>;
}): string | null {
  const cidPick = cur.picks["cid"];
  return cidPick !== undefined && cidPick.some ? String(cidPick.value) : null;
}

export interface ReplayOptions {
  readonly model: WorldModel<QuintReplayMutation>;
  readonly invariants: readonly WorldInvariant[];
}

/**
 * Replays `trace.states[1..]` (state 0 is `init`, not a transition) against
 * a fresh world. Stops applying commands at the first invariant or trace
 * theorem failure, but still returns every coverage entry gathered before
 * that point plus one entry for the failing step itself.
 */
export function replayQuintTrace(trace: QuintItfTrace, options: ReplayOptions): ReplayResult {
  const { model, invariants } = options;
  let world = quintReplayInitialWorld(model);
  let history = initialHistory(world);
  const registry = new QuintRowRegistry();
  const entries: CoverageEntry[] = [];
  let invariantFailureAtStep: number | null = null;
  let invariantFailures: readonly WorldInvariantFailure[] = [];
  let historyFailureAtStep: number | null = null;
  let historyFailures: readonly WorldHistoryFailure[] = [];

  for (let i = 1; i < trace.states.length; i += 1) {
    const prev = trace.states[i - 1];
    const cur = trace.states[i];
    const classification = classifyStep(prev, cur);
    const outcome = translateQuintStep(world, registry, prev, cur, classification);

    const worldBeforeThisStep = world;
    let commandsApplied = 0;
    let status: TranslateStatus = outcome.status;
    let reason = outcome.reason;
    let failed = false;

    for (const command of outcome.commands) {
      const applied = applyChecked(model, invariants, world, history, command);
      world = applied.world;
      history = applied.history;
      commandsApplied += 1;
      if (applied.invariantFailures.length > 0) {
        invariantFailureAtStep = i;
        invariantFailures = applied.invariantFailures;
        failed = true;
        break;
      }
      if (applied.historyFailures.length > 0) {
        historyFailureAtStep = i;
        historyFailures = applied.historyFailures;
        failed = true;
        break;
      }
    }

    if (!failed && commandsApplied === outcome.commands.length && status === "translated") {
      if (classification.family === "authoring_create" && outcome.registerRowAfter !== undefined) {
        const cid = pickedCid(cur);
        const created = cid === null ? null : extractCreatedRow(worldBeforeThisStep, world, cid);
        if (created === null) {
          status = "partial";
          reason = "local_mutation applied, but no newly created row was found afterward";
        } else {
          registry.set(outcome.registerRowAfter, created);
        }
      } else if (classification.family === "handshake" || classification.family === "schema_handshake") {
        const cid = pickedCid(cur);
        if (cid === null) {
          status = "unrecognized";
          reason = "handshake composite missing cid";
        } else {
          const requestCandidates = clientToRelayCandidates(world, cid, isHandshakeEnvelope);
          if (requestCandidates.length === 0) {
            status = "partial";
            reason = "wake_sync issued, but no handshake request appeared on the wire";
          } else {
            const requestApplied = applyChecked(model, invariants, world, history, {
              kind: "deliver",
              messageId: requestCandidates[0].id,
            });
            world = requestApplied.world;
            history = requestApplied.history;
            commandsApplied += 1;
            if (requestApplied.invariantFailures.length > 0) {
              invariantFailureAtStep = i;
              invariantFailures = requestApplied.invariantFailures;
              failed = true;
            } else if (requestApplied.historyFailures.length > 0) {
              historyFailureAtStep = i;
              historyFailures = requestApplied.historyFailures;
              failed = true;
            } else {
              const responseCandidates = relayToClientCandidates(world, cid, isHandshakeEnvelope);
              if (responseCandidates.length === 0) {
                status = "partial";
                reason = "handshake request delivered, but the relay produced no response";
              } else {
                const responseApplied = applyChecked(model, invariants, world, history, {
                  kind: "deliver",
                  messageId: responseCandidates[0].id,
                });
                world = responseApplied.world;
                history = responseApplied.history;
                commandsApplied += 1;
                if (responseApplied.invariantFailures.length > 0) {
                  invariantFailureAtStep = i;
                  invariantFailures = responseApplied.invariantFailures;
                  failed = true;
                } else if (responseApplied.historyFailures.length > 0) {
                  historyFailureAtStep = i;
                  historyFailures = responseApplied.historyFailures;
                  failed = true;
                }
              }
            }
          }
        }
      }
    }

    entries.push({
      quintStepIndex: i,
      actionTaken: cur.actionTaken,
      family: classification.family,
      status,
      reason,
      nameDisagreement: classification.nameDisagreement,
      commandsApplied,
    });

    if (failed) break;
  }

  return {
    finalWorld: world,
    entries,
    invariantFailureAtStep,
    invariantFailures,
    historyFailureAtStep,
    historyFailures,
  };
}

// ===========================================================================
// Coverage summary.
// ===========================================================================

export interface CoverageSummary {
  readonly totalSteps: number;
  readonly byStatus: Readonly<Record<TranslateStatus, number>>;
  readonly byFamily: Readonly<Record<string, number>>;
  readonly nameDisagreements: readonly {
    readonly quintStepIndex: number;
    readonly actionTaken: string;
    readonly shapeFamily: TranslationFamily;
  }[];
  readonly untranslatedReasons: readonly {
    readonly quintStepIndex: number;
    readonly actionTaken: string;
    readonly family: TranslationFamily;
    readonly reason: string;
  }[];
}

export function summarizeCoverage(entries: readonly CoverageEntry[]): CoverageSummary {
  const byStatus: Record<string, number> = {};
  const byFamily: Record<string, number> = {};
  const nameDisagreements: Array<CoverageSummary["nameDisagreements"][number]> = [];
  const untranslatedReasons: Array<CoverageSummary["untranslatedReasons"][number]> = [];

  for (const entry of entries) {
    byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1;
    byFamily[entry.family] = (byFamily[entry.family] ?? 0) + 1;
    if (entry.nameDisagreement !== null) {
      nameDisagreements.push({ quintStepIndex: entry.quintStepIndex, ...entry.nameDisagreement });
    }
    if (entry.status === "untranslatable" || entry.status === "partial" || entry.status === "unrecognized") {
      untranslatedReasons.push({
        quintStepIndex: entry.quintStepIndex,
        actionTaken: entry.actionTaken,
        family: entry.family,
        reason: entry.reason ?? "(no reason recorded)",
      });
    }
  }

  return {
    totalSteps: entries.length,
    byStatus: byStatus as Record<TranslateStatus, number>,
    byFamily,
    nameDisagreements,
    untranslatedReasons,
  };
}
