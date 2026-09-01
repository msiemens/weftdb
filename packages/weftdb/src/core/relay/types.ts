/** Relay protocol-core state and atomic transition interface. */

import type {
  AttemptHash,
  AttemptNo,
  AttemptReceipt,
  ClientEnvelope,
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  FieldRecord,
  InstallationId,
  RelayEnvelope,
  RelaySeq,
  RowRecord,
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
  readonly id: string;
  readonly state: RelayState;
}
