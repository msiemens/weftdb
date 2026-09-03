/**
 * Relay pure protocol semantics. Time, identity, and the two primitives the
 * relay cannot compute (canonical value digests, row-uid decoding) arrive as
 * parameters supplied by the caller.
 */

import { hlcEq, hlcGt, hlcLt, isMutationOp } from "../protocol/index.ts";
import { bytesEqual, joinKey, KEY_SEP, without } from "../shared/index.ts";

import type {
  AbortedOutcome,
  AttemptHash,
  AttemptNo,
  AttemptReceipt,
  AttemptOutcome,
  CanonicalBytes,
  ClientId,
  ClockSkewOutcome,
  CreatorRowSeq,
  DeviceTxnSeq,
  Digest,
  Epoch,
  FieldAddress,
  FieldRecord,
  FieldReadResult,
  HandshakeRequest,
  HandshakeResponse,
  Hlc,
  LivenessRegister,
  LivenessState,
  MergeRequiredConflict,
  MergeRequiredOutcome,
  MutationOp,
  OpDisposition,
  PullRefusalCode,
  PullRequest,
  PullResponse,
  PushRequest,
  PushResponse,
  RejectedOutcome,
  RelayEnvelope,
  RelaySeq,
  RetireWriterRequest,
  RetireWriterResponse,
  RowAddress,
  RowRecord,
  RowUid,
  RowUidParts,
  SchemaGeneration,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  SessionRelayBody,
  SnapshotResponse,
  StampTooLowOutcome,
  StringKeyed,
  TombstoneSeq,
  TxnId,
  TxnStatusRequest,
  TxnStatusResponse,
  WriterFence,
  WriterId,
} from "../protocol/index.ts";

import type {
  OpenSlotBinding,
  RelayEffect,
  RelayEvent,
  RelayProtocol,
  RelayState,
  RelayTransition,
  ScopeState,
  WriterState,
} from "./types.ts";

// =====================================================================
// Configuration
// =====================================================================

/**
 * SPEC §3.11. Two separate limits; conflating them is the usual confusion.
 *   * Client retry policy counts how many rebase / re-stamp / clock repairs a
 *     client will author and is application configuration (§3.20). The relay
 *     is never told it and never enforces it.
 *   * Relay structural ceiling below is a protocol constant that keeps
 *     protocol metadata bounded for a buggy or malicious authenticated
 *     client. Set far above any sane client policy.
 */
export interface RelayLimits {
  /** §3.11 `MAX_RETRYABLE_RECEIPTS_PER_SLOT`. */
  readonly maxRetryableReceiptsPerSlot: number;
  /** §3.11 `MAX_UNACKED_TERMINAL_SLOTS_PER_WRITER`. */
  readonly maxUnackedTerminalSlotsPerWriter: number;
  /** §6.1 the future-clock allowance an attempt's HLCs may not exceed. */
  readonly maxClockSkewMs: number;
  /** §6.6 tombstone retention before a generation becomes GC-eligible. */
  readonly tombstoneTtlMs: number;
}

export const DEFAULT_RELAY_LIMITS: RelayLimits = {
  maxRetryableReceiptsPerSlot: 16,
  maxUnackedTerminalSlotsPerWriter: 64,
  maxClockSkewMs: 60_000,
  tombstoneTtlMs: 30 * 24 * 60 * 60 * 1000,
};

export interface RelayConfig {
  readonly limits: RelayLimits;
  /**
   * §2.10 canonical value hashing with domain separation. The relay is blind
   * to schema (§7.1), so this is supplied rather than derived.
   */
  readonly digest: (value: CanonicalBytes) => Digest;
  /**
   * §2.6 `row_uid = encode(creator_writer_id, creator_row_seq)`. Enforcing
   * the creator namespace requires decoding. Null if the uid is malformed.
   */
  readonly parseRowUid: (rowUid: RowUid) => RowUidParts | null;
  /**
   * Epoch a newly created scope is minted with (first handshake that names it).
   *
   * The caller supplies the epoch. Deriving it from the scope id would
   * reuse an old incarnation. §5.16 makes an epoch an incarnation claim,
   * so nothing across an epoch replacement is comparable. A
   * purged-then-recreated scope must not present its old epoch, or a
   * client holding stale shadow would treat its cursor as still
   * meaningful.
   */
  readonly mintEpoch: (scopeId: ScopeId) => Epoch;
}

// =====================================================================
// Storage keys (§2.14)
// =====================================================================
//
// Every relay key is scope-prefixed: `RelayState` holds all scopes in one
// set of maps. §2.14 records also include `scopeId`, so scope is recoverable
// without decoding the key, which is how `entriesInScope` reads it. Joining
// is from `core/shared` so relay and client cannot diverge on escaping;
// what each side keys BY stays its own.

export const scopeKey = (scopeId: ScopeId): string => scopeId;

export const writerKey = (scopeId: ScopeId, writerId: WriterId): string => joinKey(scopeId, writerId);

export const rowKey = (scopeId: ScopeId, row: RowAddress): string => joinKey(scopeId, row.table, row.rowUid);

export const fieldKey = (scopeId: ScopeId, field: FieldAddress): string =>
  joinKey(scopeId, field.table, field.rowUid, field.field);

export const receiptKey = (
  scopeId: ScopeId,
  writerId: WriterId,
  deviceTxnSeq: DeviceTxnSeq,
  attemptNo: AttemptNo,
): string => joinKey(scopeId, writerId, deviceTxnSeq, attemptNo);

/** Every receipt key of one writer, for §3.11 GC and §3.13's slot scan. */
export const receiptPrefix = (scopeId: ScopeId, writerId: WriterId): string =>
  `${joinKey(scopeId, writerId)}${KEY_SEP}`;

function entriesInScope<T extends { readonly scopeId: ScopeId }>(
  map: StringKeyed<T>,
  scopeId: ScopeId,
): readonly (readonly [string, T])[] {
  return Object.entries(map).filter(([, v]) => v.scopeId === scopeId);
}

// =====================================================================
// Branded-number helpers
// =====================================================================

const asRelaySeq = (n: number): RelaySeq => n as RelaySeq;
const asTombstoneSeq = (n: number): TombstoneSeq => n as TombstoneSeq;
const asCreatorRowSeq = (n: number): CreatorRowSeq => n as CreatorRowSeq;
const asDeviceTxnSeq = (n: number): DeviceTxnSeq => n as DeviceTxnSeq;
const asSchemaGeneration = (n: number): SchemaGeneration => n as SchemaGeneration;
const asWriterFence = (n: number): WriterFence => n as WriterFence;

// =====================================================================
// §4.16 Transaction atomicity and the staged next-state
// =====================================================================
//
// "A semantic attempt is simulated as one atomic transaction ... either the
// complete attempt receives one outcome or none of its domain effects become
// visible." `core/` is pure, so there is no transaction to roll back: ops
// fold onto a staged next-state, `failure` latches once an op decides the
// outcome (later ops skipped), and `commitAttempt` promotes or discards
// the staged fields/rows.

type StagedFailure = RejectedOutcome | AbortedOutcome | MergeRequiredOutcome | ClockSkewOutcome | StampTooLowOutcome;

/**
 * `maxCreatedRowSeq` lives here because §2.6's creator-row watermark must
 * advance across multiple creates within one attempt, before any of them
 * have committed. `RelayState` only sees the committed watermark.
 */
interface StagedState {
  readonly fields: StringKeyed<FieldRecord>;
  readonly rows: StringKeyed<RowRecord>;
  readonly maxCreatedRowSeq: CreatorRowSeq;
  readonly failure: StagedFailure | null;
  readonly dispositions: readonly OpDisposition[];
}

function initStagedState(state: RelayState, maxCreatedRowSeq: CreatorRowSeq): StagedState {
  return {
    fields: state.fields,
    rows: state.rows,
    maxCreatedRowSeq,
    failure: null,
    dispositions: [],
  };
}

const registerChanged = (st: StagedState): boolean => st.dispositions.some((d) => d.kind === "applied");

const failStaged = (st: StagedState, failure: StagedFailure): StagedState => ({ ...st, failure });

const reject = (
  st: StagedState,
  disposition: RejectedOutcome["disposition"],
  opIndex: number | null,
  detail: string | null,
): StagedState => failStaged(st, { kind: "rejected", disposition, failedOpIndex: opIndex, detail });

const disposed = (st: StagedState, d: OpDisposition): readonly OpDisposition[] => [...st.dispositions, d];

function opHlc(op: MutationOp): Hlc {
  return op.hlc;
}

function opRow(op: MutationOp): RowAddress {
  return { table: op.table, rowUid: op.rowUid };
}

/**
 * §4.11 / §4.14. Delete and restore share one shape: read the row, refuse an
 * absent one, then order by HLC alone against the liveness register.
 *
 * They differ only in the register the "applied" branch installs, which is
 * why that is a parameter: each `applyOp` call site builds its own
 * `LivenessRegister` and names its own spec clause, so which clause produced
 * a given tombstone generation stays visible at the call site.
 */
function applyLivenessTransition(
  st: StagedState,
  rk: string,
  op: { readonly hlc: Hlc },
  opIndex: number,
  relaySeq: RelaySeq,
  targetState: LivenessState,
  nextLiveness: (row: RowRecord) => LivenessRegister,
): StagedState {
  const row = st.rows[rk];
  if (row === undefined) return reject(st, "missing_row", opIndex, null);
  if (hlcGt(op.hlc, row.liveness.hlc)) {
    return {
      ...st,
      rows: { ...st.rows, [rk]: { ...row, liveness: nextLiveness(row), relaySeq } },
      dispositions: disposed(st, { kind: "applied", opIndex }),
    };
  }
  if (hlcEq(op.hlc, row.liveness.hlc)) {
    // Same HLC + same target: the same write arriving twice.
    if (row.liveness.state === targetState) {
      return { ...st, dispositions: disposed(st, { kind: "duplicate", opIndex }) };
    }
    return reject(st, "hlc_reuse", opIndex, null); // §4.11
  }
  return { ...st, dispositions: disposed(st, { kind: "lww_lost", opIndex }) };
}

/** §3.19 an explicit abort is terminal and mutates no domain register. */
export function abortStaged(state: RelayState, maxCreatedRowSeq: CreatorRowSeq, reason: string): StagedState {
  return failStaged(initStagedState(state, maxCreatedRowSeq), { kind: "aborted", reason });
}

export function applyOp(
  st: StagedState,
  op: MutationOp,
  opIndex: number,
  ctx: {
    readonly scopeId: ScopeId;
    readonly writerId: WriterId;
    readonly relaySeq: RelaySeq;
    readonly safeRelayTimeMs: number;
    readonly config: RelayConfig;
  },
): StagedState {
  if (st.failure !== null) return st;

  const rk = rowKey(ctx.scopeId, opRow(op));

  switch (op.kind) {
    // ---------------- §4.3 create ----------------
    case "create": {
      // §2.6: creator namespace and strict watermark advance. The watermark
      // survives tombstone GC, so a purged UID cannot be recreated.
      const parts = ctx.config.parseRowUid(op.rowUid);
      if (
        parts === null ||
        parts.creatorWriterId !== ctx.writerId ||
        parts.creatorRowSeq !== op.creatorRowSeq ||
        op.creatorRowSeq <= st.maxCreatedRowSeq ||
        st.rows[rk] !== undefined
      ) {
        return reject(st, "row_uid_collision", opIndex, "invalid_row_uid");
      }
      const created: RowRecord = {
        scopeId: ctx.scopeId,
        table: op.table,
        rowUid: op.rowUid,
        liveness: { state: "live", hlc: op.hlc },
        relaySeq: ctx.relaySeq,
      };
      return {
        ...st,
        rows: { ...st.rows, [rk]: created },
        maxCreatedRowSeq: op.creatorRowSeq,
        dispositions: disposed(st, { kind: "applied", opIndex }),
      };
    }

    // ---------------- §4.6-4.9 field set ----------------
    case "set": {
      const address: FieldAddress = {
        table: op.table,
        rowUid: op.rowUid,
        field: op.field,
      };
      const fk = fieldKey(ctx.scopeId, address);
      const row = st.rows[rk];
      // §4.6: the row must exist. A set after hard purge is missing_row.
      // A set whose row still exists (including currently deleted) applies
      // LWW or exact-base to the field and does not mutate liveness or
      // tombstone generation (§8.23).
      if (row === undefined) return reject(st, "missing_row", opIndex, null);

      const cur = st.fields[fk];
      const present = cur !== undefined;
      const adopt = (): StagedState => ({
        ...st,
        fields: {
          ...st.fields,
          [fk]: {
            scopeId: ctx.scopeId,
            table: op.table,
            rowUid: op.rowUid,
            field: op.field,
            value: op.value,
            hlc: op.hlc,
            relaySeq: ctx.relaySeq,
          },
        },
        dispositions: disposed(st, { kind: "applied", opIndex }),
      });
      // §4.9: the receipt includes the current exact field state the client rebases from.
      const current: FieldReadResult = present ? { kind: "present", record: cur } : { kind: "absent", address };
      const conflict: MergeRequiredConflict = { opIndex, current };
      const mergeRequired = (): StagedState => failStaged(st, { kind: "merge_required", conflicts: [conflict] });

      if (op.mode === "lww") {
        // -------- §4.6 ordinary LWW --------
        if (!present) return adopt(); // first PRESENT version
        if (hlcGt(op.hlc, cur.hlc)) return adopt();
        if (hlcLt(op.hlc, cur.hlc)) {
          // Current wins; the transaction is still valid.
          return { ...st, dispositions: disposed(st, { kind: "lww_lost", opIndex }) };
        }
        if (bytesEqual(cur.value, op.value)) {
          // Equal HLC + identical value: the same write arriving twice.
          return { ...st, dispositions: disposed(st, { kind: "duplicate", opIndex }) };
        }
        // §2.8 equal HLC + contradictory value is a protocol error, not an
        // arrival-order choice.
        return reject(st, "hlc_reuse", opIndex, null);
      }

      // -------- §4.7 exact-base conditional successor --------
      if (op.base.kind === "absent") {
        // §2.10 ABSENT is not a value: the base claims genuine absence.
        return present ? mergeRequired() : adopt();
      }
      if (!present) return mergeRequired();
      // §4.8 ABA safety: the base HLC must match. Equal bytes with a
      // different HLC is a recycled value.
      if (!hlcEq(cur.hlc, op.base.hlc) || ctx.config.digest(cur.value) !== op.base.hash) {
        return mergeRequired();
      }
      // §4.7: an accepted exact-base successor cannot move a field version
      // backward. Ancestry matched, so this is a stamp problem, retryable
      // in the same slot by emitting above the current version. The receipt
      // includes the version to beat.
      if (!hlcGt(op.hlc, cur.hlc)) {
        const tooLow: StampTooLowOutcome = {
          kind: "stamp_too_low",
          opIndex,
          minimumExclusiveHlc: cur.hlc,
        };
        return failStaged(st, tooLow);
      }
      return adopt();
    }

    // ---------------- §4.11-4.13 delete ----------------
    case "delete":
      return applyLivenessTransition(st, rk, op, opIndex, ctx.relaySeq, "deleted", (row) =>
        row.liveness.state === "live"
          ? // §4.12 live -> deleted opens a new tombstone generation.
            {
              state: "deleted",
              hlc: op.hlc,
              tombstoneSeq: asTombstoneSeq(ctx.relaySeq),
              tombstonedAtRelayMs: ctx.safeRelayTimeMs,
            }
          : // §4.13 deleted -> deleted stays in the same generation: its
            // generation and age anchor must not be rewritten.
            {
              state: "deleted",
              hlc: op.hlc,
              tombstoneSeq: row.liveness.tombstoneSeq,
              tombstonedAtRelayMs: row.liveness.tombstonedAtRelayMs,
            },
      );

    // ---------------- §4.14 restore ----------------
    case "restore":
      // Restoring always clears the tombstone generation, whatever it was.
      return applyLivenessTransition(st, rk, op, opIndex, ctx.relaySeq, "live", () => ({
        state: "live",
        hlc: op.hlc,
      }));
  }
}

// =====================================================================
// §3.2 Evaluate one semantic attempt
// =====================================================================

export function evalAttempt(
  state: RelayState,
  scope: ScopeState,
  ops: readonly MutationOp[],
  writerId: WriterId,
  maxCreatedRowSeq: CreatorRowSeq,
  config: RelayConfig,
): StagedState {
  const st0 = initStagedState(state, maxCreatedRowSeq);
  const relaySeq = asRelaySeq(scope.relaySeq + 1);

  // §3.21: a structurally invalid op is rejected before any op content is read.
  const malformedIndex = ops.findIndex((op) => !isMutationOp(op));
  if (malformedIndex !== -1) return reject(st0, "malformed_op", malformedIndex, "invalid_op_shape");

  // §6.1 future-clock rejection, before anything is applied.
  const ceiling = scope.safeRelayTimeMs + config.limits.maxClockSkewMs;
  const offending = ops.flatMap((op, i) => (opHlc(op).wallMs > ceiling ? [i] : []));
  if (offending.length > 0) {
    const skew: ClockSkewOutcome = {
      kind: "clock_skew",
      relayNowMs: scope.safeRelayTimeMs,
      maximumAcceptedWallMs: ceiling,
      offendingOpIndexes: offending,
    };
    return failStaged(st0, skew);
  }

  const ctx = {
    scopeId: scope.scopeId,
    writerId,
    relaySeq,
    safeRelayTimeMs: scope.safeRelayTimeMs,
    config,
  };
  return ops.reduce((st, op, i) => applyOp(st, op, i, ctx), st0);
}

// =====================================================================
// §3.8 / §3.10 / §4.1 Commit the evaluated attempt
// =====================================================================

function stagedOutcome(st: StagedState): AttemptOutcome {
  if (st.failure !== null) return st.failure;
  return {
    kind: "committed",
    changedCurrentState: registerChanged(st),
    opDispositions: st.dispositions,
  };
}

function outcomeTerminal(outcome: AttemptOutcome): boolean {
  switch (outcome.kind) {
    case "committed":
    case "rejected":
    case "aborted":
      return true;
    // §3.10 retryable set is exhaustively these three: retryable only when
    // another attempt in the same logical writer slot could repair it.
    // A liveness conflict (§4.5) is a deterministic adjudication, so it
    // is terminal.
    case "merge_required":
    case "clock_skew":
    case "stamp_too_low":
      return false;
  }
}

export function commitAttempt(
  state: RelayState,
  scope: ScopeState,
  writer: WriterState,
  attempt: {
    readonly writerId: WriterId;
    readonly deviceTxnSeq: DeviceTxnSeq;
    readonly txnId: TxnId;
    readonly attemptNo: AttemptNo;
    readonly attemptHash: AttemptHash;
  },
  st: StagedState,
  nowMs: number,
): RelayState {
  const outcome = stagedOutcome(st);
  const terminal = outcomeTerminal(outcome);
  const committedChange = registerChanged(st) && st.failure === null;
  const relaySeq = asRelaySeq(scope.relaySeq + 1);

  const receipt: AttemptReceipt = {
    scopeId: scope.scopeId,
    writerId: attempt.writerId,
    deviceTxnSeq: attempt.deviceTxnSeq,
    txnId: attempt.txnId,
    attemptNo: attempt.attemptNo,
    attemptHash: attempt.attemptHash,
    outcomeEpoch: scope.epoch,
    terminal,
    outcome,
    // §5.5 the head this evaluation saw: newly allocated sequence if
    // authoritative state changed, else the existing head. Either way it is
    // the cursor the client must reach before its shadow reflects this
    // outcome. Finalizing a losing candidate on "changed nothing" is unsound
    // because the winner it lost to may have landed after the client's last pull.
    outcomeRelaySeq: committedChange ? relaySeq : scope.relaySeq,
  };

  const openSlot: OpenSlotBinding | null = terminal
    ? // §3.8 terminal clears the binding.
      null
    : // §3.8 a retryable outcome (re)binds the slot; §3.11 charges the
      // retryable-attempt budget.
      {
        txnId: attempt.txnId,
        attemptNo: attempt.attemptNo,
        attemptHash: attempt.attemptHash,
        retryableCount: (writer.openSlot?.retryableCount ?? 0) + 1,
      };

  const nextWriter: WriterState = {
    ...writer,
    // §3.10 a terminal outcome advances processed_txn_seq by exactly one.
    processedTxnSeq: terminal ? asDeviceTxnSeq(writer.processedTxnSeq + 1) : writer.processedTxnSeq,
    // §2.6 watermark advances only on a transaction that applied; it
    // survives tombstone GC, so a purged UID can never be recreated.
    maxCreatedRowSeq: st.failure === null ? st.maxCreatedRowSeq : writer.maxCreatedRowSeq,
    openSlot,
    lastSeenRelayMs: nowMs,
  };

  const wk = writerKey(scope.scopeId, attempt.writerId);
  const rk = receiptKey(scope.scopeId, attempt.writerId, attempt.deviceTxnSeq, attempt.attemptNo);

  return {
    ...state,
    scopes: {
      ...state.scopes,
      // §4.1: allocate a new relay sequence only if an authoritative register
      // changed. A valid transaction whose candidates all lose does not need
      // one; a rejected or aborted transaction never advances it.
      [scopeKey(scope.scopeId)]: committedChange ? { ...scope, relaySeq } : scope,
    },
    // §4.16: discard staged fields/rows on failure.
    fields: st.failure === null ? st.fields : state.fields,
    rows: st.failure === null ? st.rows : state.rows,
    writers: { ...state.writers, [wk]: nextWriter },
    receipts: { ...state.receipts, [rk]: receipt },
  };
}

// =====================================================================
// §3.11 Receipt acknowledgement watermark
// =====================================================================

/**
 * Advance a writer's `acknowledged_receipt_seq` and drop detailed receipts
 * through the watermark. `processed_txn_seq` and `acknowledged_receipt_seq`
 * are permanently retained, so this never permits re-execution (§3.15).
 */
export function applyAckWatermark(
  state: RelayState,
  scopeId: ScopeId,
  writerId: WriterId,
  ackSeq: DeviceTxnSeq,
): RelayState {
  const wk = writerKey(scopeId, writerId);
  const writer = state.writers[wk];
  if (writer === undefined) return state;
  const prefix = receiptPrefix(scopeId, writerId);
  const drop = new Set(
    Object.entries(state.receipts)
      .filter(([k, r]) => k.startsWith(prefix) && r.deviceTxnSeq <= ackSeq)
      .map(([k]) => k),
  );
  return {
    ...state,
    writers: { ...state.writers, [wk]: { ...writer, acknowledgedReceiptSeq: ackSeq } },
    receipts: without(state.receipts, drop),
  };
}

// =====================================================================
// §3.2 The serialized relay push path
// =====================================================================
//
// Everything below runs inside one serialized write transaction (§3.1), so
// "re-read and revalidate after write serialization" holds by construction:
// there is no pre-lock read.

/**
 * §8.1 lists the reads that authorize a mutation: writer fence/status, epoch
 * and schema generation, writer sequence, slot logical identity, predecessor-
 * attempt relation, retryable-attempt budget, receipt-window admission.
 * Every one must be re-read after write serialization.
 * `relayPushWith` takes them as a parameter so a caller can pass the current
 * state (correct) or a stale pre-lock snapshot (§8.1 violation) and the
 * difference is observable.
 */
export interface WriterAuthority {
  readonly known: boolean;
  readonly writer: WriterState | null;
  readonly epoch: Epoch;
  readonly schemaGeneration: SchemaGeneration;
}

export function authOf(state: RelayState, scope: ScopeState, writerId: WriterId): WriterAuthority {
  const writer = state.writers[writerKey(scope.scopeId, writerId)] ?? null;
  return {
    known: writer !== null,
    writer,
    epoch: scope.epoch,
    schemaGeneration: scope.schemaGeneration,
  };
}

export interface PushOutcome {
  readonly state: RelayState;
  readonly response: PushResponse;
}

const pushError = (
  state: RelayState,
  disposition: Extract<PushResponse, { kind: "push_protocol_error" }>["disposition"],
  detail: string | null = null,
): PushOutcome => ({
  state,
  response: { kind: "push_protocol_error", disposition, detail },
});

/**
 * Authority is read from the state being committed to, which is "re-read after
 * serialization".
 */
export function relayPush(
  state: RelayState,
  scope: ScopeState,
  req: PushRequest,
  config: RelayConfig,
  nowMs: number,
): PushOutcome {
  return relayPushWith(state, scope, authOf(state, scope, req.attempt.writerId), true, req, config, nowMs);
}

export function relayPushWith(
  state0: RelayState,
  scope0: ScopeState,
  auth: WriterAuthority,
  recheckReceipts: boolean,
  req: PushRequest,
  config: RelayConfig,
  nowMs: number,
): PushOutcome {
  const body = req.attempt;
  const scopeId = scope0.scopeId;
  const writerId = body.writerId;
  const wk = writerKey(scopeId, writerId);
  const rk = receiptKey(scopeId, writerId, body.deviceTxnSeq, body.attemptNo);

  if (!auth.known || auth.writer === null) {
    return pushError(state0, "unknown_writer");
  }
  const authorityWriter = auth.writer;

  // ---- §3.2 / §3.11 acknowledgement carried by this request ----
  // Protocol-control state on the write path: validate current writer
  // authority and commit BEFORE the receipt window is evaluated, because §3.11
  // applies the window "after applying any valid acknowledgement carried by
  // the current fenced session". §2.2: a stale-fence request may retrieve a
  // receipt but must not create any new state transition.
  const committingWriterPreAck = state0.writers[wk] ?? authorityWriter;
  const ackValid =
    req.receiptAckSeq > 0 &&
    req.receiptAckSeq > committingWriterPreAck.acknowledgedReceiptSeq &&
    req.receiptAckSeq <= committingWriterPreAck.processedTxnSeq &&
    req.writerFence === committingWriterPreAck.fence &&
    committingWriterPreAck.status !== "retired" &&
    committingWriterPreAck.epoch === auth.epoch;
  const state = ackValid ? applyAckWatermark(state0, scopeId, writerId, req.receiptAckSeq) : state0;
  const committingWriterPostAck = state.writers[wk] ?? authorityWriter;

  // ---- §3.8 attempt receipt lookup, repeated under serialization ----
  // §2.2: an older-fence request may retrieve an existing receipt but must
  // not create any new state transition, so lookup precedes the fence check.
  //
  // Lookup reads the pre-acknowledgement state so a request that both
  // retries an attempt and acknowledges through it still gets its own
  // receipt back. The ack is committed either way: §3.2 lets the fast path
  // answer immediately only when it is NOT advancing control state, and
  // `state` already includes that advancement.
  const stored = recheckReceipts ? state0.receipts[rk] : undefined;
  if (stored !== undefined) {
    // §3.3 duplicate-request linearization: return the stored receipt
    // without re-executing.
    if (stored.attemptHash === req.attemptHash) {
      return { state, response: { kind: "push_receipt", receipt: stored } };
    }
    // §3.8: one (writer, device_txn_seq, attempt_no) binds to only one hash.
    return {
      state,
      response: {
        kind: "attempt_identity_conflict",
        writerId,
        deviceTxnSeq: body.deviceTxnSeq,
        attemptNo: body.attemptNo,
        storedTxnId: stored.txnId,
        storedAttemptHash: stored.attemptHash,
      },
    };
  }

  // Guard order is fixed and model-verified; each refusal is a non-outcome
  // error: no receipt, slot untouched (§3.10).
  if (authorityWriter.status === "retired") return pushError(state, "writer_retired"); // §3.7
  if (authorityWriter.epoch !== auth.epoch || body.authoredEpoch !== auth.epoch) {
    return pushError(state, "epoch_changed"); // §3.5
  }
  if (req.writerFence !== authorityWriter.fence) {
    return pushError(state, "stale_writer_fence"); // §2.2, §3.4
  }
  if (body.authoredSchemaGeneration !== auth.schemaGeneration) {
    return pushError(state, "schema_generation_changed"); // §3.5, §7.6
  }
  if (body.deviceTxnSeq <= authorityWriter.processedTxnSeq) {
    return pushError(state, "slot_already_terminal"); // §3.9 TERMINAL is absorbing
  }
  if (body.deviceTxnSeq > authorityWriter.processedTxnSeq + 1) {
    return pushError(state, "missing_predecessor"); // §2.3
  }

  // ---- §3.8 writer-slot logical identity and attempt progression ----
  // Serialized slot state is the whole rule. A bound slot accepts only its
  // own logical transaction and that slot's next attempt number. A stale
  // attempt at an already-evaluated number never reaches here (the exact
  // attempt key above returns the stored receipt or an identity conflict);
  // an attempt that skips ahead fails the successor test.
  const bound = authorityWriter.openSlot;
  if (bound !== null) {
    if (body.txnId !== bound.txnId) return pushError(state, "slot_identity_conflict");
    if (body.attemptNo !== bound.attemptNo + 1) {
      return pushError(state, "invalid_attempt_progression");
    }
  } else if (
    // ---- §3.11 terminal receipt window, only when opening a slot ----
    // An already-open retryable slot may still terminalize; otherwise a
    // full window could deadlock it.
    //
    // Window is measured against the post-acknowledgement writer record,
    // per §3.11 "after applying any valid acknowledgement carried by the
    // current fenced session". Measured on the post-acknowledgement writer,
    // not the pre-acknowledgement snapshot.
    committingWriterPostAck.processedTxnSeq - committingWriterPostAck.acknowledgedReceiptSeq >=
    config.limits.maxUnackedTerminalSlotsPerWriter
  ) {
    return pushError(state, "receipt_window_full");
  }

  // Evaluation reads the committing state. §2.6's creator-row watermark is
  // state, so the authority snapshot cannot supply it.
  const st0 =
    body.kind === "abort"
      ? abortStaged(state, committingWriterPostAck.maxCreatedRowSeq, body.reason)
      : evalAttempt(state, scope0, body.ops, writerId, committingWriterPostAck.maxCreatedRowSeq, config);

  // §3.11 structural ceiling. The slot already holds `rcap` retryable
  // receipts, so this evaluation is the last permitted: a would-be-retryable
  // result becomes terminal instead. It applies no domain mutation, as the
  // retryable outcome it replaces would not have. A commit still commits;
  // an ordinary terminal rejection or abort still stands.
  const atCeiling = (bound?.retryableCount ?? 0) >= config.limits.maxRetryableReceiptsPerSlot;
  const st =
    atCeiling && !outcomeTerminal(stagedOutcome(st0)) ? reject(st0, "protocol_retry_cap_exceeded", null, null) : st0;

  const next = commitAttempt(
    state,
    scope0,
    committingWriterPostAck,
    {
      writerId,
      deviceTxnSeq: body.deviceTxnSeq,
      txnId: body.txnId,
      attemptNo: body.attemptNo,
      attemptHash: req.attemptHash,
    },
    st,
    nowMs,
  );
  return {
    state: next,
    response: { kind: "push_receipt", receipt: next.receipts[rk] },
  };
}

// =====================================================================
// §5.7 Incremental pull from one relay read snapshot
// =====================================================================

export function relayPull(state: RelayState, scope: ScopeState, req: PullRequest): PullResponse {
  // All four values come from the *same* read snapshot (§5.7).
  const throughSeq = scope.relaySeq;
  const tombstoneFloorSeq = scope.tombstoneFloorSeq;

  const refuse = (disposition: PullRefusalCode): PullResponse => ({
    kind: "pull",
    disposition,
    epoch: scope.epoch,
    schemaGeneration: scope.schemaGeneration,
    fromSeq: req.fromSeq,
    throughSeq,
    tombstoneFloorSeq,
    fieldChanges: [],
    rowChanges: [],
  });

  if (req.epoch !== scope.epoch) return refuse("epoch_mismatch");
  if (req.schemaGeneration !== scope.schemaGeneration) {
    return refuse("schema_generation_changed");
  }
  if (req.fromSeq > throughSeq) return refuse("cursor_ahead");
  // §5.7: from_seq >= tombstone_floor_seq, else the client missed a hard
  // purge and must take a snapshot.
  if (req.fromSeq < tombstoneFloorSeq) return refuse("cursor_below_tombstone_floor");

  // §5.4 incremental eligibility: everything the cursor has not seen, and
  // nothing else. A record at or below the cursor is already held by the
  // complete shadow; there is no point read.
  const fieldChanges = entriesInScope(state.fields, scope.scopeId)
    .map(([, v]) => v)
    .filter((r) => r.relaySeq > req.fromSeq);
  const rowChanges = entriesInScope(state.rows, scope.scopeId)
    .map(([, v]) => v)
    .filter((r) => r.relaySeq > req.fromSeq);

  return {
    kind: "pull",
    disposition: null,
    epoch: scope.epoch,
    schemaGeneration: scope.schemaGeneration,
    fromSeq: req.fromSeq,
    throughSeq,
    tombstoneFloorSeq,
    fieldChanges,
    rowChanges,
  };
}

// =====================================================================
// §5.13 Snapshot carrier
// =====================================================================

export function relaySnapshot(state: RelayState, scope: ScopeState): SnapshotResponse {
  return {
    kind: "snapshot",
    epoch: scope.epoch,
    schemaGeneration: scope.schemaGeneration,
    schemaHash: scope.schemaHash,
    throughSeq: scope.relaySeq,
    tombstoneFloorSeq: scope.tombstoneFloorSeq,
    fields: entriesInScope(state.fields, scope.scopeId).map(([, v]) => v),
    rows: entriesInScope(state.rows, scope.scopeId).map(([, v]) => v),
  };
}

// =====================================================================
// §6.8 Tombstone GC is a prefix sweep
// =====================================================================

/** Greatest eligible current tombstone generation, or null if none. */
export function gcCutoff(state: RelayState, scope: ScopeState, ttlMs: number): TombstoneSeq | null {
  let cutoff: number | null = null;
  for (const [, row] of entriesInScope(state.rows, scope.scopeId)) {
    if (row.liveness.state !== "deleted") continue;
    if (row.liveness.tombstonedAtRelayMs + ttlMs > scope.safeRelayTimeMs) continue;
    if (cutoff === null || row.liveness.tombstoneSeq > cutoff) cutoff = row.liveness.tombstoneSeq;
  }
  return cutoff === null ? null : asTombstoneSeq(cutoff);
}

export function gcDoomed(state: RelayState, scope: ScopeState, ttlMs: number): ReadonlySet<string> {
  const cutoff = gcCutoff(state, scope, ttlMs);
  // §6.6 an implausible forward clock discontinuity pauses hard deletion
  // rather than making tombstones prematurely eligible.
  if (scope.gcClockStatus !== "ok" || cutoff === null) return new Set();
  return new Set(
    entriesInScope(state.rows, scope.scopeId)
      .filter(([, r]) => r.liveness.state === "deleted" && r.liveness.tombstoneSeq <= cutoff)
      .map(([k]) => k),
  );
}

export function relayGc(state: RelayState, scope: ScopeState, ttlMs: number): RelayState {
  const cutoff = gcCutoff(state, scope, ttlMs);
  if (scope.gcClockStatus !== "ok" || cutoff === null) return state;

  const doomedRows = gcDoomed(state, scope, ttlMs);
  const sk = scopeKey(scope.scopeId);
  if (doomedRows.size === 0) {
    // The floor still advances: the generation is eligible and nothing is
    // left to purge, so a cursor at or above it is still correct. Identity
    // is preserved once it has caught up, so a repeat tick reports no change.
    if (scope.tombstoneFloorSeq === cutoff) return state;
    return {
      ...state,
      scopes: { ...state.scopes, [sk]: { ...scope, tombstoneFloorSeq: cutoff } },
    };
  }

  // Purge current tombstones with tombstone_seq <= cutoff, and their fields.
  const doomedFields = new Set(
    entriesInScope(state.fields, scope.scopeId)
      .filter(([, f]) => doomedRows.has(rowKey(scope.scopeId, f)))
      .map(([k]) => k),
  );
  return {
    ...state,
    // §4.2 a GC transaction that purges advances the relay sequence once,
    // like any other step that changes the authoritative set.
    scopes: {
      ...state.scopes,
      [sk]: {
        ...scope,
        relaySeq: asRelaySeq(scope.relaySeq + 1),
        tombstoneFloorSeq: cutoff,
      },
    },
    rows: without(state.rows, doomedRows),
    fields: without(state.fields, doomedFields),
  };
}

// =====================================================================
// §7.5 Opaque relay schema fencing
// =====================================================================
//
// The relay stores only `schema_hash`, `schema_version`, and
// `schema_generation` as opaque fencing metadata (§7.1: no interpreted
// copy of the application schema). A handshake presents the client build's
// (version, hash); the relay resolves it by this table.
//
// `schemaVersion == 0` means no schema is established yet (brand-new scope).

interface SchemaVerdict {
  readonly ok: boolean;
  readonly error: "schema_hash_mismatch" | "schema_mismatch" | "schema_upgrade_blocked" | null;
  /** Make the presented version the current selection. */
  readonly adopt: boolean;
  /** Bind this version in the registry for the first time. */
  readonly register: boolean;
  /** Advance schema_generation. */
  readonly bumpGeneration: boolean;
}

const SCHEMA_OK: SchemaVerdict = {
  ok: true,
  error: null,
  adopt: false,
  register: false,
  bumpGeneration: false,
};

const schemaErr = (error: NonNullable<SchemaVerdict["error"]>): SchemaVerdict => ({
  ok: false,
  error,
  adopt: false,
  register: false,
  bumpGeneration: false,
});

/**
 * `schema_version` is a stable identity. Once a (version, hash) pair has
 * been accepted, that association is protocol history, so the hash check
 * consults the registry as well as the current selection.
 */
export function schemaHandshake(scope: ScopeState, version: SchemaVersion, hash: SchemaHash): SchemaVerdict {
  const bound = scope.schemaRegistry[String(version)];
  if (bound !== undefined && bound.hash !== hash) {
    // A version already means one wire contract. A different hash for it is
    // always a hard mismatch, whatever is currently selected, because otherwise a
    // rollback would reopen a released version number to a second contract.
    return schemaErr("schema_hash_mismatch");
  }
  if (scope.schemaVersion === 0) {
    return { ...SCHEMA_OK, adopt: true, register: bound === undefined };
  }
  if (version === scope.schemaVersion) return SCHEMA_OK;
  if (version < scope.schemaVersion) return schemaErr("schema_mismatch");
  if (scope.schemaPinned) {
    // §7.7: while pinned, no handshake may advance the selection. A rollback
    // a newer client could silently undo would not be a rollback.
    return schemaErr("schema_upgrade_blocked");
  }
  // Higher version: adopt, increment schema_generation. An already-registered
  // version keeps its original binding; only a first-time version is bound.
  return {
    ...SCHEMA_OK,
    adopt: true,
    register: bound === undefined,
    bumpGeneration: true,
  };
}

/** Applies a verdict to the scope, leaving existing registry bindings intact. */
export function applySchemaVerdict(
  scope: ScopeState,
  verdict: SchemaVerdict,
  version: SchemaVersion,
  hash: SchemaHash,
): ScopeState {
  if (!verdict.adopt) return scope;
  const generation = verdict.bumpGeneration ? asSchemaGeneration(scope.schemaGeneration + 1) : scope.schemaGeneration;
  const registry = verdict.register
    ? {
        ...scope.schemaRegistry,
        [String(version)]: { hash, firstGeneration: generation },
      }
    : scope.schemaRegistry;
  return {
    ...scope,
    schemaVersion: version,
    schemaHash: hash,
    schemaGeneration: generation,
    schemaRegistry: registry,
  };
}

/**
 * §7.7 schema rollback: explicit operator action. Changes only the current
 * selection and must reference an already registered pair, never creates or
 * rewrites a version binding (otherwise this would be a second route to
 * changing what a released version means). Increments schema_generation
 * (never moves backward) and pins the selection.
 */
export function schemaRollback(scope: ScopeState, version: SchemaVersion, hash: SchemaHash): ScopeState | null {
  const bound = scope.schemaRegistry[String(version)];
  if (bound === undefined || bound.hash !== hash) return null;
  if (version === scope.schemaVersion && scope.schemaPinned) return null;
  return {
    ...scope,
    schemaVersion: version,
    schemaHash: hash,
    schemaGeneration: asSchemaGeneration(scope.schemaGeneration + 1),
    schemaPinned: true,
    pinnedVersion: version,
  };
}

// =====================================================================
// §3.6 Handshake / writer-fence acquisition
// =====================================================================

/**
 * §3.11 acknowledgement carried by a handshake.
 *
 * §3.1 lists `acknowledged_receipt_seq` among the state that serializes
 * through the relay write path, and §3.6 runs this handshake inside it. §3.11
 * names no carrier; it requires only
 * `acknowledged <= receipt_ack_seq <= processed_txn_seq` for the writer the
 * request names. Without this, a client that finalizes its work and stops
 * mutating never delivers its last watermark, because §3.2's fused form rides
 * on a push.
 *
 * `retired` is admitted: §3.11 has the old writer's terminal receipts still
 * being acknowledged during rotation. The epoch check is §5.17: an old-epoch
 * receipt is retained history, and a client the handshake is about to answer
 * `writer_state_diverged` does not decide its fate. The request carries no
 * fence, so acquisition stands in for one: a rolled-back clone that is not
 * taking authority cannot drop receipts a healthy copy has yet to finalize.
 * The schema verdict does not gate it, as in §3.7.
 *
 * `retiredWriter` is the rotation carrier, and it is admitted only for a
 * writer the relay has already retired. §2.12 forbids the client transmitting
 * that writer's records, so the handshake is all it has; and a client that has
 * moved off a writer holds no authority over one the relay still counts
 * active, so acquisition cannot stand in for a fence on that claim.
 */
function handshakeAck(state: RelayState, scope: ScopeState, req: HandshakeRequest): RelayState {
  const current = req.writer ?? null;
  const withCurrent =
    current === null
      ? state
      : applyHandshakeClaim(state, scope, current.writerId, current.receiptAckSeq, req.acquireWriterFence);
  // Absent reads as no claim, as an absent `acquireWriterFence` reads as not
  // acquiring. The body is untrusted input and a client may predate the field.
  const claim = req.retiredWriter ?? null;
  if (claim === null) return withCurrent;
  // §3.11 rotation. The client is no longer this writer, so acquisition cannot
  // stand in for a fence here; §3.7 has already retired it, and a writer the
  // relay still counts active is a claim this connection holds no authority
  // to make.
  const retired = state.writers[writerKey(scope.scopeId, claim.writerId)];
  if (retired === undefined || retired.status !== "retired") return withCurrent;
  return applyHandshakeClaim(withCurrent, scope, claim.writerId, claim.receiptAckSeq, req.acquireWriterFence);
}

function applyHandshakeClaim(
  state: RelayState,
  scope: ScopeState,
  writerId: WriterId,
  receiptAckSeq: DeviceTxnSeq,
  acquiring: boolean,
): RelayState {
  const writer = state.writers[writerKey(scope.scopeId, writerId)];
  if (writer === undefined || writer.epoch !== scope.epoch) return state;
  if (!acquiring && writer.status !== "retired") return state;
  if (receiptAckSeq <= 0 || receiptAckSeq <= writer.acknowledgedReceiptSeq || receiptAckSeq > writer.processedTxnSeq) {
    return state;
  }
  return applyAckWatermark(state, scope.scopeId, writerId, receiptAckSeq);
}

/**
 * §3.6 authority change runs inside the serialized relay write path: re-read
 * the scope, validate epoch/schema, re-read the writer, increment
 * `writer.fence`, commit, return the new fence. A competing mutation
 * serializes either before or after that authority change.
 *
 * Each `HandshakeResponse.disposition` below is derived from a rule cited
 * inline. Fence acquisition is driven by those rules.
 */
export function relayHandshake(
  state0: RelayState,
  scope0: ScopeState,
  req: HandshakeRequest,
  sessionId: HandshakeResponse["sessionId"],
  nowMs: number,
): { readonly state: RelayState; readonly response: HandshakeResponse } {
  const verdict = schemaHandshake(scope0, req.schemaVersion, req.schemaHash);
  const scope = applySchemaVerdict(scope0, verdict, req.schemaVersion, req.schemaHash);

  // The fence advance below reads the acknowledged record, so one writer
  // record carries both writes.
  const state = handshakeAck(state0, scope, req);
  const wk = req.writer === null ? null : writerKey(scope.scopeId, req.writer.writerId);
  const existing = wk === null ? undefined : state.writers[wk];

  // §3.7 a retired writer may not acquire another mutation fence; §3.18 an
  // old writer is automatically invalid in a new epoch. Neither may be
  // fenced, so the fence is left where it is and the client is told to
  // migrate writers.
  const writerBlocked = existing !== undefined && (existing.status === "retired" || existing.epoch !== scope.epoch);

  let writers = state.writers;
  let responseWriter: HandshakeResponse["writer"] = null;

  // §3.6: a handshake advances the fence only when it asks to. The schema
  // verdict has no say, because that coupling would lock a refused build out of
  // §3.13's scan and §3.7's retirement, which is what such a build needs.
  // `writerBlocked` still applies: §3.7 / §3.18 forbid fencing a retired
  // or wrong-epoch writer regardless.
  const acquiring = req.acquireWriterFence && !writerBlocked;

  if (req.writer !== null && wk !== null) {
    if (existing === undefined) {
      // §2.1 a writer belongs to exactly one epoch; its txn sequence begins
      // at 1. The client proposes the identity; the relay establishes the
      // record and issues fence 1 (§3.6 step 4).
      //
      // §3.6: only for an acquiring handshake. A record created at fence 0
      // would be a fence no client should hold, and `relayPush`'s equality
      // check would still accept it.
      if (!acquiring) {
        // Nothing established: report no writer rather than one the relay
        // has not created.
        responseWriter = null;
      } else {
        const created: WriterState = {
          scopeId: scope.scopeId,
          writerId: req.writer.writerId,
          installationId: req.installationId,
          epoch: scope.epoch,
          processedTxnSeq: asDeviceTxnSeq(0),
          acknowledgedReceiptSeq: asDeviceTxnSeq(0),
          maxCreatedRowSeq: asCreatorRowSeq(0),
          fence: asWriterFence(1),
          status: "active",
          lastSeenRelayMs: nowMs,
          openSlot: null,
        };
        writers = { ...writers, [wk]: created };
        responseWriter = handshakeWriterView(created, true);
      }
    } else if (!acquiring) {
      // Writer exists, client did not ask for authority: report current
      // state, advance nothing, revoke nothing (§2.2).
      responseWriter = handshakeWriterView(existing, false);
    } else {
      const fenced: WriterState = {
        ...existing,
        fence: asWriterFence(existing.fence + 1),
        lastSeenRelayMs: nowMs,
      };
      writers = { ...writers, [wk]: fenced };
      responseWriter = handshakeWriterView(fenced, true);
    }
  }

  // Priority order only (see the function note).
  const disposition: HandshakeResponse["disposition"] = (() => {
    // §7.6 a client whose schema identity the relay refuses may not proceed.
    if (!verdict.ok) return "schema_mismatch";
    // §3.5 / §5.16 across an epoch replacement nothing is comparable.
    if (req.cursorEpoch !== null && req.cursorEpoch !== scope.epoch) return "epoch_changed";
    // §3.7 / §3.18 recovery must restart from a new writer.
    if (writerBlocked) return "writer_state_diverged";
    // §5.7 the cursor has missed a hard purge; only a snapshot repairs it.
    if (req.lastRelaySeq !== null && req.lastRelaySeq < scope.tombstoneFloorSeq) {
      return "resync_required";
    }
    return "normal";
  })();

  return {
    state: {
      ...state,
      scopes: { ...state.scopes, [scopeKey(scope.scopeId)]: scope },
      writers,
    },
    response: {
      kind: "handshake",
      disposition,
      // §7.5. `disposition` says the client may not proceed; this says why,
      // so the application can distinguish "upgrade this build" from "an
      // operator has pinned a rollback" (§7.7) instead of queueing writes
      // in silence.
      schemaRefusal: verdict.ok ? null : verdict.error,
      sessionId,
      epoch: scope.epoch,
      schemaVersion: scope.schemaVersion,
      schemaHash: scope.schemaHash,
      schemaGeneration: scope.schemaGeneration,
      relaySeq: scope.relaySeq,
      tombstoneFloorSeq: scope.tombstoneFloorSeq,
      writer: responseWriter,
    },
  };
}

function handshakeWriterView(w: WriterState, fenceAcquired: boolean): HandshakeResponse["writer"] {
  return {
    writerId: w.writerId,
    writerFence: w.fence,
    fenceAcquired,
    processedTxnSeq: w.processedTxnSeq,
    acknowledgedReceiptSeq: w.acknowledgedReceiptSeq,
    maxCreatedRowSeq: w.maxCreatedRowSeq,
    status: w.status,
  };
}

// =====================================================================
// §3.7 Writer retirement
// =====================================================================

export function relayRetireWriter(
  state: RelayState,
  scope: ScopeState,
  req: RetireWriterRequest,
  nowMs: number,
): { readonly state: RelayState; readonly response: RetireWriterResponse } {
  const wk = writerKey(scope.scopeId, req.writerId);
  const w = state.writers[wk];
  // Requires current authentication and the current writer fence. A newer
  // fence from another clone fails this; recovery must restart from the new
  // authoritative writer (§3.7).
  if (w === undefined || w.fence !== req.writerFence || w.epoch !== scope.epoch) {
    return {
      state,
      response: { kind: "retire_writer", disposition: "stale_writer_fence", writerId: req.writerId },
    };
  }
  if (w.status === "retired") {
    return {
      state,
      response: { kind: "retire_writer", disposition: "already_retired", writerId: req.writerId },
    };
  }
  return {
    state: {
      ...state,
      writers: { ...state.writers, [wk]: { ...w, status: "retired", lastSeenRelayMs: nowMs } },
    },
    response: { kind: "retire_writer", disposition: "retired", writerId: req.writerId },
  };
}

// =====================================================================
// §3.13 Transaction status read under a fresh fence
// =====================================================================

/**
 * Relay side of §3.12-§3.15. Every branch of this read is one classification
 * outcome; the wire form is not a separate mechanism.
 */
export function relayTxnStatus(state: RelayState, scope: ScopeState, req: TxnStatusRequest): TxnStatusResponse {
  const w = state.writers[writerKey(scope.scopeId, req.writerId)];
  const base = { kind: "txn_status" as const, writerId: req.writerId, deviceTxnSeq: req.deviceTxnSeq };

  // §3.18 an old writer is automatically invalid in a new epoch; with no
  // matching retained receipt the historical question is unanswerable.
  if (w === undefined || w.epoch !== scope.epoch) {
    return { ...base, disposition: "unknown_after_epoch_reset" };
  }
  if (w.fence !== req.writerFence) {
    // §3.13 step 2/3: the read must happen under the freshly acquired fence.
    return { ...base, disposition: "stale_writer_fence" };
  }
  if (w.status === "retired") return { ...base, disposition: "writer_retired" }; // §3.7

  const prefix = receiptPrefix(scope.scopeId, req.writerId);
  const slotReceipts = Object.entries(state.receipts)
    .filter(([k, r]) => k.startsWith(prefix) && r.deviceTxnSeq === req.deviceTxnSeq)
    .map(([, r]) => r);

  // Latest retained receipt for the slot answers directly.
  const terminal = slotReceipts.find((r) => r.terminal);
  if (terminal !== undefined) return { ...base, disposition: "terminal_receipt", receipt: terminal };
  const retryable = slotReceipts.reduce<AttemptReceipt | null>(
    (acc, r) => (acc === null || r.attemptNo > acc.attemptNo ? r : acc),
    null,
  );
  if (retryable !== null) return { ...base, disposition: "retryable_receipt", receipt: retryable };

  // §3.15 the slot is terminal but the detailed receipt has been GC'd.
  if (req.deviceTxnSeq <= w.processedTxnSeq) {
    return { ...base, disposition: "terminal_receipt_gone" };
  }
  // §3.14 the slot is bound to a different logical transaction.
  if (w.openSlot !== null && req.deviceTxnSeq === w.processedTxnSeq + 1) {
    return { ...base, disposition: "writer_state_diverged" };
  }
  // §3.13 no matching receipt, no foreign/bound identity, slot not terminal,
  // read under a fence above every transmission fence.
  return { ...base, disposition: "not_processed", observedFence: w.fence };
}

// =====================================================================
// The RelayProtocol step
// =====================================================================

const unchanged = (state: RelayState): RelayTransition => ({
  state,
  effects: [],
  changedRelayState: false,
});

// §6.6 `safe_server_time_ms` is a monotone relay clock; it never moves
// backward, so an implausible backward jump cannot make a tombstone eligible
// early. Advanced from the event's `nowMs` at the head of any scope transition.

/**
 * Empty scope as the first handshake finds it.
 *
 * `schemaVersion: 0` is what `schemaHandshake` reads as "no established
 * schema, adopt the client's", so the first handshake registers through the
 * ordinary §7.5 path rather than a creation-time special case.
 */
function newScope(scopeId: ScopeId, epoch: Epoch, nowMs: number): ScopeState {
  return {
    scopeId,
    epoch,
    relaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    schemaVersion: 0 as SchemaVersion,
    schemaHash: "" as SchemaHash,
    schemaGeneration: 0 as SchemaGeneration,
    schemaRegistry: {},
    schemaPinned: false,
    pinnedVersion: null,
    safeRelayTimeMs: nowMs,
    gcClockStatus: "ok",
  };
}

function withRelayTime(scope: ScopeState, nowMs: number): ScopeState {
  return nowMs > scope.safeRelayTimeMs ? { ...scope, safeRelayTimeMs: nowMs } : scope;
}

export function createRelayProtocol(config: RelayConfig): RelayProtocol {
  const send = (clientId: ClientId, envelope: RelayEnvelope): RelayEffect => ({
    kind: "send",
    clientId,
    envelope,
  });

  return {
    step(state: RelayState, event: RelayEvent): RelayTransition {
      switch (event.kind) {
        case "gc": {
          const scope0 = state.scopes[scopeKey(event.scopeId)];
          if (scope0 === undefined) return unchanged(state);
          const scope = withRelayTime(scope0, event.nowMs);
          // Preserve identity when the clock did not advance, so a tick that
          // purges nothing reports `changedRelayState: false`. Rebuilding
          // unconditionally makes `next !== state` on every tick and would
          // put a production adapter into a write transaction while idle.
          const withTime: RelayState =
            scope === scope0 ? state : { ...state, scopes: { ...state.scopes, [scopeKey(event.scopeId)]: scope } };
          const next = relayGc(withTime, scope, config.limits.tombstoneTtlMs);
          return { state: next, effects: [], changedRelayState: next !== state };
        }

        case "operator_schema_rollback": {
          const scope = state.scopes[scopeKey(event.scopeId)];
          if (scope === undefined) return unchanged(state);
          const rolled = schemaRollback(withRelayTime(scope, event.nowMs), event.schemaVersion, event.schemaHash);
          if (rolled === null) return unchanged(state);
          return {
            state: { ...state, scopes: { ...state.scopes, [scopeKey(event.scopeId)]: rolled } },
            effects: [],
            changedRelayState: true,
          };
        }

        case "receive_authenticated": {
          const envelope = event.envelope;
          const scopeId = envelope.kind === "handshake_envelope" ? envelope.body.scopeId : envelope.scopeId;

          // Transport-layer authorization, ahead of every protocol read: the
          // relay must not disclose or mutate a scope the subject does not
          // hold.
          if (!event.auth.authorizedScopes.has(scopeId)) {
            if (envelope.kind === "handshake_envelope") return unchanged(state);
            return {
              state,
              effects: [
                send(event.clientId, {
                  kind: "session_envelope",
                  scopeId,
                  sessionId: envelope.sessionId,
                  requestId: envelope.requestId,
                  body: {
                    kind: "push_protocol_error",
                    disposition: "scope_forbidden",
                    detail: null,
                  } satisfies SessionRelayBody,
                }),
              ],
              changedRelayState: false,
            };
          }

          // A scope comes into existence on the first authorized handshake
          // that names it, and only then. §7.5 makes handshake the one place
          // a schema generation is established, so it is the only place with
          // anything to establish one from (the client's version and hash).
          // Any other envelope against a scope no handshake has opened is
          // refused, because that is a client skipping §5.1's session. A
          // push cannot create a scope that is waiting to exist.
          //
          // Authorization is already checked, so this cannot conjure a
          // scope the subject may not touch. A token naming a scope is
          // sufficient to bring one into being, and that is a deployment
          // decision at token issue. The protocol does not invent scopes.
          const existing = state.scopes[scopeKey(scopeId)];
          const scope0 =
            existing ??
            (envelope.kind === "handshake_envelope"
              ? newScope(scopeId, config.mintEpoch(scopeId), event.nowMs)
              : undefined);
          if (scope0 === undefined) return unchanged(state);
          const scope = withRelayTime(scope0, event.nowMs);
          // Identity preservation is only for a scope already in state; a
          // scope created just above is not in it yet, and `scope === scope0`
          // is true whenever the clock did not also advance.
          const timed: RelayState =
            scope === scope0 && existing !== undefined
              ? state
              : { ...state, scopes: { ...state.scopes, [scopeKey(scopeId)]: scope } };

          if (envelope.kind === "handshake_envelope") {
            const { state: next, response } = relayHandshake(timed, scope, envelope.body, event.sessionId, event.nowMs);
            return {
              state: next,
              effects: [
                send(event.clientId, {
                  kind: "handshake_envelope",
                  requestId: envelope.requestId,
                  body: response,
                }),
              ],
              changedRelayState: next !== state,
            };
          }

          const reply = (body: SessionRelayBody): RelayEnvelope => ({
            kind: "session_envelope",
            scopeId,
            sessionId: envelope.sessionId,
            requestId: envelope.requestId,
            body,
          });

          // Every session request reduces to "state after handling, and the
          // response to send". A read returns `timed` unchanged; a write
          // returns whatever it mutated to.
          const respond = (next: RelayState, response: SessionRelayBody): RelayTransition => ({
            state: next,
            effects: [send(event.clientId, reply(response))],
            changedRelayState: next !== state,
          });

          switch (envelope.body.kind) {
            case "push": {
              const { state: next, response } = relayPush(timed, scope, envelope.body, config, event.nowMs);
              return respond(next, response);
            }
            case "pull":
              return respond(timed, relayPull(timed, scope, envelope.body));
            case "snapshot":
              return respond(timed, relaySnapshot(timed, scope));
            case "txn_status":
              return respond(timed, relayTxnStatus(timed, scope, envelope.body));
            case "retire_writer": {
              const { state: next, response } = relayRetireWriter(timed, scope, envelope.body, event.nowMs);
              return respond(next, response);
            }
          }
        }
      }
    },
  };
}
