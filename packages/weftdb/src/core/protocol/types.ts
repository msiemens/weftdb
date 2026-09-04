/**
 * Transport- and storage-agnostic primitives for the protocol core, world
 * model, and production adapters.
 */

type Brand<T, Name extends string> = T & { readonly __brand: Name };

export type ScopeId = Brand<string, "ScopeId">;
export type InstallationId = Brand<string, "InstallationId">;
export type WriterId = Brand<string, "WriterId">;
export type SessionId = Brand<string, "SessionId">;
export type RequestId = Brand<string, "RequestId">;
/**
 * SPEC §2.12. Three distinct identities, never conflated:
 *   LocalTxnRecordId  durable local storage key, never reused, independent
 *                     of writer-sequence allocation (survives writer migration)
 *   LogicalIntentId   retained user/machine intent; inbox recover mints a
 *                     fresh one (§3.16) rather than continuing the old
 *   TxnId             protocol incarnation; changes when a new attempt body
 *                     is authored
 */
export type LocalTxnRecordId = Brand<string, "LocalTxnRecordId">;
export type LogicalIntentId = Brand<string, "LogicalIntentId">;
export type TxnId = Brand<string, "TxnId">;
export type MessageId = Brand<string, "MessageId">;
export type ClientId = Brand<string, "ClientId">;
export type CheckpointId = Brand<string, "CheckpointId">;
export type TimerId = Brand<string, "TimerId">;

export type DeviceTxnSeq = Brand<number, "DeviceTxnSeq">;
export type CreatorRowSeq = Brand<number, "CreatorRowSeq">;
export type AttemptNo = Brand<number, "AttemptNo">;
export type WriterFence = Brand<number, "WriterFence">;
export type RelaySeq = Brand<number, "RelaySeq">;
export type TombstoneSeq = Brand<number, "TombstoneSeq">;
export type SchemaGeneration = Brand<number, "SchemaGeneration">;
export type SchemaVersion = Brand<number, "SchemaVersion">;
export type Epoch = Brand<string, "Epoch">;
export type Revision = Brand<number, "Revision">;

export type Digest = Brand<string, "Digest">;
export type SchemaHash = Brand<string, "SchemaHash">;
export type AttemptHash = Brand<string, "AttemptHash">;
export type RowUid = Brand<string, "RowUid">;
export type TableName = Brand<string, "TableName">;
export type FieldName = Brand<string, "FieldName">;

/** Canonical protocol bytes produced by the field codec. */
export type CanonicalBytes = Uint8Array;

export interface Hlc {
  readonly wallMs: number;
  readonly logicalCounter: number;
  readonly writerId: WriterId;
}

export interface RowUidParts {
  readonly creatorWriterId: WriterId;
  readonly creatorRowSeq: CreatorRowSeq;
}

export interface RowAddress {
  readonly table: TableName;
  readonly rowUid: RowUid;
}

export interface FieldAddress extends RowAddress {
  readonly field: FieldName;
}

export type LivenessState = "live" | "deleted";

export type FieldVersionToken =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      readonly hlc: Hlc;
    };

export type ExactFieldBase =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      readonly hlc: Hlc;
      readonly hash: Digest;
    };

export interface FieldRecord extends FieldAddress {
  /** See `ScopeState.fields` (§2.14). */
  readonly scopeId: ScopeId;
  readonly value: CanonicalBytes;
  readonly hlc: Hlc;
  readonly relaySeq: RelaySeq;
}

export type FieldReadResult =
  | {
      readonly kind: "absent";
      readonly address: FieldAddress;
    }
  | {
      readonly kind: "present";
      readonly record: FieldRecord;
    };

/**
 * SPEC §4.11. The liveness register is one value: a state and the HLC that set
 * it. Delete and restore both write it; a separate `deleted_hlc` would be
 * redundant (NULL when live, equal to the register when deleted) and would
 * need an invariant asserting the two agree.
 *
 * §4.12/§4.13 the tombstone generation exists exactly while `state` is
 * `"deleted"` and is held on this variant rather than as separately nullable
 * fields on `RowRecord`, so a live row cannot be constructed with a
 * tombstone generation.
 */
export type LivenessRegister =
  | { readonly state: "live"; readonly hlc: Hlc }
  | {
      readonly state: "deleted";
      readonly hlc: Hlc;
      readonly tombstoneSeq: TombstoneSeq;
      readonly tombstonedAtRelayMs: number;
    };

export interface RowRecord extends RowAddress {
  /** See `ScopeState.rows` (§2.14). One row sort; there is no stored class. */
  readonly scopeId: ScopeId;
  readonly liveness: LivenessRegister;
  readonly relaySeq: RelaySeq;
}

export interface Transition<State, Effect> {
  readonly state: State;
  readonly effects: readonly Effect[];
}

export type StringKeyed<T> = Readonly<Record<string, T>>;

/**
 * Source of a local provisional version. Never on the wire; exists so
 * clock-suffix repair can rewrite causal dependencies exactly.
 */
export type PendingValueSource =
  | { readonly kind: "relay" }
  | { readonly kind: "absent" }
  | {
      /**
       * SPEC §2.13 `PENDING(local_txn_record_id, op_index)`. Keyed on the
       * local record id, not `(writer_id, device_txn_seq)`: §2.1 restarts the
       * writer txn sequence at 1 for a new writer, so a slot reference would
       * be ambiguous while §3.17 recovery has the old writer's unresolved
       * transactions coexisting with the new writer's.
       *
       * §2.13 requires the referenced operation to be retained while any
       * unresolved transaction names it, and that requirement forbids dropping
       * the record and aborting its slot, since §3.19's abort empties the body.
       */
      readonly kind: "pending";
      readonly localTxnRecordId: LocalTxnRecordId;
      readonly opIndex: number;
    };
