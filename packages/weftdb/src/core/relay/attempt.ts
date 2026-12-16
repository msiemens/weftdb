import { hlcEq, hlcGt, isMutationOp, WEFT_PROTOCOL_VERSION } from "../protocol/index.ts";

import type {
  AbortedOutcome,
  ClockSkewOutcome,
  CreatorRowSeq,
  FieldAddress,
  FieldReadResult,
  FieldRecord,
  Hlc,
  LivenessRegister,
  LivenessState,
  MergeRequiredConflict,
  MergeRequiredOutcome,
  MutationOp,
  OpDisposition,
  RejectedOutcome,
  RelaySeq,
  RowAddress,
  RowRecord,
  ScopeId,
  StampTooLowOutcome,
  StringKeyed,
  WriterId,
} from "../protocol/index.ts";

import { fieldKey, rowKey } from "./keys.ts";
import { asRelaySeq, asTombstoneSeq } from "./sequences.ts";
import type { RelayConfig, RelayState, ScopeState } from "./types.ts";

//
// §4.16. "A semantic attempt is simulated as one atomic transaction ... either
// the complete attempt receives one outcome or none of its domain effects
// become visible." `core/` is pure, so there is no transaction to roll back:
// ops fold onto a staged next-state, `failure` latches once an op decides the
// outcome (later ops skipped), and `commitAttempt` promotes or discards
// the staged fields/rows.

type StagedFailure = RejectedOutcome | AbortedOutcome | MergeRequiredOutcome | ClockSkewOutcome | StampTooLowOutcome;

/**
 * `maxCreatedRowSeq` lives here because §2.6's creator-row watermark must
 * advance across multiple creates within one attempt, before any of them
 * have committed. `RelayState` only sees the committed watermark.
 */
export interface StagedState {
  readonly fields: StringKeyed<FieldRecord>;
  readonly rows: StringKeyed<RowRecord>;
  readonly touchedFieldKeys: ReadonlySet<string>;
  readonly touchedRowKeys: ReadonlySet<string>;
  readonly maxCreatedRowSeq: CreatorRowSeq;
  readonly failure: StagedFailure | null;
  readonly dispositions: readonly OpDisposition[];
}

function initStagedState(scope: ScopeState, maxCreatedRowSeq: CreatorRowSeq): StagedState {
  return {
    fields: scope.fields,
    rows: scope.rows,
    touchedFieldKeys: new Set(),
    touchedRowKeys: new Set(),
    maxCreatedRowSeq,
    failure: null,
    dispositions: [],
  };
}

function withTouched(keys: ReadonlySet<string>, key: string): ReadonlySet<string> {
  return new Set(keys).add(key);
}

export const registerChanged = (st: StagedState): boolean => st.dispositions.some((d) => d.kind === "applied");

const failStaged = (st: StagedState, failure: StagedFailure): StagedState => ({ ...st, failure });

export const reject = (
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
      touchedRowKeys: withTouched(st.touchedRowKeys, rk),
      dispositions: disposed(st, { kind: "applied", opIndex }),
    };
  }
  return { ...st, dispositions: disposed(st, { kind: "lww_lost", opIndex }) };
}

/** §3.19 an explicit abort is terminal and mutates no domain register. */
export function abortStaged(scope: ScopeState, maxCreatedRowSeq: CreatorRowSeq, reason: string): StagedState {
  return failStaged(initStagedState(scope, maxCreatedRowSeq), { kind: "aborted", reason });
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
        touchedRowKeys: withTouched(st.touchedRowKeys, rk),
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
        touchedFieldKeys: withTouched(st.touchedFieldKeys, fk),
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
        return { ...st, dispositions: disposed(st, { kind: "lww_lost", opIndex }) };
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

// §3.2 Evaluate one semantic attempt.
export function evalAttempt(
  state: RelayState,
  scope: ScopeState,
  ops: readonly MutationOp[],
  writerId: WriterId,
  maxCreatedRowSeq: CreatorRowSeq,
  writerHlcHighWater: Hlc | null,
  config: RelayConfig,
  protocolVersion: typeof WEFT_PROTOCOL_VERSION,
): StagedState {
  const st0 = initStagedState(scope, maxCreatedRowSeq);
  const relaySeq = asRelaySeq(scope.relaySeq + 1);

  // §3.22: an unsupported protocol version is rejected before any op content is read.
  if (protocolVersion !== WEFT_PROTOCOL_VERSION) {
    return reject(st0, "protocol_version_mismatch", null, "unsupported_protocol_version");
  }

  // §3.21: a structurally invalid op is rejected before any op content is read.
  const malformedIndex = ops.findIndex((op) => !isMutationOp(op));
  if (malformedIndex !== -1) return reject(st0, "malformed_op", malformedIndex, "invalid_op_shape");

  // §2.8: every stamp names the pushing writer, and a body's stamps strictly increase.
  const foreignIndex = ops.findIndex((op) => String(op.hlc.writerId) !== String(writerId));
  if (foreignIndex !== -1) return reject(st0, "malformed_op", foreignIndex, "hlc_writer_mismatch");
  const unorderedIndex = ops.findIndex((op, i) => i > 0 && !hlcGt(op.hlc, ops[i - 1].hlc));
  if (unorderedIndex !== -1) return reject(st0, "malformed_op", unorderedIndex, "hlc_not_increasing");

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

  // §2.8 writer stamp order against the committed high water.
  const first = ops[0];
  if (writerHlcHighWater !== null && first !== undefined && !hlcGt(first.hlc, writerHlcHighWater)) {
    const tooLow: StampTooLowOutcome = { kind: "stamp_too_low", opIndex: 0, minimumExclusiveHlc: writerHlcHighWater };
    return failStaged(st0, tooLow);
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
