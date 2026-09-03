/** Client protocol-core state and deterministic transition interface. */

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
  FieldAddress,
  FieldName,
  FieldReadResult,
  FieldRecord,
  Hlc,
  InstallationId,
  LivenessState,
  LocalTxnRecordId,
  LogicalIntentId,
  MutationOp,
  PendingValueSource,
  RelayEnvelope,
  RelaySeq,
  RequestId,
  Revision,
  RowAddress,
  RowRecord,
  RowUid,
  SchemaGeneration,
  SchemaHash,
  SchemaRefusal,
  SchemaVersion,
  ScopeId,
  SemanticAttemptBody,
  SessionId,
  StringKeyed,
  TableName,
  TimerId,
  TombstoneSeq,
  Transition,
  TxnId,
  WriterFence,
  WriterId,
} from "../protocol/index.ts";

/**
 * §2.12 `_weft_relay_*`. Authoritative state as last admitted, including
 * the value per field. A version token alone cannot reconstruct the
 * register.
 *
 * §5.4: complete for the client's cursor, meaning every current record whose latest
 * `relaySeq <= lastRelaySeq` is held, subject only to tombstone-floor and
 * snapshot rules. That is why ordinary incremental pull is sufficient and no
 * current-state point read exists.
 */
export interface ShadowState {
  readonly epoch: Epoch;
  readonly fields: StringKeyed<FieldRecord>;
  readonly rows: StringKeyed<RowRecord>;
}

/**
 * One overlay entry. Includes `FieldAddress` so §8.21 ("the overlay may
 * differ from the shadow only where unsettled local intent owns that key")
 * is expressible per key. Bytes alone leave a checker no address to look up
 * the owning intent by, and the claim collapses to all-settled.
 */
export interface OverlayFieldValue extends FieldAddress {
  readonly value: CanonicalBytes;
}

/**
 * Visible row liveness. §7.11 compiles queries against the un-prefixed
 * `_weft_liveness_state` column (overlay), distinct from
 * `_weft_relay_liveness_state` (shadow); §2.12 puts both in one row.
 *
 * Liveness state only. The whole `LivenessRegister` would require a
 * stamp. A locally authored delete is visible before it has a stamp,
 * because held intent (§2.12) has no HLC. Storing a stamp here would
 * fabricate it, or else leave row overlay entries with no representable
 * liveness.
 */
export interface OverlayRowValue extends RowAddress {
  readonly liveness: LivenessState;
}

/**
 * §2.12 domain columns. Authoritative state with the client's uncommitted
 * writes layered over it.
 *
 * Separate from `ShadowState`: collapsing the two leaves §5.5 nothing to
 * reconcile, because a losing candidate's value would be indistinguishable from the
 * authoritative one that must replace it. May differ from the shadow only
 * where unsettled local intent owns the key.
 *
 * Fields and rows are both required. A fields-only overlay gives a local
 * `delete` or `restore` no optimistic visibility. Row overlay entries use
 * the same §5.5 rule.
 */
export interface ApplicationOverlay {
  readonly fields: StringKeyed<OverlayFieldValue>;
  readonly rows: StringKeyed<OverlayRowValue>;
}

/**
 * §2.5: a persisted attempt records no transmission history. Any such record
 * is client-local and rollbackable, so a restore can make a sent attempt look
 * never-sent. A remembered transmission fence has the same defect. Neither
 * is historical evidence; §3.13 classifies from a freshly acquired fence and
 * a status read under it.
 */
export interface PersistedAttempt {
  readonly attemptNo: AttemptNo;
  readonly semanticBody: SemanticAttemptBody;
  readonly attemptHash: AttemptHash;
}

export type SlotState =
  | {
      readonly kind: "unprocessed";
      readonly currentAttemptNo: AttemptNo;
      /**
       * §3.8: the relay's slot binding as the client knows it, or null when
       * the relay has evaluated no attempt for this slot.
       *
       * Lives on `unprocessed` as well as `retryable`. A repair returns the
       * slot to `unprocessed` while the relay is still bound to the attempt
       * that produced the retryable receipt, and the next attempt (a further
       * repair, or §3.19 abort) is numbered from that binding. Numbering
       * from `currentAttemptNo` would skip a number and fail §3.8's successor
       * test.
       */
      readonly latestEvaluatedAttemptNo: AttemptNo | null;
    }
  | {
      /**
       * §3.8: `latestEvaluatedAttemptNo` is the whole of the client's slot
       * binding; the next attempt is this number plus one. Derived from
       * admitted receipts, never the client's latest authored attempt, because the
       * two diverge when a non-outcome error refuses an attempt (no receipt,
       * relay slot unchanged).
       */
      readonly kind: "retryable";
      readonly currentAttemptNo: AttemptNo;
      readonly latestEvaluatedAttemptNo: AttemptNo;
      readonly receipt: AttemptReceipt;
    }
  | {
      /**
       * §5.5: a terminal outcome is known but the cursor has not reached
       * `receipt.outcomeRelaySeq`, so the shadow does not yet reflect it.
       * Resolved by the ordinary sync loop. The next admitted pull or
       * snapshot advances the cursor.
       */
      readonly kind: "terminal_awaiting_cursor";
      readonly terminalAttemptNo: AttemptNo;
      readonly receipt: AttemptReceipt;
    }
  | {
      readonly kind: "terminal_finalized";
      readonly terminalAttemptNo: AttemptNo;
      readonly receipt: AttemptReceipt;
    }
  | {
      readonly kind: "diverged";
      readonly reason: string;
    };

// =====================================================================
// §7.13 Application intent for one local mutation
// =====================================================================
//
// Application facts only: row, field, canonical value, and the merge mode
// the client schema declares for that field (§7.2). Protocol-derived values
// such as HLCs (§2.8), writer sequence (§2.1), row uids (§2.6), and exact
// bases (§4.7) are assigned by the core, which is what puts §8.22 and §8.25
// over ordinary user intent.

export type LocalMutationTarget =
  /**
   * A row that already has identity: authoritative in the relay shadow, or
   * created by unresolved local intent (§2.13 pending).
   */
  | { readonly kind: "row"; readonly row: RowAddress }
  /**
   * A row created by an earlier op of this same transaction. §4.16 evaluates
   * an attempt as one transaction, so by the time the relay reaches this op
   * the row exists. None of which the application can name, and the uid does
   * not exist yet.
   */
  | { readonly kind: "created"; readonly opIndex: number };

export type LocalFieldMergeMode = "lww" | "exact_base";

export type LocalMutationOp =
  | { readonly kind: "create"; readonly table: TableName }
  | {
      readonly kind: "set";
      readonly target: LocalMutationTarget;
      readonly field: FieldName;
      readonly value: CanonicalBytes;
      /** §7.2 client-schema declaration for this field. Relay-opaque. */
      readonly mode: LocalFieldMergeMode;
    }
  | { readonly kind: "delete"; readonly target: LocalMutationTarget }
  | { readonly kind: "restore"; readonly target: LocalMutationTarget };

/** One local mutation, committed as one client transaction (§7.13). */
export interface LocalMutationIntent {
  readonly ops: readonly LocalMutationOp[];
  /**
   * When set, authoring and hold reuse these ids instead of minting.
   * A client transaction mints at begin so §2.13 PENDING refs and the
   * returned handle name the same record that commit persists.
   */
  readonly identity?: {
    readonly localTxnRecordId: LocalTxnRecordId;
    readonly logicalIntentId: LogicalIntentId;
  };
}

export type RecoveryClassification = "proven_unprocessed" | "proven_foreign" | "historically_ambiguous";

export interface LocalOpMetadata {
  readonly opIndex: number;
  /** Original local ancestor bytes for diff3; null for non-diff3 ops. */
  readonly baseValue: CanonicalBytes | null;
  readonly baseSource: PendingValueSource | null;
}

export interface PendingTransaction {
  /** §2.12 storage key. Never reused; survives writer migration. */
  readonly localTxnRecordId: LocalTxnRecordId;
  /** Preserved onto a known-current lineage's held-flush; inbox recover mints a fresh one (§3.16). */
  readonly logicalIntentId: LogicalIntentId;
  readonly writerId: WriterId;
  readonly deviceTxnSeq: DeviceTxnSeq;
  readonly txnId: TxnId;
  readonly attempts: readonly PersistedAttempt[];
  readonly slotState: SlotState;
  readonly opMetadata: readonly LocalOpMetadata[];
  /**
   * §3.20 durable retry limits. The only retry budget in the protocol: the
   * relay enforces none, and a restart does not reset them. `rebaseAttempts`
   * covers repairs against current relay state (`merge_required`,
   * `stamp_too_low`); `skewAttempts` is separate because §6.5 accounts
   * clock-skew repair on the transaction that received the rejection, not
   * the suffix rewritten behind it.
   */
  readonly rebaseAttempts: number;
  readonly skewAttempts: number;
  /**
   * §3.12. Set once a fenced status scan has answered "what happened?" for
   * this slot; null while unasked, or while an ordinary matching receipt
   * already answers it.
   *
   * §3.17: classified intent is not resent; rewind recovery inboxes it
   * rather than reconstructing it under a new writer, so §5.6 "push earliest
   * writer slot" must see this.
   */
  readonly recoveryClassification: RecoveryClassification | null;
  /**
   * §3.16: this record's inbox material was recovered by an explicit
   * decision, minting a fresh logical intent. The marker keeps that
   * exception out of every automatic path.
   */
  readonly explicitlyRecovered: boolean;
  /**
   * §2.3 / §3.19. The reason this record's intent will be quarantined under,
   * set while its writer slot is still open on the relay.
   *
   * §2.3 allocates `device_txn_seq` when the local mutation commits, so
   * removing the record leaves a sequence number consumed and unterminalized,
   * and §2.3 refuses every later slot `missing_predecessor`. The record stays
   * until §3.19's abort has terminalized the slot; quarantine happens under
   * this reason when that receipt lands.
   *
   * Null for a slot the relay has already terminalized, which needs no abort,
   * and for §3.17 and §3.18, which abandon the writer's sequence rather than
   * closing it.
   */
  readonly withdrawnTo: QuarantinedIntent["reason"] | null;
}

export interface QuarantinedIntent {
  /** §2.12 `local_txn_record_id`: durable storage key. */
  readonly id: string;
  /**
   * §2.12 `logical_intent_id` this material was stored under.
   *
   * Inbox recover (§3.16) mints a fresh logical intent rather than
   * continuing this one. The stored value names the abandoned lineage.
   */
  readonly logicalIntentId: LogicalIntentId;
  /**
   * Protocol incarnation this intent had, or null when it never had one.
   *
   * Held intent (§2.12 "accepted but unauthored") has no writer sequence, txn
   * id, or attempt, but can still reach the inbox (rewind distrust, or a
   * target row hard-purged below the §6.10 floor before authoring resumes).
   * A placeholder here would claim a slot the writer never used.
   */
  readonly originalWriterId: WriterId | null;
  readonly originalDeviceTxnSeq: DeviceTxnSeq | null;
  readonly txnId: TxnId | null;
  readonly reason: "missing_row" | "inbox" | "retry_exhausted" | "lineage_uncertain" | "writer_diverged" | "other";
  readonly recoveryClassification: RecoveryClassification | null;
  readonly ops: readonly MutationOp[];
}

/**
 * §2.12 / §2.6. Physical row identity a held `create` was given when accepted.
 *
 * §2.12: "Row identity is allocated at hold time wherever the writer is
 * stable." `row_uid = encode(creator_writer_id, creator_row_seq)` is two
 * local facts, so under §6.2 clock repair, §6.3 blocked clock, and §2.1
 * genesis, where the writer is already minted and only HLC or epoch is missing, the uid
 * exists immediately and the created row is optimistically visible.
 *
 * `writerId` is stored rather than decoded from `rowUid` (§2.6 codec is
 * application-supplied and one-way here) so the reservation is falsifiable:
 * §3.17 mints a replacement writer, §2.7 forbids reusing the old namespace,
 * and §4.3 rejects `row_uid_collision` for a uid naming any writer but the
 * pushing one. A reservation that no longer names the current writer must
 * be discarded. Authoring it would collide with the current writer's
 * namespace.
 */
export interface HeldRowIdentity {
  /** Index, within the held intent's ops, of the `create` this belongs to. */
  readonly opIndex: number;
  readonly rowUid: RowUid;
  readonly creatorRowSeq: CreatorRowSeq;
  /** §2.6 creation namespace this uid was drawn from. */
  readonly writerId: WriterId;
}

/**
 * §2.12 "Accepted but unauthored intent": a transaction record with no
 * semantic attempt yet.
 *
 * Local mutation while authoring is paused (§6.2 clock-skew repair, §3.17
 * writer migration, §6.3 blocked clock, §2.1 genesis, §7.5 refused schema
 * identity). Domain change and intent commit together (§7.13); the attempt is
 * authored when authoring resumes. The write is accepted, never refused. Four
 * of the five conditions the application cannot observe at all; §2.12 keeps
 * the same rule over the §7.5 refusal, which the application can observe, and
 * bounds the queue instead.
 *
 * Separate from `pendingTransactions` because `PendingTransaction` assumes
 * an authored incarnation: `writerId`, `deviceTxnSeq`, `txnId`, and
 * `attempts` are non-null there, and those are exactly what may not be
 * allocated yet. §3.17 is the sharp case, because a `device_txn_seq` from a
 * writer about to be retired would be another old-writer record after the
 * inbox set is defined.
 *
 * Row identity is not one of those: §2.12 allocates `row_uid` at hold time
 * wherever the writer is stable (both components are local). Only §3.17,
 * where the replacement writer has not been minted, leaves `reservedRows`
 * empty.
 */
export interface HeldIntent {
  readonly localTxnRecordId: LocalTxnRecordId;
  /** §2.12 preserved onto the authored incarnation so a lineage reads back. */
  readonly logicalIntentId: LogicalIntentId;
  readonly intent: LocalMutationIntent;
  /**
   * §2.12 / §2.6. Row identity each `create` in `intent` was given at hold
   * time, or empty when the writer was not stable (§3.17). Authoring reuses
   * exactly these, so the optimistically visible row settles into itself
   * instead of being replaced by a differently-keyed one.
   *
   * §2.6 `next_creator_row_seq` advances durably as these are handed out, so
   * two held creates cannot collide on one uid.
   */
  readonly reservedRows: readonly HeldRowIdentity[];
  /**
   * Durable revision this intent was accepted at. Held intent is authored in
   * acceptance order; `revision` is the only durable monotone counter the
   * client already has.
   */
  readonly acceptedAtRevision: Revision;
}

export interface ClientDurableState {
  readonly revision: Revision;
  readonly clientId: ClientId;
  readonly scopeId: ScopeId;
  readonly installationId: InstallationId;

  readonly writerId: WriterId;
  /**
   * Null until a fenced handshake confirms one, or §3.18's epoch-replacement
   * recovery supplies one. §2.1: the epoch is learned,
   * never assumed, and the genesis condition is scoped to the client, so it
   * asks whether this client has ever had an epoch confirmed. A writer
   * incarnation can rotate while the client stays the same.
   * `writerFence` cannot express that: a null fence is routine between
   * sessions and throughout §3.17 migration, where an already-epoch-aware
   * client authors immediately.
   */
  readonly writerEpoch: Epoch | null;
  readonly writerFence: WriterFence | null;
  readonly nextDeviceTxnSeq: DeviceTxnSeq;
  readonly nextCreatorRowSeq: CreatorRowSeq;
  /**
   * §3.11's `writer_id → seq` map. Every slot of that writer through its
   * value is durably finalized locally. Monotone per writer, and the bound
   * `boundFinalizedRecords` drops finalized records under, which is why it is
   * durable: rederiving a watermark from the records it authorizes dropping
   * would read it back smaller each time one goes.
   *
   * A map, because §3.11 has a retired writer's watermark still advancing
   * during rotation, and that is what lets the relay GC its receipts while the
   * replacement is already executing. §3.2's fused form rides on a push and
   * §2.12 forbids pushing under an old writer, so the handshake is the only
   * carrier a retired writer has (`HandshakeRequest.retiredWriter`).
   *
   * §2.1 restarts a replacement writer's sequence at 1, so a rotation adds the
   * new writer at zero and keeps the retiring writer's entry. §3.18 drops the
   * old entry instead, because §5.17 leaves an old-epoch receipt as retained
   * history and the relay refuses an acknowledgement for a writer whose epoch
   * is not the scope's.
   */
  readonly receiptAckSeqs: StringKeyed<DeviceTxnSeq>;

  readonly shadowEpoch: Epoch;
  readonly lastRelaySeq: RelaySeq;
  readonly tombstoneFloorSeq: TombstoneSeq;
  /**
   * Null until a handshake accepts this build's schema identity. §7.5
   * establishes this on the schema verdict, a different outcome of the same
   * handshake than the one `writerEpoch` is adopted on, because a handshake
   * may fence a writer while refusing its schema. Neither stands in for the
   * other.
   *
   * `null` until a handshake grants one. `0` is a structurally valid
   * `SchemaGeneration` and would reach the wire, so a sentinel would be
   * indistinguishable from a real generation.
   */
  readonly schemaGeneration: SchemaGeneration | null;
  /**
   * Why §7.5 last refused this build's schema identity, or null if it did not.
   * Durable: the fact stays true while offline, and §2.12 requires a client
   * held because generation is unnegotiated to record what it is held behind.
   * Every handshake overwrites it.
   *
   * Also holds authoring (`authoringPaused`). A refused build keeps the
   * generation an earlier handshake granted, because §7.7 forbids a generation
   * moving backward, yet the refusal says the relay's selection has moved past
   * it, so §7.6 refuses every attempt still naming it.
   */
  readonly schemaRefusal: SchemaRefusal | null;
  readonly schemaVersion: SchemaVersion;
  readonly schemaHash: SchemaHash;

  readonly observedHlcFloor: Hlc | null;
  readonly lastEmittedHlc: Hlc | null;
  /**
   * §6.3. The accepted observation floor has run so far ahead of relay time
   * that no stamp above it would be accepted; there is no valid correction
   * to emit, and the client must not invent one.
   *
   * A property of this database's clock lineage. A session cannot reset
   * it. A restart leaves the floor where it was; forgetting this would
   * resume authoring stamps the relay will reject.
   *
   * Clears when a later relay time makes a valid correction possible, which
   * can happen because relay time only moves forward (§6.6).
   */
  readonly blockedClock: boolean;

  readonly shadow: ShadowState;
  readonly overlay: ApplicationOverlay;
  readonly pendingTransactions: StringKeyed<PendingTransaction>;
  /**
   * §2.12 accepted-but-unauthored intent, keyed by `local_txn_record_id`.
   * Drained in acceptance order when authoring resumes (§6.2, §3.17, §6.3).
   */
  readonly heldIntents: StringKeyed<HeldIntent>;
  readonly quarantine: StringKeyed<QuarantinedIntent>;
  /**
   * §5.7. The cursor fell below `tombstone_floor_seq`: a hard purge was
   * missed and no incremental pull can be correct. Only a snapshot
   * discharges this.
   */
  readonly resyncRequired: boolean;
}

/**
 * §5.1. `openedAtMs` is on every variant so a wake can retire an admission
 * window whose response never came. Without it a lost request stalls its
 * phase permanently: one request is outstanding per phase and nothing else
 * would clear it.
 *
 * A local clock reading, never evidence (§5.2): retiring the window does not
 * cancel the request, which may still execute. Only writer fencing proves
 * otherwise (§3.13).
 */
interface CarrierBase {
  readonly requestId: RequestId;
  readonly openedAtMs: number;
}

export type ActiveCarrier =
  | (CarrierBase & {
      readonly kind: "handshake";
    })
  | (CarrierBase & {
      readonly kind: "txn_status";
      readonly writerId: WriterId;
      readonly deviceTxnSeq: DeviceTxnSeq;
    })
  | (CarrierBase & {
      readonly kind: "push";
      readonly writerId: WriterId;
      readonly deviceTxnSeq: DeviceTxnSeq;
      readonly attemptNo: AttemptNo;
    })
  | (CarrierBase & {
      readonly kind: "pull";
      readonly fromSeq: RelaySeq;
    })
  | (CarrierBase & {
      // §5.13: session + request id + expected phase identify it
      readonly kind: "snapshot";
      readonly targetEpoch: Epoch;
      /** Null when the request named no generation (§7.5 never accepted one). */
      readonly targetSchemaGeneration: SchemaGeneration | null;
    })
  | (CarrierBase & {
      readonly kind: "retire_writer";
      readonly writerId: WriterId;
    });

export type CarrierKind = ActiveCarrier["kind"];

/**
 * §5.1. A response is admitted only when its request id "is still the
 * outstanding request for that protocol phase", so one carrier of each kind
 * may be open at once. Keying by kind is what superseding a carrier closes.
 *
 * A single carrier would be stronger than §5.1 and would serialize the
 * loop: no push outstanding while pulling, which is §5.6's overlap.
 */
type ActiveCarriers = Readonly<Partial<Record<CarrierKind, ActiveCarrier>>>;

export const carrierOf = (ephemeral: EphemeralState, kind: CarrierKind): ActiveCarrier | null =>
  ephemeral.carriers[kind] ?? null;

export const anyCarrierOpen = (ephemeral: EphemeralState): boolean => Object.keys(ephemeral.carriers).length > 0;

/**
 * §3.13(1) / §6.2(1) / §3.17(1): the transmission axis, under which no mutation is
 * transmitted for this writer while a fenced status scan is running. Reads
 * (handshake, pull, snapshot, status) continue; the scan is driven by them.
 *
 * Distinct from `authoringPaused`: authoring pause is required by §6.2 and
 * §3.17, not by §3.13, because the scan classifies what was unresolved when it
 * began, so intent authored afterwards is not in that set.
 */
export const transmissionPaused = (ephemeral: EphemeralState): boolean => ephemeral.statusScan !== null;

/** Durable revision counter, advanced by one on every durable change. */
export const bumpRevision = (revision: Revision): Revision => ((revision as number) + 1) as Revision;

/**
 * `(record, opIndex)` key for §2.13 pending value-source retargeting: where
 * a corrected HLC for one op of one local record has landed, so a dependent's
 * pending exact-base can be repointed (`retry.ts` clock-skew repair).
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
 * §3.13. An in-progress fenced status scan.
 *
 * Steps 1-4 are one procedure; the guarantee is that step 2 runs inside it.
 * §2.2: acquisition advances the relay's fence past every fence ever issued
 * for this writer, so every copy transmitted before it is permanently unable
 * to execute. A fence that is merely current-but-older, or remembered from
 * an earlier session, is not admissible, which is why the fence this procedure
 * acquired is recorded here rather than read back from
 * `ClientDurableState.writerFence`.
 *
 * Ephemeral: §2.5 persists no transmission history because it would be
 * rollbackable, and a remembered scan has the same defect. An interrupted
 * scan is redone.
 */
export interface StatusScan {
  /** Local record ids still to read, in writer-sequence order. */
  readonly pending: readonly string[];
  /** The fence acquired by step 2. Null until that handshake is admitted. */
  readonly fence: WriterFence | null;
}

export interface EphemeralState {
  readonly sessionId: SessionId | null;
  /** §5.1. At most one outstanding request per protocol phase. */
  readonly carriers: ActiveCarriers;
  /**
   * §3.13. Non-null for exactly the duration of a fenced status scan.
   * `transmissionPaused` is what §3.13(1)/§6.2(1)/§3.17(1) impose: whether
   * a scan is running is that condition, so it is derived rather than a
   * second flag that could disagree with this one.
   */
  readonly statusScan: StatusScan | null;
  readonly online: boolean;
  /**
   * The relay's own head as it last reported it. Null before a handshake.
   *
   * §5.6's cycle ends "PULL CURRENT STATE → repeat" and says nothing about
   * when the loop waits, so a literal reading pulls forever. The relay
   * reports `relaySeq` in its handshake, so `lastRelaySeq < this` is
   * "there is something to fetch".
   *
   * Ephemeral: knowledge about the relay, re-learned from the handshake a
   * restart must perform. Persisting it would be a second source of truth
   * the next handshake overwrites.
   *
   * Refreshes on an admitted handshake or an admitted pull's `throughSeq`.
   * The client never handshakes periodically, so this can go stale
   * indefinitely, which is why §5.6's pull gate has a time-based clause.
   */
  readonly knownRelayHead: RelaySeq | null;
  /**
   * §5.22 notice, unacted on. Boolean because the obligation is
   * level-triggered. Cleared when a pull is issued.
   */
  readonly advanceNotified: boolean;
  /**
   * A caller asked to sync now. Cleared when a pull is issued.
   *
   * §5.6's evidence clauses read `knownRelayHead`, which a caught-up client
   * on a transport without §5.22 refreshes only by pulling, so without this
   * an explicit request could never reach a peer's write.
   */
  readonly pullRequested: boolean;
  /**
   * When the last pull was issued. Null before the first.
   *
   * §5.6's third clause: the one that makes the loop converge. Clauses one
   * and two are evidence, and evidence only refreshes by talking to the
   * relay, yet the gate itself prevents that talk. A caught-up client holding
   * nothing pending would otherwise never pull again: §5.22 notification is
   * best-effort, an `http` transport has no notification channel, and a
   * same-session reconnect refreshes nothing.
   *
   * The condition is a function of elapsed time in state, however the
   * runtime is driven. A wake firing does not itself refresh evidence.
   */
  readonly lastPullAtMs: number | null;
  /**
   * §5.1 "every request gets a fresh request_id". A monotone counter, so
   * the core stays a deterministic function of its state and a failing
   * trace replays exactly. A clock or random source would make that
   * replay impossible.
   *
   * §5.2 makes a local counter sufficient. A request id is a response-
   * admission rule. Whether a transmitted request can still arrive is writer
   * fencing (§3.13). Reuse across a restart or rollback costs only admitting
   * a response that should have been dropped, and the session id changes
   * across both.
   */
  readonly nextRequestSeq: number;
  /**
   * §5.6. Where the session is in the normal cycle
   *
   *     HANDSHAKE -> PULL OR SNAPSHOT -> FINALIZE -> RECONCILE
   *               -> PUSH EARLIEST WRITER SLOT -> RESOLVE OUTCOME
   *               -> PULL CURRENT STATE -> repeat
   *
   * so the loop knows which phase comes next. Without it a client with
   * pending intent would push forever and never pull, and §5.5 outcomes
   * could never resolve (that requires an admitted pull to advance the
   * cursor to `outcomeRelaySeq`).
   *
   * Session-scoped: the cycle restarts at the handshake.
   */
  readonly lastRequestKind: CarrierKind | null;
  /**
   * The relay's epoch as the last handshake reported it. §5.13 requires a
   * snapshot request to name the epoch and generation it targets; this is
   * that target. Session-scoped: a fresh handshake refreshes it. Not
   * durable, because nothing about an old session's view of the relay survives.
   */
  readonly serverEpoch: Epoch | null;
}

export function emptyEphemeralState(): EphemeralState {
  return {
    sessionId: null,
    carriers: {},
    statusScan: null,
    online: true,
    knownRelayHead: null,
    advanceNotified: false,
    pullRequested: false,
    lastPullAtMs: null,
    nextRequestSeq: 0,
    lastRequestKind: null,
    serverEpoch: null,
  };
}

export interface ClientState {
  readonly durable: ClientDurableState;
  readonly ephemeral: EphemeralState;
}

export interface ClientCheckpoint {
  readonly id: CheckpointId;
  readonly state: ClientState;
}

export type ClientEvent =
  | { readonly kind: "wake_sync"; readonly nowMs: number }
  | { readonly kind: "transport_online"; readonly nowMs: number }
  | { readonly kind: "transport_offline"; readonly nowMs: number }
  | { readonly kind: "receive"; readonly envelope: RelayEnvelope; readonly nowMs: number }
  | {
      readonly kind: "request_timeout";
      readonly requestId: RequestId;
      readonly nowMs: number;
    }
  | { readonly kind: "timer_fired"; readonly timerId: TimerId; readonly nowMs: number }
  | { readonly kind: "durable_local_state_changed"; readonly nowMs: number }
  | { readonly kind: "restart"; readonly nowMs: number }
  | {
      /**
       * §7.13. One local mutation: the application's domain change and the
       * protocol intent that records it, committed together.
       *
       * An event, so it goes through `ClientProtocol.step`. The world model
       * reaches the client core only through `step`; intent authored
       * elsewhere is unreachable by the world model and uncovered by every
       * §8 invariant. Payload is application intent only; protocol-derived
       * values are assigned inside the core.
       */
      readonly kind: "local_mutation";
      readonly intent: LocalMutationIntent;
      readonly nowMs: number;
    }
  | {
      /**
       * §3.16. An operator decision about one quarantined intent.
       *
       * Arrives through `ClientProtocol.step`. §3.15 forbids every automatic
       * path out of `lineage_uncertain` quarantine, and the only way to keep
       * the permitted path distinguishable is to make the decision itself an
       * event. `explicitlyRecovered` is set on exactly the records that
       * arrived through here.
       *
       * `recover` may duplicate work that already executed; `discard` may
       * lose work that never did. The protocol cannot settle which, and that
       * is what `historically_ambiguous` means, so the decision belongs
       * outside it.
       */
      readonly kind: "resolve_quarantined";
      readonly quarantineId: string;
      readonly decision: QuarantineDecision;
      readonly nowMs: number;
    };

export type QuarantineDecision = "recover" | "discard";

/**
 * Effects run only after next durable state has committed. A transition that
 * marks an attempt as possibly transmitted must persist that state before
 * emitting `send`.
 */
export type ClientEffect =
  | {
      readonly kind: "send";
      readonly envelope: ClientEnvelope;
    }
  | {
      readonly kind: "schedule_timer";
      readonly timerId: TimerId;
      readonly delayMs: number;
    }
  | {
      readonly kind: "cancel_timer";
      readonly timerId: TimerId;
    }
  | {
      readonly kind: "notify_local_observers";
    }
  | {
      /** §2.8 / §2.11. One op's HLC as freshly emitted this step, harness-only. */
      readonly kind: "emitted_hlc";
      readonly hlc: Hlc;
      readonly localTxnRecordId: LocalTxnRecordId;
      readonly opIndex: number;
    };

export interface ClientTransition extends Transition<ClientState, ClientEffect> {
  /** True when `state.durable` must be atomically persisted before effects. */
  readonly durableChanged: boolean;
  /**
   * §7.13. Set only by the transition a `local_mutation` produced: the
   * `LocalMutationCommit` the core minted. Absent for every other event.
   */
  readonly mutationCommit?: LocalMutationCommit;
  /**
   * §2.12. Set when the mutation was refused because the held queue is full,
   * so the caller can fail the write with a reason instead of an absent
   * commit. The domain change must not be applied.
   */
  readonly heldIntentRefusal?: HeldIntentPressure;
}

/**
 * §2.12 held-intent pressure, in the accounting unit `heldIntentBytes`
 * defines. Storage will use some other amount for the same intent.
 *
 * `atLimit` says the queue admits nothing further. It arrives a little
 * before `bytes` reaches `limitBytes`, because the cheapest intent the
 * application can make still costs one op. Computed beside
 * `heldIntentAdmits` so what the application is shown and what the core
 * decides cannot drift.
 */
export interface HeldIntentPressure {
  readonly count: number;
  readonly bytes: number;
  readonly limitBytes: number;
  readonly atLimit: boolean;
}

export interface ClientSyncConfig {
  /**
   * Sync-timer wake interval. §5.2: re-opens the admission window only; the
   * outstanding request may still arrive and execute.
   */
  readonly requestTimeoutMs: number;
  /** Idle re-poll interval. §5.3: without a realtime hint the client pulls on its own. */
  readonly pollIntervalMs: number;
  /**
   * §6.1/§6.3 future-clock allowance. Distinguishes a correctable stamp above
   * `observed_hlc_floor` from a floor so far ahead of relay time that no valid
   * correction exists. Must match the relay's.
   */
  readonly maxClockSkewMs: number;
}

export interface ClientProtocol {
  /**
   * Hydrates ephemeral state solely from durable state. Nothing it produces
   * is time-dependent: no session, no carrier, no scan (§2.5 persists no
   * transmission provenance; §5.7's resync obligation lives in `durable`).
   */
  hydrate(durable: ClientDurableState): ClientState;

  /** One deterministic protocol-core transition. */
  step(state: ClientState, event: ClientEvent): ClientTransition;

  /**
   * The `ClientSyncConfig` this protocol was constructed with. Exposed so a
   * runtime need not keep its own copy of a value like `requestTimeoutMs`.
   */
  readonly config: ClientSyncConfig;
}

/**
 * §7.13. What one `local_mutation` allocated, for the caller that has to
 * name the row it just created.
 *
 * `txn_id`, the writer slot, and every row uid are protocol identities
 * (§2.1, §2.4, §2.6), assigned inside the boundary the §8 invariants cover.
 * The core reports them after the mutation.
 *
 * `incarnation` is null for intent that was accepted but held (§2.12): the
 * record has a `local_txn_record_id` and a `logical_intent_id`. Wherever
 * the writer was stable it also has its row identities, but no protocol incarnation.
 *
 * `createdRowUids` sits outside `incarnation`. §2.6 derives a row uid from
 * `(creator_writer_id, creator_row_seq)`, both local, and §2.12 allocates it
 * at hold time; the writer slot and txn id cannot be. Nesting row identity
 * inside the incarnation would say the two stand or fall together. Empty
 * for a held create under §3.17, where `creator_writer_id` is unknown.
 */
export interface LocalMutationCommit {
  readonly localTxnRecordId: LocalTxnRecordId;
  readonly logicalIntentId: LogicalIntentId;
  /** §2.6 the physical identities this mutation's `create` ops took. */
  readonly createdRowUids: readonly RowUid[];
  readonly incarnation: null | {
    readonly txnId: TxnId;
    readonly writerId: WriterId;
    readonly deviceTxnSeq: DeviceTxnSeq;
  };
}

// =====================================================================
// Authoring configuration
// =====================================================================

/** Merge bytes for a §4.9 rebase. Application-supplied; this core does not merge. */
export interface MergeInput {
  readonly local: CanonicalBytes;
  /** §2.13 original local ancestor, when the op recorded one. */
  readonly base: CanonicalBytes | null;
  /** §4.9 current exact relay version from the receipt. */
  readonly current: FieldReadResult;
}

export type MergeResolver = (input: MergeInput) => CanonicalBytes;

/** Identity for a newly authored transaction. Minted outside the core. */
export interface AuthoredIdentity {
  readonly localTxnRecordId: LocalTxnRecordId;
  readonly logicalIntentId: LogicalIntentId;
  readonly txnId: TxnId;
}

/**
 * What the core needs from the client build in order to author. Every member
 * is something the protocol core does not compute: an application merge
 * (§7.2 keeps the relay blind to it), a canonical encoding, or an identity
 * the deployment mints.
 */
export interface ClientAuthoringConfig {
  /**
   * §3.20. The client's durable retry budget, per slot and per cause. The
   * only retry budget in the protocol. The relay is never told it and
   * enforces none, so reaching it triggers §3.19's explicit abort. Set far
   * below §3.11's relay ceiling, which a conforming client never approaches.
   */
  readonly clientRetryLimit: number;
  /**
   * §2.12's bound on accepted-but-unauthored intent, in the accounting bytes
   * `heldIntentBytes` measures. Both routes into the held state are
   * open-ended (§6.3 has no bounded duration, §7.5 lasts until an
   * application upgrade or a §7.7 unpin), so without this a device keeps
   * taking writes it can never send until storage gives out.
   */
  readonly heldIntentLimitBytes: number;
  /**
   * §4.9. The application's diff3 merge, run when the relay returns
   * `merge_required`. Protocol-opaque: §7.2, the relay never sees which
   * fields the client schema declares diff3.
   */
  readonly resolveMerge: MergeResolver;
  /** §2.10 canonical value hashing, for §4.8's ABA-safe exact base. */
  readonly digest: (value: CanonicalBytes) => Digest;
  /**
   * §2.6 `row_uid = encode(creator_writer_id, creator_row_seq)`. A recovered
   * create takes a fresh uid from the current writer's namespace; §2.7 never
   * reuses an abandoned one.
   */
  readonly encodeRowUid: (writerId: WriterId, creatorRowSeq: CreatorRowSeq) => RowUid;
  /**
   * §2.1 / §3.17. A fresh writer identity, minted when the old writer is
   * retired. §2.7 never reuses an old writer's creation namespace, so this
   * must never return a writer id this installation has used before.
   */
  mintWriter(durable: ClientDurableState): WriterId;
  /** §2.4 canonical attempt hash. Content-addressed: equal bodies hash equally. */
  readonly attemptHash: (body: SemanticAttemptBody) => AttemptHash;
  /**
   * §2.12 durable local identity. A pure function of the state it is minted
   * against, so a replayed trace mints the same ids; `purpose` separates
   * concurrent authoring paths.
   */
  mintIds(durable: ClientDurableState, purpose: string): AuthoredIdentity;
}
