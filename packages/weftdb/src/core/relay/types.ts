/** Relay protocol-core state and atomic transition interface. */

import type {
  AttemptHash,
  AttemptNo,
  AttemptReceipt,
  CanonicalBytes,
  CheckpointId,
  ClientEnvelope,
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  Digest,
  Epoch,
  FieldRecord,
  InstallationId,
  RelayEnvelope,
  RelaySeq,
  RowRecord,
  RowUid,
  RowUidParts,
  SchemaGeneration,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  SessionId,
  StringKeyed,
  TombstoneSeq,
  Transition,
  TxnId,
  WriterFence,
  WriterId,
} from "../protocol/index.ts";

export interface AuthContext {
  readonly subject: string;
  readonly authorizedScopes: ReadonlySet<ScopeId>;
}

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

export interface ScopeState {
  readonly scopeId: ScopeId;
  readonly epoch: Epoch;
  readonly relaySeq: RelaySeq;
  readonly tombstoneFloorSeq: TombstoneSeq;
  readonly schemaVersion: SchemaVersion;
  readonly schemaHash: SchemaHash;
  readonly schemaGeneration: SchemaGeneration;
  /**
   * §7.5 schema registry, distinct from the selection above:
   * append-only version -> hash bindings. Once accepted, a version is
   * never rewritten or reused (ABA). Bindings are opaque identities (§7.1).
   */
  readonly schemaRegistry: StringKeyed<{
    readonly hash: SchemaHash;
    readonly firstGeneration: SchemaGeneration;
  }>;
  /**
   * §7.7. A rollback pins the selection; automatic advancement
   * resumes only on an explicit operator unpin.
   */
  readonly schemaPinned: boolean;
  readonly pinnedVersion: SchemaVersion | null;
  readonly safeRelayTimeMs: number;
  readonly gcClockStatus: "ok" | "paused_clock_anomaly";
}

export interface WriterState {
  readonly scopeId: ScopeId;
  readonly writerId: WriterId;
  readonly installationId: InstallationId;
  readonly epoch: Epoch;
  readonly processedTxnSeq: DeviceTxnSeq;
  readonly acknowledgedReceiptSeq: DeviceTxnSeq;
  readonly maxCreatedRowSeq: CreatorRowSeq;
  readonly fence: WriterFence;
  readonly status: "active" | "retired";
  readonly lastSeenRelayMs: number;
  /**
   * §3.8. Slot `processedTxnSeq + 1` only. A bound slot accepts only
   * its own logical transaction and next attempt number; exact-attempt
   * receipt lookup replaces a predecessor chain.
   *
   * Null when unbound. A terminal outcome clears it (§3.10); a retryable
   * outcome (re)binds it and charges `retryableCount` across all three
   * retryable causes together (§3.11) so alternating causes cannot evade
   * the ceiling.
   */
  readonly openSlot: OpenSlotBinding | null;
}

export interface OpenSlotBinding {
  readonly txnId: TxnId;
  readonly attemptNo: AttemptNo;
  readonly attemptHash: AttemptHash;
  readonly retryableCount: number;
}

export interface RelayState {
  readonly scopes: StringKeyed<ScopeState>;
  readonly writers: StringKeyed<WriterState>;
  readonly receipts: StringKeyed<AttemptReceipt>;
  readonly fields: StringKeyed<FieldRecord>;
  readonly rows: StringKeyed<RowRecord>;
  readonly fieldsByScope: StringKeyed<ReadonlySet<string>>;
  readonly rowsByScope: StringKeyed<ReadonlySet<string>>;
}

export type RelayEvent =
  | {
      readonly kind: "receive_authenticated";
      readonly clientId: ClientId;
      readonly auth: AuthContext;
      readonly envelope: ClientEnvelope;
      readonly nowMs: number;
      /**
       * Supplied, never generated here. Used only on handshake, where §5.1
       * requires a fresh session id. Session envelopes include their own.
       */
      readonly sessionId: SessionId;
    }
  | {
      readonly kind: "gc";
      readonly scopeId: ScopeId;
      readonly nowMs: number;
    }
  | {
      readonly kind: "operator_schema_rollback";
      readonly scopeId: ScopeId;
      readonly schemaVersion: SchemaVersion;
      readonly schemaHash: SchemaHash;
      readonly nowMs: number;
    };

export type RelayEffect = {
  readonly kind: "send";
  readonly clientId: ClientId;
  readonly envelope: RelayEnvelope;
};

/**
 * One abstract atomic relay operation. The world may interleave other
 * relay operations around it, never inside it. Production must refine
 * this with one serialized write transaction whenever mutable relay
 * state changes.
 */
export interface RelayTransition extends Transition<RelayState, RelayEffect> {
  readonly changedRelayState: boolean;
}

export interface RelayProtocol {
  step(state: RelayState, event: RelayEvent): RelayTransition;
}

export interface RelayBackup {
  readonly id: CheckpointId;
  readonly state: RelayState;
}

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
  /**
   * §6.6 forward jump between two `nowMs` readings for one scope past which
   * `gcClockStatus` pauses hard deletion instead of accepting the reading as
   * the new safe time.
   */
  readonly maxRelayClockJumpMs: number;
}

export const DEFAULT_RELAY_LIMITS: RelayLimits = {
  maxRetryableReceiptsPerSlot: 16,
  maxUnackedTerminalSlotsPerWriter: 64,
  maxClockSkewMs: 60_000,
  tombstoneTtlMs: 30 * 24 * 60 * 60 * 1000,
  maxRelayClockJumpMs: 365 * 24 * 60 * 60 * 1000,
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
