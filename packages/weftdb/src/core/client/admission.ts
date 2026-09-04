/**
 * §5.1 response admission: `receiveEnvelope` and the per-phase `admit*`
 * functions, §3.8-§3.10 slot-state advancement, and §3.17 writer migration.
 * Section markers refer to SPEC.md.
 */

import type {
  AttemptReceipt,
  DeviceTxnSeq,
  Epoch,
  HandshakeResponse,
  PullResponse,
  RelayEnvelope,
  SessionRelayBody,
  SnapshotResponse,
  WriterId,
} from "../protocol/index.ts";

import {
  atBootstrapCursor,
  advanceStatusScan,
  beginStatusScan,
  carrierOf,
  closeCarrier,
  restartSession,
  restartStatusScan,
} from "./sync.ts";
import { inboxRecoverableSet, openEpochWriter } from "./migration.ts";
import { retryStaleSchemaGeneration } from "./retry.ts";
import { bumpRevision, currentAttempt, noTransition } from "./records.ts";
import {
  applyPullShadow,
  applySnapshotShadow,
  finalizeTerminals,
  quarantineOf,
  settleRemovedIntent,
  slotStillOpen,
} from "./shadow.ts";
import { applyClassification, classifyFromTxnStatus, inboxHeldIntents, reclassifyForEpoch } from "./classification.ts";

import {
  type ActiveCarrier,
  type CarrierKind,
  type ClientAuthoringConfig,
  type ClientDurableState,
  type ClientState,
  type ClientTransition,
  type PendingTransaction,
  type SlotState,
  type StatusScan,
} from "./types.ts";

export function notifying(state: ClientState): ClientTransition {
  return { state, effects: [{ kind: "notify_local_observers" }], durableChanged: true };
}

/** Shared tail of `admitPull` / `admitSnapshot`: install `durable`, close `kind`, bump revision, notify. */
function admitted(state: ClientState, durable: ClientDurableState, kind: CarrierKind): ClientTransition {
  return notifying(
    closeCarrier(
      {
        durable: { ...durable, revision: bumpRevision(state.durable.revision) },
        ephemeral: state.ephemeral,
      },
      kind,
    ),
  );
}

function admittedPull(state: ClientState, carrier: ActiveCarrier, response: PullResponse): boolean {
  return (
    carrier.kind === "pull" &&
    // §5.8 pull-carrier admission
    response.epoch === state.durable.shadowEpoch &&
    response.schemaGeneration === state.durable.schemaGeneration &&
    response.fromSeq === state.durable.lastRelaySeq &&
    carrier.fromSeq === state.durable.lastRelaySeq
  );
}

function admittedSnapshot(carrier: ActiveCarrier, response: SnapshotResponse): boolean {
  // §5.13: session, request, and epoch/generation must match the target this
  // request was issued against. The first two alone would admit a response
  // built under a different epoch or generation; `applySnapshotShadow` adopts
  // both unconditionally.
  return (
    carrier.kind === "snapshot" &&
    response.epoch === carrier.targetEpoch &&
    response.schemaGeneration === carrier.targetSchemaGeneration
  );
}

/**
 * §5.1: which phase's carrier a response body belongs to. No open carrier, or
 * a mismatched request id, is discarded before payload interpretation.
 */
function phaseOf(body: SessionRelayBody): CarrierKind {
  switch (body.kind) {
    case "pull":
      return "pull";
    case "snapshot":
      return "snapshot";
    case "txn_status":
      return "txn_status";
    case "retire_writer":
      return "retire_writer";
    default:
      return "push";
  }
}

interface AuthoringContext {
  readonly authoring: ClientAuthoringConfig | undefined;
  readonly nowMs: number;
}

export function receiveEnvelope(state: ClientState, envelope: RelayEnvelope, ctx: AuthoringContext): ClientTransition {
  const unchanged: ClientTransition = noTransition(state);

  if (envelope.kind === "handshake_envelope") {
    // §5.1: a handshake predates the session, so request id and expected
    // phase are the whole of its admission.
    const carrier = carrierOf(state.ephemeral, "handshake");
    if (carrier === null || carrier.requestId !== envelope.requestId) return unchanged;
    return admitHandshake(state, envelope.body);
  }

  if (envelope.kind === "advance_envelope") {
    // §5.22. Makes a pull due and installs nothing, so a stale or forged
    // notice costs one pull that finds nothing.
    if (envelope.scopeId !== state.durable.scopeId) return unchanged;
    if (state.ephemeral.advanceNotified) return unchanged;
    return noTransition({
      durable: state.durable,
      ephemeral: { ...state.ephemeral, advanceNotified: true },
    });
  }

  if (state.ephemeral.sessionId === null) return unchanged;
  if (envelope.sessionId !== state.ephemeral.sessionId) return unchanged;

  const phase = phaseOf(envelope.body);
  const carrier = carrierOf(state.ephemeral, phase);
  if (carrier === null || carrier.requestId !== envelope.requestId) return unchanged;

  const body = envelope.body;

  if (body.kind === "pull") return admitPull(state, carrier, body);
  if (body.kind === "snapshot") return admitSnapshot(state, carrier, body, ctx);

  if (
    body.kind === "push_receipt" ||
    body.kind === "attempt_identity_conflict" ||
    body.kind === "push_protocol_error"
  ) {
    return admitPushResponse(state, carrier, body, ctx);
  }

  if (body.kind === "txn_status") return admitTxnStatus(state, carrier, body);
  if (body.kind === "retire_writer") return admitRetireWriter(state, body, ctx);

  // §5.1: the response matched the outstanding carrier, so the carrier closes
  // whether or not the payload is interpreted.
  return noTransition(closeCarrier(state, phase));
}

function admitPull(
  state: ClientState,
  carrier: ActiveCarrier,
  body: Extract<SessionRelayBody, { kind: "pull" }>,
): ClientTransition {
  if (body.disposition !== null) {
    // Pull-admission refusals, and the one recovery that discharges each:
    //
    //   cursor_below_tombstone_floor  §5.7. A hard purge was missed, so only a
    //                                 snapshot can be correct again.
    //   cursor_ahead                  relay is behind the client's cursor;
    //                                 after §1.4 restoration the shadow
    //                                 describes history the relay no longer
    //                                 has. Snapshot is the only shared cut.
    //   epoch_mismatch                §5.16. Nothing across an epoch
    //                                 replacement is comparable, so reinstall
    //                                 the set wholesale. §3.5 invalidates
    //                                 the session the pull was issued under.
    //   schema_generation_changed     §7.6. The client may not proceed on a
    //                                 generation it has not negotiated.
    //                                 §7.5 handshake is the only place a
    //                                 generation is established.
    const needsSnapshot =
      body.disposition === "cursor_below_tombstone_floor" ||
      body.disposition === "cursor_ahead" ||
      body.disposition === "epoch_mismatch";
    const needsHandshake = body.disposition === "epoch_mismatch" || body.disposition === "schema_generation_changed";
    const durable: ClientDurableState = {
      ...state.durable,
      revision: bumpRevision(state.durable.revision),
      resyncRequired: state.durable.resyncRequired || needsSnapshot,
    };
    const withDurable = closeCarrier({ durable, ephemeral: state.ephemeral }, "pull");
    return notifying(needsHandshake ? restartSession(withDurable) : withDurable);
  }
  if (!admittedPull(state, carrier, body)) {
    return noTransition(state);
  }
  // One atomic local transaction: shadow application, floor processing, then
  // transaction-granular reconciliation (§5.9, §5.10, §5.19).
  const durable = finalizeTerminals(applyPullShadow(state.durable, body));
  // A cut the relay reached is a head it had: known head never goes backwards
  // and never falls behind the cursor. Without this, `planNextRequest` would
  // pull once against the handshake head and then never again.
  const head = state.ephemeral.knownRelayHead;
  const known = head === null || body.throughSeq > head ? body.throughSeq : head;
  return admitted(
    { durable: state.durable, ephemeral: { ...state.ephemeral, knownRelayHead: known } },
    durable,
    "pull",
  );
}

function admitSnapshot(
  state: ClientState,
  carrier: ActiveCarrier,
  body: Extract<SessionRelayBody, { kind: "snapshot" }>,
  ctx: AuthoringContext,
): ClientTransition {
  if (!admittedSnapshot(carrier, body)) {
    // §5.13. The response is for the outstanding request but was built
    // against a different epoch or schema generation than it targeted, so it
    // may not be applied, because `applySnapshotShadow` adopts both
    // unconditionally. Retrying the same target would loop forever, because
    // the target comes from the last handshake, and only a new handshake can
    // move it (§3.5, §7.5).
    return noTransition(restartSession(state));
  }
  const applied = applySnapshotShadow(state.durable, body);
  if (body.epoch === state.durable.shadowEpoch) {
    return admitted(state, finalizeTerminals(applied), "snapshot");
  }
  // §2.1 / §2.7: the replacement identity is minted against the state this
  // transition began from, which no later transition can present again.
  const replacement = ctx.authoring === undefined ? null : ctx.authoring.mintWriter(state.durable);
  return admitted(state, replaceEpoch(applied, body.epoch, replacement), "snapshot");
}

/**
 * §3.18, in its order. Install the replacement-epoch snapshot as current-state
 * truth, quarantine intent the abandoned history cannot answer for, then
 * create a fresh writer.
 *
 * §3.18 / §5.16: across an epoch boundary the client's writer is
 * automatically invalid, so its fence is dropped.
 *
 * Old-epoch intent is reclassified rather than finalized: §5.16 says nothing
 * from the abandoned history is comparable, so a receipt's `outcomeRelaySeq`
 * cannot be measured against the replacement shadow's cursor. §3.18 makes
 * that intent `historically_ambiguous` by construction; §3.15 sends it to
 * `lineage_uncertain` quarantine.
 *
 * Skipping finalization without reclassifying would strand those slots:
 * never finalized, never quarantined, overlay keys owned by intent that can
 * no longer resolve.
 *
 * Held intent is inboxed before the mint (§2.12's rewind rule), so no `create`
 * reaches `openEpochWriter` holding a uid drawn from the abandoned namespace.
 *
 * A build with no authoring surface can neither mint nor author, so it keeps
 * the writer it cannot use.
 */
function replaceEpoch(applied: ClientDurableState, epoch: Epoch, replacement: WriterId | null): ClientDurableState {
  const quarantined = inboxHeldIntents(
    reclassifyForEpoch({ ...applied, writerFence: null, lastEmittedHlc: null }, epoch, (txn) =>
      (currentAttempt(txn)?.semanticBody.authoredEpoch ?? null) === epoch ? null : "historically_ambiguous",
    ),
  );
  if (replacement === null) return quarantined;
  // §2.13 / §8.21: the records `openEpochWriter` inboxes take their dependents
  // with them and release the overlay entries they were holding.
  return settleRemovedIntent(openEpochWriter(quarantined, replacement, epoch));
}

// =====================================================================
// §3.8-§3.10 / §5.1 Push response admission and slot-state advancement
// =====================================================================

/**
 * §2.12: the local record holding a writer slot. Storage is keyed by
 * `localTxnRecordId`, never `device_txn_seq`, because §2.1 restarts the writer
 * sequence at 1 while §3.17 requires the old writer's unresolved
 * transactions to survive. A response naming `(writer_id, device_txn_seq)`
 * is therefore matched by scanning both.
 */
function findSlotRecord(
  durable: ClientDurableState,
  writerId: WriterId,
  deviceTxnSeq: DeviceTxnSeq,
): readonly [string, PendingTransaction] | null {
  for (const [id, txn] of Object.entries(durable.pendingTransactions)) {
    if (txn.writerId === writerId && txn.deviceTxnSeq === deviceTxnSeq) return [id, txn];
  }
  return null;
}

/**
 * §3.9: slot still accepting outcomes. `unprocessed` and `retryable` do;
 * `terminal` is absorbing; `diverged` needs recovery.
 */
function slotAcceptsOutcome(txn: PendingTransaction): boolean {
  return txn.slotState.kind === "unprocessed" || txn.slotState.kind === "retryable";
}

/**
 * §3.8: slot state an admitted receipt puts the local record into.
 *
 * `latestEvaluatedAttemptNo` is the whole of the client's slot binding: the
 * next attempt is this number plus one. It comes from the admitted receipt,
 * never the client's latest authored attempt. The two diverge when an
 * attempt is refused by a non-outcome error, which creates no receipt and
 * does not advance the relay's slot. Numbering from the client's counter
 * would then skip a number and fail §3.8's successor test forever.
 *
 * A terminal outcome has no binding. §3.10 clears the open-slot binding.
 */
function slotStateFor(receipt: AttemptReceipt): SlotState {
  if (receipt.terminal) {
    return {
      // §5.5: outcome known but the cursor has not reached `outcomeRelaySeq`,
      // so the shadow does not yet reflect it. The ordinary sync loop
      // advances the cursor.
      kind: "terminal_awaiting_cursor",
      terminalAttemptNo: receipt.attemptNo,
      receipt,
    };
  }
  return {
    kind: "retryable",
    currentAttemptNo: receipt.attemptNo,
    latestEvaluatedAttemptNo: receipt.attemptNo,
    receipt,
  };
}

function admitPushResponse(
  state: ClientState,
  carrier: ActiveCarrier,
  body: Extract<SessionRelayBody, { kind: `push_${string}` } | { kind: "attempt_identity_conflict" }>,
  ctx: AuthoringContext,
): ClientTransition {
  const closed = closeCarrier(state, "push");
  const untouched: ClientTransition = noTransition(closed);

  // §3.10: which errors do not consume the slot. `missing_predecessor`, a
  // stale fence, schema or epoch mismatch, `attempt_identity_conflict`,
  // `slot_identity_conflict`, `invalid_attempt_progression`,
  // `receipt_window_full` and the other writer-divergence errors are not
  // outcomes: they create no receipt, do not advance `processed_txn_seq`,
  // do not mutate synchronized state, and do not change the open-slot
  // binding. The carrier closes and the slot is left as it was.
  //
  // `stale_writer_fence` is the exception. §2.2: a newer fence revokes this
  // connection's authority, so re-sending under the fence it still holds
  // can never succeed. Drop the fence and the session so the next handshake
  // re-acquires under §3.6. `admitRetireWriter` uses the same answer.
  if (body.kind === "push_protocol_error" && body.disposition === "stale_writer_fence") {
    return {
      state: restartSession({
        durable: {
          ...closed.durable,
          revision: bumpRevision(closed.durable.revision),
          writerFence: null,
        },
        ephemeral: closed.ephemeral,
      }),
      effects: [],
      durableChanged: true,
    };
  }
  // §7.6 / §7.5 / §7.7: the carrier names the slot this response is about,
  // since `push_protocol_error` itself carries no writer/slot identity.
  // `retryStaleSchemaGeneration` re-stamps it once a later handshake has
  // granted a newer generation than the one this attempt was authored with.
  if (body.kind === "push_protocol_error" && body.disposition === "schema_generation_changed") {
    const generation = closed.durable.schemaGeneration;
    const config = ctx.authoring;
    if (generation === null || config === undefined || carrier.kind !== "push") return untouched;
    const found = findSlotRecord(closed.durable, carrier.writerId, carrier.deviceTxnSeq);
    if (found === null) return untouched;
    const [id, txn] = found;
    const attempt = currentAttempt(txn);
    if (attempt === null || attempt.attemptNo !== carrier.attemptNo || !slotAcceptsOutcome(txn)) return untouched;
    const repaired = retryStaleSchemaGeneration(closed.durable, id, txn, generation, config);
    if (repaired === null) return untouched;
    return notifying({ durable: repaired, ephemeral: closed.ephemeral });
  }
  // §3.7 / §3.10. `writer_retired` applies to the whole writer, so every
  // attempt on this slot answers to the same fault and admission needs no
  // attempt-number gate.
  if (body.kind === "push_protocol_error" && body.disposition === "writer_retired") {
    if (carrier.kind !== "push") return untouched;
    const found = findSlotRecord(closed.durable, carrier.writerId, carrier.deviceTxnSeq);
    if (found === null) return untouched;
    const [id, txn] = found;
    if (!slotAcceptsOutcome(txn)) return untouched;
    return divergeSlot(closed, id, txn, "writer retired");
  }
  // §3.8 / §3.9.
  if (body.kind === "attempt_identity_conflict") {
    const found = findSlotRecord(closed.durable, body.writerId, body.deviceTxnSeq);
    if (found === null) return untouched;
    const [id, txn] = found;
    const attempt = currentAttempt(txn);
    if (attempt === null) return untouched;
    if (body.attemptNo !== attempt.attemptNo) {
      const prepared = txn.attempts.some((a) => a.attemptNo >= body.attemptNo);
      if (!prepared && slotAcceptsOutcome(txn)) {
        return divergeSlot(
          closed,
          id,
          txn,
          `attempt identity conflict for attempt ${String(body.attemptNo)}, above every attempt prepared locally`,
        );
      }
      return untouched;
    }
    if (!slotAcceptsOutcome(txn)) return untouched;
    return divergeSlot(closed, id, txn, `attempt identity conflict for attempt ${String(body.attemptNo)}`);
  }
  if (body.kind !== "push_receipt") return untouched;

  const receipt = body.receipt;
  const found = findSlotRecord(state.durable, receipt.writerId, receipt.deviceTxnSeq);
  if (found === null) return untouched;
  const [id, txn] = found;

  const attempt = currentAttempt(txn);
  if (attempt === null) return untouched;

  // §3.9. An attempt response older than the client's current attempt number
  // is historical information only: it cannot create another retry, restore
  // `retryable`, change a terminal slot, or alter the relay shadow. The hash
  // is checked with it because §3.8 binds one attempt key to one semantic
  // hash, so a differing hash names a body this record never authored.
  if (receipt.attemptNo !== attempt.attemptNo) {
    // §3.9 also treats a response whose attempt number is greater than local
    // state as a divergence unless that attempt was already durably prepared
    // here. Every attempt this database authored is in `attempts`, so one
    // above all of them was authored by a different copy of this writer.
    const prepared = txn.attempts.some((a) => a.attemptNo >= receipt.attemptNo);
    if (!prepared && slotAcceptsOutcome(txn)) {
      return divergeSlot(
        closed,
        id,
        txn,
        `push receipt for attempt ${String(receipt.attemptNo)}, above every attempt prepared locally`,
      );
    }
    return untouched;
  }
  if (receipt.attemptHash !== attempt.attemptHash) {
    return untouched;
  }
  if (!slotAcceptsOutcome(txn)) return untouched;

  const pendingTransactions = {
    ...state.durable.pendingTransactions,
    [id]: { ...txn, slotState: slotStateFor(receipt) },
  };
  // §5.5: finalize immediately when the cursor has already reached
  // `outcomeRelaySeq`. A transaction whose candidates all lost allocated no
  // sequence, so its outcome sequence can be one the client already holds.
  // The ordinary sync loop resolves the rest on its next admitted pull.
  const durable = finalizeTerminals({
    ...state.durable,
    revision: bumpRevision(state.durable.revision),
    pendingTransactions,
  });

  return notifying({ durable, ephemeral: closed.ephemeral });
}

// =====================================================================
// §3.13 Fenced status scan that admits one status read
// =====================================================================

/**
 * §3.13 step 4. Classify one unresolved transaction from a status read made
 * under the fence this procedure acquired, and apply §3.15's consequence.
 *
 * The fence check is the whole guarantee. A response read under any other
 * fence, such as after the scan restarted or a clone advanced the writer,
 * does not satisfy steps 1-4 as one procedure, so nothing may be concluded
 * and the scan begins again.
 */
function admitTxnStatus(
  state: ClientState,
  carrier: ActiveCarrier,
  body: Extract<SessionRelayBody, { kind: "txn_status" }>,
): ClientTransition {
  const closed = closeCarrier(state, "txn_status");
  const scan = state.ephemeral.statusScan;
  if (scan === null || scan.fence === null || carrier.kind !== "txn_status") {
    return noTransition(closed);
  }

  // Slot comes from the carrier. Receipt-bearing variants of
  // `TxnStatusResponse` include no slot identity, and the carrier is what
  // §5.1 already matched the response against. The payload cannot name
  // the slot.
  const found = findSlotRecord(state.durable, carrier.writerId, carrier.deviceTxnSeq);
  if (found === null) {
    // The record went away under the scan. Advance past the id the scan asked
    // about rather than passing nothing, or `pending` never drains and the
    // writer stays paused.
    return noTransition(advanceStatusScan(closed, scan.pending[0] ?? ""));
  }
  const [id, txn] = found;

  // The read must have happened under this procedure's fence.
  if (body.disposition === "stale_writer_fence") {
    return noTransition(restartStatusScan(closed));
  }

  // §3.9 / §3.17 step 3: this receipt names the local transaction (`txnId`
  // matches) at an attempt this copy never prepared, so another incarnation
  // of this writer continued the retry chain. `classifyFromTxnStatus` cannot
  // compare content it never held, so this is resolved first: a terminal
  // outcome is reconciled the same way an ordinary push receipt is; a
  // retryable one is unresolved intent this copy cannot safely keep
  // retrying, and goes to quarantine as `writer_diverged`.
  if (
    (body.disposition === "terminal_receipt" || body.disposition === "retryable_receipt") &&
    body.receipt.txnId === txn.txnId &&
    !txn.attempts.some((a) => a.attemptNo === body.receipt.attemptNo)
  ) {
    const advanced = advanceStatusScan(closed, id);
    if (body.receipt.terminal) {
      const pendingTransactions = {
        ...state.durable.pendingTransactions,
        [id]: { ...txn, slotState: slotStateFor(body.receipt) },
      };
      const durable = finalizeTerminals({
        ...state.durable,
        revision: bumpRevision(state.durable.revision),
        pendingTransactions,
      });
      return notifying({ durable, ephemeral: advanced.ephemeral });
    }
    const pendingTransactions = { ...state.durable.pendingTransactions };
    delete pendingTransactions[id];
    const quarantine = {
      ...state.durable.quarantine,
      [id]: quarantineOf(txn, "writer_diverged", null),
    };
    return notifying({
      durable: settleRemovedIntent({
        ...state.durable,
        revision: bumpRevision(state.durable.revision),
        pendingTransactions,
        quarantine,
      }),
      ephemeral: advanced.ephemeral,
    });
  }

  const classification = classifyFromTxnStatus(body, txn);
  const advanced = advanceStatusScan(closed, id);
  if (classification === null) {
    // Inconclusive, or an ordinary outcome the slot already accounts for.
    // Either way this record is done with the scan and nothing is recorded.
    return noTransition(advanced);
  }

  // §3.18 owns an epoch replacement, and its first step is installing the
  // replacement-epoch snapshot. Removing the record here consumes a
  // `device_txn_seq` the relay has not terminalized, and §2.3 then refuses
  // every later slot of this writer for as long as it lives. §3.19's abort
  // cannot close that slot either, because §2.4 fixes `authored_epoch` into
  // the attempt and §3.19 chains the abort from it, so the abort names the
  // abandoned epoch too. `replaceEpoch` inboxes this record and opens a
  // replacement writer once the snapshot arrives.
  if (body.disposition === "unknown_after_epoch_reset" && slotStillOpen(state.durable, txn)) {
    return noTransition(advanced);
  }

  const effect = applyClassification(txn, classification, state.durable.shadowEpoch);
  const pendingTransactions = { ...state.durable.pendingTransactions };
  const quarantine = { ...state.durable.quarantine };
  if (effect.kind === "pending") pendingTransactions[id] = effect.transaction;
  else {
    // §3.15 quarantines a slot §3.13 read as terminal-with-no-receipt, whose
    // number the relay's `processed_txn_seq` already covers, so this record
    // owes no §3.19 abort.
    //
    // §2.13: the referenced operation must be retained while any unresolved
    // transaction names it, and a transaction built on intent whose fate
    // cannot be settled has a lineage that cannot be settled either.
    // `settleRemovedIntent` below takes that closure, and keeps a dependent
    // whose own slot is still open for its abort (§2.3).
    quarantine[id] = effect.intent;
    delete pendingTransactions[id];
  }

  return notifying({
    // §2.13 / §8.21: a quarantined record takes its dependents and releases
    // the overlay entries it was holding.
    durable: settleRemovedIntent({
      ...state.durable,
      revision: bumpRevision(state.durable.revision),
      pendingTransactions,
      quarantine,
    }),
    ephemeral: advanced.ephemeral,
  });
}

// =====================================================================
// §3.17 Writer migration
// =====================================================================

/**
 * §3.7 / §3.17 steps 6 and 8. The old writer is retired, so a new one may be
 * created and the recoverable set inboxed in one atomic local transaction.
 *
 * Steps 4-5 (drop PENDING, abort the bound retryable) run before this
 * request is issued. `retire_writer` alone does not terminalize the slot.
 *
 * `already_retired` counts: the requirement is that the old writer cannot
 * create another state transition, and a writer some other copy already
 * retired satisfies it.
 *
 * `stale_writer_fence` does not. §3.7: another clone acquired a newer fence,
 * so this copy's view is not authoritative and recovery must restart. The
 * fence is dropped so the next handshake re-establishes it.
 */
function admitRetireWriter(
  state: ClientState,
  body: Extract<SessionRelayBody, { kind: "retire_writer" }>,
  ctx: AuthoringContext,
): ClientTransition {
  const closed = closeCarrier(state, "retire_writer");
  if (body.disposition === "stale_writer_fence") {
    return {
      state: restartSession({
        durable: { ...closed.durable, revision: bumpRevision(closed.durable.revision), writerFence: null },
        ephemeral: closed.ephemeral,
      }),
      effects: [],
      durableChanged: true,
    };
  }
  const authoring = ctx.authoring;
  if (authoring === undefined) return noTransition(closed);

  // §2.1: a new writer is created when the old one was explicitly retired.
  // Transaction sequence begins at 1; fresh creation namespace.
  const newWriterId = authoring.mintWriter(closed.durable);

  // Rotation first: "the recoverable set" is the intent of a writer that is
  // no longer current (§3.17). Inboxing against a state that still named
  // the old writer as current would find nothing to recover. §3.11's
  // acknowledgement for the writer being retired is read there too, which is
  // why the retiring identity is passed rather than inferred from the map.
  const rotated: ClientDurableState = { ...closed.durable, writerId: newWriterId };
  const inboxed = inboxRecoverableSet(rotated, closed.durable.writerId);

  // §2.13: inboxed records leave `pendingTransactions`, so anything left
  // naming one of them is swept into quarantine rather than left dangling.
  // §5.6: retirement replaces the session, same as the sibling
  // stale_writer_fence branch above.
  return notifying(
    restartSession({
      durable: settleRemovedIntent(inboxed),
      ephemeral: closed.ephemeral,
    }),
  );
}

/**
 * §3.9 `diverged`, and its recovery trigger.
 *
 * §3.9 defines the condition, §3.13 the fenced status scan that answers
 * "what happened?", and §3.17 the writer migration that follows. A diverged
 * slot that waits for an unrelated restart holds its writer sequence for an
 * arbitrary time, and nothing else in the loop ever asks about it.
 *
 * Entering `diverged` begins the scan. `beginStatusScan` already includes
 * diverged slots, and it drops the session so §3.13 step 2's fence
 * acquisition happens inside the procedure. That is why the scan cannot
 * reuse the fence the client is holding.
 */
function divergeSlot(state: ClientState, id: string, txn: PendingTransaction, reason: string): ClientTransition {
  const diverged: ClientState = {
    durable: {
      ...state.durable,
      revision: bumpRevision(state.durable.revision),
      pendingTransactions: {
        ...state.durable.pendingTransactions,
        [id]: { ...txn, slotState: { kind: "diverged", reason } },
      },
    },
    ephemeral: state.ephemeral,
  };
  return notifying(beginStatusScan(diverged));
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
function admitHandshake(state: ClientState, response: HandshakeResponse): ClientTransition {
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
