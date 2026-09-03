/**
 * Client protocol semantics as pure functions of their arguments.
 * Section markers refer to SPEC.md. Omissions are listed at
 * `createClientProtocol`.
 */

import {
  authoringPaused,
  closeAllCarriers,
  closeCarrier,
  DEFAULT_CLIENT_SYNC_CONFIG,
  beginStatusScan,
  migrationWarranted,
  syncStep,
} from "./sync.ts";
import {
  authorHeldIntent,
  authorLocalMutation,
  heldIntentAdmits,
  heldIntentPressure,
  holdLocalMutation,
} from "./mutation.ts";
import { abortDoomedSlot, abortWithdrawnSlot, prepareRewindAbort, reconcileRetryables } from "./retry.ts";
import { discardQuarantined, recoverAmbiguous } from "./migration.ts";
import { firstPendingBySeq } from "./records.ts";
import { reconcileUnownedOverlay } from "./shadow.ts";
import { notifying, receiveEnvelope } from "./admission.ts";

import {
  emptyEphemeralState,
  type ClientAuthoringConfig,
  type ClientEffect,
  type ClientDurableState,
  type ClientEvent,
  type ClientProtocol,
  type ClientState,
  type ClientSyncConfig,
  type ClientTransition,
  type LocalMutationIntent,
  type QuarantineDecision,
} from "./types.ts";

/**
 * May this client author a new semantic attempt right now?
 *
 * Distinct from `transmissionPaused`. The two do not coincide:
 *
 *   §3.13 fenced status scan   transmission only. The scan classifies what
 *                              was unresolved when it began, so intent
 *                              authored afterwards is not in that set.
 *                              That is why `transmissionPaused` is not a
 *                              disjunct.
 *   §6.2 clock-skew repair     transmission and authoring: a transaction
 *                              stamped from the unrepaired clock would miss
 *                              the suffix the repair rewrites and survive
 *                              with the HLC the repair exists to eliminate.
 *   §3.17 writer migration     transmission and authoring: a transaction
 *                              authored under a writer about to be retired
 *                              cannot be transmitted, and would be another
 *                              old-writer record after the inbox set is
 *                              defined.
 *   §6.3 blocked clock         authoring: no valid stamp strictly above the
 *                              accepted floor exists. Local mutation is not
 *                              refused; it is accepted and held instead (§2.12).
 *   §7.5 schema refused        authoring: the relay's selection has moved past
 *                              the generation this build holds, so §7.6 refuses
 *                              every attempt naming it and §2.3 blocks the
 *                              slots behind it. Held instead (§2.12).
 *
 * The §6.2 / §3.17 conditions are derived (`migrationWarranted`; §6.2
 * repair is one atomic step inside `reconcileRetryables`) rather than stored
 * as a flag that could disagree with the condition. `blockedClock` and
 * `schemaRefusal` outlive the step that established them, and are durable for
 * that reason (§6.3, §2.12).
 *
 * Defined in `./sync` beside `migrationWarranted` (a disjunct) because
 * `handshakeNeedsFence` needs it too; importing the other way would cycle
 * `sync` ↔ this module.
 */
export { authoringPaused } from "./sync.ts";

/**
 * §7.13. One local mutation: the domain change and its protocol intent commit
 * together, then the core takes §5.6's next step.
 *
 * While authoring is paused the intent is accepted and held with no semantic
 * attempt (§2.12); `continueWith` authors it the moment authoring resumes.
 * The one refusal is §2.12's bound on how much may be held at once, reported
 * as `heldIntentRefusal` so the caller can fail the write with a reason.
 */
function applyLocalMutation(
  state: ClientState,
  intent: LocalMutationIntent,
  authoring: ClientAuthoringConfig | undefined,
  nowMs: number,
): ClientTransition {
  const unchanged: ClientTransition = { state, effects: [], durableChanged: false };
  // Authoring surface is application-supplied (§2.4 attempt hash, §2.6
  // row-uid codec, §2.12 id mint). Without it the core cannot author or hold.
  if (authoring === undefined) return unchanged;

  const paused = authoringPaused(state);
  if (paused && intent.ops.length > 0 && !heldIntentAdmits(state.durable, authoring, intent.ops)) {
    return { ...unchanged, heldIntentRefusal: heldIntentPressure(state.durable, authoring) };
  }

  const retained = intent.identity;
  const result = paused
    ? // §2.12: row identity is allocated at hold time wherever the writer is
      // stable, which is every pause except §3.17. Under §6.2, §6.3 and §2.1
      // genesis the writer is already minted and only the HLC or epoch is
      // missing, so the created row is optimistically visible at once.
      holdLocalMutation(state.durable, intent, authoring, !migrationWarranted(state.durable), retained)
    : authorLocalMutation(
        state.durable,
        intent,
        authoring,
        nowMs,
        // Client-transaction commit: UIDs were tentative in the session,
        // not hold-time reservations. `buildOps` allocates from
        // `nextCreatorRowSeq` in the same order the session minted.
        retained === undefined ? undefined : { ...retained, reservedRows: new Map() },
      );
  if (result === null) return unchanged;

  const notified = notifying({ durable: result.durable, ephemeral: state.ephemeral });
  return {
    ...notified,
    effects: [...notified.effects, ...result.effects],
    mutationCommit: result.commit,
  };
}

/**
 * §2.3. One withdrawn slot per wake, in writer-sequence order. The relay
 * evaluates them in that order, and every later slot waits behind the
 * earliest open one.
 */
function sweepWithdrawnSlots(durable: ClientDurableState, authoring: ClientAuthoringConfig): ClientDurableState | null {
  return firstPendingBySeq(durable, (id, txn) => abortWithdrawnSlot(durable, id, txn, authoring));
}

/**
 * §5.19. One doomed slot per wake, in writer-sequence order, so a wake stays
 * a bounded step.
 */
function sweepDoomedSlots(durable: ClientDurableState, authoring: ClientAuthoringConfig): ClientDurableState | null {
  return firstPendingBySeq(durable, (id, txn) => abortDoomedSlot(durable, id, txn, authoring));
}

/**
 * §3.16. Apply one operator decision about one quarantined intent.
 *
 * The two outcomes are not symmetric, and neither is a default. `recover`
 * may duplicate work that already executed, and `discard` may lose work that
 * never did. The protocol cannot settle which is correct, because that is
 * what `historically_ambiguous` means, so this only records the decision.
 */
function resolveQuarantined(
  state: ClientState,
  quarantineId: string,
  decision: QuarantineDecision,
  authoring: ClientAuthoringConfig | undefined,
  nowMs: number,
): ClientTransition {
  const unchanged: ClientTransition = { state, effects: [], durableChanged: false };

  if (decision === "discard") {
    const durable = discardQuarantined(state.durable, quarantineId);
    if (durable === null) return unchanged;
    return notifying({ durable, ephemeral: state.ephemeral });
  }

  // Recovery authors a new intent, so it needs the authoring surface. The attempt hash,
  // local id mint, and §2.6 row-uid codec are all application-supplied.
  if (authoring === undefined) return unchanged;
  // §6.3: a blocked clock cannot stamp a recovered body any more than a new one.
  if (state.durable.blockedClock) return unchanged;
  const durable = recoverAmbiguous(state.durable, quarantineId, authoring, nowMs);
  if (durable === null) return unchanged;
  return notifying({ durable, ephemeral: state.ephemeral });
}

export interface ClientProtocolOptions {
  readonly sync?: Partial<ClientSyncConfig>;
  /**
   * Application-supplied authoring surface (§2.4 attempt hash, §2.6 row-uid
   * codec, §2.12 id mint, §4.9 merge). Omitted, the core can neither author
   * nor repair.
   */
  readonly authoring?: ClientAuthoringConfig;
}

/**
 * Sync, pull/snapshot application, push admission, authoring, retry/repair,
 * fenced status scan, and writer migration.
 *
 * There is no standalone §3.11 acknowledgement request. The watermark rides
 * on the push (`ackCandidateFor`), which is §3.2's fused form, and on the
 * handshake, which is what a client with no push left to send has.
 */
export function createClientProtocol(options: ClientProtocolOptions = {}): ClientProtocol {
  const config: ClientSyncConfig = { ...DEFAULT_CLIENT_SYNC_CONFIG, ...options.sync };
  const authoring = options.authoring;

  /** The wake's authoring work, then §5.6's next step. */
  function continueWith(before: ClientTransition, nowMs: number): ClientTransition {
    let state = before.state;
    let authored = false;
    let heldEmissions: readonly ClientEffect[] = [];
    if (authoring !== undefined) {
      if (migrationWarranted(state.durable)) {
        // §3.17 steps 4-5: drop PENDING from inbox-bound records, then abort
        // the open bound retryable. Do not rebase it (§3.17 does not
        // reconstruct) and do not §5.19-abort a PU slot that rewind inboxes.
        const rewind = prepareRewindAbort(state.durable, authoring);
        if (rewind !== null) {
          state = { durable: rewind, ephemeral: state.ephemeral };
          authored = true;
        }
      } else {
        // §2.3: a withdrawn slot blocks every later one until its abort lands,
        // so it is closed before any repair or newly authored intent queues
        // behind it.
        const withdrawn = sweepWithdrawnSlots(state.durable, authoring);
        if (withdrawn !== null) {
          state = { durable: withdrawn, ephemeral: state.ephemeral };
          authored = true;
        }
        // §5.6: finalize (on admission) → reconcile known-nonterminal → push.
        // Repair before the doomed sweep so a repaired attempt stays ahead of
        // newly authored intent in the writer sequence.
        const reconciled = reconcileRetryables(state.durable, authoring, config.maxClockSkewMs);
        if (reconciled !== null) {
          state = { durable: reconciled, ephemeral: state.ephemeral };
          authored = true;
        }
        // §5.19: abort a doomed slot after repairs, before it can be pushed.
        const doomed = sweepDoomedSlots(state.durable, authoring);
        if (doomed !== null) {
          state = { durable: doomed, ephemeral: state.ephemeral };
          authored = true;
        }
        // §2.12: stamp held intent after repairs, in acceptance order, above the
        // corrected floor / new writer. Drain the whole queue this wake: unlike
        // the shadow-bounded sweeps above, this queue is the pause's accepted
        // work, and one-per-wake would make stamp order depend on wake timing.
        while (!authoringPaused(state)) {
          const held = authorHeldIntent(state.durable, authoring, nowMs);
          if (held === null) break;
          state = { durable: held.durable, ephemeral: state.ephemeral };
          heldEmissions = [...heldEmissions, ...held.effects];
          authored = true;
        }
      }
    }
    if (authored) {
      // §3.19/§5.19: abort withdraws intent; release its overlay keys now.
      state = { durable: reconcileUnownedOverlay(state.durable), ephemeral: state.ephemeral };
    }
    const after = syncStep(state, nowMs, config);
    // §5.9: one notification per commit. Admission may already have emitted one.
    const alreadyNotified = before.effects.some((effect) => effect.kind === "notify_local_observers");
    const notify: readonly ClientEffect[] = authored && !alreadyNotified ? [{ kind: "notify_local_observers" }] : [];
    return {
      state: after.state,
      effects: [...before.effects, ...notify, ...heldEmissions, ...after.effects],
      durableChanged: before.durableChanged || authored || after.durableChanged,
      mutationCommit: before.mutationCommit,
      heldIntentRefusal: before.heldIntentRefusal,
    };
  }

  const idle = (state: ClientState): ClientTransition => ({
    state,
    effects: [],
    durableChanged: false,
  });

  return {
    config,

    hydrate(durable: ClientDurableState): ClientState {
      // Ephemeral state is derived solely from durable state: no session, no
      // carrier. §5.7's outstanding resync obligation survives in `durable`.
      return { durable, ephemeral: emptyEphemeralState() };
    },

    step(state: ClientState, event: ClientEvent): ClientTransition {
      switch (event.kind) {
        case "receive":
          // An admitted response closes the carrier, so the loop runs again
          // to take §5.6's next step.
          return continueWith(receiveEnvelope(state, event.envelope, { authoring, nowMs: event.nowMs }), event.nowMs);

        case "request_timeout": {
          // §5.2. Closing the carrier is a client-side admission rule only;
          // it does not cancel the request, which may still arrive and
          // execute. The timeout names a request id, so it retires whichever
          // phase's carrier is holding that id. If no carrier holds it,
          // nothing is retired.
          let next = state;
          for (const carrier of Object.values(state.ephemeral.carriers)) {
            if (carrier !== undefined && carrier.requestId === event.requestId) {
              next = closeCarrier(next, carrier.kind);
            }
          }
          if (next === state) return { state, effects: [], durableChanged: false };
          return syncStep(next, event.nowMs, config);
        }

        case "wake_sync":
          return continueWith(idle({ ...state, ephemeral: { ...state.ephemeral, pullRequested: true } }), event.nowMs);

        case "timer_fired":
        case "durable_local_state_changed":
          return continueWith(idle(state), event.nowMs);

        case "local_mutation":
          // §7.13: domain change and protocol intent commit together, then
          // the ordinary loop runs so freshly authored intent, which is
          // transmittable, can go out on this wake.
          return continueWith(applyLocalMutation(state, event.intent, authoring, event.nowMs), event.nowMs);

        case "resolve_quarantined":
          // §3.16 applies the operator decision, then the ordinary loop runs
          // so a recovered record can be transmitted on this wake.
          return continueWith(
            resolveQuarantined(state, event.quarantineId, event.decision, authoring, event.nowMs),
            event.nowMs,
          );

        case "transport_online":
        case "transport_offline": {
          const online = event.kind === "transport_online";
          if (state.ephemeral.online === online) {
            return { state, effects: [], durableChanged: false };
          }
          const next: ClientState = {
            ...state,
            ephemeral: { ...state.ephemeral, online },
          };
          // Going offline abandons every outstanding admission window; §5.2
          // again, the requests themselves are not cancelled.
          return syncStep(online ? next : closeAllCarriers(next), event.nowMs, config);
        }

        case "restart": {
          // §2.5: restart recovers no transmission provenance. Begin the §3.13
          // fenced scan rather than resending from what the database remembers,
          // because a restore can bring back a stale "never sent".
          const fresh: ClientState = {
            durable: state.durable,
            ephemeral: emptyEphemeralState(),
          };
          return continueWith(idle(beginStatusScan(fresh)), event.nowMs);
        }
      }
    },
  };
}
