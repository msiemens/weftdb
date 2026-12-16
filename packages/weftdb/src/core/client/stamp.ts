/**
 * §2.8 / §2.11 / §6.4 client HLC emission. Comparison lives in `core/protocol/hlc.ts`.
 */

import { WEFT_PROTOCOL_VERSION, hlcEq, hlcLt, hlcMaxNullable } from "../protocol/index.ts";
import type {
  CanonicalBytes,
  DeviceTxnSeq,
  Epoch,
  Hlc,
  LocalTxnRecordId,
  MutationOp,
  PendingValueSource,
  SemanticAttemptBody,
  TxnId,
  WriterId,
  AttemptNo,
} from "../protocol/index.ts";

import {
  bumpRevision,
  currentAttempt,
  fieldKeyOf,
  headerFrom,
  nextAttemptForSlot,
  opMetaAt,
  withAttempt,
} from "./records.ts";
import type { ClientAuthoringConfig, ClientDurableState, LocalOpMetadata, PendingTransaction } from "./types.ts";

declare const emitted: unique symbol;

export type EmittedHlc = Hlc & { readonly [emitted]: true };

type WithEmittedHlc<T> = T extends unknown ? Omit<T, "hlc"> & { readonly hlc: EmittedHlc } : never;

export type StampedOp = WithEmittedHlc<MutationOp>;

type MutationBody = Extract<SemanticAttemptBody, { kind: "mutation" }>;

const mint = (hlc: Hlc): EmittedHlc => hlc as EmittedHlc;

/**
 * §2.11. Greater of last emission and `observed_hlc_floor` (current-epoch
 * authoritative HLCs only). Either may be unset, as with a fresh writer, or after
 * epoch replacement retires the abandoned lineage instead of keeping it.
 */
export function emissionFloor(durable: ClientDurableState): Hlc | null {
  return hlcMaxNullable(durable.observedHlcFloor, durable.lastEmittedHlc);
}

function above(base: Hlc | null, wallMs: number, writerId: WriterId): EmittedHlc {
  if (base === null || wallMs > base.wallMs) {
    return mint({ wallMs, logicalCounter: 0, writerId });
  }
  return mint({ wallMs: base.wallMs, logicalCounter: base.logicalCounter + 1, writerId });
}

/** `count` strictly increasing stamps, each above the previous and the emission floor. */
export function emitHlcRun(durable: ClientDurableState, wallMs: number, count: number): readonly EmittedHlc[] {
  const out: EmittedHlc[] = [];
  const floor = durable.observedHlcFloor;
  let last = durable.lastEmittedHlc;
  for (let i = 0; i < count; i += 1) {
    const next = above(hlcMaxNullable(floor, last), wallMs, durable.writerId);
    out.push(next);
    last = next;
  }
  return out;
}

/** A persisted body's ops, whose HLCs were emitted when the body was authored. */
export function stampedOpsOf(body: MutationBody): readonly StampedOp[] {
  return body.ops as readonly StampedOp[];
}

// =====================================================================
// §2.8 writer stamp order
// =====================================================================

function holdsStamps(txn: PendingTransaction): boolean {
  const slot = txn.slotState;
  if (slot.kind === "unprocessed" || slot.kind === "retryable") return true;
  if (slot.kind === "terminal_awaiting_cursor" || slot.kind === "terminal_finalized") {
    return slot.receipt.outcome.kind === "committed";
  }
  return false;
}

/**
 * §2.8. Greatest HLC among the writer's ops in transactions before
 * `deviceTxnSeq` that can still take effect or already did.
 */
export function previousOpHlc(
  durable: Pick<ClientDurableState, "pendingTransactions">,
  writerId: WriterId,
  deviceTxnSeq: DeviceTxnSeq,
): Hlc | null {
  let best: Hlc | null = null;
  for (const txn of Object.values(durable.pendingTransactions)) {
    if (txn.writerId !== writerId || txn.deviceTxnSeq >= deviceTxnSeq || !holdsStamps(txn)) continue;
    const attempt = currentAttempt(txn);
    if (attempt === null || attempt.semanticBody.kind !== "mutation") continue;
    const ops = attempt.semanticBody.ops;
    if (ops.length > 0) best = hlcMaxNullable(best, ops[ops.length - 1].hlc);
  }
  return best;
}

function assertWriterStampOrder(preceding: Hlc | null, ops: readonly StampedOp[]): void {
  let previous = preceding;
  for (let i = 0; i < ops.length; i += 1) {
    const hlc = ops[i].hlc;
    if (previous !== null && !hlcLt(previous, hlc)) {
      throw new Error(
        `§2.8 writer stamp order: op ${i} at ${JSON.stringify(hlc)} is not above ${JSON.stringify(previous)}`,
      );
    }
    previous = hlc;
  }
}

export function freshMutationBody(params: {
  readonly writerId: WriterId;
  readonly deviceTxnSeq: DeviceTxnSeq;
  readonly txnId: TxnId;
  readonly authoredEpoch: Epoch;
  readonly ops: readonly StampedOp[];
  readonly preceding: Hlc | null;
}): SemanticAttemptBody {
  const { preceding, ...rest } = params;
  assertWriterStampOrder(preceding, rest.ops);
  return {
    protocolVersion: WEFT_PROTOCOL_VERSION,
    attemptNo: 0 as AttemptNo,
    kind: "mutation",
    ...rest,
  };
}

export function nextMutationBody(
  body: MutationBody,
  attemptNo: AttemptNo,
  ops: readonly StampedOp[],
  preceding: Hlc | null,
): SemanticAttemptBody {
  assertWriterStampOrder(preceding, ops);
  return { ...headerFrom(body, attemptNo), kind: "mutation", ops };
}

// =====================================================================
// §2.13 pending references
// =====================================================================

const pendKey = (localTxnRecordId: string, opIndex: number): string => `${localTxnRecordId} ${opIndex}`;

/**
 * §2.13 / §6.4. An op whose pending exact-base targets a version that has
 * just moved is re-pointed at where it landed. `moved` maps
 * `pendKey(record, opIndex)` to the new HLC.
 */
function retargetPendingRefs(
  op: StampedOp,
  baseSource: PendingValueSource | null,
  moved: ReadonlyMap<string, Hlc>,
): StampedOp {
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

// =====================================================================
// §6.4 suffix re-stamp
// =====================================================================

export interface SuffixRepair {
  readonly recordId: string;
  readonly opIndex: number;
  readonly floor: Hlc | null;
  readonly clockSkew: { readonly relayNowMs: number } | null;
  readonly consumes: "rebaseAttempts" | "skewAttempts";
  readonly edited: {
    readonly ops: readonly StampedOp[];
    readonly opMetadata: readonly LocalOpMetadata[];
  } | null;
}

export interface SuffixResult {
  readonly durable: ClientDurableState;
  readonly rewritten: readonly string[];
}

const isOpen = (txn: PendingTransaction): boolean =>
  txn.slotState.kind === "unprocessed" || txn.slotState.kind === "retryable";

/**
 * §6.4. From `repair.opIndex` of `repair.recordId` to the end of the writer's
 * unresolved suffix, keep an op's HLC when it is strictly above the floor and
 * the previous op's, and otherwise emit one above both. A clock-skew repair
 * re-emits every op. Later pending exact-base references follow the ops they
 * name, and every changed body becomes a new attempt. An exact-base `set` whose
 * ancestor is older than an earlier `set` of the same field in the walk is
 * re-authored against that `set` (§2.13).
 */
export function stampSuffix(
  durable: ClientDurableState,
  repair: SuffixRepair,
  config: ClientAuthoringConfig,
): SuffixResult | null {
  const start = durable.pendingTransactions[repair.recordId];
  if (start === undefined) return null;
  const startAttempt = currentAttempt(start);
  if (startAttempt === null || startAttempt.semanticBody.kind !== "mutation") return null;

  const suffix = Object.entries(durable.pendingTransactions)
    .filter(
      ([id, txn]) =>
        id === repair.recordId ||
        (txn.writerId === start.writerId && txn.deviceTxnSeq > start.deviceTxnSeq && isOpen(txn)),
    )
    .sort((a, b) => (a[1].deviceTxnSeq as number) - (b[1].deviceTxnSeq as number));

  const floor = hlcMaxNullable(durable.observedHlcFloor, repair.floor);
  const moved = new Map<string, Hlc>();
  const next: Record<string, PendingTransaction> = { ...durable.pendingTransactions };
  const rewritten: string[] = [];
  let previous: Hlc | null = previousOpHlc(durable, start.writerId, start.deviceTxnSeq);
  let last: Hlc | null = null;
  const newest = new Map<
    string,
    { readonly hlc: Hlc; readonly value: CanonicalBytes; readonly id: LocalTxnRecordId; readonly opIndex: number }
  >();

  for (const [id, txn] of suffix) {
    const attempt = currentAttempt(txn);
    if (attempt === null || attempt.semanticBody.kind !== "mutation") continue;
    const body = attempt.semanticBody;
    const isStart = id === repair.recordId;
    const sourceOps = isStart && repair.edited !== null ? repair.edited.ops : stampedOpsOf(body);
    const sourceMeta = isStart && repair.edited !== null ? repair.edited.opMetadata : txn.opMetadata;
    const firstIndex = isStart ? repair.opIndex : 0;
    const preceding = previous;

    const ops: StampedOp[] = [];
    let opMetadata: LocalOpMetadata[] = [...sourceMeta];
    let dirty = isStart;

    for (let i = 0; i < sourceOps.length; i += 1) {
      let op = sourceOps[i];
      if (i < firstIndex) {
        if (op.kind === "set") {
          newest.set(fieldKeyOf(op), { hlc: op.hlc, value: op.value, id: id as LocalTxnRecordId, opIndex: i });
        }
        ops.push(op);
        previous = op.hlc;
        continue;
      }

      const bound = hlcMaxNullable(floor, previous);
      const keep = repair.clockSkew === null && (bound === null || hlcLt(bound, op.hlc));
      if (!keep) {
        const hlc = above(bound, repair.clockSkew?.relayNowMs ?? bound?.wallMs ?? 0, txn.writerId);
        op = { ...op, hlc };
        dirty = true;
      }
      if (!hlcEq(op.hlc, sourceOps[i].hlc)) moved.set(pendKey(id, i), op.hlc);

      const source = opMetaAt({ ...txn, opMetadata }, i)?.baseSource ?? null;
      const pred =
        source !== null && source.kind === "pending" && String(source.localTxnRecordId) === id
          ? ops[source.opIndex]
          : undefined;
      if (op.kind === "set" && op.mode === "exact_base" && pred !== undefined) {
        if (pred.kind === "set") {
          const base = { kind: "present" as const, hlc: pred.hlc, hash: config.digest(pred.value) };
          if (op.base.kind !== "present" || !hlcEq(op.base.hlc, base.hlc) || op.base.hash !== base.hash) {
            op = { ...op, base };
            dirty = true;
          }
          opMetadata = opMetadata.map((m) => (m.opIndex === i ? { ...m, baseValue: pred.value } : m));
        } else if (op.base.kind === "present" && !hlcEq(op.base.hlc, pred.hlc)) {
          op = { ...op, base: { ...op.base, hlc: pred.hlc } };
          dirty = true;
        }
      } else {
        const retargeted = retargetPendingRefs(op, source, moved);
        if (retargeted !== op) {
          op = retargeted;
          dirty = true;
        }
      }

      if (op.kind === "set" && op.mode === "exact_base") {
        const newer = newest.get(fieldKeyOf(op));
        if (newer !== undefined && (op.base.kind !== "present" || hlcLt(op.base.hlc, newer.hlc))) {
          op = { ...op, base: { kind: "present", hlc: newer.hlc, hash: config.digest(newer.value) } };
          opMetadata = opMetadata.map((m) =>
            m.opIndex === i
              ? {
                  ...m,
                  baseValue: newer.value,
                  baseSource: { kind: "pending" as const, localTxnRecordId: newer.id, opIndex: newer.opIndex },
                }
              : m,
          );
          dirty = true;
        }
      }

      if (op.kind === "set") {
        newest.set(fieldKeyOf(op), { hlc: op.hlc, value: op.value, id: id as LocalTxnRecordId, opIndex: i });
      }
      ops.push(op);
      previous = op.hlc;
    }

    if (ops.length > 0) last = previous;
    if (!dirty) continue;

    const attemptNo = nextAttemptForSlot(txn);
    if (attemptNo === null) continue;
    const withBody = withAttempt({ ...txn, opMetadata }, nextMutationBody(body, attemptNo, ops, preceding), config);
    next[id] = isStart ? { ...withBody, [repair.consumes]: txn[repair.consumes] + 1 } : withBody;
    rewritten.push(id);
  }

  if (!rewritten.includes(repair.recordId)) return null;

  const suffixIds = new Set(suffix.map(([id]) => id));
  let working: ClientDurableState = { ...durable, pendingTransactions: next };
  if (moved.size > 0) {
    for (const [id, txn] of Object.entries(working.pendingTransactions)) {
      if (suffixIds.has(id) || txn.slotState.kind === "terminal_finalized") continue;
      const attempt = currentAttempt(txn);
      if (attempt === null || attempt.semanticBody.kind !== "mutation") continue;
      const body = attempt.semanticBody;
      let changed = false;
      const ops = stampedOpsOf(body).map((op, i) => {
        const retargeted = retargetPendingRefs(op, opMetaAt(txn, i)?.baseSource ?? null, moved);
        if (retargeted !== op) changed = true;
        return retargeted;
      });
      if (!changed) continue;
      const attemptNo = nextAttemptForSlot(txn);
      if (attemptNo === null) continue;
      const preceding = previousOpHlc(working, txn.writerId, txn.deviceTxnSeq);
      working = {
        ...working,
        pendingTransactions: {
          ...working.pendingTransactions,
          [id]: withAttempt(txn, nextMutationBody(body, attemptNo, ops, preceding), config),
        },
      };
      rewritten.push(id);
    }
  }

  const lastEmittedHlc =
    last === null || start.writerId !== durable.writerId
      ? durable.lastEmittedHlc
      : repair.clockSkew !== null
        ? last
        : hlcMaxNullable(durable.lastEmittedHlc, last);

  return {
    durable: { ...working, revision: bumpRevision(durable.revision), lastEmittedHlc },
    rewritten,
  };
}
