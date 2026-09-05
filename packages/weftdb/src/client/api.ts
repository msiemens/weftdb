/**
 * Application-facing client API: mutations, observation, conflicts, and sync.
 *
 * No read path. §7.11 keeps ordinary reads local through generated queries.
 * Schema requirements live in `schema.ts`; storage writes in `persistence.ts`.
 *
 * This layer takes no protocol decision. It turns a call into a `ClientEvent`,
 * commits durable state, executes effects, and projects `ClientState` for
 * rendering. `world.ts` routes `client_event` into `ClientProtocol.step`, so
 * a decision taken here would be unreachable by the world model.
 */

import type {
  AttemptOutcome,
  DeviceTxnSeq,
  Epoch,
  FieldName,
  FieldRecord,
  InstallationId,
  LocalTxnRecordId,
  LogicalIntentId,
  MutationOp,
  RelaySeq,
  Revision,
  RowAddress,
  RowRecord,
  RowUid,
  SchemaGeneration,
  SchemaRefusal,
  TableName,
  TxnId,
  WriterId,
} from "../core/protocol/index.ts";
import type {
  CarrierKind,
  QuarantineDecision,
  QuarantinedIntent,
  RecoveryClassification,
} from "../core/client/index.ts";
import type { FieldOf, RowOf, TableOf, SchemaDescriptor, SchemaShape } from "./schema.ts";
import type { MaterializedRow, QueryContext, ReactiveSqlQuery } from "./query/index.ts";
import type { WeftDebug } from "./debug.ts";

// ===========================================================================
// 1. Identity of application-visible intent
// ===========================================================================

/**
 * Handle a mutation returns. Keyed on `logicalIntentId`, not
 * `localTxnRecordId`: §3.16 recover mints a fresh local record and a
 * fresh logical intent, so a stored record id names only that incarnation.
 *
 * The other ids are diagnostics for the incarnation that existed when the
 * handle was minted.
 */
export interface IntentHandle {
  readonly logicalIntentId: LogicalIntentId;
  readonly localTxnRecordId: LocalTxnRecordId;
  /**
   * Null while §2.12 HELD: accepted, but no protocol incarnation yet.
   * Lookups use `logicalIntentId`, which is never null, so the handle
   * still answers across §3.16 recover of inbox leftover.
   */
  readonly txnId: TxnId | null;
  readonly writerId: WriterId | null;
  readonly deviceTxnSeq: DeviceTxnSeq | null;
}

/**
 * Projection of `PendingTransaction.slotState` plus quarantine. `settled`
 * reports the receipt. A UI that renders "saved" from a committed outcome
 * treats that receipt as current register values, which claims more than
 * §5.5 supports.
 */
export type IntentStatus =
  | {
      /**
       * §2.12. The write is durable and visible; no attempt for it exists yet.
       * Authoring is paused by genesis (§2.1, §7.5), clock-skew suffix repair
       * (§6.2), a blocked clock (§6.3), or writer migration (§3.17).
       *
       * `handle.txnId`, `writerId` and `deviceTxnSeq` are null until authoring
       * resumes; `logicalIntentId` answers across the transition. Counted in
       * `SyncStatus.pendingIntentCount`.
       *
       * Distinct from `pending`, which is authored and awaiting adjudication.
       */
      readonly kind: "held";
      readonly handle: IntentHandle;
    }
  | {
      /** §3.9 unprocessed: authored, not yet adjudicated. */
      readonly kind: "pending";
      readonly handle: IntentHandle;
      /** True once §5.6 has this slot outstanding. Ephemeral. */
      readonly transmitting: boolean;
    }
  | {
      /**
       * §3.10 retryable receipt bound; §5.20 repair running (rebase, re-stamp,
       * or §6.2-§6.5 clock-skew suffix). Counters are §3.20's durable budget:
       * the warning that an edit is about to be aborted into quarantine.
       */
      readonly kind: "repairing";
      readonly handle: IntentHandle;
      readonly rebaseAttempts: number;
      readonly skewAttempts: number;
      readonly retryLimit: number;
    }
  | {
      /**
       * §3.13 fenced status scan. Classified leftover is inboxed rather
       * than resent (§3.17), so this is not `pending`.
       */
      readonly kind: "classifying";
      readonly handle: IntentHandle;
      readonly classification: RecoveryClassification | null;
    }
  | {
      /**
       * §5.5. Terminal outcome known, cursor not yet at `outcomeRelaySeq`.
       * Domain columns still hold the client's value: the window where the
       * UI and the relay disagree.
       */
      readonly kind: "awaiting_visibility";
      readonly handle: IntentHandle;
      readonly outcome: AttemptOutcome;
    }
  | {
      /**
       * §5.5 reconciled. The outcome is known and the shadow reflects it.
       *
       * Answers within `RETAINED_FINALIZED_SLOTS` of §3.11's acknowledgement
       * watermark. An older handle reads `unknown`, and so does one whose
       * writer the client has moved off (§3.17). Both report the same fact,
       * that this device has dropped the record.
       */
      readonly kind: "settled";
      readonly handle: IntentHandle;
      readonly outcome: AttemptOutcome;
    }
  | {
      readonly kind: "quarantined";
      readonly handle: IntentHandle;
      readonly entry: QuarantineEntry;
    }
  | {
      /**
       * No retained record. §1.6 receipts are bounded metadata, §3.11 GCs
       * them, and a finalized local record is dropped. Inventing `settled`
       * would claim history the protocol no longer holds (§3.15).
       */
      readonly kind: "unknown";
      readonly handle: IntentHandle;
    };

// ===========================================================================
// 2. Mutations (§7.13)
// ===========================================================================

/**
 * A mutation supplies a target and a canonical value. Protocol fields
 * (HLC, `device_txn_seq`, `row_uid`, expected register, exact base,
 * `attempt_no`) are authored by the core. A `create` may expand into a
 * create op plus one `set` per opening field. Several mutator calls inside
 * `transact` become one intent with `ops[]`.
 */

/**
 * Why a mutation produced no durable intent. Thrown as `MutationError`,
 * never returned: a refusal is not a successful write.
 */
export type MutationRefusal =
  | {
      /**
       * §5.7. The cursor fell below the tombstone floor; only a snapshot
       * restores a trustworthy shadow. Authoring against it would emit
       * exact bases derived from known-wrong state.
       */
      readonly kind: "resync_required";
    }
  | {
      /**
       * §6.3. Observation floor is so far ahead of relay time that no stamp
       * above it would be accepted. Durable, self-clearing once relay time
       * moves (§6.6). Unreachable today; see `SyncStatus.blockedClock`.
       * `blockedClock` is a hold condition (intent is accepted), not thrown.
       */
      readonly kind: "blocked_clock";
    }
  | {
      /**
       * §1.3 schema conformance refused locally: set against an event-log
       * table, set against `immutable` (§7.2), or an undeclared field. The
       * relay cannot see the declaration, so refusing here is required to
       * stay inside the convergence theorem.
       */
      readonly kind: "schema_violation";
      readonly detail: string;
    }
  | {
      /**
       * §2.12. Authoring is paused and the held queue has reached the bound
       * this build declared, so nothing more may accumulate unsent. Held work
       * is never dropped to make room, and the write did not happen, so the
       * domain change is rolled back with it.
       *
       * The remedy is whatever the pause is (`SyncStatus.schemaRefusal` or
       * `blockedClock` names it), so an application that reaches this should
       * stop taking input and say why. `SyncStatus.heldIntentBytes` against
       * `heldIntentLimitBytes` is the warning that precedes it, and
       * `heldIntentAtLimit` is the moment it arrives.
       *
       * The first intent into an empty queue is always accepted, however
       * large, so a write is never refused for a pause the application could
       * not have anticipated.
       */
      readonly kind: "held_intent_limit";
      readonly heldBytes: number;
      readonly limitBytes: number;
    }
  | {
      /**
       * The core neither authored nor accepted the mutation. Authoring pauses
       * land as `held` via `heldIntents` (§2.12), not here: refusing would
       * tell the application the write did not happen when the domain change
       * is already durable (§7.13).
       */
      readonly kind: "not_authorable";
      readonly detail: string;
    }
  | {
      /** Nested `transact` on a handle that already has one open. */
      readonly kind: "transaction_open";
    }
  | {
      /** Client transaction exceeded `maxDurationMs`. */
      readonly kind: "transaction_expired";
    };

function refusalMessage(refusal: MutationRefusal): string {
  switch (refusal.kind) {
    case "schema_violation":
    case "not_authorable":
      return refusal.detail;
    case "resync_required":
      return "resync required before authoring";
    case "held_intent_limit":
      return `held intent is at its bound (${String(refusal.heldBytes)} of ${String(refusal.limitBytes)} bytes); authoring is paused and nothing more can be queued`;
    case "blocked_clock":
      return "blocked clock: authoring is held, not refused";
    case "transaction_open":
      return "a client transaction is already open on this database";
    case "transaction_expired":
      return "the client transaction exceeded its duration bound";
  }
}

/** Thrown when a mutation does not become durable. `held` is success, not this. */
export class MutationError extends Error {
  constructor(readonly refusal: MutationRefusal) {
    super(refusalMessage(refusal));
    this.name = "MutationError";
  }
}

/** Default `transact` duration bound. Must stay below the worker request deadline (20s). */
export const DEFAULT_CLIENT_TRANSACTION_MS = 10_000;

export interface MutationCommit {
  readonly handle: IntentHandle;
  /** §2.12: the write happened; the protocol attempt waits. Not a refusal. */
  readonly held: boolean;
}

export interface CreateCommit extends MutationCommit {
  /** Null only when held under writer migration (no physical uid yet). */
  readonly rowUid: RowUid | null;
}

export type TransactionResult<T> =
  | {
      readonly kind: "authored";
      readonly handle: IntentHandle;
      readonly value: T;
      readonly createdRowUids: readonly RowUid[];
    }
  | {
      readonly kind: "held";
      readonly handle: IntentHandle;
      readonly value: T;
      /**
       * False only for migration-held creates: domain columns unchanged
       * until authoring. Genesis / clock-repair holds stay `true`.
       */
      readonly materialized: boolean;
      readonly createdRowUids: readonly (RowUid | null)[];
    }
  | { readonly kind: "empty"; readonly value: T }
  | { readonly kind: "rolled_back" };

export interface TransactOptions {
  readonly maxDurationMs?: number;
}

/**
 * Mutators that join one ambient client transaction. Not a `WeftDatabase`:
 * no start/stop/quarantine/observeChanges. Reads here use the write
 * connection and see uncommitted ops of this transaction.
 */
export interface ClientTransaction<S extends SchemaShape> {
  create<T extends TableOf<S>>(table: T, openingFields: Partial<RowOf<S, T>>): Promise<RowUid>;
  set<T extends TableOf<S>, F extends FieldOf<S, T>>(
    table: T,
    rowUid: RowUid,
    field: F,
    value: RowOf<S, T>[F],
  ): Promise<void>;
  delete<T extends TableOf<S>>(table: T, rowUid: RowUid): Promise<void>;
  /**
   * Bulk form: deletes every row `where` matches on the write connection at
   * this moment, seeing earlier ops of this transaction. Not a distributed
   * operation: a concurrent write on another device that this device cannot
   * yet see is not reached. Returns the number of rows deleted.
   */
  delete<T extends TableOf<S>>(table: T, options: { readonly where: ReactiveSqlQuery }): Promise<number>;
  restore<T extends TableOf<S>>(table: T, rowUid: RowUid): Promise<void>;
  update<T extends TableOf<S>>(table: T, rowUid: RowUid, fields: Partial<RowOf<S, T>>): Promise<void>;
  /** Intentional abort. `transact` catches this and returns `{ kind: "rolled_back" }`. */
  rollback(): never;
  /**
   * One-shot read on the write SQLite connection. Sees earlier ops of this
   * transaction. Not the reactive hook path; do not await `db.query` here.
   */
  get<T extends TableOf<S>>(table: T, rowUid: RowUid): Promise<RowOf<S, T> | null>;
  /**
   * Bulk read on the write SQLite connection: every row `query` matches now,
   * seeing earlier ops of this transaction. `db.query.once` does not.
   */
  once(query: ReactiveSqlQuery): Promise<readonly MaterializedRow[]>;
}

/**
 * Single-mutation surface. §7.13 atomicity: no durable application mutation
 * exists without durable synchronization intent. Each call is one
 * `DomainTransaction` holding the seven steps: core first (needs the
 * allocated `row_uid` and HLC), then persist durable state and materialize
 * together, then effects last (`send` must not escape before the commit).
 *
 * Methods are `async` because the commit is; none awaits a round trip. A
 * mutation is durable and locally visible when the promise resolves.
 * Refusals throw `MutationError`. `held: true` is success.
 */
interface TableMutations<S extends SchemaShape> {
  /**
   * §4.3. Opening fields are `Partial`: an omitted field is §2.10
   * ABSENT, which §4.6 treats as first-present.
   */
  create<T extends TableOf<S>>(table: T, openingFields: Partial<RowOf<S, T>>): Promise<CreateCommit>;

  /**
   * §4.5 / §4.6 / §4.7. The emitted primitive follows the declared merge
   * mode and is not a parameter (§7.2, §1.3). Liveness, exact base, and
   * `base_source` are recorded by the core.
   */
  set<T extends TableOf<S>, F extends FieldOf<S, T>>(
    table: T,
    rowUid: RowUid,
    field: F,
    value: RowOf<S, T>[F],
  ): Promise<MutationCommit>;

  /**
   * §4.11 / §4.12. Pure LWW liveness write: no expected register and no
   * precondition. §2.13 resolves delete/restore by HLC comparison alone.
   */
  delete<T extends TableOf<S>>(table: T, rowUid: RowUid): Promise<MutationCommit>;

  /** §4.14. Same LWW register, written LIVE. */
  restore<T extends TableOf<S>>(table: T, rowUid: RowUid): Promise<MutationCommit>;

  /**
   * Several field writes as one slot. Validates every key before appending
   * any op. Inside an open `transact`, joins it; otherwise opens one.
   */
  update<T extends TableOf<S>>(table: T, rowUid: RowUid, fields: Partial<RowOf<S, T>>): Promise<MutationCommit>;
}

// ===========================================================================
// 3. Change observation: the consumer for `notify_local_observers`
// ===========================================================================

// Observation is how the application learns to re-run queries. §5.9 timing
// (materialize, COMMIT, then emit) is a runtime obligation, stated in
// `persistence.ts` section 3.

/**
 * What moved visible state. Derived from the driving event; descriptive:
 * no decision may read it. Causes want different UI: `pull` is someone
 * else's edit, `finalization` is this user's edit confirmed or overturned
 * (§5.5), `snapshot` is §5.14 set replacement, `floor_purge` is §6.8/§6.10
 * removing material still on screen.
 */
export type ChangeCause =
  "local_mutation" | "pull" | "snapshot" | "finalization" | "quarantine" | "migration" | "floor_purge";

/**
 * One row of change, at the granularity a query invalidator needs.
 *
 * Visible vs shadow-only (§8.21): a pull under an
 * owning overlay changes `_weft_relay_*` and not the domain column. Ordinary
 * queries must not invalidate; a conflict view showing "the server now says
 * X" must. Collapsing the two makes one consumer wrong.
 */
export interface ChangedRow {
  readonly address: RowAddress;
  /** Domain columns whose value changed. Invalidate ordinary queries. */
  readonly visibleFields: readonly FieldName[];
  /** `_weft_relay_*` columns that moved under an owning domain column. */
  readonly shadowOnlyFields: readonly FieldName[];
  /** `_weft_liveness_state` flipped: §7.11 filter result changed. */
  readonly livenessChanged: boolean;
  /** True when the row left the client: §6.8/§6.10 floor processing. */
  readonly purged: boolean;
}

export interface ChangeSet {
  /** §2.12 `_weft_rev`. Monotone; observers may drop a stale batch by it. */
  readonly revision: Revision;
  readonly cause: ChangeCause;
  /**
   * §5.14 set replacement. When true, `rows` and `tables` are empty and every
   * consumer must re-read from scratch, the only case that asks this.
   */
  readonly resetAll: boolean;
  readonly rows: readonly ChangedRow[];
  /** Distinct tables touched, precomputed so table-scoped invalidation is O(1). */
  readonly tables: readonly TableName[];
}

/**
 * Change set is produced by diffing previous vs next durable state when
 * `notify_local_observers` fires. The diff takes no protocol decision.
 */
export interface ChangeObserver {
  (change: ChangeSet): void;
}

/** Unsubscribe from `observe*`. Idempotent. */
export interface Subscription {
  readonly unsubscribe: () => void;
}

// The four `observe*` calls share a verb and nothing else; they are not one
// interface. Change observation belongs to queries, status to sync, quarantine
// to the conflict inbox, intent to the mutation that produced the handle.

// ===========================================================================
// 4. Sync lifecycle and status
// ===========================================================================

/**
 * `started` and `online` are independent axes. `started` is this runtime's
 * lifetime; `online` is the transport's opinion. A stopped client is not
 * "offline": §1.4 tolerates indefinitely offline clients, and §5.2 closing
 * a carrier cancels nothing. Collapsing them into one enum makes "not
 * syncing" ambiguous between no network and a torn-down worker.
 */
interface SyncLifecycle {
  /**
   * Loads durable state, hydrates ephemeral state, and begins with `restart`.
   * §3.13 requires a fenced status scan rather than resending from what the
   * database remembers (§2.5).
   */
  start(): Promise<void>;

  /**
   * Stops the loop and releases timers and transport. Does not cancel
   * outstanding requests: §5.2 closing a carrier does not cancel a request
   * that may still reach the relay. Nothing durable changes.
   */
  stop(): Promise<void>;

  /**
   * `transport_online` / `transport_offline`. The application may drive this
   * from its own connectivity signal.
   */
  setOnline(online: boolean): Promise<void>;

  /**
   * A `wake_sync`. Request, never a command: the core's §5.6 loop decides
   * whether anything is sent. Resolves when the wake is processed, not when
   * the relay answers.
   */
  wake(): Promise<void>;

  /** `SyncStatus` stream. `status()` for a snapshot. */
  observeStatus(listener: (status: SyncStatus) => void): Subscription;
}

/**
 * Everything an application must render, read directly off `ClientState`.
 * No field here is computed by this layer.
 */
export interface SyncStatus {
  readonly started: boolean;
  readonly online: boolean;
  /** §5.1. False when no session is established; a handshake is then next. */
  readonly sessionEstablished: boolean;
  /** §5.1. Protocol phases with a request outstanding, one per kind. */
  readonly outstandingPhases: readonly CarrierKind[];

  /** §2.12. Unsettled local intent (e.g. an unsaved-changes badge). */
  readonly pendingIntentCount: number;
  /**
   * §2.12 accepted-but-unauthored intent, the part of `pendingIntentCount`
   * that will not drain when the network returns. The remainder is authored
   * and waiting on the relay; these two need telling apart, because the
   * remedy for held work is whatever `schemaRefusal` or `blockedClock` says
   * and no amount of connectivity moves it.
   */
  readonly heldIntentCount: number;
  /**
   * §2.12 pressure. `heldIntentBytes` is an accounting size. Each op is
   * charged a fixed amount for its record plus the length of its canonical
   * value, so neither a thousand tiny ops nor one huge value accumulates for
   * free.
   *
   * An application that shows this ratio can warn while there is still room
   * instead of failing when there is none.
   */
  readonly heldIntentBytes: number;
  readonly heldIntentLimitBytes: number;
  /**
   * §2.12. The held queue takes nothing more, so every write is now refused
   * with `held_intent_limit` until the pause clears and the queue drains.
   *
   * The queue closes a little before `heldIntentBytes` reaches
   * `heldIntentLimitBytes`, because the smallest write the application can
   * make still costs one op.
   */
  readonly heldIntentAtLimit: boolean;
  /**
   * §5.5. Terminal outcome known, cursor not yet arrived. Separate from
   * `pendingIntentCount`: this work is done, not yet reconciled into domain
   * columns.
   */
  readonly awaitingVisibilityCount: number;

  /**
   * §5.7. Durable: no incremental pull can be correct; only a snapshot
   * discharges it. Survives restart, so it must render after a cold start.
   */
  readonly resyncRequired: boolean;
  /**
   * §6.3. Durable. Every stamp this client would author is one the relay
   * will reject, so authoring is suppressed. Must be surfaced or edits
   * silently stop being accepted. Self-clearing once relay time moves (§6.6).
   */
  readonly blockedClock: boolean;
  /**
   * §3.13(1) / §6.2(1). Sends and authoring paused for this writer during a
   * fenced scan or clock stabilization. Ephemeral and usually brief.
   */
  readonly writerPaused: boolean;
  /**
   * A client transaction owns the SQLite write connection. Other durable
   * commits wait; they are not cancelled.
   */
  readonly clientTransactionOpen: boolean;
  /** At least one durable write is queued behind an open client transaction. */
  readonly writesWaitingOnClientTransaction: boolean;
  /** §7.11. Entries awaiting a human decision. */
  readonly quarantinedCount: number;

  readonly cursor: RelaySeq;
  /**
   * §2.1: the epoch is learned, never assumed, so this is null before the
   * first fenced handshake confirms one. Writes are held as §2.12 intent.
   */
  readonly epoch: Epoch | null;
  /** Null until §7.5 accepts this build's schema identity. */
  readonly schemaGeneration: SchemaGeneration | null;
  /**
   * Why §7.5 refused this build's schema identity, or null.
   *
   * §2.12 holds local writes while this is set: accepted and visible, never
   * refused. Unlike other hold conditions this has a remedy the application
   * can act on (`schema_upgrade_blocked` is unpinning a §7.7 rollback; the
   * other two are an application upgrade). Silently queueing writes is the
   * failure this field exists to prevent.
   */
  readonly schemaRefusal: SchemaRefusal | null;
  readonly writerId: WriterId;
}

/**
 * Field-by-field `SyncStatus` equality, iterating `Object.keys` so a field
 * added to the interface is compared without anyone updating this function.
 */
export function sameSyncStatus(previous: SyncStatus, next: SyncStatus): boolean {
  if (previous === next) return true;
  for (const key of Object.keys(next) as (keyof SyncStatus)[]) {
    if (key === "outstandingPhases") {
      if (!sameOutstandingPhases(previous.outstandingPhases, next.outstandingPhases)) return false;
      continue;
    }
    if (previous[key] !== next[key]) return false;
  }
  return true;
}

function sameOutstandingPhases(left: readonly CarrierKind[], right: readonly CarrierKind[]): boolean {
  return left.length === right.length && left.every((phase, i) => phase === right[i]);
}

/**
 * Presentation summary derived from `SyncStatus`. No protocol decision
 * reads it. `attention` is first because its causes are durable, survive
 * restart, and a user cannot recover unaided: §5.7 resync, §6.3 blocked
 * clock, quarantined material, and §2.12's held queue at its bound.
 */
export type SyncHealth =
  | { readonly kind: "stopped" }
  | { readonly kind: "offline"; readonly pendingIntentCount: number }
  | { readonly kind: "syncing" }
  | { readonly kind: "idle" }
  | {
      readonly kind: "attention";
      readonly reasons: readonly ("resync_required" | "blocked_clock" | "quarantined" | "held_intent_limit")[];
    };

// ===========================================================================
// 5. Conflict management (§7.11, §3.15, §3.16)
// ===========================================================================

/**
 * One op of a quarantined intent, rendered for a human.
 *
 * Not a read path into application data. Values come from protocol state
 * (quarantined op and relay shadow), which §7.11 permits. A decision needs
 * both: what the user wrote, and what is authoritative now.
 * `authoritativeField` / `authoritativeRow` may be null: §2.10 absence, or
 * §6.8 purge (the row is gone). Those must render differently.
 */
export interface QuarantinedOpView {
  readonly op: MutationOp;
  /** Decoded through the field's `FieldCodec`; null for delete/restore/create. */
  readonly localValue: unknown;
  /** §2.12 `_weft_relay_*` as the client last admitted it. */
  readonly authoritativeField: FieldRecord | null;
  readonly authoritativeRow: RowRecord | null;
}

/**
 * How the two decisions differ in what they risk. The surface reports
 * both costs; it does not recommend one.
 */
export interface DecisionRisk {
  /** §3.15 material: duplicating executed work. */
  readonly recoverRisk: string;
  /** §3.15 material: losing work that never ran. */
  readonly discardRisk: string;
}

/**
 * A quarantined intent, decorated for presentation.
 *
 * `recoverable` is read from the core (`isRecoverable`), never re-derived:
 * `writer_diverged` and `other` are refused. A second copy of that
 * reasoning in the UI could drift with no type error.
 *
 * `undecidable` is §3.15 historically_ambiguous: the protocol no longer
 * retains evidence of whether the intent executed, and forbids every
 * automatic path out. Auto-resolving these reintroduces the automatic
 * reconstruction §3.15 prohibits.
 */
export interface QuarantineEntry {
  /** `QuarantinedIntent.id`, the §2.12 durable local record id. */
  readonly id: string;
  readonly intent: QuarantinedIntent;
  /**
   * Handle minted at authoring, rebuilt from the quarantined record. Fields
   * a `recover` needs are on that record; the type stays optional because
   * the handle is a projection rebuilt from that record.
   */
  readonly handle: IntentHandle | null;
  readonly recoverable: boolean;
  readonly undecidable: boolean;
  readonly risk: DecisionRisk;
  readonly ops: readonly QuarantinedOpView[];
}

/**
 * `db.quarantine`. Conflict inbox as its own object: most applications never
 * open it, and those that do want all of it at once.
 */
export interface QuarantineView {
  /**
   * §7.11. Projects `ClientDurableState.quarantine`; every entry has already
   * received its one reconciliation decision (§5.19, §8.24) and waits on a
   * human.
   */
  list(): Promise<readonly QuarantineEntry[]>;

  /** Count without building entries. */
  count(): number;

  /** Fires when quarantine gains or loses an entry. */
  subscribe(listener: (entries: readonly QuarantineEntry[]) => void): Subscription;

  /**
   * §3.16 `recover`. Refused when `isRecoverable` is false; check
   * `QuarantineEntry.recoverable` before offering it.
   */
  recover(id: string): Promise<void>;

  /** §3.16 `discard`. */
  discard(id: string): Promise<void>;

  /**
   * §3.16. Emits one `resolve_quarantined` event. `recover` and `discard` are
   * the named forms. Outcomes are not symmetric and there is no default:
   * `recover` may duplicate executed work, `discard` may lose work that never
   * ran. No `resolveAll`, no policy parameter: that would be the automatic
   * path §3.15 forbids. Idempotent: an absent id is a no-op.
   */
  resolve(id: string, decision: QuarantineDecision): Promise<void>;
}

// Undecidable presentation: §3.15 asks a question the machine cannot
// answer. The surface gives `ops` (decoded local vs authoritative), `risk`
// (asymmetric costs, without recommending a choice), `undecidable`, and
// `recoverable`. It does not give a merged preview: §3.16 recovery is a
// new transaction with new HLCs, and for a create a new row
// uid. Whether quarantine is an end-user or operator surface is a product
// decision; this API supports either.

// ===========================================================================
// 6. The assembled client
// ===========================================================================

/**
 * Assembled surface: mutations, observation, conflicts, sync, and no reads
 * (§7.11). Everything reported is a live projection of `ClientState`; a
 * cached copy outliving a transition would be a second source of truth for
 * §8.21's overlay claim.
 */
export interface WeftDatabase<S extends SchemaShape> extends TableMutations<S>, SyncLifecycle, AsyncDisposable {
  readonly schema: SchemaDescriptor;

  /**
   * §2.1 diagnostic identity, stable across a writer or epoch change. A
   * rank field's tie-break source (`client/rank.ts`); `debug.identity`
   * exposes the same value behind the opt-in `debug` view.
   */
  readonly installationId: InstallationId;

  /**
   * What generated hooks execute against. Behind an accessor so it does not
   * crowd the mutation surface: `useNotes(db.query)`, never `db.select(...)`.
   */
  readonly query: QueryContext;

  /**
   * Present when this database was opened with `debug: true`. Absent in
   * production so inspect is not reachable without the opt-in.
   */
  readonly debug?: WeftDebug;

  /** The conflict inbox (§7.11, §3.16). */
  readonly quarantine: QuarantineView;

  /** Snapshot of `SyncStatus` now; `observeStatus` for the stream. */
  status(): SyncStatus;

  /** Derived from `status()`. */
  health(): SyncHealth;

  statusOf(handle: IntentHandle): Promise<IntentStatus>;

  /** Intent lifecycle; fires on every `IntentStatus` transition. */
  observeIntent(handle: IntentHandle, listener: (status: IntentStatus) => void): Subscription;

  /**
   * Query invalidation signal from `notify_local_observers`. Delivery is
   * after the durable commit (§5.9): a re-query must never see unpersisted
   * state. One call per committed transition; the runtime does no coalescing.
   */
  observeChanges(listener: ChangeObserver): Subscription;

  /**
   * Several mutator calls as one SQLite COMMIT, one writer slot, and one
   * semantic-attempt chain. Nested `transact` throws `transaction_open`.
   * Mutators on this handle join the ambient transaction.
   */
  transact<T>(
    fn: (tx: ClientTransaction<S>) => Promise<T> | T,
    options?: TransactOptions,
  ): Promise<TransactionResult<T>>;

  /**
   * Re-reads the credential supplied to `open`. The session is rebuilt around
   * the new one rather than patched: a transport holds its own credential.
   */
  refreshCredential(): Promise<void>;

  /**
   * Releases this holder's claim. Idempotent. The underlying database closes
   * when the last handle opened against the same identity has closed.
   */
  close(): Promise<void>;
}
