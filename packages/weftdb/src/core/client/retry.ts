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

import type {
  AttemptNo,
  ExactFieldBase,
  FieldReadResult,
  Hlc,
  MutationOp,
  PendingValueSource,
  SchemaGeneration,
  SemanticAttemptBody,
} from "../protocol/index.ts";

import { hlcEq, hlcLt } from "../protocol/index.ts";
import { emitCorrectedHlc } from "./hlc.ts";
import {
  bumpRevision,
  currentAttempt,
  fieldKeyOf,
  firstPendingBySeq,
  isSettled,
  opMetaAt,
  rowKeyOf,
} from "./records.ts";
import {
  type ClientAuthoringConfig,
  type ClientDurableState,
  type LocalOpMetadata,
  type PendingTransaction,
  type PersistedAttempt,
} from "./types.ts";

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

const nextAttemptNo = (latestEvaluated: AttemptNo): AttemptNo => ((latestEvaluated as number) + 1) as AttemptNo;

function withAttempt(
  txn: PendingTransaction,
  body: SemanticAttemptBody,
  config: ClientAuthoringConfig,
): PendingTransaction {
  const persisted: PersistedAttempt = {
    attemptNo: body.attemptNo,
    semanticBody: body,
    attemptHash: config.attemptHash(body),
  };
  // §2.13: dependents name an operation, so attempts are appended. Same number
  // overwrites in place: §3.8 can require authoring again at the number the
  // relay refused, and the list is keyed by number.
  const existing = txn.attempts.findIndex((a) => a.attemptNo === body.attemptNo);
  const attempts =
    existing < 0 ? [...txn.attempts, persisted] : txn.attempts.map((a, i) => (i === existing ? persisted : a));

  // §3.8: the binding is what the relay has evaluated. Authoring a new
  // attempt does not change it; it survives the return to unprocessed.
  const slot = txn.slotState;
  const latestEvaluatedAttemptNo =
    slot.kind === "retryable"
      ? slot.latestEvaluatedAttemptNo
      : slot.kind === "unprocessed"
        ? slot.latestEvaluatedAttemptNo
        : null;

  return {
    ...txn,
    attempts,
    // The new attempt has never been transmitted, so the slot returns to
    // unprocessed and the sync loop picks it up as the earliest eligible one.
    slotState: {
      kind: "unprocessed",
      currentAttemptNo: body.attemptNo,
      latestEvaluatedAttemptNo,
    },
  };
}

/** Install one repaired record and bump the revision. Every repair here ends here. */
function withPendingTxn(
  durable: ClientDurableState,
  id: string,
  txn: PendingTransaction,
  extra: Partial<Pick<ClientDurableState, "lastEmittedHlc">> = {},
): ClientDurableState {
  return {
    ...durable,
    ...extra,
    revision: bumpRevision(durable.revision),
    pendingTransactions: { ...durable.pendingTransactions, [id]: txn },
  };
}

/**
 * §3.8. Number the slot's next attempt must include.
 *
 * Taken from the relay's binding when it has one, because the relay accepts
 * only that successor. Unbound, the relay accepts any number, so the client's
 * own next one is used and the persisted attempt list stays strictly increasing.
 */
function nextAttemptForSlot(txn: PendingTransaction): AttemptNo | null {
  const slot = txn.slotState;
  if (slot.kind === "retryable") return nextAttemptNo(slot.latestEvaluatedAttemptNo);
  if (slot.kind !== "unprocessed") return null;
  // `?? null`, not `=== null`: a record rehydrated from a database written
  // before this field existed has it absent rather than null, and arithmetic
  // on `undefined` would silently produce a NaN attempt number.
  const bound = slot.latestEvaluatedAttemptNo ?? null;
  return bound === null ? (((slot.currentAttemptNo as number) + 1) as AttemptNo) : nextAttemptNo(bound);
}

function headerFrom(body: SemanticAttemptBody, attemptNo: AttemptNo) {
  return {
    protocolVersion: body.protocolVersion,
    writerId: body.writerId,
    deviceTxnSeq: body.deviceTxnSeq,
    txnId: body.txnId,
    attemptNo,
    authoredEpoch: body.authoredEpoch,
    authoredSchemaGeneration: body.authoredSchemaGeneration,
  };
}

function nextMutationBody(
  body: Extract<SemanticAttemptBody, { kind: "mutation" }>,
  attemptNo: AttemptNo,
  ops: readonly MutationOp[],
): SemanticAttemptBody {
  return { ...headerFrom(body, attemptNo), kind: "mutation", ops };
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

/**
 * `(record, opIndex)` key for §2.13 pending value-source retargeting: where
 * a corrected HLC for one op of one local record has landed, so a dependent's
 * pending exact-base can be repointed.
 */
export const pendKey = (localTxnRecordId: string, opIndex: number): string => `${localTxnRecordId} ${opIndex}`;

/**
 * §2.13 / §6.4. An op whose pending exact-base targets a version that has
 * just moved is re-pointed at where it landed. Shared by clock-skew suffix
 * repair so a change to how a pending reference resolves cannot be made in
 * one caller and missed in another.
 *
 * `moved` maps `pendKey(oldRecord, opIndex)` to the corrected HLC; an op
 * with nothing to retarget, or whose target has not moved, passes through.
 */
export function retargetPendingRefs(
  op: MutationOp,
  baseSource: PendingValueSource | null,
  moved: ReadonlyMap<string, Hlc>,
): MutationOp {
  if (
    op.kind === "set" &&
    op.mode === "exact_base" &&
    op.base.kind === "present" &&
    baseSource !== null &&
    baseSource.kind === "pending"
  ) {
    const to = moved.get(pendKey(baseSource.localTxnRecordId, baseSource.opIndex));
    if (to !== undefined) return { ...op, base: { ...op.base, hlc: to } };
  }
  return op;
}

/**
 * §4.10. After a record's op versions move, rewrite every other unresolved
 * transaction whose exact-base PENDING-names those ops so the declared HLC
 * still names the op it points at.
 *
 * The HLC and nothing else. §2.13 gives this rule one job, rewriting a
 * dependent's declared version "without guessing which provisional version
 * another transaction was authored against", and §4.10 answers that guess
 * directly: a queued edit stays authored against the version it was written
 * from even after its predecessor is rebased, and merges `diff3(B, C, B')`
 * when it meets the result.
 *
 * Moving the declared hash onto the predecessor's post-rebase bytes states
 * the opposite. The dependent then matches at the relay, §4.9 raises no
 * conflict, and the merge the rebase folded in from another device is
 * overwritten with nothing reported. The pairing this leaves, a hash from the
 * version the dependent was authored from beside the HLC of where that op
 * landed, is what makes the relay ask for the merge.
 *
 * `cascadeIntraRecordPending` does rewrite the hash, and correctly. Its
 * predecessor is an earlier op of the same body, which §4.7 evaluates as
 * prefix simulation, so it really is the new ancestor, and it moves
 * `baseValue` with it.
 */
function retargetInterRecordPending(
  durable: ClientDurableState,
  originId: string,
  moved: ReadonlyMap<string, Hlc>,
  config: ClientAuthoringConfig,
): ClientDurableState {
  if (moved.size === 0) return durable;
  const dependents = directDependentsOf(durable, originId);
  if (dependents.length === 0) return durable;

  const pending: Record<string, PendingTransaction> = { ...durable.pendingTransactions };
  let changed = false;

  for (const depId of dependents) {
    const txn = pending[depId];
    if (txn === undefined) continue;
    const attempt = currentAttempt(txn);
    if (attempt === null || attempt.semanticBody.kind !== "mutation") continue;
    const body = attempt.semanticBody;
    let opsChanged = false;
    const ops = body.ops.map((op, i) => {
      const src = opMetaAt(txn, i)?.baseSource ?? null;
      const next = retargetPendingRefs(op, src, moved);
      if (next !== op) opsChanged = true;
      return next;
    });
    if (!opsChanged) continue;
    const attemptNo = nextAttemptForSlot(txn);
    if (attemptNo === null) continue;
    pending[depId] = withAttempt(txn, nextMutationBody(body, attemptNo, ops), config);
    changed = true;
  }

  if (!changed) return durable;
  return {
    ...durable,
    revision: bumpRevision(durable.revision),
    pendingTransactions: pending,
  };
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

  // §4.9 step 2: a new stamp above the current version. Correcting rather
  // than simply emitting keeps it clear of the version the relay reported.
  const conflicted = new Map<string, FieldReadResult>();
  for (const c of outcome.conflicts) {
    const op = body.ops[c.opIndex];
    if (op === undefined || op.kind !== "set") continue;
    conflicted.set(fieldKeyOf({ table: op.table, rowUid: op.rowUid, field: op.field }), c.current);
  }
  if (conflicted.size === 0) return null;

  let previous: Hlc | null = durable.lastEmittedHlc;
  for (const c of outcome.conflicts) {
    if (c.current.kind === "present") {
      previous = previous === null || hlcLt(previous, c.current.record.hlc) ? c.current.record.hlc : previous;
    }
  }
  const wallMs = previous === null ? 0 : previous.wallMs;
  const hlc = emitCorrectedHlc(durable, previous, wallMs);

  const ops: MutationOp[] = body.ops.map((op, i) => {
    if (op.kind !== "set") return op;
    const key = fieldKeyOf({ table: op.table, rowUid: op.rowUid, field: op.field });
    const current = conflicted.get(key);
    if (current === undefined) return op;
    const meta = opMetaAt(txn, i);
    const value = config.resolveMerge({
      local: op.value,
      base: meta?.baseValue ?? null,
      current,
    });
    if (op.mode === "lww") return { ...op, value, hlc };
    return { ...op, value, hlc, base: baseFromCurrent(current, config.digest) };
  });

  const opMetadata = txn.opMetadata.map((m) => {
    const op = body.ops[m.opIndex];
    if (op === undefined || op.kind !== "set") return m;
    const key = fieldKeyOf({ table: op.table, rowUid: op.rowUid, field: op.field });
    if (!conflicted.has(key)) return m;
    // After merge this op's ancestor is the relay current that caused the
    // conflict, not a still-pending local predecessor.
    return { ...m, baseSource: { kind: "relay" as const } };
  });

  const changed = new Set<number>();
  for (const c of outcome.conflicts) changed.add(c.opIndex);
  // §4.9 / §5.20: the repaired op is a new ancestor for later same-record
  // ops in this body. §4.10 would leave those later ops pointing at the
  // pre-repair version, which is the *inter*-transaction rule.
  const cascaded = cascadeIntraRecordPending(durable, String(txn.localTxnRecordId), ops, opMetadata, changed, config);

  const moved = new Map<string, Hlc>();
  for (let i = 0; i < cascaded.ops.length; i += 1) {
    const before = body.ops[i];
    const after = cascaded.ops[i];
    if (before !== undefined && after !== undefined && !hlcEq(before.hlc, after.hlc)) {
      moved.set(pendKey(id, i), after.hlc);
    }
  }

  return retargetInterRecordPending(
    withPendingTxn(
      durable,
      id,
      {
        ...withAttempt(
          { ...txn, opMetadata: cascaded.opMetadata },
          nextMutationBody(body, nextAttemptNo(slot.latestEvaluatedAttemptNo), cascaded.ops),
          config,
        ),
        rebaseAttempts: txn.rebaseAttempts + 1,
      },
      { lastEmittedHlc: cascaded.lastHlc ?? hlc },
    ),
    id,
    moved,
    config,
  );
}

/**
 * §4.9 / §5.20 intra-attempt suffix repair. After an earlier op in *this*
 * record changes, rewrite every later op whose §2.13 provenance PENDING-names
 * it, directly or transitively (`A→B→C`: repairing A must rewrite C).
 *
 * Distinct from `retargetPendingRefs` / §4.10: those retarget a *different*
 * queued transaction's original ancestor. Same-record edges are prefix
 * simulation, so the later op's exact-base ancestor is the repaired
 * predecessor in this body, not the field as it stood at attempt entry.
 *
 * Later ops keep their authored value. Ancestry (`base`)
 * and, when the repaired predecessor now sorts at or above a later stamp,
 * the later HLC are rewritten so the next attempt remains a strictly
 * increasing run (§2.8). The merge resolver is not re-invoked on the suffix:
 * that would invent a new user value for an op the application already wrote.
 *
 * Same-record PENDING dies with this body; §3.19 abort retention is
 * inter-record only.
 */
function cascadeIntraRecordPending(
  durable: ClientDurableState,
  localTxnRecordId: string,
  ops: readonly MutationOp[],
  opMetadata: readonly LocalOpMetadata[],
  changed: ReadonlySet<number>,
  config: ClientAuthoringConfig,
): { readonly ops: MutationOp[]; readonly opMetadata: LocalOpMetadata[]; readonly lastHlc: Hlc | null } {
  const mutated = new Set(changed);
  const nextOps = [...ops];
  const nextMeta = [...opMetadata];
  let lastHlc: Hlc | null = durable.lastEmittedHlc;
  for (const index of mutated) {
    const stamp = nextOps[index]?.hlc;
    if (stamp !== undefined) {
      lastHlc = lastHlc === null || hlcLt(lastHlc, stamp) ? stamp : lastHlc;
    }
  }

  // Same-record only. Inter-record PENDING is §4.10 / `retargetPendingRefs`.
  const namesChanged = (src: PendingValueSource | null): src is Extract<PendingValueSource, { kind: "pending" }> =>
    src !== null &&
    src.kind === "pending" &&
    String(src.localTxnRecordId) === localTxnRecordId &&
    mutated.has(src.opIndex);

  // Fixpoint: rewriting B can make C name a now-mutated B. Skip already
  // rewritten indices; they are the new ancestor, not candidates.
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (let i = 0; i < nextOps.length; i += 1) {
      if (mutated.has(i)) continue;
      const meta = nextMeta[i];
      if (meta === undefined) continue;
      const basePending = namesChanged(meta.baseSource) ? meta.baseSource : null;
      if (basePending === null) continue;

      let op = nextOps[i];
      let next = meta;
      if (op.kind === "set" && op.mode === "exact_base") {
        const pred = nextOps[basePending.opIndex];
        if (pred !== undefined && pred.kind === "set") {
          // Prefix ancestor at the predecessor's new version. `baseSource`
          // stays PENDING-to-predecessor; only the declared version moves.
          op = {
            ...op,
            base: { kind: "present", hlc: pred.hlc, hash: config.digest(pred.value) },
          };
          next = { ...next, baseValue: pred.value };
        } else if (pred !== undefined && op.base.kind === "present") {
          op = { ...op, base: { ...op.base, hlc: pred.hlc } };
        }
      }

      const floors: Hlc[] = [];
      const pred = nextOps[basePending.opIndex];
      if (pred !== undefined) floors.push(pred.hlc);
      let floor: Hlc | null = lastHlc;
      for (const candidate of floors) {
        floor = floor === null || hlcLt(floor, candidate) ? candidate : floor;
      }
      // A repaired predecessor may now sit at or above this op's original
      // stamp. Re-emit so the attempt stays a strictly increasing HLC run.
      if (floor !== null && !hlcLt(floor, op.hlc)) {
        const restamp = emitCorrectedHlc(durable, floor, floor.wallMs);
        op = { ...op, hlc: restamp };
        lastHlc = restamp;
      }

      nextOps[i] = op;
      nextMeta[i] = next;
      mutated.add(i);
      progressed = true;
    }
  }

  return { ops: nextOps, opMetadata: nextMeta, lastHlc };
}

// =====================================================================
// §4.7 stamp_too_low re-emits a stamp above the current version
// =====================================================================

/**
 * Exact ancestry matched, so unlike `merge_required` there is nothing to
 * rebase: base and value stand for the restamped op itself, only its stamp
 * moves. Same slot, new attempt, numbered from the slot binding.
 *
 * `cascadeIntraRecordPending` carries that move through the rest of the
 * body: a later op's own HLC re-emitted where the restamped predecessor now
 * sorts at or above it (§2.8), and any same-record exact-base ancestor
 * rebuilt from predecessor bytes that, here, did not change.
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

  const floor = outcome.minimumExclusiveHlc;
  const previous =
    durable.lastEmittedHlc === null || hlcLt(durable.lastEmittedHlc, floor) ? floor : durable.lastEmittedHlc;
  const hlc = emitCorrectedHlc(durable, previous, floor.wallMs);

  const ops = body.ops.map((op, i) => (i === outcome.opIndex ? { ...op, hlc } : op));
  const changed = new Set<number>([outcome.opIndex]);
  const cascaded = cascadeIntraRecordPending(
    durable,
    String(txn.localTxnRecordId),
    ops,
    txn.opMetadata,
    changed,
    config,
  );

  const moved = new Map<string, Hlc>();
  for (let i = 0; i < cascaded.ops.length; i += 1) {
    const before = body.ops[i];
    const after = cascaded.ops[i];
    if (before !== undefined && after !== undefined && !hlcEq(before.hlc, after.hlc)) {
      moved.set(pendKey(id, i), after.hlc);
    }
  }

  const nextBody = nextMutationBody(body, nextAttemptNo(slot.latestEvaluatedAttemptNo), cascaded.ops);

  return retargetInterRecordPending(
    withPendingTxn(
      durable,
      id,
      {
        ...withAttempt({ ...txn, opMetadata: cascaded.opMetadata }, nextBody, config),
        rebaseAttempts: txn.rebaseAttempts + 1,
      },
      { lastEmittedHlc: cascaded.lastHlc ?? hlc },
    ),
    id,
    moved,
    config,
  );
}

/**
 * §7.5 / §7.6 / §7.7. `schema_generation_changed` on a push is a §3.10
 * non-outcome error, so the slot binding does not move. Same slot, same
 * attempt number, `authored_schema_generation` re-stamped to the generation
 * a later handshake granted.
 */
export function retryStaleSchemaGeneration(
  durable: ClientDurableState,
  id: string,
  txn: PendingTransaction,
  currentGeneration: SchemaGeneration,
  config: ClientAuthoringConfig,
): ClientDurableState | null {
  const attempt = currentAttempt(txn);
  if (attempt === null) return null;
  const body = attempt.semanticBody;
  if (body.authoredSchemaGeneration === currentGeneration) return null;

  const attemptNo = nextAttemptForSlot(txn);
  if (attemptNo === null) return null;

  const header = { ...headerFrom(body, attemptNo), authoredSchemaGeneration: currentGeneration };
  const nextBody: SemanticAttemptBody =
    body.kind === "mutation"
      ? { ...header, kind: "mutation", ops: body.ops }
      : { ...header, kind: "abort", reason: body.reason };

  return withPendingTxn(durable, id, withAttempt(txn, nextBody, config));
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
 * authoritative, so this is not self-inflicted: some other writer's accepted
 * stamp is ahead of this relay's clock, and a correction above the floor
 * would exceed §6.1's future-clock allowance. Stop; do not emit something
 * that cannot be accepted. Relay time only moves forward (§6.6), so the
 * condition clears on its own.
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

  // §6.2 step 2: unresolved suffix from the earliest nonterminal slot, in
  // writer-sequence order, which is the order the relay will evaluate them in.
  const suffix = Object.entries(durable.pendingTransactions)
    .filter(
      ([, t]) =>
        t.writerId === skewed.writerId &&
        t.deviceTxnSeq >= skewed.deviceTxnSeq &&
        (t.slotState.kind === "unprocessed" || t.slotState.kind === "retryable"),
    )
    .sort((a, b) => (a[1].deviceTxnSeq as number) - (b[1].deviceTxnSeq as number));
  if (suffix.length === 0) return null;

  const moved = new Map<string, Hlc>();
  const next: Record<string, PendingTransaction> = { ...durable.pendingTransactions };
  const repaired: string[] = [];
  // §6.3. Above `observed_hlc_floor`, and not above the rejected provisional
  // futures `lastEmittedHlc` holds: those are what is being repaired.
  let previous: Hlc | null = durable.observedHlcFloor;

  for (const [id, txn] of suffix) {
    const attempt = currentAttempt(txn);
    if (attempt === null || attempt.semanticBody.kind !== "mutation") continue;
    const body = attempt.semanticBody;

    const ops = body.ops.map((op, i) => {
      // §6.4 step 1: corrected stamps in causal order across the whole suffix.
      const hlc = emitCorrectedHlc(durable, previous, relayNowMs);
      previous = hlc;
      const meta = opMetaAt(txn, i);
      // §6.4 steps 2-3: re-point a PENDING base at where its target version
      // landed. Shared with `migration.ts` recover restamping.
      const rewritten = retargetPendingRefs({ ...op, hlc }, meta?.baseSource ?? null, moved);
      moved.set(pendKey(id, i), hlc);
      return rewritten;
    });

    const isSkewed = id === skewedId;
    // §3.8: the slot the relay evaluated takes its next attempt number from
    // the stored binding. Suffix members the relay never evaluated are
    // unbound, so their number is unconstrained and simply advances.
    const attemptNo: AttemptNo = isSkewed
      ? nextAttemptNo(slot.latestEvaluatedAttemptNo)
      : (((attempt.attemptNo as number) + 1) as AttemptNo);

    const nextBody = nextMutationBody(body, attemptNo, ops);
    next[id] = {
      ...withAttempt(txn, nextBody, config),
      // §6.5: only the transaction that received the rejection consumes a
      // skew allowance; the rest changed only because they depended on the
      // provisional sequence.
      skewAttempts: isSkewed ? txn.skewAttempts + 1 : txn.skewAttempts,
    };
    repaired.push(id);
  }

  if (repaired.length === 0) return null;
  return {
    repaired,
    durable: {
      ...durable,
      revision: bumpRevision(durable.revision),
      // §6.4: store the final corrected stamp. `observedHlcFloor` does not
      // advance merely because these repaired attempts exist, since nothing
      // has accepted them.
      lastEmittedHlc: previous,
      pendingTransactions: next,
    },
  };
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
