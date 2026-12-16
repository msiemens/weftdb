/**
 * Production runtime glue around the deterministic client protocol core.
 *
 * Turns occurrences into `ClientEvent`s, commits durable state (§7.13, §8.15),
 * then executes effects. No protocol decision is taken here: `world.ts` routes
 * `client_event` into `ClientProtocol.step`, so a decision outside `core/`
 * would be unreachable by the world model.
 *
 * Legitimately decided here because the protocol says nothing about them:
 * reconnect timing (`ReconnectPolicy`), how many times to re-run a lost
 * optimistic-concurrency race, and honouring commit-before-effects.
 */

import type {
  ActiveCarrier,
  ClientDurableState,
  ClientEffect,
  ClientEvent,
  ClientProtocol,
  ClientState,
  ClientTransition,
  LocalMutationCommit,
  LocalMutationIntent,
  HeldIntentPressure,
  LocalMutationOp,
  QuarantineDecision,
} from "../core/client/index.ts";
import { MutationError, ScopeForbiddenError } from "./api.ts";
import { isRevisionConflict, type AtomicStore, type DomainTransaction } from "./persistence/index.ts";
import { reportWeftFailure } from "./log.ts";
import type { ConnectionSupervisor, MessageTransport } from "../shared/transport.ts";
import type { CompiledQuery } from "./query/index.ts";
import type {
  CanonicalBytes,
  CreatorRowSeq,
  FieldName,
  LocalTxnRecordId,
  LogicalIntentId,
  RelayEnvelope,
  RequestId,
  Revision,
  RowUid,
  TableName,
  TimerId,
  WriterId,
} from "../core/protocol/index.ts";

// ===========================================================================
// 1. What this runtime needs that the protocol layer does not define
// ===========================================================================

function heldIntentLimitError(pressure: HeldIntentPressure): MutationError {
  return new MutationError({
    kind: "held_intent_limit",
    heldBytes: pressure.bytes,
    limitBytes: pressure.limitBytes,
  });
}

export interface TimerScheduler {
  /**
   * Scheduling an already-scheduled id replaces it. `syncTimerId` is one id
   * per client and the core re-schedules it on every decision, so accumulating
   * timers would arm one wake per transition forever.
   */
  schedule(timerId: TimerId, delayMs: number, fire: () => void): void;

  cancel(timerId: TimerId): void;
}

/**
 * `setTimeout` honouring replace-on-reschedule. Default for deployments that
 * have no reason to supply their own.
 */
export function platformTimers(): TimerScheduler {
  const handles = new Map<TimerId, ReturnType<typeof setTimeout>>();
  return {
    schedule(timerId, delayMs, fire) {
      const existing = handles.get(timerId);
      if (existing !== undefined) clearTimeout(existing);
      handles.set(
        timerId,
        setTimeout(() => {
          handles.delete(timerId);
          fire();
        }, delayMs),
      );
    },
    cancel(timerId) {
      const handle = handles.get(timerId);
      if (handle === undefined) return;
      clearTimeout(handle);
      handles.delete(timerId);
    },
  };
}

/**
 * Domain-column writes of one commit, applied inside the same transaction as
 * the durable commit.
 *
 * §8.15 atomicity is real here: shadow application, §6.10 floor processing,
 * and §5.19/§5.5 reconciliation arrive as one `next` durable state. The
 * runtime must not split that from the domain columns it implies (§7.13).
 * Projection into a `MaterializationBatch` needs generated column names the
 * runtime must not guess; the persistence layer supplies the columns.
 */
export interface MaterializationHook<DomainTx = unknown> {
  (tx: DomainTx, previous: ClientDurableState, next: ClientDurableState): Promise<void> | void;
}

/**
 * What `notify_local_observers` reaches.
 *
 * §5.9: materialize, COMMIT, then emit. One call per effect, 1:1:
 * `continueWith` suppresses a second post-authoring notification, so a `step`
 * returns at most one per commit and this runtime does no coalescing.
 *
 * `previous`/`next` are for `ChangeSet` diffs (no decision). `event` is for
 * `ChangeCause`, which is descriptive: classifying a relay envelope here
 * would be a protocol decision.
 */
export interface LocalChangeNotice {
  /** §2.12 `_weft_rev`. Monotone; observers may drop a stale batch by it. */
  readonly revision: Revision;
  readonly previous: ClientDurableState;
  readonly next: ClientDurableState;
  /** Occurrence that produced this commit. Descriptive only. */
  readonly event: ClientEvent;
}

export interface LocalChangeObserver {
  (notice: LocalChangeNotice): void;
}

/** Unsubscribe from `observe`. Idempotent. */
export interface RuntimeSubscription {
  unsubscribe(): void;
}

export interface ClientTxnPreviewWrite {
  readonly table: TableName;
  readonly rowUid: RowUid;
  readonly liveness?: "live" | "deleted";
  readonly fields?: readonly { readonly field: FieldName; readonly value: CanonicalBytes }[];
}

export interface ClientTxnPreviewRow {
  readonly fields: ReadonlyMap<FieldName, unknown>;
  readonly liveness: string;
}

export interface ClientTxnPreview<DomainTx = unknown> {
  /** Connection isolation, not overlay: later reads on this write txn see earlier ops. */
  apply(tx: DomainTx, write: ClientTxnPreviewWrite): Promise<unknown>;
  revert(tx: DomainTx, undos: readonly unknown[]): Promise<void>;
  fetch(tx: DomainTx, table: TableName, rowUid: RowUid): Promise<ClientTxnPreviewRow | null>;
  /** Row uids `query` matches on this write txn, seeing earlier ops of the same transaction. */
  selectIds(tx: DomainTx, query: CompiledQuery): Promise<readonly RowUid[]>;
}

export interface ClientTxnBeginResult {
  readonly localTxnRecordId: LocalTxnRecordId;
  readonly logicalIntentId: LogicalIntentId;
}

export interface ClientTxnApplyResult {
  readonly opIndex: number;
  readonly rowUid?: RowUid;
}

export type ClientTxnCommitResult =
  | { readonly empty: true }
  | {
      readonly empty: false;
      readonly commit: LocalMutationCommit;
      readonly materialized: boolean;
      readonly createCount: number;
    };

// ===========================================================================
// 2. Failures the runtime must be able to tell apart
// ===========================================================================

/**
 * Optimistic-concurrency retry bound reached, or a commit failed for a
 * reason that is not a lost race (see `RevisionConflictError`).
 *
 * The runtime is faulted: in-memory `ClientState` may no longer agree with
 * the store, and stepping from a state that cannot be committed would author
 * intent (§7.13) and open carriers (§5.1) that no durable record will back.
 * Recovery is `start()`, which re-`load`s and re-issues `restart`. §3.13
 * requires a fenced status scan rather than resending from the database
 * (§2.5).
 */
export class CommitAbandonedError extends Error {
  constructor(
    readonly attempts: number,
    override readonly cause: unknown,
  ) {
    super(`durable commit abandoned after ${attempts} attempt(s)`);
    this.name = "CommitAbandonedError";
  }
}

export class RuntimeStoppedError extends Error {
  constructor(message = "client runtime is not running", cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "RuntimeStoppedError";
  }
}

/**
 * How many times one event may be re-run against reloaded durable state.
 *
 * Small on purpose. A revision conflict means another writer committed
 * between load and commit; retrying does not resolve a moving target. The
 * protocol's answer is §2.2 writer fencing and §3.13's fenced scan, which
 * `CommitAbandonedError`'s `restart` reaches.
 */
const MAX_COMMIT_ATTEMPTS = 4;

// ===========================================================================
// 3. Reconnection policy, kept in the runtime
// ===========================================================================

/**
 * §1.4 tolerates indefinitely offline clients and §5.2 makes a closed carrier
 * cancel nothing, so reconnect timing is a product/network decision kept out
 * of `core/`. A wrong delay can only make the client slow.
 */
export interface ReconnectPolicy {
  readonly baseDelayMs: number;
  readonly factor: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_RECONNECT_POLICY: ReconnectPolicy = {
  baseDelayMs: 500,
  factor: 2,
  maxDelayMs: 30_000,
};

/**
 * Equal jitter: cap/2 plus a random amount up to cap/2. Full jitter can return ~0
 * and hammer a refusing relay; a fixed cap makes a fleet retry in lockstep
 * after a shared outage.
 */
export function reconnectDelayMs(policy: ReconnectPolicy, attempt: number, random: () => number): number {
  const raw = policy.baseDelayMs * policy.factor ** Math.max(0, attempt);
  const cap = Math.min(policy.maxDelayMs, raw);
  return cap / 2 + random() * (cap / 2);
}

/**
 * Runtime-minted timer ids. Namespaced so they cannot collide with the core's:
 * `TimerScheduler.schedule` replaces a duplicate id, so a collision would
 * silently cancel the core's own wake.
 */
const RECONNECT_TIMER_ID = "weft-runtime/reconnect" as TimerId;
const DEADLINE_TIMER_PREFIX = "weft-runtime/deadline:";

// ===========================================================================
// 4. Dependencies
// ===========================================================================

export interface ClientRuntimeDependencies<DomainTx = unknown> {
  readonly core: ClientProtocol;
  readonly store: AtomicStore;
  readonly transport: MessageTransport;
  readonly timers: TimerScheduler;

  nowMs(): number;

  /** Per §7.3, runs after `start()`'s `store.load()` and before `core.hydrate`, with the same state. */
  beforeStart?(durable: ClientDurableState): Promise<void>;

  /**
   * §7.13 / §8.15. Durable commit and domain-column materialization share one
   * transaction. `materialize` and `transaction` are supplied together;
   * supplying `materialize` without `transaction` cannot be expressed.
   *
   * Optional only when the store already maps `ClientDurableState` onto the
   * rows the application reads. Omitting this leaves §7.13 unsatisfied unless
   * the store has that property.
   */
  readonly domain?: {
    readonly transaction: DomainTransaction<DomainTx>;
    readonly materialize: MaterializationHook<DomainTx>;
    /**
     * Uncommitted domain-column preview on the write connection. Connection
     * isolation, not overlay: other connections do not see these writes until
     * commit (§7.11 / §5.9).
     */
    readonly clientTxn?: ClientTxnPreview<DomainTx>;
  };

  /** §2.6. Required to mint tentative create uids during a client transaction. */
  readonly encodeRowUid?: (writerId: WriterId, creatorRowSeq: CreatorRowSeq) => RowUid;

  /** Reconnect probe, when the transport has one. */
  readonly connection?: ConnectionSupervisor;

  readonly online?: boolean;

  readonly reconnect?: ReconnectPolicy;

  /**
   * Injected so a test can fix the jitter. The only random source in the
   * runtime; nothing protocol-visible reads it.
   */
  random?(): number;

  /**
   * When true, arms a per-request deadline from `core.config.requestTimeoutMs`
   * and raises `request_timeout` for a carrier still open at
   * `openedAtMs + requestTimeoutMs`. Off by default: the core already retires
   * expired admission windows on the wake after every send.
   */
  readonly enforceRequestDeadlines?: boolean;

  /**
   * Failures that must not break the pump: a refused `send`, a throwing
   * reconnect probe, a throwing observer. None may propagate; none may be
   * silently dropped.
   */
  onError?(error: unknown, context: string): void;
}

// ===========================================================================
// 5. The runtime
// ===========================================================================

/** Event is built at dequeue time so it has a fresh clock. See `submit`. */
type EventFactory = (nowMs: number) => ClientEvent;

interface QueuedStep {
  readonly makeEvent: EventFactory;
  /** Re-`load()` durable state before stepping. */
  readonly reload: boolean;
  /** `mutationCommit` a `local_mutation` step produced, or `null`. */
  readonly resolve: (commit: LocalMutationCommit | null) => void;
  readonly reject: (error: unknown) => void;
}

class RollbackSentinel extends Error {
  constructor() {
    super("client transaction rollback");
    this.name = "RollbackSentinel";
  }
}

interface OpenClientTxn<DomainTx> {
  readonly identity: {
    readonly localTxnRecordId: LocalTxnRecordId;
    readonly logicalIntentId: LogicalIntentId;
  };
  readonly ops: LocalMutationOp[];
  /**
   * Tentative UIDs from create ops only. Opening-field sets return the same
   * uid; mapping those would make later ops `CREATED`-name a set.
   */
  readonly createdUids: Map<string, { readonly opIndex: number; readonly rowUid: RowUid }>;
  createCount: number;
  readonly undos: unknown[];
  tx: DomainTx | null;
  readonly command: {
    resolve: (cmd: "commit" | "rollback") => void;
    promise: Promise<"commit" | "rollback">;
  };
  readonly ready: Promise<void>;
  finished: Promise<void>;
}

/**
 * Exclusive hold on the write path, taken by whichever of `runStep`'s
 * durable-changing branch or `commitClientTransaction`'s commit-or-rollback
 * sequence is running.
 */
type WriteLock = null | { readonly kind: "durable_commit" } | { readonly kind: "client_txn_commit" };

export class ClientRuntime<DomainTx = unknown> {
  private current: ClientState | null = null;
  private running = false;
  private faultReason: Error | undefined;

  /**
   * Step serialization is a FIFO queue. A mutex would allow the later
   * waiter to run first.
   *
   * `step` must never run concurrently: two overlapping steps would each
   * compute `next` from the same `previous` and one would be lost. Order
   * matters: a `receive` and the `request_timeout` for the same request must
   * reach the core in occurrence order, and `transport_offline` must land
   * before the following `wake_sync`. The queue also gives each caller a
   * promise that resolves when its event has been processed.
   *
   * Unbounded: every producer here is rate-limited elsewhere, so a bound
   * would only turn a slow store into dropped events.
   */
  private readonly queue: QueuedStep[] = [];
  private draining = false;
  private drainPromise: Promise<void> | null = null;

  private unsubscribe: (() => void) | null = null;
  private readonly observers = new Set<LocalChangeObserver>();
  private readonly statusObservers = new Set<() => void>();

  /** Timers this runtime armed; `stop()` cancels them all. */
  private readonly armedTimers = new Set<TimerId>();
  private readonly deadlines = new Map<RequestId, TimerId>();

  /**
   * Bumped by every `start`/`stop`. A timer that fires after the lifetime
   * that armed it must not enqueue: `TimerScheduler` cannot be assumed to
   * cancel synchronously.
   */
  private generation = 0;

  private reconnectAttempt = 0;

  private online: boolean;

  /**
   * Open client transaction, if any. While set, durable commits wait, then
   * reload and re-step (§5.9 revalidation). Network and ephemeral-only
   * steps continue. The SQLite write transaction stays open for the
   * callback: that is the write-exclusion lock.
   */
  private clientTxn: OpenClientTxn<DomainTx> | null = null;
  /**
   * `"client_txn_commit"` holds from the start of `commitClientTransaction`'s
   * commit-or-rollback sequence until `this.current` reflects its outcome,
   * or, on rollback, until the session is torn down. `finishClientTxn` clears
   * `clientTxn` one step before that assignment, so this covers the gap it
   * leaves.
   */
  private writeLock: WriteLock = null;
  private writesWaiting = 0;
  private readonly writeWaiters: Array<() => void> = [];

  constructor(readonly deps: ClientRuntimeDependencies<DomainTx>) {
    this.online = deps.online ?? true;
  }

  get clientTransactionOpen(): boolean {
    return this.clientTxn !== null;
  }

  get writesWaitingOnClientTransaction(): boolean {
    return this.writesWaiting > 0;
  }

  /** Null before `start()` and after a fault. */
  get state(): ClientState | null {
    return this.current;
  }

  get started(): boolean {
    return this.running;
  }

  // -------------------------------------------------------------------------
  // 5.1 Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Load durable state, hydrate ephemeral state from it, subscribe to the
   * transport, and drive one `restart`.
   *
   * `restart` not `wake_sync`: §2.5 persists no transmission provenance, so a
   * client coming up cannot know whether unresolved intent was transmitted.
   * §3.13 exists for this moment. The subscription is installed before the
   * restart step so a response to a request that restart issues cannot be missed.
   */
  async start(): Promise<void> {
    if (this.running) return;
    const durable = await this.deps.store.load();
    await this.deps.beforeStart?.(durable);
    this.current = this.deps.core.hydrate(durable, crypto.randomUUID());
    this.generation += 1;
    this.running = true;
    this.faultReason = undefined;
    this.reconnectAttempt = 0;

    const unsubscribeEnvelopes = this.deps.transport.subscribe((envelope: RelayEnvelope) => {
      this.onEnvelope(envelope);
    });
    const unsubscribeDisconnect = this.deps.connection?.onDisconnect(() => {
      this.onDisconnect();
    });
    this.unsubscribe = () => {
      unsubscribeEnvelopes();
      unsubscribeDisconnect?.();
    };

    await this.submit((nowMs) => ({ kind: "restart", online: this.online, nowMs }));
  }

  /**
   * Stop the pump and release timers and the subscription.
   *
   * Cancels nothing in a protocol sense (§5.2). Queued events are rejected
   * rather than drained: they were never committed, and draining would keep
   * stepping after the caller asked to stop.
   */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.halt();
    await (this.drainPromise ?? Promise.resolve());
  }

  // -------------------------------------------------------------------------
  // 5.2 The event pump: one method per occurrence
  // -------------------------------------------------------------------------

  /**
   * §5.6. "Sync now" as a request, never a command. Resolves when the wake
   * has been processed, not when the relay has answered.
   */
  wake(): Promise<void> {
    return this.submit((nowMs) => ({ kind: "wake_sync", nowMs })).then(() => undefined);
  }

  /**
   * The application's connectivity signal. Going offline abandons outstanding
   * admission windows (§5.2: requests are not cancelled). Explicit offline
   * does not start reconnect backoff: the caller who said offline will say
   * online. Backoff is for a connection that died without anybody saying so.
   */
  setOnline(online: boolean): Promise<void> {
    // A backoff armed by an earlier failed send fires `transport_online` when
    // its dial succeeds, which would put a client back online that the
    // application had just taken offline. The caller who said offline is the
    // one who says online, so an armed dial is retired here.
    if (!online) this.deps.timers.cancel(RECONNECT_TIMER_ID);
    this.online = online;
    return this.submit((nowMs) =>
      online ? { kind: "transport_online", nowMs } : { kind: "transport_offline", nowMs },
    ).then(() => undefined);
  }

  /**
   * §7.13. Application intent only: HLCs, sequences, row uids, expected
   * registers and exact bases are assigned inside the core.
   *
   * Resolves to the `LocalMutationCommit` the transition produced, or `null`
   * when nothing was authored or held. `IntentHandle` and `CreateCommit.rowUid`
   * are built from this, never reconstructed by diffing state.
   */
  mutate(intent: LocalMutationIntent): Promise<LocalMutationCommit | null> {
    return this.submit((nowMs) => ({ kind: "local_mutation", intent, nowMs }));
  }

  /**
   * §3.16. Passes a quarantine decision through. No policy, default,
   * or "resolve all": that would be the automatic reconstruction §3.15 forbids.
   * Idempotent: the core leaves state unchanged when the id is absent.
   */
  resolveQuarantined(quarantineId: string, decision: QuarantineDecision): Promise<void> {
    return this.submit((nowMs) => ({
      kind: "resolve_quarantined",
      quarantineId,
      decision,
      nowMs,
    })).then(() => undefined);
  }

  /**
   * Hold `domain.transaction.run` open for the user callback. Waiters for
   * other durable commits block until commit or rollback, then reload.
   *
   * Identities are minted here and persisted only at commit, so apply-time
   * PENDING and the returned handle name the record commit will insert (§2.12).
   */
  async beginClientTransaction(): Promise<ClientTxnBeginResult> {
    if (!this.running) throw new RuntimeStoppedError(undefined, this.faultReason);
    const domain = this.deps.domain;
    if (domain === undefined) {
      throw new Error("client transactions require a domain transaction");
    }
    await this.waitWhile(() => this.writePathBusy());
    if (!this.running) throw new RuntimeStoppedError(undefined, this.faultReason);

    const unique = crypto.randomUUID();
    const identity = {
      localTxnRecordId: `ltr:tx:${unique}` as LocalTxnRecordId,
      logicalIntentId: `intent:tx:${unique}` as LogicalIntentId,
    };

    let settle!: (cmd: "commit" | "rollback") => void;
    const command = new Promise<"commit" | "rollback">((resolve) => {
      settle = resolve;
    });
    let signalReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      signalReady = resolve;
    });

    const session: OpenClientTxn<DomainTx> = {
      identity,
      ops: [],
      createdUids: new Map(),
      createCount: 0,
      undos: [],
      tx: null,
      command: { resolve: settle, promise: command },
      ready,
      finished: Promise.resolve(),
    };
    this.clientTxn = session;
    this.notifyStatus();

    session.finished = domain.transaction.run(async (tx) => {
      session.tx = tx;
      signalReady();
      const cmd = await command;
      if (cmd === "rollback") throw new RollbackSentinel();
    });

    await ready;
    return identity;
  }

  async applyClientTransaction(op: LocalMutationOp): Promise<ClientTxnApplyResult> {
    const session = this.requireClientTxn();
    const rewritten = this.retargetCreated(session, op);
    const opIndex = session.ops.length;
    session.ops.push(rewritten);

    let rowUid: RowUid | undefined;
    if (rewritten.kind === "create") {
      rowUid = this.mintTentativeUid(session);
      session.createdUids.set(String(rowUid), { opIndex, rowUid });
      session.createCount += 1;
    } else if (rewritten.target.kind === "created") {
      for (const created of session.createdUids.values()) {
        if (created.opIndex === rewritten.target.opIndex) {
          rowUid = created.rowUid;
          break;
        }
      }
    } else {
      rowUid = rewritten.target.row.rowUid;
    }

    const preview = this.deps.domain?.clientTxn;
    const tx = session.tx;
    if (preview !== undefined && tx !== null && rowUid !== undefined) {
      const write = this.previewWrite(rewritten, rowUid);
      if (write !== null) {
        session.undos.push(await preview.apply(tx, write));
      }
    }

    return rowUid === undefined ? { opIndex } : { opIndex, rowUid };
  }

  async queryClientTransaction(table: TableName, rowUid: RowUid): Promise<ClientTxnPreviewRow | null> {
    const session = this.requireClientTxn();
    const preview = this.deps.domain?.clientTxn;
    const tx = session.tx;
    if (preview === undefined || tx === null) return null;
    return preview.fetch(tx, table, rowUid);
  }

  async queryClientTransactionMatches(query: CompiledQuery): Promise<readonly RowUid[]> {
    const session = this.requireClientTxn();
    const preview = this.deps.domain?.clientTxn;
    const tx = session.tx;
    if (preview === undefined || tx === null) return [];
    return preview.selectIds(tx, query);
  }

  async commitClientTransaction(): Promise<ClientTxnCommitResult> {
    const session = this.requireClientTxn();
    if (session.ops.length === 0) {
      await this.finishClientTxn(session, "rollback");
      return { empty: true };
    }

    this.writeLock = { kind: "client_txn_commit" };
    try {
      const state = this.requireState();
      const intent: LocalMutationIntent = { ops: session.ops, identity: session.identity };
      const event: ClientEvent = { kind: "local_mutation", intent, nowMs: this.deps.nowMs() };
      const transition = this.deps.core.step(state, event);
      if (transition.heldIntentRefusal !== undefined) {
        // §2.12. The whole transaction is refused, so the preview writes it
        // made on the write connection go with it.
        await this.finishClientTxn(session, "rollback");
        throw heldIntentLimitError(transition.heldIntentRefusal);
      }
      const commit = transition.mutationCommit ?? null;
      if (commit === null) {
        await this.finishClientTxn(session, "rollback");
        throw new Error("the core produced no commit");
      }

      const createCount = session.ops.filter((op) => op.kind === "create").length;
      // §2.12 / §3.17: migration-held creates have no physical UID yet. Preview
      // wrote tentative UIDs; revert them and skip observer notify. Genesis /
      // clock-repair holds still materialize (the writer is stable).
      const materialized = !(
        commit.incarnation === null &&
        createCount > 0 &&
        commit.createdRowUids.length < createCount
      );

      const domain = this.deps.domain;
      const tx = session.tx;
      if (transition.durableChanged && domain !== undefined && tx !== null) {
        if (!materialized) {
          await domain.clientTxn?.revert(tx, session.undos);
        }
        try {
          await this.deps.store.commit(state.durable.revision, transition.state.durable);
          if (materialized) await domain.materialize(tx, state.durable, transition.state.durable);
        } catch (error) {
          await this.finishClientTxn(session, "rollback");
          throw error;
        }
      }

      await this.finishClientTxn(session, "commit");
      this.current = transition.state;
      const effects = materialized
        ? transition.effects
        : transition.effects.filter((effect) => effect.kind !== "notify_local_observers");
      await this.execute(effects, state.durable, transition.state.durable, event);
      this.syncDeadlines();
      this.notifyStatus();
      return { empty: false, commit, materialized, createCount };
    } finally {
      this.writeLock = null;
      this.wakeWriteWaiters();
    }
  }

  async rollbackClientTransaction(): Promise<void> {
    const session = this.clientTxn;
    if (session === null) return;
    await this.finishClientTxn(session, "rollback");
  }

  private requireClientTxn(): OpenClientTxn<DomainTx> {
    if (this.clientTxn === null) throw new Error("no client transaction is open");
    return this.clientTxn;
  }

  private async finishClientTxn(session: OpenClientTxn<DomainTx>, cmd: "commit" | "rollback"): Promise<void> {
    if (this.clientTxn !== session) return;
    session.command.resolve(cmd);
    try {
      await session.finished;
    } catch (error) {
      if (!(error instanceof RollbackSentinel)) throw error;
    } finally {
      this.clientTxn = null;
      this.wakeWriteWaiters();
      this.notifyStatus();
    }
  }

  private mintTentativeUid(session: OpenClientTxn<DomainTx>): RowUid {
    const encode = this.deps.encodeRowUid;
    const state = this.requireState();
    if (encode === undefined) {
      throw new Error("client transactions require encodeRowUid to mint create identities");
    }
    // Same (writer, nextCreatorRowSeq + n) that `buildOps` will consume at
    // commit, so preview UIDs match authored ones while the writer is stable.
    // §3.17 hold discards these; those creates use CREATED(k).
    const seq = ((state.durable.nextCreatorRowSeq as number) + session.createCount) as CreatorRowSeq;
    return encode(state.durable.writerId, seq);
  }

  private retargetCreated(session: OpenClientTxn<DomainTx>, op: LocalMutationOp): LocalMutationOp {
    if (op.kind === "create") return op;
    if (op.target.kind === "created") return op;
    const named = session.createdUids.get(String(op.target.row.rowUid));
    if (named === undefined) return op;
    // A later op that names a tentative uid by value is a same-attempt create
    // target. Leaving it as a physical UID would author against the outgoing
    // writer after §3.17.
    return { ...op, target: { kind: "created", opIndex: named.opIndex } };
  }

  private previewWrite(op: LocalMutationOp, rowUid: RowUid): ClientTxnPreviewWrite | null {
    if (op.kind === "create") {
      return { table: op.table, rowUid, liveness: "live" };
    }
    const table = op.target.kind === "created" ? this.tableOfCreated(op.target.opIndex) : op.target.row.table;
    if (table === undefined) return null;
    if (op.kind === "delete") return { table, rowUid, liveness: "deleted" };
    if (op.kind === "restore") return { table, rowUid, liveness: "live" };
    return { table, rowUid, fields: [{ field: op.field, value: op.value }] };
  }

  private tableOfCreated(opIndex: number): TableName | undefined {
    const op = this.clientTxn?.ops[opIndex];
    return op?.kind === "create" ? op.table : undefined;
  }

  private writePathBusy(): boolean {
    return this.clientTxn !== null || this.writeLock !== null;
  }

  private writePathHeldByClientTxn(): boolean {
    return this.clientTxn !== null || this.writeLock?.kind === "client_txn_commit";
  }

  private clientTxnCommitSettling(): boolean {
    return this.writeLock?.kind === "client_txn_commit";
  }

  private async waitWhile(blocked: () => boolean): Promise<void> {
    while (blocked()) {
      await new Promise<void>((resolve) => {
        this.writeWaiters.push(resolve);
      });
    }
  }

  private wakeWriteWaiters(): void {
    const waiters = this.writeWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  /**
   * `durable_local_state_changed`. Reloads before stepping: in-memory state is
   * behind the store here, and stepping from it would drop the intent just
   * authored. Ephemeral state is kept across the reload. §2.5 keeps
   * transmission provenance out of durable state.
   */
  notifyLocalStateChanged(): Promise<void> {
    return this.submit((nowMs) => ({ kind: "durable_local_state_changed", nowMs }), true).then(() => undefined);
  }

  /** §5.9 consumer: delivery is after the durable commit. */
  observe(observer: LocalChangeObserver): RuntimeSubscription {
    this.observers.add(observer);
    return {
      unsubscribe: () => {
        this.observers.delete(observer);
      },
    };
  }

  // -------------------------------------------------------------------------
  // 5.3 Inbound transport
  // -------------------------------------------------------------------------

  /**
   * A response arrived. Clears backoff, and if the core believes the transport
   * is down, says so before delivering the envelope, in that order, which the
   * FIFO queue preserves. Admissibility (§5.1) is the core's.
   */
  private onEnvelope(envelope: RelayEnvelope): void {
    if (!this.running) return;
    // A response is evidence this client's own request got through, which is
    // what resets the backoff and what brings a dead transport back. §5.22 is
    // unsolicited and is not that evidence: it fires whenever a peer writes,
    // and shows only that the inbound path works.
    if (envelope.kind !== "advance_envelope") {
      this.reconnectAttempt = 0;
      this.deps.timers.cancel(RECONNECT_TIMER_ID);
      if (this.current !== null && !this.current.ephemeral.online) {
        this.fire((nowMs) => ({ kind: "transport_online", nowMs }), "transport_online");
      }
    }
    if (envelope.kind === "handshake_envelope" && envelope.body.kind === "handshake_refused") {
      const detail = envelope.body.detail;
      const alreadyRefused = this.current?.ephemeral.scopeRefusedAtMs !== null;
      void this.submit((nowMs) => ({ kind: "receive", envelope, nowMs })).then(
        () => {
          if (!alreadyRefused && this.current?.ephemeral.scopeRefusedAtMs !== null) {
            this.report(new ScopeForbiddenError(detail), "handshake");
          }
        },
        (error: unknown) => {
          if (!(error instanceof RuntimeStoppedError)) this.report(error, "receive");
        },
      );
      return;
    }
    this.fire((nowMs) => ({ kind: "receive", envelope, nowMs }), "receive");
  }

  // -------------------------------------------------------------------------
  // 5.4 The queue
  // -------------------------------------------------------------------------

  /**
   * `makeEvent` is a factory because `nowMs` must be read when the step runs.
   * A stale reading behind a slow commit would expire admission windows
   * against the wrong clock (§5.1) and author an HLC from a time already past
   * (§2.8).
   */
  private submit(makeEvent: EventFactory, reload = false): Promise<LocalMutationCommit | null> {
    if (!this.running) return Promise.reject(new RuntimeStoppedError(undefined, this.faultReason));
    return new Promise<LocalMutationCommit | null>((resolve, reject) => {
      this.queue.push({ makeEvent, reload, resolve, reject });
      this.drain();
    });
  }

  /** Submit from a callback that cannot await. */
  private fire(makeEvent: EventFactory, context: string): void {
    void this.submit(makeEvent).catch((error: unknown) => {
      if (error instanceof RuntimeStoppedError) return;
      this.report(error, context);
    });
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    this.drainPromise = this.runQueue().finally(() => {
      this.draining = false;
      this.drainPromise = null;
      // Re-check: `runQueue` resolves the last entry then finds the queue
      // empty; a caller that submits on that promise (`await wake();
      // timer.fire()`) pushes onto a queue whose loop has already exited
      // while `draining` is still true. Without this the entry sits forever.
      if (this.queue.length > 0) this.drain();
    });
  }

  /** One entry at a time, to completion. This is the serialization. */
  private async runQueue(): Promise<void> {
    for (;;) {
      const entry = this.queue.shift();
      if (entry === undefined) return;
      if (!this.running) {
        entry.reject(new RuntimeStoppedError(undefined, this.faultReason));
        continue;
      }
      try {
        entry.resolve(await this.runStep(entry));
      } catch (error) {
        entry.reject(error);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5.5 One step: commit, THEN effects
  // -------------------------------------------------------------------------

  /**
   * Commit before effects (`ClientEffect`'s contract). Reversed, a crash
   * between `send` and the commit leaves the relay holding a request the
   * client has no record of: §3.8 would then number the next attempt from a
   * slot binding the client never saw, and §2.5 forbids a local "possibly
   * transmitted" note.
   *
   * On revision mismatch the step is re-run (reload, `step` again, commit
   * again) because the event has not been consumed and no effect has escaped.
   * Ephemeral state is kept across the reload.
   */
  private async runStep(entry: QueuedStep): Promise<LocalMutationCommit | null> {
    let state = this.requireState();
    if (entry.reload) {
      state = { durable: await this.deps.store.load(), ephemeral: state.ephemeral };
    }

    for (let attempt = 1; ;) {
      const event = entry.makeEvent(this.deps.nowMs());
      const transition: ClientTransition = this.deps.core.step(state, event);

      if (transition.durableChanged && this.writePathHeldByClientTxn()) {
        // Write exclusion: the open SQL txn holds the store. Wait, then
        // reload and re-step so §5.9 revalidation sees committed state.
        this.writesWaiting += 1;
        this.notifyStatus();
        try {
          await this.waitWhile(() => this.writePathHeldByClientTxn());
        } finally {
          this.writesWaiting -= 1;
          this.notifyStatus();
        }
        state = { durable: await this.deps.store.load(), ephemeral: this.requireState().ephemeral };
        continue;
      }

      if (!transition.durableChanged && this.clientTxnCommitSettling()) {
        // An in-flight `commitClientTransaction` still has to assign
        // `this.current` itself; wait so this ephemeral-only step lands on
        // top of that assignment instead of being overwritten by it.
        await this.waitWhile(() => this.clientTxnCommitSettling());
        state = this.requireState();
        continue;
      }

      if (transition.durableChanged) {
        this.writeLock = { kind: "durable_commit" };
        try {
          await this.commit(state.durable, transition.state.durable);
        } catch (error) {
          const retryable = isRevisionConflict(error) && attempt < MAX_COMMIT_ATTEMPTS;
          if (!retryable) {
            const abandoned = new CommitAbandonedError(attempt, error);
            this.fault(abandoned);
            throw abandoned;
          }
          attempt += 1;
          state = { durable: await this.deps.store.load(), ephemeral: state.ephemeral };
          continue;
        } finally {
          this.writeLock = null;
          this.wakeWriteWaiters();
        }
      }

      this.current = transition.state;
      await this.execute(transition.effects, state.durable, transition.state.durable, event);
      this.syncDeadlines();
      this.notifyStatus();
      // §2.12. The held queue is at its bound, so nothing was accepted and
      // the caller's domain change must not stand.
      if (transition.heldIntentRefusal !== undefined) throw heldIntentLimitError(transition.heldIntentRefusal);
      return transition.mutationCommit ?? null;
    }
  }

  /**
   * §7.13 / §8.15. Durable commit and domain-column materialization in one
   * local transaction. The whole transition goes in one boundary:
   * `ClientTransition` does not report which of the four named boundaries it
   * is, and classifying the driving envelope would be a protocol decision.
   */
  private async commit(previous: ClientDurableState, next: ClientDurableState): Promise<void> {
    const { store, domain } = this.deps;
    if (domain === undefined) {
      await store.commit(previous.revision, next);
      return;
    }
    await domain.transaction.run(async (tx: DomainTx) => {
      await store.commit(previous.revision, next);
      await domain.materialize(tx, previous, next);
    });
  }

  /**
   * Effects in order, after the commit.
   *
   * A refused `send` does not abort the rest: the transition's `schedule_timer`
   * keeps the loop alive. Failures are collected and turned into events
   * afterwards: a step may not re-enter the pump.
   */
  private async execute(
    effects: readonly ClientEffect[],
    previous: ClientDurableState,
    next: ClientDurableState,
    event: ClientEvent,
  ): Promise<void> {
    const failed: RequestId[] = [];

    for (const effect of effects) {
      switch (effect.kind) {
        case "send":
          try {
            await this.deps.transport.send(effect.envelope);
          } catch (error) {
            this.report(error, "send");
            failed.push(effect.envelope.requestId);
          }
          break;

        case "schedule_timer":
          this.armTimer(effect.timerId, effect.delayMs, () => {
            const timerId = effect.timerId;
            this.fire((nowMs) => ({ kind: "timer_fired", timerId, nowMs }), "timer_fired");
          });
          break;

        case "cancel_timer":
          this.armedTimers.delete(effect.timerId);
          this.deps.timers.cancel(effect.timerId);
          break;

        case "notify_local_observers":
          this.notifyObservers({
            revision: next.revision,
            previous,
            next,
            event,
          });
          break;
      }
    }

    if (failed.length === 0) return;

    // These admission windows are dead on arrival; retiring them is §5.2-safe
    // and saves a whole `requestTimeoutMs` of waiting. Then offline and backoff.
    for (const requestId of failed) {
      this.fire((nowMs) => ({ kind: "request_timeout", requestId, nowMs }), "request_timeout");
    }
    this.fire((nowMs) => ({ kind: "transport_offline", nowMs }), "transport_offline");
    this.scheduleReconnect();
  }

  /**
   * "Something a status projection reads may have moved." Not a diff:
   * `SyncStatus` is a cheap projection; deciding whether it changed would
   * need a second copy of what status means.
   */
  observeStatus(listener: () => void): RuntimeSubscription {
    this.statusObservers.add(listener);
    return {
      unsubscribe: () => {
        this.statusObservers.delete(listener);
      },
    };
  }

  private notifyStatus(): void {
    for (const listener of this.statusObservers) {
      try {
        listener();
      } catch (error) {
        // A throwing observer must not stop the sync loop.
        this.report(error, "status_observer");
      }
    }
  }

  private notifyObservers(notice: LocalChangeNotice): void {
    for (const observer of this.observers) {
      try {
        observer(notice);
      } catch (error) {
        // A throwing observer must not stop the sync loop.
        this.report(error, "observer");
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5.6 Timers and deadlines
  // -------------------------------------------------------------------------

  private armTimer(timerId: TimerId, delayMs: number, fire: () => void): void {
    const generation = this.generation;
    this.armedTimers.add(timerId);
    this.deps.timers.schedule(timerId, delayMs, () => {
      if (!this.running || generation !== this.generation) return;
      this.armedTimers.delete(timerId);
      fire();
    });
  }

  /**
   * Per-request deadlines when `enforceRequestDeadlines` is set. One timer per
   * open carrier at `openedAtMs + requestTimeoutMs`. Without `openedAtMs` a
   * lost request stalls its phase permanently. Retiring a window early costs
   * liveness at worst, never correctness (§5.2).
   */
  private syncDeadlines(): void {
    if (!this.deps.enforceRequestDeadlines || this.current === null) return;
    const timeoutMs = this.deps.core.config.requestTimeoutMs;

    const open = new Map<RequestId, number>();
    for (const carrier of Object.values(this.current.ephemeral.carriers)) {
      const active: ActiveCarrier | undefined = carrier;
      if (active !== undefined) open.set(active.requestId, active.openedAtMs);
    }

    for (const [requestId, timerId] of this.deadlines) {
      if (open.has(requestId)) continue;
      this.deps.timers.cancel(timerId);
      this.armedTimers.delete(timerId);
      this.deadlines.delete(requestId);
    }

    const nowMs = this.deps.nowMs();
    for (const [requestId, openedAtMs] of open) {
      if (this.deadlines.has(requestId)) continue;
      const timerId = `${DEADLINE_TIMER_PREFIX}${String(requestId)}` as TimerId;
      this.deadlines.set(requestId, timerId);
      this.armTimer(timerId, Math.max(0, openedAtMs + timeoutMs - nowMs), () => {
        this.deadlines.delete(requestId);
        this.fire((now) => ({ kind: "request_timeout", requestId, nowMs: now }), "deadline");
      });
    }
  }

  // -------------------------------------------------------------------------
  // 5.7 Reconnection
  // -------------------------------------------------------------------------

  /** §5.2: an admission window on a closed connection can never be answered. */
  private onDisconnect(): void {
    if (!this.running || this.current?.ephemeral.online !== true) return;
    this.fire((nowMs) => ({ kind: "transport_offline", nowMs }), "transport_offline");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.running) return;
    const policy = this.deps.reconnect ?? DEFAULT_RECONNECT_POLICY;
    const random = this.deps.random?.bind(this.deps) ?? Math.random;
    const delayMs = reconnectDelayMs(policy, this.reconnectAttempt, random);
    this.reconnectAttempt += 1;
    this.armTimer(RECONNECT_TIMER_ID, delayMs, () => {
      void this.attemptReconnect();
    });
  }

  /**
   * With a `ConnectionSupervisor`, a successful dial is real evidence and
   * resets the backoff. Without one, go online optimistically and do not
   * reset the counter: the only real evidence is a response, which
   * `onEnvelope` resets on. Otherwise a transport that fails every send
   * would retry forever at the base delay.
   */
  private async attemptReconnect(): Promise<void> {
    if (!this.running) return;
    const supervisor = this.deps.connection;
    if (supervisor !== undefined) {
      try {
        await supervisor.connect();
      } catch (error) {
        this.report(error, "reconnect");
        this.scheduleReconnect();
        return;
      }
      this.reconnectAttempt = 0;
    }
    this.fire((nowMs) => ({ kind: "transport_online", nowMs }), "transport_online");
  }

  // -------------------------------------------------------------------------
  // 5.8 Plumbing
  // -------------------------------------------------------------------------

  private requireState(): ClientState {
    if (!this.running || this.current === null) throw new RuntimeStoppedError(undefined, this.faultReason);
    return this.current;
  }

  /** Stop, and drop the in-memory state that can no longer be trusted. */
  private fault(reason: Error): void {
    // A faulted runtime stops answering without telling anyone; nothing else
    // in the client surfaces this.
    reportWeftFailure("fault", `runtime stopped: ${reason.name}: ${reason.message}`, reason);
    this.faultReason = reason;
    this.halt();
    this.current = null;
  }

  /** Tear down the pump: timers, subscription, generation. Shared by `stop` and `fault`. */
  private halt(): void {
    this.running = false;
    this.generation += 1;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const timerId of this.armedTimers) this.deps.timers.cancel(timerId);
    this.armedTimers.clear();
    this.deadlines.clear();
    this.deps.timers.cancel(RECONNECT_TIMER_ID);
    const open = this.clientTxn;
    if (open !== null) {
      open.command.resolve("rollback");
      this.clientTxn = null;
    }
    this.wakeWriteWaiters();
  }

  private report(error: unknown, context: string): void {
    this.deps.onError?.call(this.deps, error, context);
  }
}
