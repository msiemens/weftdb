/**
 * Client sync decisions. Section markers (§x.y) refer to SPEC.md.
 *
 * Lives in `core/` because the world model only sees `ClientProtocol.step`; a
 * loop in `runtime.ts` would be unverified. Pure function of `(state, nowMs,
 * config)`. Identity is a monotone counter, never a clock or random source.
 *
 * §2.5: issuing a request records nothing durable. A persisted "transmitted"
 * flag would be rollbackable and could not serve as evidence; §3.13 does not
 * consult one. Push therefore changes ephemeral state only (`durableChanged:
 * false`).
 */

import type {
  ClientEnvelope,
  DeviceTxnSeq,
  Epoch,
  HandshakeRequest,
  HandshakeResponse,
  PullRequest,
  PushRequest,
  RequestId,
  SessionClientBody,
  SnapshotRequest,
  TimerId,
  WriterId,
} from "../protocol/index.ts";

import {
  anyCarrierOpen,
  bumpRevision,
  carrierOf,
  transmissionPaused,
  type ActiveCarrier,
  type CarrierKind,
  type ClientDurableState,
  type ClientEffect,
  type ClientState,
  type ClientTransition,
  type PendingTransaction,
  type StatusScan,
} from "./types.ts";

import { currentAttempt, isSettled } from "./core.ts";

// =====================================================================
// Configuration
// =====================================================================

export interface ClientSyncConfig {
  /**
   * Sync-timer wake interval. §5.2: re-opens the admission window only; the
   * outstanding request may still arrive and execute.
   */
  readonly requestTimeoutMs: number;
  /** Idle re-poll interval. §5.3: without a realtime hint the client pulls on its own. */
  readonly pollIntervalMs: number;
  /**
   * §6.1/§6.3 future-clock allowance. Distinguishes a correctable stamp above
   * `observed_hlc_floor` from a floor so far ahead of relay time that no valid
   * correction exists. Must match the relay's.
   */
  readonly maxClockSkewMs: number;
}

/**
 * Early window retirement is a liveness problem (§5.2 never cancels). A
 * timeout shorter than RTT can retire every window and stall progress. A
 * long timeout only delays retry when a request is actually lost.
 */
export const DEFAULT_CLIENT_SYNC_CONFIG: ClientSyncConfig = {
  requestTimeoutMs: 120_000,
  pollIntervalMs: 30_000,
  maxClockSkewMs: 60_000,
};

/**
 * One wake per client. `schedule_timer` replaces the same id, so re-scheduling
 * is idempotent and wakes cannot accumulate.
 */
export const syncTimerId = (state: ClientState): TimerId => `sync:${String(state.durable.clientId)}` as TimerId;

/** One per protocol phase is the real bound; this only guarantees termination. */
const MAX_REQUESTS_PER_WAKE = 6;

// =====================================================================
// §5.6 Which slot may be transmitted
// =====================================================================

/**
 * §5.6: smallest still-open slot eligible to transmit, or null.
 *
 * Excludes classified intent (§3.17: rewind inboxes it rather than
 * reconstructing it; `proven_foreign` already belongs to a different semantic
 * transaction) and any slot not of the current writer (§2.12). A generic
 * outbox ordered by sequence would pick up an old writer's record after
 * rotation; §2.1 restarts the new writer at 1, so slot numbers overlap.
 *
 * A `retryable` slot is not eligible: repair means authoring a new attempt
 * (rebase, re-stamp or clock repair), which this port does not do.
 *
 * A withdrawn record (§2.3) is eligible only once its abort is authored. The
 * slot is kept so that abort can close it; the mutation it was holding is not
 * sent.
 */
export function earliestTransmittableSlot(durable: ClientDurableState): PendingTransaction | null {
  let best: PendingTransaction | null = null;
  for (const txn of Object.values(durable.pendingTransactions)) {
    if (txn.slotState.kind !== "unprocessed") continue;
    if (txn.recoveryClassification !== null) continue;
    if (txn.writerId !== durable.writerId) continue;
    const attempt = currentAttempt(txn);
    if (attempt === null) continue;
    if (txn.withdrawnTo !== null && attempt.semanticBody.kind !== "abort") continue;
    if (best === null || txn.deviceTxnSeq < best.deviceTxnSeq) best = txn;
  }
  return best;
}

/**
 * §3.17 step 5. The abort that closes a bound retryable under rewind, still
 * unprocessed so it has not yet been evaluated. `retire_writer` waits for
 * this: retirement cannot create another state transition.
 */
function rewindAbortInFlight(durable: ClientDurableState): PendingTransaction | null {
  let best: PendingTransaction | null = null;
  for (const txn of Object.values(durable.pendingTransactions)) {
    if (txn.writerId !== durable.writerId) continue;
    if (txn.slotState.kind !== "unprocessed") continue;
    const body = currentAttempt(txn)?.semanticBody;
    if (body === undefined || body.kind !== "abort") continue;
    if (best === null || txn.deviceTxnSeq < best.deviceTxnSeq) best = txn;
  }
  return best;
}

function hasBoundRetryable(durable: ClientDurableState): boolean {
  for (const txn of Object.values(durable.pendingTransactions)) {
    if (txn.writerId !== durable.writerId || isSettled(txn)) continue;
    if (txn.slotState.kind === "retryable") return true;
  }
  return false;
}

/** §3.11's map, read for one writer. Absent is zero, which acknowledges nothing. */
export function ackSeqOf(durable: ClientDurableState, writerId: WriterId): DeviceTxnSeq {
  return durable.receiptAckSeqs[String(writerId)] ?? (0 as DeviceTxnSeq);
}

/**
 * §3.11. Greatest `device_txn_seq` N such that this writer's slots 1..N are
 * all durably finalized locally, which is the watermark the client may
 * acknowledge for it.
 *
 * Counts up from the watermark already recorded for that writer. Under that
 * mark `boundFinalizedRecords` has dropped the records, and a `discard` of
 * quarantined intent (§3.16) removes another sequence a scan of records would
 * have needed. Recomputing from zero would read a smaller watermark than one
 * already sent, stop acknowledging, and leave the relay unable to GC under
 * §3.11 until the writer hits `receipt_window_full`.
 *
 * Quarantined intent counts as settled (§5.19 quarantine is the local
 * reconciliation) and lives in `durable.quarantine`, not `pendingTransactions`.
 *
 * Per writer, because §2.1 restarts a replacement writer's sequence at 1, so
 * two writers' slot numbers overlap and one set would merge them.
 */
export function ackCandidateFor(durable: ClientDurableState, writerId: WriterId = durable.writerId): DeviceTxnSeq {
  const settled = new Set<number>();
  for (const txn of Object.values(durable.pendingTransactions)) {
    if (txn.writerId !== writerId) continue;
    if (isSettled(txn)) settled.add(txn.deviceTxnSeq);
  }
  for (const intent of Object.values(durable.quarantine)) {
    // §2.12 held intent never authored has no writer sequence; null is not a slot.
    if (intent.originalWriterId !== writerId || intent.originalDeviceTxnSeq === null) continue;
    settled.add(intent.originalDeviceTxnSeq);
  }
  let n = ackSeqOf(durable, writerId) as number;
  while (settled.has(n + 1)) n += 1;
  return n as DeviceTxnSeq;
}

/**
 * §3.11. The one retired writer's watermark this handshake offers, or null.
 *
 * Every writer in the map but the current one is retired, because §3.17
 * rotates only after `retire_writer` and §3.18 drops the abandoned entry.
 * A watermark of zero acknowledges nothing and is left off the wire.
 *
 * Smallest writer id when the map holds more than one, so the choice is a
 * function of state and a replayed trace offers the same one.
 */
export function retiredWriterAck(durable: ClientDurableState): HandshakeRequest["retiredWriter"] {
  const current = String(durable.writerId);
  let best: HandshakeRequest["retiredWriter"] = null;
  for (const key of Object.keys(durable.receiptAckSeqs).sort()) {
    if (key === current) continue;
    const receiptAckSeq = durable.receiptAckSeqs[key];
    if ((receiptAckSeq as number) <= 0) continue;
    best = { writerId: key as WriterId, receiptAckSeq };
    break;
  }
  return best;
}

/**
 * §3.17. Does this writer hold intent the scan proved unprocessed or foreign?
 *
 * Either means the writer has diverged. `proven_foreign` means the relay gave
 * a slot to a different semantic transaction, and `proven_unprocessed` under
 * a divergence-driven scan means this copy's work never ran. Retirement and a new
 * writer are required; rewind then inboxes the leftover set. §3.15 keeps
 * `historically_ambiguous` out of this entirely.
 */
export function migrationWarranted(durable: ClientDurableState): boolean {
  for (const txn of Object.values(durable.pendingTransactions)) {
    if (txn.writerId !== durable.writerId || isSettled(txn)) continue;
    if (txn.recoveryClassification === "proven_unprocessed" || txn.recoveryClassification === "proven_foreign") {
      return true;
    }
  }
  return false;
}

// =====================================================================
// Request construction
// =====================================================================

function nextRequestId(state: ClientState): RequestId {
  const { durable, ephemeral } = state;
  return `req:${String(durable.clientId)}:${String(durable.revision)}:${ephemeral.nextRequestSeq}` as RequestId;
}

/**
 * SPEC §2.12. Whether a local mutation must be held with no semantic attempt.
 *
 * Five pauses: §6.3 blocked clock, §3.17 writer migration, no confirmed
 * epoch (§2.1), no negotiated schema generation (§7.5), and a §7.5 verdict
 * that refuses this build's schema identity. Epoch and generation are
 * independent because a handshake may grant either while refusing the other.
 * An attempt includes both (§2.4). §3.8 fixes identity at authoring and
 * nothing re-stamps it, so an attempt authored before either fact is known
 * is refused for its whole life and §2.3 blocks every later slot behind it.
 *
 * The refusal is a separate disjunct from the missing generation, and neither
 * covers the other. A build the relay has just refused keeps the generation an
 * earlier handshake granted it, because §7.7 forbids a generation moving
 * backward and §2.12 has a client that has been told one never unlearn it. A
 * refusal nonetheless means the relay's selection has moved past that
 * generation, so §7.6 refuses every attempt naming it, `schema_generation_changed`
 * creates no receipt, and the slot binding does not move. Authoring on would
 * queue work no push can land, with nothing bounding it; held intent is
 * bounded and reports its pressure.
 *
 * Not `writerFence === null`: that is the routine gap between sessions and
 * during migration, where an epoch-aware client authors immediately.
 *
 * The §6.2/§3.17 conditions are derived, so a stored flag cannot disagree
 * with the condition it names. `blockedClock` is the one case that
 * outlives its step, which is why it alone is durable (§6.3).
 */
export function authoringPaused(state: ClientState): boolean {
  return (
    state.durable.blockedClock ||
    migrationWarranted(state.durable) ||
    state.durable.writerEpoch === null ||
    state.durable.schemaGeneration === null ||
    state.durable.schemaRefusal !== null
  );
}

/**
 * SPEC §3.6. Whether this handshake should acquire mutation authority.
 *
 * Control-path checks come first: §7.6 refuses what a client may execute,
 * not who it is, and a schema-refused build still needs §3.13's scan and
 * §3.7's retirement to learn the fate of intent it already authored. Putting
 * the schema test above them reintroduces that lock-out.
 *
 * Genesis is safe to acquire even while refused: a brand-new writer has no
 * other copy to revoke.
 */
export function handshakeNeedsFence(state: ClientState): boolean {
  const { durable, ephemeral } = state;
  if (ephemeral.statusScan !== null) return true; // §3.13 step 2
  if (migrationWarranted(durable)) return true; // §3.17 step 1 / §3.7
  if (durable.writerEpoch === null) return true; // §2.1 genesis
  if (durable.schemaRefusal !== null) return false; // §7.6
  // §7.5 genesis, tested separately from epoch: the two facts are granted on
  // different handshake outcomes and can be missing independently.
  //
  // The final clause cannot cover this. `authoringPaused` is true exactly
  // when an incarnation fact is missing, which is the state a handshake
  // exists to leave, so using it here would be circular: a client that needs
  // a fence in order to author would never ask for one.
  if (durable.schemaGeneration === null) return true;
  return earliestTransmittableSlot(durable) !== null || !authoringPaused(state);
}

/**
 * §5.16. Whether this client holds nothing that names an incarnation, so
 * `shadowEpoch` is a placeholder and carries no claim.
 *
 * Shadow content names one, and the cursor measures it, so sequence zero holds
 * none. A confirmed epoch names one too, because §2.4 stamps it into every
 * attempt this client authors and §3.8 then fixes that attempt's identity for
 * its whole life. Authoring and held-intent flushing both require it (§2.1),
 * so this covers an already authored attempt as well as the next one, and a
 * client at sequence zero can hold both.
 *
 * The cursor alone let a handshake move `shadowEpoch` under an epoch the
 * client was still authoring in. §3.18's recovery runs off `admitSnapshot`
 * comparing the response's epoch against `shadowEpoch`, so a client that had
 * already taken the relay's new epoch there never reclassified that work and
 * never could again. `writer_state_diverged` is the sharp case, because it
 * withholds `writerEpoch` while the cursor clause would still adopt.
 */
function atBootstrapCursor(durable: ClientDurableState): boolean {
  return durable.lastRelaySeq === 0 && durable.writerEpoch === null;
}

function handshakeRequest(state: ClientState): HandshakeRequest {
  const durable = state.durable;
  return {
    kind: "handshake",
    scopeId: durable.scopeId,
    // §2.1 diagnostic metadata only; no protocol decision may read it.
    installationId: durable.installationId,
    schemaVersion: durable.schemaVersion,
    schemaHash: durable.schemaHash,
    // Null only where the client holds nothing from any incarnation. A
    // bootstrap placeholder epoch would look unrecognized, get `epoch_changed`,
    // and `admitSnapshot` would reclassify pending work as §3.15
    // `historically_ambiguous`. A client holding an authored attempt is past
    // that: authoring required a confirmed epoch (§2.1), so `shadowEpoch` is a
    // real one, and §5.16 must be asked about it.
    cursorEpoch: atBootstrapCursor(durable) ? null : durable.shadowEpoch,
    lastRelaySeq: durable.lastRelaySeq,
    // §3.6 / §2.2: the fence advances only under this request, so a client
    // that cannot transmit does not revoke a healthy clone of the same writer.
    acquireWriterFence: handshakeNeedsFence(state),
    writer: {
      writerId: durable.writerId,
      writerEpoch: durable.writerEpoch,
      nextDeviceTxnSeq: durable.nextDeviceTxnSeq,
      receiptAckSeq: ackSeqOf(durable, durable.writerId),
    },
    // §3.11 rotation. The old writer's receipts are still being finalized and
    // acknowledged while the replacement executes, and this is the only
    // carrier left to it.
    retiredWriter: retiredWriterAck(durable),
  };
}

function pullRequest(durable: ClientDurableState): PullRequest {
  return {
    kind: "pull",
    epoch: durable.shadowEpoch,
    schemaGeneration: durable.schemaGeneration,
    fromSeq: durable.lastRelaySeq,
  };
}

function snapshotRequest(state: ClientState): SnapshotRequest {
  return {
    kind: "snapshot",
    // §5.13 names the target epoch and generation so admission can reject a
    // response built against a different one.
    epoch: state.ephemeral.serverEpoch ?? state.durable.shadowEpoch,
    schemaGeneration: state.durable.schemaGeneration,
  };
}

function pushRequest(
  durable: ClientDurableState,
  txn: PendingTransaction,
  writerFence: NonNullable<ClientDurableState["writerFence"]>,
): PushRequest | null {
  const attempt = currentAttempt(txn);
  if (attempt === null) return null;
  return {
    kind: "push",
    writerId: durable.writerId,
    writerFence,
    // §3.2 fused receipt watermark for this writer, so there is no separate ack round trip.
    receiptAckSeq: ackCandidateFor(durable),
    attempt: attempt.semanticBody,
    attemptHash: attempt.attemptHash,
  };
}

// =====================================================================
// §5.6 The decision
// =====================================================================

/**
 * Local work that only an admitted pull or snapshot can advance. §5.6's two
 * steps between the state read and the push:
 *
 *   FINALIZE RESOLVED TRANSACTIONS  §5.5, where a terminal outcome resolves
 *                                   only once the cursor reaches `outcomeRelaySeq`.
 *   RECONCILE KNOWN-NONTERMINAL     §4.9, where a retryable slot is repaired
 *                                   by authoring a new attempt against current
 *                                   state, so it needs the read first.
 */
function pullWouldSettleWork(durable: ClientDurableState): boolean {
  for (const txn of Object.values(durable.pendingTransactions)) {
    const kind = txn.slotState.kind;
    if (kind === "terminal_awaiting_cursor" || kind === "retryable") return true;
  }
  return false;
}

/**
 * §5.6 puts PUSH EARLIEST WRITER SLOT after a state read and PULL after the
 * push, so the loop alternates. Pushing on every wake would starve the pull
 * and §5.5 outcomes would never resolve.
 *
 * Exception: the first push of a session, when FINALIZE and RECONCILE have
 * nothing to do. The push's preconditions, which are a current fence (§2.2)
 * and an eligible slot (§3.17), are already held, and §3.2 re-reads every
 * authorizing fact under serialization, so a prior read proves nothing about
 * the state the relay commits against.
 */
function atPushPhase(state: ClientState): boolean {
  switch (state.ephemeral.lastRequestKind) {
    case "pull":
    case "snapshot":
      return true;
    case "handshake":
      return !pullWouldSettleWork(state.durable);
    default:
      return false;
  }
}

type SyncDecision =
  | { readonly kind: "idle"; readonly reason: string }
  | {
      readonly kind: "request";
      readonly carrier: ActiveCarrier;
      readonly envelope: ClientEnvelope;
    };

/**
 * §5.6 session, as a priority over current state:
 *
 *   HANDSHAKE               no session, or the session was lost
 *   PULL OR SNAPSHOT        a snapshot when only a snapshot can be correct
 *   PUSH EARLIEST SLOT      the smallest eligible open slot
 *   PULL CURRENT STATE      otherwise, to reach outstanding outcomes (§5.5)
 *
 * §5.1 carrier discipline is per phase: a phase whose carrier is still
 * outstanding is skipped. That is what lets a push and a pull overlap,
 * because the pull that resolves a push's outcome does not wait for the push reply.
 */
export function planNextRequest(
  state: ClientState,
  nowMs: number,
  requestId: RequestId,
  config: ClientSyncConfig,
): SyncDecision {
  const { durable, ephemeral } = state;

  if (!ephemeral.online) return { kind: "idle", reason: "transport offline" };

  const base = { requestId, openedAtMs: nowMs };
  const free = (kind: CarrierKind): boolean => carrierOf(ephemeral, kind) === null;

  if (ephemeral.sessionId === null) {
    if (!free("handshake")) {
      return { kind: "idle", reason: "a handshake is already outstanding" };
    }
    return {
      kind: "request",
      carrier: { ...base, kind: "handshake" },
      envelope: {
        kind: "handshake_envelope",
        requestId,
        body: handshakeRequest(state),
      },
    };
  }
  const sessionId = ephemeral.sessionId;
  const session = (body: SessionClientBody): ClientEnvelope => ({
    kind: "session_envelope",
    scopeId: durable.scopeId,
    sessionId,
    requestId,
    body,
  });

  // §3.13 step 3: status under the fence this procedure acquired. Precedes
  // mutation paths: nothing is transmitted for this writer until it answers.
  const scan = ephemeral.statusScan;
  if (scan !== null && scan.fence !== null && scan.pending.length > 0) {
    if (!free("txn_status")) {
      return { kind: "idle", reason: "a status read is already outstanding" };
    }
    const id = scan.pending[0];
    const txn = durable.pendingTransactions[id];
    if (txn !== undefined) {
      return {
        kind: "request",
        carrier: {
          ...base,
          kind: "txn_status",
          writerId: txn.writerId,
          deviceTxnSeq: txn.deviceTxnSeq,
        },
        envelope: session({
          kind: "txn_status",
          writerId: txn.writerId,
          writerFence: scan.fence,
          deviceTxnSeq: txn.deviceTxnSeq,
        }),
      };
    }
  }

  // §3.17 steps 5–6: abort the bound retryable under this fence, then retire.
  // `retire_writer` alone does not terminalize the slot. A PU/PF
  // classification still warrants retirement; the abort must land first.
  if (
    migrationWarranted(durable) &&
    durable.writerFence !== null &&
    free("retire_writer") &&
    !hasBoundRetryable(durable) &&
    rewindAbortInFlight(durable) === null
  ) {
    return {
      kind: "request",
      carrier: { ...base, kind: "retire_writer", writerId: durable.writerId },
      envelope: session({
        kind: "retire_writer",
        writerId: durable.writerId,
        writerFence: durable.writerFence,
      }),
    };
  }

  // §5.7 / §5.16: cursor below the tombstone floor, or epoch replaced. No
  // incremental pull can be correct; snapshot takes precedence.
  if (durable.resyncRequired) {
    if (!free("snapshot")) {
      return { kind: "idle", reason: "a snapshot is already outstanding" };
    }
    const request = snapshotRequest(state);
    return {
      kind: "request",
      carrier: {
        ...base,
        kind: "snapshot",
        targetEpoch: request.epoch,
        targetSchemaGeneration: request.schemaGeneration,
      },
      envelope: session(request),
    };
  }

  // §3.13(1) / §6.2(1) pause suppresses transmission only here: a scan that
  // also blocked its own handshake and status reads could never finish.
  //
  // §3.17 stops ordinary transmission once the writer has diverged. The
  // rewind abort is the exception: it has to reach the relay before retire.
  const fence = durable.writerFence;
  const rewindAbort = migrationWarranted(durable) ? rewindAbortInFlight(durable) : null;
  if (
    !transmissionPaused(ephemeral) &&
    free("push") &&
    fence !== null &&
    (rewindAbort !== null || (!migrationWarranted(durable) && atPushPhase(state)))
  ) {
    const slot = rewindAbort ?? earliestTransmittableSlot(durable);
    if (slot !== null) {
      const request = pushRequest(durable, slot, fence);
      if (request !== null) {
        return {
          kind: "request",
          carrier: {
            ...base,
            kind: "push",
            writerId: slot.writerId,
            deviceTxnSeq: slot.deviceTxnSeq,
            attemptNo: request.attempt.attemptNo,
          },
          envelope: session(request),
        };
      }
    }
  }

  // §5.6 closing step / §5.5: a terminal outcome finalizes only once an
  // admitted pull has advanced the cursor to `outcomeRelaySeq`.
  if (!free("pull")) return { kind: "idle", reason: "a pull is already outstanding" };

  // §5.6 ends "PULL CURRENT STATE → repeat" with no wait. Pull when this
  // client is behind the handshake-reported head, or when §5.5 needs the
  // cursor moved. Caught up with nothing outstanding, idle until the timer.
  //
  // The timer clause is required. Evidence only refreshes by talking to
  // the relay, which this gate prevents, so a caught-up idle client would
  // otherwise go deaf to peer writes. §5.22's notification shortens the
  // wait; it cannot replace it (best-effort, `http` has no channel, a
  // same-session reconnect refreshes nothing).
  // §5.6: the cycle reaches PUSH through PULL, so a slot that became
  // transmittable after the last push is held by `atPushPhase` alone. §4.9
  // repair leaves one and clears the `retryable` state clause 1 reads, so
  // without this the repaired attempt waits out clause 3's interval.
  const pushHeldByPhase =
    !transmissionPaused(ephemeral) &&
    free("push") &&
    fence !== null &&
    !migrationWarranted(durable) &&
    earliestTransmittableSlot(durable) !== null;

  const head = ephemeral.knownRelayHead;
  const since = ephemeral.lastPullAtMs;
  const due =
    pullWouldSettleWork(durable) ||
    pushHeldByPhase ||
    head === null ||
    durable.lastRelaySeq < head ||
    since === null ||
    ephemeral.advanceNotified ||
    ephemeral.pullRequested ||
    nowMs - since >= config.pollIntervalMs;
  if (!due) {
    return { kind: "idle", reason: "caught up, nothing to settle, polled recently" };
  }

  const request = pullRequest(durable);
  return {
    kind: "request",
    carrier: { ...base, kind: "pull", fromSeq: request.fromSeq },
    envelope: session(request),
  };
}

// =====================================================================
// Driving one wake
// =====================================================================

/**
 * Retire every admission window whose response never came, and report when
 * the soonest surviving one expires.
 *
 * One request is outstanding per phase (§5.1). A request lost in the network,
 * whether dropped or answered into a session a restart or rollback has
 * replaced, would otherwise hold its carrier open forever.
 */
function expireCarriers(
  state: ClientState,
  nowMs: number,
  config: ClientSyncConfig,
): { readonly state: ClientState; readonly nextExpiryMs: number | null } {
  const kept: Record<string, ActiveCarrier> = {};
  let nextExpiryMs: number | null = null;
  let dropped = false;
  for (const [kind, carrier] of Object.entries(state.ephemeral.carriers)) {
    if (carrier === undefined) continue;
    const remaining = carrier.openedAtMs + config.requestTimeoutMs - nowMs;
    if (remaining <= 0) {
      dropped = true;
      continue;
    }
    kept[kind] = carrier;
    if (nextExpiryMs === null || remaining < nextExpiryMs) nextExpiryMs = remaining;
  }
  if (!dropped) return { state, nextExpiryMs };
  return {
    state: { durable: state.durable, ephemeral: { ...state.ephemeral, carriers: kept } },
    nextExpiryMs,
  };
}

/**
 * One turn: retire expired admission windows, issue every request §5.6
 * currently calls for, leave a wake scheduled. Ephemeral-only, per §2.5.
 *
 * Issues every request currently due. Carriers are per phase (§5.1), so a
 * push and the pull that resolves it may be outstanding together. Each issue
 * occupies that phase's carrier and `planNextRequest` skips an occupied
 * phase, so the loop runs out of phases. The cap is a termination bound.
 */
export function syncStep(state: ClientState, nowMs: number, config: ClientSyncConfig): ClientTransition {
  const timerId = syncTimerId(state);
  const expired = expireCarriers(state, nowMs, config);

  let current = expired.state;
  const sends: ClientEffect[] = [];
  for (let issued = 0; issued < MAX_REQUESTS_PER_WAKE; issued += 1) {
    const decision = planNextRequest(current, nowMs, nextRequestId(current), config);
    if (decision.kind === "idle") break;
    sends.push({ kind: "send", envelope: decision.envelope });
    current = {
      durable: current.durable,
      ephemeral: {
        ...current.ephemeral,
        // §5.1 superseding a carrier of the same kind closes the old one.
        carriers: {
          ...current.ephemeral.carriers,
          [decision.carrier.kind]: decision.carrier,
        },
        nextRequestSeq: current.ephemeral.nextRequestSeq + 1,
        lastRequestKind: decision.carrier.kind,
        // §5.6 clause 3 resets on issue, not admission: a lost pull has still
        // had its chance; resetting on admission would re-fire the backstop
        // every interval while one is outstanding.
        //
        // §5.22 clears on the same edge, so a notice arriving while this pull
        // is outstanding sets the flag again and earns another pull.
        ...(decision.carrier.kind === "pull"
          ? { lastPullAtMs: nowMs, advanceNotified: false, pullRequested: false }
          : {}),
      },
    };
  }

  if (sends.length === 0) {
    if (!current.ephemeral.online || transmissionPaused(current.ephemeral)) {
      // Transport and pause changes arrive as events; a pending wake would spin.
      return {
        state: current,
        effects: [{ kind: "cancel_timer", timerId }],
        durableChanged: false,
      };
    }
    // Wake when the soonest outstanding window expires.
    return {
      state: current,
      effects: [
        {
          kind: "schedule_timer",
          timerId,
          delayMs: expired.nextExpiryMs ?? config.pollIntervalMs,
        },
      ],
      durableChanged: false,
    };
  }

  return {
    state: current,
    effects: [...sends, { kind: "schedule_timer", timerId, delayMs: config.requestTimeoutMs }],
    durableChanged: false,
  };
}

/**
 * §5.2. Closing a carrier is a client response-admission rule. It does not
 * prove the request cannot still arrive and execute. That proof is writer
 * fencing (§3.4, §3.13). Drops the admission window and nothing else.
 */
export function closeCarrier(state: ClientState, kind: CarrierKind): ClientState {
  if (carrierOf(state.ephemeral, kind) === null) return state;
  const carriers: Record<string, ActiveCarrier> = { ...state.ephemeral.carriers };
  delete carriers[kind];
  return {
    durable: state.durable,
    ephemeral: { ...state.ephemeral, carriers },
  };
}

/**
 * §3.13 steps 1-2. Begin a fenced status scan over every unresolved
 * transaction of the current writer: pause sends, then drop the session so
 * the next handshake performs the fence acquisition as part of this procedure.
 *
 * Dropping the session is what makes step 2 an acquisition rather than a
 * reuse. The fence already held is not admissible however current it is,
 * because §3.13 requires the advance to happen after the pause, which
 * rules out anything being transmitted at the new fence.
 *
 * Unchanged when there is nothing to classify.
 */
export function beginStatusScan(state: ClientState): ClientState {
  if (state.ephemeral.statusScan !== null) return state;
  const pending = Object.entries(state.durable.pendingTransactions)
    .filter(
      ([, t]) =>
        t.writerId === state.durable.writerId &&
        t.recoveryClassification === null &&
        (t.slotState.kind === "unprocessed" || t.slotState.kind === "retryable" || t.slotState.kind === "diverged"),
    )
    .sort((a, b) => (a[1].deviceTxnSeq as number) - (b[1].deviceTxnSeq as number))
    .map(([id]) => id);
  if (pending.length === 0) return state;

  const withoutSession = restartSession(state);
  return {
    durable: withoutSession.durable,
    ephemeral: { ...withoutSession.ephemeral, statusScan: { pending, fence: null } },
  };
}

/** Drop one record from the scan, finishing and unpausing when it empties. */
export function advanceStatusScan(state: ClientState, doneId: string): ClientState {
  const scan = state.ephemeral.statusScan;
  if (scan === null) return state;
  const pending = scan.pending.filter((id) => id !== doneId);
  if (pending.length > 0) {
    return {
      durable: state.durable,
      ephemeral: { ...state.ephemeral, statusScan: { ...scan, pending } },
    };
  }
  return {
    durable: state.durable,
    ephemeral: { ...state.ephemeral, statusScan: null },
  };
}

/**
 * §3.13: the read was not under the fence this procedure acquired, so
 * steps 1-4 did not hold as one procedure and nothing may be concluded.
 * Restarts from step 1.
 */
export function restartStatusScan(state: ClientState): ClientState {
  const scan = state.ephemeral.statusScan;
  if (scan === null) return state;
  const dropped = restartSession(state);
  return {
    durable: dropped.durable,
    ephemeral: { ...dropped.ephemeral, statusScan: { ...scan, fence: null } },
  };
}

/** Retire every phase's admission window, e.g. when the transport drops. */
export function closeAllCarriers(state: ClientState): ClientState {
  if (!anyCarrierOpen(state.ephemeral)) return state;
  return {
    durable: state.durable,
    ephemeral: { ...state.ephemeral, carriers: {} },
  };
}

/**
 * Drop the session so §5.6 restarts at HANDSHAKE.
 *
 * The only recovery from a response that no longer matches what the session
 * was negotiated against, which is a different epoch (§3.5, §5.16) or schema
 * generation (§7.6). Nothing else in the protocol re-establishes either;
 * retrying the stale view would never move the snapshot target or discharge
 * §5.7's resync.
 *
 * Adopting the epoch or generation the response happens to report is not an
 * option, because §7.6 forbids proceeding on a generation the build has not
 * negotiated, and taking one from a payload would bypass §7.5's registry check.
 */
export function restartSession(state: ClientState): ClientState {
  return {
    durable: state.durable,
    ephemeral: {
      ...state.ephemeral,
      sessionId: null,
      carriers: {},
      lastRequestKind: null,
      serverEpoch: null,
    },
  };
}

// =====================================================================
// §3.6 Handshake admission
// =====================================================================

/**
 * §3.6 returns the fence the relay's serialized write path just allocated, so
 * a competing mutation serializes strictly before or after this authority
 * change. §5.1 establishes the fresh session at the same moment.
 *
 * Dispositions the client cannot proceed from become the state that forces
 * the next step, rather than being acted on here:
 *
 *   schema_mismatch        §7.6 does not adopt the generation, so pushes and
 *                          pulls keep failing the generation check until
 *                          the build's schema is resolved.
 *   epoch_changed          §5.16 treats nothing from the abandoned epoch as
 *                          comparable, so only a snapshot can install the
 *                          replacement authoritative set.
 *   resync_required        §5.7, because the cursor is below the tombstone floor.
 *   writer_state_diverged  §3.7/§3.18, so the writer may not acquire another
 *                          fence. Fence is cleared; recovery needs
 *                          retirement and a new writer, which this port
 *                          does not implement.
 */
export function admitHandshake(state: ClientState, response: HandshakeResponse): ClientTransition {
  const durable = state.durable;
  const schemaOk = response.disposition !== "schema_mismatch";
  const writerOk = response.writer !== null && response.disposition !== "writer_state_diverged";

  const needsSnapshot =
    durable.resyncRequired || response.disposition === "resync_required" || response.disposition === "epoch_changed";

  const nextDurable: ClientDurableState = {
    ...durable,
    revision: bumpRevision(durable.revision),
    // §3.6: adopt the fence only when this handshake acquired one. Not on
    // `writerOk`, because the relay reports the current fence either way, and
    // taking a value this handshake did not advance would leave two connections
    // believing they hold one writer's authority (§2.2).
    writerFence:
      writerOk && response.writer !== null && response.writer.fenceAcquired ? response.writer.writerFence : null,
    // §7.5: on a compatible handshake the client shares the relay's schema
    // identity. The `schemaOk` gate holds authoring, because a null
    // generation holds mutations as §2.12 intent: §2.4 fixes
    // `authoredSchemaGeneration` at authoring and an attempt naming a
    // generation the relay never issued is refused for its whole life, and
    // §2.3 then bricks that writer's sequence behind it.
    //
    // Differs from `writerEpoch` below: this adopts on the schema verdict,
    // that one on the writer fence. A handshake may fence a writer while
    // refusing its schema. Do not collapse them.
    schemaGeneration: schemaOk ? response.schemaGeneration : durable.schemaGeneration,
    // Overwritten by every handshake, including a success that clears it, so
    // it cannot outlive the condition it describes.
    schemaRefusal: response.schemaRefusal,
    schemaVersion: schemaOk ? response.schemaVersion : durable.schemaVersion,
    schemaHash: schemaOk ? response.schemaHash : durable.schemaHash,
    // §3.5. The epoch a fenced writer authors in. Adopted only when the
    // writer was actually fenced: an unfenced writer authors nothing, and
    // taking an epoch it cannot push in would let it author against an
    // authority it does not hold. `relayPush` refuses `authoredEpoch !==
    // auth.epoch`.
    writerEpoch: writerOk && response.writer !== null ? response.epoch : durable.writerEpoch,
    // A client holding nothing from any incarnation adopts the relay's epoch.
    // §5.16 makes an epoch a claim about where the client's material came
    // from, and `atBootstrapCursor` is when it has none to claim. A real
    // shadow's epoch is evidence and must never be overwritten by a handshake,
    // and neither is an authored attempt's, which §2.4 has already fixed into
    // the attempt. Sending the bootstrap placeholder instead would get
    // `epoch_mismatch` on the first pull, force a snapshot, and let that
    // snapshot's reclassification quarantine anything authored in the meantime.
    shadowEpoch: atBootstrapCursor(durable) ? response.epoch : durable.shadowEpoch,
    // §2.12 records the shadow epoch on the shadow itself as well as on
    // `shadowEpoch`. The two must stay equal; updating only one of them
    // would split one fact across disagreeing fields.
    shadow: atBootstrapCursor(durable) ? { ...durable.shadow, epoch: response.epoch } : durable.shadow,
    resyncRequired: needsSnapshot,
  };

  const serverEpoch: Epoch = response.epoch;

  // §3.13 step 2: this handshake is the acquisition; the fence it returns is
  // the one the scan's status reads must use. A writer that could not be
  // fenced, whether retired or invalid in a new epoch (§3.7, §3.18),
  // abandons the scan rather than leave the writer paused; §3.17 is the recovery.
  //
  // A handshake that did not acquire also abandons rather than adopting a
  // fence it did not advance, because nothing can be concluded from a status
  // read under a fence some other connection took. `handshakeNeedsFence` asks
  // for one whenever a scan is pending, so this is defensive for a
  // conforming client.
  const scan = state.ephemeral.statusScan;
  const nextScan: StatusScan | null =
    scan === null
      ? null
      : writerOk && response.writer !== null && response.writer.fenceAcquired
        ? { ...scan, fence: response.writer.writerFence }
        : null;

  // §5.1 a fresh session invalidates every carrier opened under the old one.
  return {
    state: {
      durable: nextDurable,
      ephemeral: {
        ...state.ephemeral,
        sessionId: response.sessionId,
        carriers: {},
        serverEpoch,
        statusScan: nextScan,
        // Relay-reported head: lets the loop ask whether there is anything to fetch.
        knownRelayHead: response.relaySeq,
      },
    },
    effects: [],
    durableChanged: true,
  };
}
