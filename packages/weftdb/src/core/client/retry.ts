/**
 * SPEC §4.9 / §4.7 / §6.1-§6.5 / §3.17 / §3.19 / §3.20. Reconciling a slot
 * the relay returned a retryable outcome for, aborting when the client's own
 * policy is spent, and aborting a still-bound retryable under §3.17 rewind.
 *
 * §3.8: the next attempt is `latestEvaluatedAttemptNo + 1` from the relay's
 * slot binding, never the client's latest authored attempt. A non-outcome
 * refusal creates no receipt and does not move the binding, so numbering from
 * the client's counter would skip a number and fail the successor test.
 */

import type { ExactFieldBase, FieldReadResult, Hlc, SemanticAttemptBody } from "../protocol/index.ts";

import { hlcMaxNullable } from "../protocol/index.ts";
import {
  bumpRevision,
  currentAttempt,
  fieldKeyOf,
  firstPendingBySeq,
  headerFrom,
  isSettled,
  nextAttemptForSlot,
  nextAttemptNo,
  opMetaAt,
  rowKeyOf,
  withAttempt,
} from "./records.ts";
import { type StampedOp, stampSuffix, stampedOpsOf } from "./stamp.ts";
import { type ClientAuthoringConfig, type ClientDurableState, type PendingTransaction } from "./types.ts";

/**
 * §3.19 abort reasons this core emits. Sent on the wire as
 * `AbortedOutcome.reason` so `quarantineReasonFor` records why the slot closed
 * instead of flattening every abort to "other".
 */
export const ABORT_REASON_RETRY_EXHAUSTED = "client_retry_limit_exhausted";
export const ABORT_REASON_DOOMED = "doomed_precondition";
/** §3.17 step 5. Bound retryable closeout under rewind; leftover goes to inbox. */
export const ABORT_REASON_REWIND = "rewind_recovery";
/**
 * §2.3 / §3.19. Closeout of a slot whose intent was withdrawn while the slot
 * was still open. `PendingTransaction.withdrawnTo` carries the quarantine
 * reason, so this string names how the slot closed and nothing more.
 */
export const ABORT_REASON_WITHDRAWN = "withdrawn_intent";

/** Install one repaired record and bump the revision. */
function withPendingTxn(durable: ClientDurableState, id: string, txn: PendingTransaction): ClientDurableState {
  return {
    ...durable,
    revision: bumpRevision(durable.revision),
    pendingTransactions: { ...durable.pendingTransactions, [id]: txn },
  };
}

// =====================================================================
// §2.13. Pending dependents
// =====================================================================

/**
 * Whether any other unresolved transaction holds a §2.13 PENDING dependency
 * on one of this record's ops.
 *
 * §3.19 abort empties the body, so aborting would leave the dependent's
 * exact base naming a version that no longer exists.
 * §2.13 retains the referenced operation, because record-level retention
 * leaves the named op gone just the same.
 */
export function hasPendingDependents(durable: ClientDurableState, localTxnRecordId: string): boolean {
  return directDependentsOf(durable, localTxnRecordId).length > 0;
}

/** Unresolved records holding a §2.13 PENDING reference directly on `id`. */
export function directDependentsOf(durable: ClientDurableState, localTxnRecordId: string): readonly string[] {
  const out: string[] = [];
  for (const [id, txn] of Object.entries(durable.pendingTransactions)) {
    if (id === localTxnRecordId || isSettled(txn)) continue;
    const names = txn.opMetadata.some(
      (meta) =>
        meta.baseSource !== null &&
        meta.baseSource.kind === "pending" &&
        meta.baseSource.localTxnRecordId === localTxnRecordId,
    );
    if (names) out.push(id);
  }
  return out;
}

/**
 * §2.13. `id` plus every unresolved record that depends on it, transitively.
 *
 * Any decision removing a record has to act on the closure: removing one
 * alone leaves dependents naming a record that is gone, and their exact base
 * would describe a version that will never exist.
 */
export function dependencyClosure(durable: ClientDurableState, localTxnRecordId: string): readonly string[] {
  const seen = new Set<string>([localTxnRecordId]);
  const queue = [localTxnRecordId];
  while (queue.length > 0) {
    const next = queue.shift() as string;
    for (const dependent of directDependentsOf(durable, next)) {
      if (seen.has(dependent)) continue;
      seen.add(dependent);
      queue.push(dependent);
    }
  }
  return [...seen];
}

// =====================================================================
// §4.9 merge_required rebases onto the current exact version
// =====================================================================

/**
 * §4.9 step 1: the current relay version becomes the new declared ancestor.
 * The hash travels with the HLC because §4.8 rejects ABA: matching bytes
 * alone would accept a value that changed and changed back.
 */
function baseFromCurrent(current: FieldReadResult, digest: ClientAuthoringConfig["digest"]): ExactFieldBase {
  return current.kind === "absent"
    ? { kind: "absent" }
    : { kind: "present", hlc: current.record.hlc, hash: digest(current.record.value) };
}

export function retryMerge(
  durable: ClientDurableState,
  id: string,
  txn: PendingTransaction,
  config: ClientAuthoringConfig,
): ClientDurableState | null {
  const slot = txn.slotState;
  if (slot.kind !== "retryable") return null;
  const outcome = slot.receipt.outcome;
  if (outcome.kind !== "merge_required") return null;
  // §3.20: the client's own durable budget is the only retry budget; the
  // relay enforces none, so reaching it triggers §3.19's explicit abort.
  if (txn.rebaseAttempts >= config.clientRetryLimit) return null;

  const attempt = currentAttempt(txn);
  if (attempt === null || attempt.semanticBody.kind !== "mutation") return null;
  const body = attempt.semanticBody;

  const conflicted = new Map<string, FieldReadResult>();
  for (const c of outcome.conflicts) {
    const op = body.ops[c.opIndex];
    if (op === undefined || op.kind !== "set") continue;
    conflicted.set(fieldKeyOf({ table: op.table, rowUid: op.rowUid, field: op.field }), c.current);
  }
  if (conflicted.size === 0) return null;

  let floor: Hlc | null = null;
  let startIndex = -1;
  for (const current of conflicted.values()) {
    if (current.kind === "present") floor = hlcMaxNullable(floor, current.record.hlc);
  }

  const sourceOps = stampedOpsOf(body);
  const ops: StampedOp[] = sourceOps.map((op, i) => {
    if (op.kind !== "set") return op;
    const key = fieldKeyOf({ table: op.table, rowUid: op.rowUid, field: op.field });
    const current = conflicted.get(key);
    if (current === undefined) return op;
    if (startIndex < 0) startIndex = i;
    const value = config.resolveMerge({
      local: op.value,
      base: opMetaAt(txn, i)?.baseValue ?? null,
      current,
    });
    if (op.mode === "lww") return { ...op, value };
    return { ...op, value, base: baseFromCurrent(current, config.digest) };
  });

  const opMetadata = txn.opMetadata.map((m) => {
    const op = body.ops[m.opIndex];
    if (op === undefined || op.kind !== "set") return m;
    const key = fieldKeyOf({ table: op.table, rowUid: op.rowUid, field: op.field });
    if (!conflicted.has(key)) return m;
    return { ...m, baseSource: { kind: "relay" as const } };
  });

  const result = stampSuffix(
    durable,
    {
      recordId: id,
      opIndex: startIndex,
      floor,
      clockSkew: null,
      consumes: "rebaseAttempts",
      edited: { ops, opMetadata },
    },
    config,
  );
  return result === null ? null : result.durable;
}

// =====================================================================
// §4.7 stamp_too_low re-stamps the suffix above the receipt's minimum
// =====================================================================

/**
 * Exact ancestry matched, so unlike `merge_required` there is nothing to
 * rebase: only stamps move, from the named op on (§6.4).
 */
export function retryRestamp(
  durable: ClientDurableState,
  id: string,
  txn: PendingTransaction,
  config: ClientAuthoringConfig,
): ClientDurableState | null {
  const slot = txn.slotState;
  if (slot.kind !== "retryable") return null;
  const outcome = slot.receipt.outcome;
  if (outcome.kind !== "stamp_too_low") return null;
  if (txn.rebaseAttempts >= config.clientRetryLimit) return null;

  const attempt = currentAttempt(txn);
  if (attempt === null || attempt.semanticBody.kind !== "mutation") return null;
  const body = attempt.semanticBody;
  const target = body.ops[outcome.opIndex];
  if (target === undefined) return null;

  const result = stampSuffix(
    durable,
    {
      recordId: id,
      opIndex: outcome.opIndex,
      floor: outcome.minimumExclusiveHlc,
      clockSkew: null,
      consumes: "rebaseAttempts",
      edited: null,
    },
    config,
  );
  return result === null ? null : result.durable;
}

// =====================================================================
// §3.19 / §3.20 explicit abort
// =====================================================================

/**
 * §3.19. An abort is the slot's next attempt and has no special identity. A
 * delayed stale abort cannot close a slot after a different attempt at the
 * same number ran, because it collides on the exact attempt key (§3.8).
 *
 * §3.20: reaction to a retryable outcome the client's own durable policy will
 * not retry again, and the only thing that ends a retry chain. The relay
 * never refuses an attempt on a client budget. Both counters are tested,
 * because testing only `rebaseAttempts` would leave a skew-only chain with
 * no abort path, so it could only end at the relay's structural ceiling,
 * which §3.20 says a conforming client never approaches.
 */
export function abortSlot(
  durable: ClientDurableState,
  id: string,
  txn: PendingTransaction,
  config: ClientAuthoringConfig,
): ClientDurableState | null {
  const slot = txn.slotState;
  if (slot.kind !== "retryable") return null;
  if (txn.rebaseAttempts < config.clientRetryLimit && txn.skewAttempts < config.clientRetryLimit) {
    return null;
  }
  // §2.13: emptying the body would dangle a dependent's exact base;
  // the record surviving is not enough.
  if (hasPendingDependents(durable, id)) return null;

  const attempt = currentAttempt(txn);
  if (attempt === null) return null;

  const nextBody: SemanticAttemptBody = {
    ...headerFrom(attempt.semanticBody, nextAttemptNo(slot.latestEvaluatedAttemptNo)),
    kind: "abort",
    reason: ABORT_REASON_RETRY_EXHAUSTED,
  };

  return withPendingTxn(durable, id, withAttempt(txn, nextBody, config));
}

/**
 * §3.17 steps 4-5. Inbox-bound records will not be transmitted, so their
 * client-only `PENDING` edges must not block abort of the open bound slot.
 */
function dropPendingFromInboxBound(durable: ClientDurableState): ClientDurableState {
  let changed = false;
  const pending: Record<string, PendingTransaction> = { ...durable.pendingTransactions };
  for (const [id, txn] of Object.entries(pending)) {
    if (txn.writerId !== durable.writerId || isSettled(txn)) continue;
    const opMetadata = txn.opMetadata.map((m) =>
      m.baseSource !== null && m.baseSource.kind === "pending" ? { ...m, baseSource: { kind: "relay" as const } } : m,
    );
    if (opMetadata.some((m, i) => m !== txn.opMetadata[i])) {
      pending[id] = { ...txn, opMetadata };
      changed = true;
    }
  }
  if (!changed) return durable;
  return {
    ...durable,
    revision: bumpRevision(durable.revision),
    pendingTransactions: pending,
  };
}

function boundRetryableOf(durable: ClientDurableState): readonly [string, PendingTransaction] | null {
  return firstPendingBySeq(durable, (id, txn) => {
    if (txn.writerId !== durable.writerId || isSettled(txn)) return null;
    if (txn.slotState.kind !== "retryable") return null;
    return [id, txn] as const;
  });
}

/**
 * §3.17 step 5. Abort the still-bound retryable so its receipt enters the
 * acknowledged terminal prefix. Not a spent §3.20 budget: rewind inboxes
 * the leftover and must close the slot before `retire_writer`.
 */
export function abortRewindSlot(
  durable: ClientDurableState,
  id: string,
  txn: PendingTransaction,
  config: ClientAuthoringConfig,
): ClientDurableState | null {
  const slot = txn.slotState;
  if (slot.kind !== "retryable") return null;
  if (hasPendingDependents(durable, id)) return null;

  const attempt = currentAttempt(txn);
  if (attempt === null) return null;

  const nextBody: SemanticAttemptBody = {
    ...headerFrom(attempt.semanticBody, nextAttemptNo(slot.latestEvaluatedAttemptNo)),
    kind: "abort",
    reason: ABORT_REASON_REWIND,
  };

  return withPendingTxn(durable, id, withAttempt(txn, nextBody, config));
}

/**
 * §3.17 steps 4-5, one wake: drop inbox-bound `PENDING` edges, then abort
 * the open bound retryable if one remains.
 */
export function prepareRewindAbort(
  durable: ClientDurableState,
  config: ClientAuthoringConfig,
): ClientDurableState | null {
  const dropped = dropPendingFromInboxBound(durable);
  const bound = boundRetryableOf(dropped);
  if (bound === null) return dropped !== durable ? dropped : null;
  const aborted = abortRewindSlot(dropped, bound[0], bound[1], config);
  return aborted ?? (dropped !== durable ? dropped : null);
}

/**
 * §2.3 / §3.19. Author the abort a withdrawn record owes.
 *
 * §2.3 allocates the sequence number when the mutation commits locally, so a
 * withdrawn record's slot is consumed. Only a terminal outcome frees the
 * writer, and §3.19's abort is the one that mutates no domain register. Until
 * it lands, §2.3 refuses every later slot `missing_predecessor`.
 *
 * Numbered from the stored binding, so a slot the relay bound to a retryable
 * attempt chains from that attempt (§3.8) and an untouched slot takes its
 * first evaluated attempt (§3.19).
 */
export function abortWithdrawnSlot(
  durable: ClientDurableState,
  id: string,
  txn: PendingTransaction,
  config: ClientAuthoringConfig,
): ClientDurableState | null {
  if (txn.withdrawnTo === null) return null;
  const slot = txn.slotState;
  if (slot.kind !== "unprocessed" && slot.kind !== "retryable") return null;

  const attempt = currentAttempt(txn);
  if (attempt === null || attempt.semanticBody.kind === "abort") return null;
  // §2.13. The withdrawal repointed this record's own references; a dependent
  // that still names one of its ops has to be dealt with before the body can
  // be emptied.
  if (hasPendingDependents(durable, id)) return null;

  const attemptNo = nextAttemptForSlot(txn);
  if (attemptNo === null) return null;

  const nextBody: SemanticAttemptBody = {
    ...headerFrom(attempt.semanticBody, attemptNo),
    kind: "abort",
    reason: ABORT_REASON_WITHDRAWN,
  };

  // §3.17 excludes classified intent from transmission; this slot is being
  // closed out and its abort has to reach the relay.
  return withPendingTxn(durable, id, {
    ...withAttempt(txn, nextBody, config),
    recoveryClassification: null,
  });
}

// =====================================================================
// §5.19 aborting a doomed transaction before transmitting it
// =====================================================================

/**
 * §5.19. Whether this transaction would fail against the current relay shadow.
 *
 * The check uses the accepted shadow and never the application overlay or
 * quarantine. Predicting doom from the client's own uncommitted writes would
 * abort on something that may never become authoritative.
 *
 * A set, delete, or restore whose target is absent from the shadow (hard
 * purged) is doomed, unless an earlier op of the same body creates that
 * row. A deleted-but-still-present row is not doomed: field write is
 * independent of liveness (§4.6, §8.23).
 */
export function doomedAgainstShadow(durable: ClientDurableState, txn: PendingTransaction): boolean {
  const attempt = currentAttempt(txn);
  if (attempt === null || attempt.semanticBody.kind !== "mutation") return false;
  const ops = attempt.semanticBody.ops;
  const createdEarlier = new Set<string>();

  for (const op of ops) {
    const key = rowKeyOf({ table: op.table, rowUid: op.rowUid });
    if (op.kind === "create") {
      createdEarlier.add(key);
      continue;
    }
    if (op.kind !== "set" && op.kind !== "delete" && op.kind !== "restore") continue;
    if (createdEarlier.has(key)) continue;
    if (durable.shadow.rows[key] === undefined) return true;
  }
  return false;
}

/**
 * §5.19. Pre-transmit abort of a still-open slot, rather than a reaction to
 * a conflict the relay already adjudicated.
 *
 * The client knows from §3.13 that the transaction is unprocessed, and from
 * refreshed current state that the target row is gone. Transmitting a
 * mutation that must be rejected `missing_row` is pointless: the abort
 * terminalizes the slot, and the complete logical transaction is quarantined
 * when that abort's receipt lands. §5.19 is transaction-granular: one decision.
 *
 * Classification is cleared as the abort is authored. §3.17 excludes
 * classified intent from transmission (rewind inboxes it rather than
 * reconstructing it); this slot is being closed out, and the abort has to reach
 * the relay.
 */
export function abortDoomedSlot(
  durable: ClientDurableState,
  id: string,
  txn: PendingTransaction,
  config: ClientAuthoringConfig,
): ClientDurableState | null {
  const slot = txn.slotState;
  // Only a slot the relay has not evaluated. A retryable one already has an
  // outcome and belongs to `abortSlot`'s §3.20 path.
  if (slot.kind !== "unprocessed") return null;
  // §3.13: known not to have executed. Without this the abort is a guess: an
  // unprocessed-looking slot may simply be one whose receipt has not come back.
  if (txn.recoveryClassification !== "proven_unprocessed") return null;
  if (!doomedAgainstShadow(durable, txn)) return null;
  // §2.13: abort empties the body (§3.19); may not run while another
  // unresolved transaction depends on one of its ops.
  if (hasPendingDependents(durable, id)) return null;

  const attempt = currentAttempt(txn);
  if (attempt === null) return null;
  const attemptNo = nextAttemptForSlot(txn);
  if (attemptNo === null) return null;

  const nextBody: SemanticAttemptBody = {
    ...headerFrom(attempt.semanticBody, attemptNo),
    kind: "abort",
    reason: ABORT_REASON_DOOMED,
  };

  return withPendingTxn(durable, id, {
    ...withAttempt(txn, nextBody, config),
    recoveryClassification: null,
  });
}

// =====================================================================
// §6.2-§6.5 clock-skew suffix repair
// =====================================================================

interface SkewRepairResult {
  readonly durable: ClientDurableState;
  /** Records rewritten, for reporting. */
  readonly repaired: readonly string[];
}

/**
 * §6.3. Whether the accepted observation floor is already so far ahead of
 * relay time that no stamp above it could be accepted.
 *
 * §2.11 only raises `observed_hlc_floor` from HLCs the device knows were
 * accepted, its own committed stamps included, so this is not self-inflicted:
 * an accepted stamp is ahead of this relay's clock, and a correction above
 * the floor would exceed §6.1's future-clock allowance. Stop; do not emit
 * something that cannot be accepted. Relay time only moves forward (§6.6),
 * so the condition clears on its own.
 */
export function clockIsBlocked(durable: ClientDurableState, relayNowMs: number, maxSkewMs: number): boolean {
  const floor = durable.observedHlcFloor;
  return floor !== null && floor.wallMs > relayNowMs + maxSkewMs;
}

/**
 * §6.2 steps 1-5 and §6.4: one atomic rewrite of the whole unresolved suffix.
 *
 * Atomic over the suffix. Later transactions were stamped against the
 * rejected provisional sequence and may hold §2.13 PENDING references
 * into it, so repairing one at a time leaves dependents naming versions
 * that no longer exist.
 *
 * Returns `"blocked"` when §6.3's accepted floor is already too far ahead of
 * relay time to permit a strictly greater valid stamp; null when no repair
 * is otherwise admissible.
 */
export function repairClockSkew(
  durable: ClientDurableState,
  skewedId: string,
  config: ClientAuthoringConfig,
  maxSkewMs: number,
): SkewRepairResult | "blocked" | null {
  const skewed = durable.pendingTransactions[skewedId];
  if (skewed === undefined) return null;
  const slot = skewed.slotState;
  if (slot.kind !== "retryable") return null;
  const outcome = slot.receipt.outcome;
  if (outcome.kind !== "clock_skew") return null;
  // §3.20: a repair consumes a skew allowance; admissible only while this
  // slot's own durable budget is unspent.
  if (skewed.skewAttempts >= config.clientRetryLimit) return null;

  const relayNowMs = outcome.relayNowMs;
  // §6.3: do not invent a correction the accepted floor cannot accommodate.
  // Reported rather than silently skipped so the caller can suppress
  // authoring against a clock already known unusable.
  if (clockIsBlocked(durable, relayNowMs, maxSkewMs)) return "blocked";

  const result = stampSuffix(
    durable,
    {
      recordId: skewedId,
      opIndex: 0,
      floor: null,
      clockSkew: { relayNowMs },
      consumes: "skewAttempts",
      edited: null,
    },
    config,
  );
  return result === null ? null : { durable: result.durable, repaired: result.rewritten };
}

/**
 * §5.6 reconcile-known-nonterminal: repair every slot the relay returned a
 * retryable outcome for, or abort it when §3.20's budget is spent.
 */
export function reconcileRetryables(
  durable: ClientDurableState,
  config: ClientAuthoringConfig,
  maxSkewMs: number,
): ClientDurableState | null {
  const ids = Object.keys(durable.pendingTransactions).sort();
  // §6.3. Tracked across the sweep so the flag reflects the whole picture:
  // set while any slot's repair is refused for the floor reason, and cleared
  // as soon as none is, so that relay time moving forward (§6.6) can clear
  // it without an operator.
  let blocked = false;

  for (const id of ids) {
    const txn = durable.pendingTransactions[id];
    if (txn.slotState.kind !== "retryable") continue;
    // Classified leftover is inboxed rather than repaired and resent (§3.17).
    if (txn.recoveryClassification !== null) continue;
    // Withdrawn intent is not repaired either. Its slot closes by abort (§2.3).
    if (txn.withdrawnTo !== null) continue;

    // §3.20 first: a spent budget ends the chain regardless of the cause.
    const aborted = abortSlot(durable, id, txn, config);
    if (aborted !== null) return withBlockedClock(aborted, false);

    const outcome = txn.slotState.receipt.outcome;
    switch (outcome.kind) {
      case "merge_required": {
        const merged = retryMerge(durable, id, txn, config);
        if (merged !== null) return withBlockedClock(merged, false);
        break;
      }
      case "stamp_too_low": {
        const restamped = retryRestamp(durable, id, txn, config);
        if (restamped !== null) return withBlockedClock(restamped, false);
        break;
      }
      case "clock_skew": {
        const repair = repairClockSkew(durable, id, config, maxSkewMs);
        if (repair === "blocked") {
          blocked = true;
          break;
        }
        // A successful repair proves a valid correction existed, so whatever
        // set the flag no longer holds.
        if (repair !== null) return withBlockedClock(repair.durable, false);
        break;
      }
      default:
        break;
    }
  }

  // Nothing was reconciled, but the blocked-clock verdict may still have moved.
  return blocked === durable.blockedClock ? null : withBlockedClock(durable, blocked);
}

function withBlockedClock(durable: ClientDurableState, blockedClock: boolean): ClientDurableState {
  if (durable.blockedClock === blockedClock) return durable;
  return {
    ...durable,
    revision: bumpRevision(durable.revision),
    blockedClock,
  };
}
