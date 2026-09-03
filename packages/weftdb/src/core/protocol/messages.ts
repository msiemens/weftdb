/** Wire protocol types. No transport API. */

import type {
  AttemptHash,
  AttemptNo,
  CanonicalBytes,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  ExactFieldBase,
  FieldRecord,
  FieldAddress,
  FieldReadResult,
  Hlc,
  InstallationId,
  RequestId,
  RowAddress,
  RowRecord,
  SchemaGeneration,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  RelaySeq,
  SessionId,
  TombstoneSeq,
  TxnId,
  WriterFence,
  WriterId,
} from "./types.ts";

export const WEFT_PROTOCOL_VERSION = 1 as const;
type ProtocolVersion = typeof WEFT_PROTOCOL_VERSION;

export interface HandshakeRequest {
  readonly kind: "handshake";
  readonly scopeId: ScopeId;
  /**
   * SPEC §2.1. Diagnostic only; no protocol decision may read it. A cloned
   * client database copies it, so it cannot distinguish the failure it
   * might appear to guard. Correctness is writer id, fence, writer txn
   * sequence, receipt identity, and epoch.
   */
  readonly installationId: InstallationId;
  readonly schemaVersion: SchemaVersion;
  readonly schemaHash: SchemaHash;
  readonly cursorEpoch: Epoch | null;
  readonly lastRelaySeq: RelaySeq | null;
  /**
   * §3.6. Whether this handshake is acquiring mutation authority. The
   * writer's fence advances only under this request. §2.2 revocation is a
   * property of acquisition, so reconnecting must not revoke a healthy
   * clone. The field is required. A default would silently restore
   * revoke-on-contact for any caller not yet updated.
   */
  readonly acquireWriterFence: boolean;
  readonly writer: null | {
    readonly writerId: WriterId;
    /**
     * §2.1: null when this client has never had an epoch confirmed by a
     * fenced handshake (genesis). The relay validates against its own
     * stored writer record, never this claim; a placeholder would assert
     * an epoch no relay issued.
     */
    readonly writerEpoch: Epoch | null;
    readonly nextDeviceTxnSeq: DeviceTxnSeq;
    readonly receiptAckSeq: DeviceTxnSeq;
  };
  /**
   * §3.11. One acknowledgement for a writer this client has moved off, which
   * has no other way to reach the relay: §3.2's fused form rides on a push and
   * §2.12 forbids pushing an old writer's record at all.
   *
   * §3.11 scopes this to rotation, where the old writer's terminal receipts
   * are still being finalized while the replacement executes, so one entry
   * beside `writer` covers it. A client that has rotated twice without
   * delivering the first offers them on successive handshakes; §3.17 restarts
   * the session for its status scan, so a second rotation cannot happen
   * without a handshake in between.
   *
   * Carries no epoch or sequence claim. The relay validates the watermark
   * against its own writer record (§3.11), and a retired writer proposes
   * nothing else.
   */
  readonly retiredWriter: null | {
    readonly writerId: WriterId;
    readonly receiptAckSeq: DeviceTxnSeq;
  };
}

type HandshakeDisposition =
  "normal" | "schema_mismatch" | "resync_required" | "epoch_changed" | "writer_state_diverged";

/**
 * §7.5's three distinct refusals of a client's schema identity.
 *
 * `disposition` flattens all three to `schema_mismatch`, which is the one
 * condition for what the client may execute. They are not one condition for
 * a human. `schema_upgrade_blocked` is an operator unpinning a §7.7 rollback;
 * the other two are an application upgrade. §2.12 requires a client held
 * because generation is unnegotiated to record which refusal applies, so
 * `schemaRefusal` is a separate field.
 */
export type SchemaRefusal = "schema_hash_mismatch" | "schema_mismatch" | "schema_upgrade_blocked";

export interface HandshakeResponse {
  readonly kind: "handshake";
  readonly disposition: HandshakeDisposition;
  /** Diagnostic only; null unless `disposition` is `schema_mismatch`. */
  readonly schemaRefusal: SchemaRefusal | null;
  readonly sessionId: SessionId;
  readonly epoch: Epoch;
  readonly schemaVersion: SchemaVersion;
  readonly schemaHash: SchemaHash;
  readonly schemaGeneration: SchemaGeneration;
  readonly relaySeq: RelaySeq;
  readonly tombstoneFloorSeq: TombstoneSeq;
  readonly writer: null | {
    readonly writerId: WriterId;
    readonly writerFence: WriterFence;
    /**
     * §3.6. Whether THIS handshake advanced the fence. `writerFence`
     * reports the relay's current value either way; do not infer
     * acquisition from it. §3.13 step 2 requires the scan's fence to be
     * the one that procedure acquired; only this flag establishes that.
     */
    readonly fenceAcquired: boolean;
    readonly processedTxnSeq: DeviceTxnSeq;
    readonly acknowledgedReceiptSeq: DeviceTxnSeq;
    readonly maxCreatedRowSeq: CreatorRowSeq;
    readonly status: "active" | "retired";
  };
}

interface RowCreationOp extends RowAddress {
  readonly creatorRowSeq: CreatorRowSeq;
  readonly hlc: Hlc;
}

interface CreateOp extends RowCreationOp {
  readonly kind: "create";
}

interface SetOpBase extends FieldAddress {
  readonly kind: "set";
  readonly value: CanonicalBytes;
  readonly hlc: Hlc;
}

interface LwwSetOp extends SetOpBase {
  readonly mode: "lww";
}

interface ExactBaseSetOp extends SetOpBase {
  readonly mode: "exact_base";
  readonly base: ExactFieldBase;
}

interface LivenessWriteOp extends RowAddress {
  readonly hlc: Hlc;
}

interface DeleteOp extends LivenessWriteOp {
  readonly kind: "delete";
}

interface RestoreOp extends LivenessWriteOp {
  readonly kind: "restore";
}

export type MutationOp = CreateOp | LwwSetOp | ExactBaseSetOp | DeleteOp | RestoreOp;

interface SemanticAttemptHeader {
  readonly protocolVersion: ProtocolVersion;
  readonly writerId: WriterId;
  readonly deviceTxnSeq: DeviceTxnSeq;
  readonly txnId: TxnId;
  readonly attemptNo: AttemptNo;
  readonly authoredEpoch: Epoch;
  readonly authoredSchemaGeneration: SchemaGeneration;
}

export type SemanticAttemptBody = SemanticAttemptHeader &
  (
    | {
        readonly kind: "mutation";
        readonly ops: readonly MutationOp[];
      }
    | {
        readonly kind: "abort";
        readonly reason: string;
      }
  );

export interface PushRequest {
  readonly kind: "push";
  readonly writerId: WriterId;
  readonly writerFence: WriterFence;
  readonly receiptAckSeq: DeviceTxnSeq;
  readonly attempt: SemanticAttemptBody;
  readonly attemptHash: AttemptHash;
}

type TerminalRejectCode =
  | "missing_row"
  | "row_uid_collision"
  | "malformed_op"
  | "hlc_reuse"
  /**
   * SPEC §3.11. Relay structural ceiling. Once a slot holds
   * `MAX_RETRYABLE_RECEIPTS_PER_SLOT` retryable receipts, the next correctly
   * chained attempt is the last permitted evaluation and a would-be-retryable
   * result becomes this terminal rejection (§3.10).
   */
  | "protocol_retry_cap_exceeded"
  /** SPEC §3.22. The semantic attempt names a `protocol_version` this relay build does not support. */
  | "protocol_version_mismatch";

interface CommittedOutcome {
  readonly kind: "committed";
  /**
   * SPEC §4.1. Whether any authoritative register moved. Descriptive only:
   * finalize from `AttemptReceipt.outcomeRelaySeq`, never this flag.
   * Finalizing a losing candidate on "changed nothing" is unsound. §5.4
   * completeness is relative to the client's cursor, so the winner it lost
   * to may have landed after the last pull, and dropping the overlay would
   * expose an older value the shadow still holds.
   */
  readonly changedCurrentState: boolean;
  readonly opDispositions: readonly OpDisposition[];
}

export interface RejectedOutcome {
  readonly kind: "rejected";
  readonly disposition: TerminalRejectCode;
  readonly failedOpIndex: number | null;
  readonly detail: string | null;
}

export interface AbortedOutcome {
  readonly kind: "aborted";
  readonly reason: string;
}

type TerminalOutcome = CommittedOutcome | RejectedOutcome | AbortedOutcome;

export interface MergeRequiredConflict {
  readonly opIndex: number;
  readonly current: FieldReadResult;
}

export interface MergeRequiredOutcome {
  readonly kind: "merge_required";
  readonly conflicts: readonly MergeRequiredConflict[];
}

export interface ClockSkewOutcome {
  readonly kind: "clock_skew";
  readonly relayNowMs: number;
  readonly maximumAcceptedWallMs: number;
  readonly offendingOpIndexes: readonly number[];
}

export interface StampTooLowOutcome {
  readonly kind: "stamp_too_low";
  readonly opIndex: number;
  readonly minimumExclusiveHlc: Hlc;
}

type RetryableOutcome = MergeRequiredOutcome | ClockSkewOutcome | StampTooLowOutcome;

export type AttemptOutcome = TerminalOutcome | RetryableOutcome;

export interface AttemptReceipt {
  /** See `RelayState.receipts` (§2.14). */
  readonly scopeId: ScopeId;
  readonly writerId: WriterId;
  readonly deviceTxnSeq: DeviceTxnSeq;
  readonly txnId: TxnId;
  readonly attemptNo: AttemptNo;
  readonly attemptHash: AttemptHash;
  readonly outcomeEpoch: Epoch;
  readonly terminal: boolean;
  readonly outcome: AttemptOutcome;
  /**
   * SPEC §5.5. The relay's `server_seq` when this transaction was evaluated.
   * Historical metadata, never current-state: it locates the outcome in the
   * changefeed. The client finalizes its overlay once an admitted pull or
   * snapshot has advanced `lastRelaySeq` to at least this value (§5.4).
   * This is the evaluation sequence. A losing candidate allocated none, but
   * the winner it lost to may have landed after the client's last pull.
   */
  readonly outcomeRelaySeq: RelaySeq;
}

export type OpDisposition =
  | { readonly kind: "applied"; readonly opIndex: number }
  | { readonly kind: "lww_lost"; readonly opIndex: number }
  | { readonly kind: "duplicate"; readonly opIndex: number };

export type PushResponse =
  | {
      readonly kind: "push_receipt";
      readonly receipt: AttemptReceipt;
    }
  | {
      readonly kind: "attempt_identity_conflict";
      readonly writerId: WriterId;
      readonly deviceTxnSeq: DeviceTxnSeq;
      readonly attemptNo: AttemptNo;
      readonly storedTxnId: TxnId;
      readonly storedAttemptHash: AttemptHash;
    }
  | {
      readonly kind: "push_protocol_error";
      /**
       * SPEC §3.10 "which errors do not consume the slot". Not outcomes: no
       * receipt, no `processed_txn_seq` advance, no synchronized-state
       * mutation; the open-slot binding is unchanged.
       */
      readonly disposition:
        | "stale_writer_fence"
        | "epoch_changed"
        | "schema_generation_changed"
        | "missing_predecessor"
        | "writer_retired"
        | "authentication_required"
        | "scope_forbidden"
        | "unknown_writer"
        /** SPEC §3.9. `TERMINAL` is absorbing; the slot is already closed. */
        | "slot_already_terminal"
        /** SPEC §3.8. A bound slot accepts only its own logical transaction. */
        | "slot_identity_conflict"
        /** SPEC §3.8. Only the bound slot's next attempt number is accepted. */
        | "invalid_attempt_progression"
        /** SPEC §3.11 terminal receipt window. */
        | "receipt_window_full";
      readonly detail: string | null;
    };

export interface TxnStatusRequest {
  readonly kind: "txn_status";
  readonly writerId: WriterId;
  readonly writerFence: WriterFence;
  readonly deviceTxnSeq: DeviceTxnSeq;
}

export type TxnStatusResponse =
  | {
      readonly kind: "txn_status";
      readonly disposition: "not_processed";
      readonly writerId: WriterId;
      readonly deviceTxnSeq: DeviceTxnSeq;
      readonly observedFence: WriterFence;
    }
  | {
      readonly kind: "txn_status";
      readonly disposition: "terminal_receipt" | "retryable_receipt";
      readonly receipt: AttemptReceipt;
    }
  | {
      readonly kind: "txn_status";
      readonly disposition: "terminal_receipt_gone";
      readonly writerId: WriterId;
      readonly deviceTxnSeq: DeviceTxnSeq;
    }
  | {
      readonly kind: "txn_status";
      readonly disposition:
        "writer_state_diverged" | "writer_retired" | "unknown_after_epoch_reset" | "stale_writer_fence";
      readonly writerId: WriterId;
      readonly deviceTxnSeq: DeviceTxnSeq;
    };

/**
 * SPEC §5.4. A pull names no keys. The relay shadow is complete for the
 * client's cursor, so incremental eligibility is enough: a record above the
 * cursor arrives here; one at or below is already held. There is no
 * current-state point read.
 */
export interface PullRequest {
  readonly kind: "pull";
  readonly epoch: Epoch;
  /**
   * §7.5: null when the relay has never accepted this build’s schema identity.
   * Compared against the relay's current generation; absent is refused like
   * stale, because a client whose schema the relay rejects must not read records it
   * cannot interpret.
   */
  readonly schemaGeneration: SchemaGeneration | null;
  readonly fromSeq: RelaySeq;
}

/**
 * SPEC §5.7. Incremental pull the relay cannot answer correctly.
 * `cursor_below_tombstone_floor` means that cursor missed a hard purge, so
 * only a snapshot is correct.
 */
export type PullRefusalCode =
  "epoch_mismatch" | "schema_generation_changed" | "cursor_ahead" | "cursor_below_tombstone_floor";

export interface PullResponse {
  readonly kind: "pull";
  /** Null when admitted. A refusal has empty record lists. */
  readonly disposition: PullRefusalCode | null;
  readonly epoch: Epoch;
  readonly schemaGeneration: SchemaGeneration;
  readonly fromSeq: RelaySeq;
  readonly throughSeq: RelaySeq;
  readonly tombstoneFloorSeq: TombstoneSeq;
  readonly fieldChanges: readonly FieldRecord[];
  readonly rowChanges: readonly RowRecord[];
}

/**
 * SPEC §5.13. One atomic request/response; at most one active; superseding it
 * closes the old carrier. Session, request id, and expected phase identify it.
 */
export interface SnapshotRequest {
  readonly kind: "snapshot";
  readonly epoch: Epoch;
  /** §7.5, as `PullRequest`. */
  readonly schemaGeneration: SchemaGeneration | null;
}

export interface SnapshotResponse {
  readonly kind: "snapshot";
  readonly epoch: Epoch;
  readonly schemaGeneration: SchemaGeneration;
  readonly schemaHash: SchemaHash;
  readonly throughSeq: RelaySeq;
  readonly tombstoneFloorSeq: TombstoneSeq;
  readonly fields: readonly FieldRecord[];
  readonly rows: readonly RowRecord[];
}

export interface RetireWriterRequest {
  readonly kind: "retire_writer";
  readonly writerId: WriterId;
  readonly writerFence: WriterFence;
}

export type RetireWriterResponse =
  | {
      readonly kind: "retire_writer";
      readonly disposition: "retired";
      readonly writerId: WriterId;
    }
  | {
      readonly kind: "retire_writer";
      readonly disposition: "stale_writer_fence" | "already_retired";
      readonly writerId: WriterId;
    };

export type SessionClientBody = PushRequest | TxnStatusRequest | PullRequest | SnapshotRequest | RetireWriterRequest;

export type SessionRelayBody =
  PushResponse | TxnStatusResponse | PullResponse | SnapshotResponse | RetireWriterResponse;

interface HandshakeClientEnvelope {
  readonly kind: "handshake_envelope";
  readonly requestId: RequestId;
  readonly body: HandshakeRequest;
}

interface SessionClientEnvelope {
  readonly kind: "session_envelope";
  readonly scopeId: ScopeId;
  readonly sessionId: SessionId;
  readonly requestId: RequestId;
  readonly body: SessionClientBody;
}

export type ClientEnvelope = HandshakeClientEnvelope | SessionClientEnvelope;

interface HandshakeRelayEnvelope {
  readonly kind: "handshake_envelope";
  readonly requestId: RequestId;
  readonly body: HandshakeResponse;
}

interface SessionRelayEnvelope {
  readonly kind: "session_envelope";
  readonly scopeId: ScopeId;
  readonly sessionId: SessionId;
  readonly requestId: RequestId;
  readonly body: SessionRelayBody;
}

/**
 * §5.22. Relay-initiated, so it answers no request and has no `requestId`.
 * No sequence number: §5.3 keeps the cursor to pull and snapshot.
 */
interface AdvanceRelayEnvelope {
  readonly kind: "advance_envelope";
  readonly scopeId: ScopeId;
}

export type RelayEnvelope = HandshakeRelayEnvelope | SessionRelayEnvelope | AdvanceRelayEnvelope;
