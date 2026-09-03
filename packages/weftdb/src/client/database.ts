/**
 * `WeftDatabase` implementation and `configureClient`.
 *
 * `api.ts` states the contract. This file takes no protocol decision: every
 * method projects `ClientState` or turns a call into one `ClientEvent`.
 * Storage arrangement is a deployment question (`Connection` below); §2.2's
 * writer fence is what makes a second database using one writer identity safe.
 */

import type { ClientState } from "../core/client/index.ts";
import { KEY_SEP } from "../core/shared/index.ts";
import { isRecoverable, recoverSafe } from "../core/client/migration.ts";
import type {
  LocalFieldMergeMode,
  LocalMutationCommit,
  LocalMutationIntent,
  LocalMutationOp,
  QuarantineDecision,
  QuarantinedIntent,
} from "../core/client/index.ts";
import { carrierOf, fieldKeyOf, heldIntentPressure, rowKeyOf } from "../core/client/index.ts";
import type { CanonicalBytes, RowUid, ScopeId, TableName, FieldName } from "../core/protocol/index.ts";
import type {
  ClientRuntime,
  ClientTxnApplyResult,
  ClientTxnBeginResult,
  ClientTxnCommitResult,
  ClientTxnPreviewRow,
  LocalChangeNotice,
} from "./runtime.ts";
import type { CompiledQuery, MaterializedRow, QueryContext, ReactiveSqlQuery, RowSource } from "./query/index.ts";
import { DEFAULT_NAMESPACE, weftDatabaseKey, type DatabaseIdentity } from "./storage/database-key.ts";
import type { SchemaDescriptor, SchemaShape, TableOf, RowOf, FieldOf } from "./schema.ts";
import {
  DEFAULT_CLIENT_TRANSACTION_MS,
  MutationError,
  type ChangeObserver,
  type ChangeSet,
  type ClientTransaction,
  type CreateCommit,
  type IntentHandle,
  type IntentStatus,
  type MutationCommit,
  type QuarantineEntry,
  type QuarantinedOpView,
  type QuarantineView,
  type Subscription,
  type SyncHealth,
  type SyncStatus,
  type TransactOptions,
  type TransactionResult,
  type WeftDatabase,
} from "./api.ts";
import type { WeftDebug } from "./debug.ts";

/**
 * Everything `WeftDatabase` needs from whoever owns protocol state.
 *
 * Stated in projections rather than `ClientState`: a local `ClientRuntime`
 * projects from state it holds; a tab talking to a SharedWorker holds none
 * and receives projections over a port. Typing this as `ClientRuntime`
 * would make the second unimplementable.
 *
 * `listQuarantine` returns decorated entries: decorating needs the schema
 * and the relay shadow, and only the state's owner has the shadow.
 * `intentStatus` is projected the same way: it reads `pendingTransactions`,
 * which no arrangement puts on the wire.
 */
export interface DatabaseHost {
  start(): Promise<void>;
  stop(): Promise<void>;
  setOnline(online: boolean): Promise<void>;
  wake(): Promise<void>;
  mutate(intent: LocalMutationIntent): Promise<LocalMutationCommit | null>;
  beginClientTransaction(): Promise<ClientTxnBeginResult>;
  applyClientTransaction(op: LocalMutationOp): Promise<ClientTxnApplyResult>;
  queryClientTransaction(table: TableName, rowUid: RowUid): Promise<ClientTxnPreviewRow | null>;
  queryClientTransactionMatches(query: CompiledQuery): Promise<readonly RowUid[]>;
  commitClientTransaction(): Promise<ClientTxnCommitResult>;
  rollbackClientTransaction(): Promise<void>;
  resolveQuarantined(id: string, decision: QuarantineDecision): Promise<void>;

  /**
   * Hands this host a credential to run its sync session under.
   *
   * Optional: only meaningful when the runtime is elsewhere. A host in this
   * process already reads the application's `credential` accessor; a
   * SharedWorker cannot see it. `refreshCredential()` uses it when present.
   */
  setCredential?(token: string | null): Promise<void>;

  /** Synchronous: a UI renders it. */
  status(): SyncStatus;
  subscribeStatus(listener: () => void): () => void;
  listQuarantine(): Promise<readonly QuarantineEntry[]>;
  intentStatus(handle: IntentHandle): Promise<IntentStatus>;
  observeChanges(listener: (change: ChangeSet) => void): () => void;

  /**
   * Present when this runtime was opened with `debug: true`. A tab talking
   * to a SharedWorker proxies the worker's inspect; wrapping the socket is
   * `startWeftWorker({ openOptions: { debug: true } })`.
   */
  readonly debug?: WeftDebug;
}

/**
 * One database's runtime, as the deployment provides it.
 *
 * The worker layer returns a proxy over the tab's port; a test returns an
 * in-process bundle. `dispose` is called once, when the last handle opened
 * against this identity closes.
 */
interface Connection {
  readonly host: DatabaseHost;
  readonly query: QueryContext;
  /**
   * Same storage, read asynchronously by uid.
   *
   * One storage definition serves both arrangements: used directly it is
   * `query`; handed to a SharedWorker host it is `rows` (that host
   * multiplexes many tabs and is schema-blind). A proxy to a worker leaves
   * it undefined.
   */
  readonly rows?: RowSource;
  dispose(): Promise<void>;
}

export interface OpenOptions {
  /**
   * Credential the sync session runs under, or null if unsigned-in.
   *
   * A function, because a transport holds its own credential and a
   * different one means a new transport. `refreshCredential()` re-reads it.
   */
  readonly credential?: () => string | null;
  /**
   * Failures with no caller to reject: a reconnect that failed, an observer
   * that threw. A mutation that does not become durable throws `MutationError`.
   */
  readonly onError?: (error: Error) => void;
  /**
   * When true, this database exposes `debug` for inspect and the envelope
   * log. Leave unset in production so the field stays absent.
   *
   * A SharedWorker runtime is wrapped by `startWeftWorker({ openOptions })`.
   * A tab's `open({ debug: true })` only proxies inspect if the worker
   * already has it.
   */
  readonly debug?: boolean;
  /**
   * Envelope log size when `debug` is true. Default 64.
   */
  readonly wireLogLimit?: number;
}

/**
 * Where a database lives. Applications pick a shipped connector
 * (`inProcess`, SharedWorker); writing one by hand means assembling a
 * `ClientRuntime`, which `configureClient` already does.
 */
export type Connector = (
  identity: DatabaseIdentity,
  schema: SchemaDescriptor,
  options: OpenOptions,
) => Promise<Connection>;

export interface ClientConfig {
  /**
   * Built per scope, not held as one value: `SchemaDescriptor.scopeId` is
   * part of the descriptor, and `configureClient` runs once at module scope
   * while `open` names the scope.
   */
  readonly schema: (scopeId: ScopeId) => SchemaDescriptor;
  /** Connector: `inProcess(...)` or a worker. */
  readonly storage: Connector;
  /** Database identity besides the scope. */
  readonly namespace?: string;
}

/** `DatabaseHost` unsubscribes with a bare function; `api.ts` with an object. */
const asSubscription = (unsubscribe: () => void): Subscription => ({ unsubscribe });

export class WeftOpenError extends Error {
  constructor(
    readonly reason: "schema_mismatch" | "conflicting_options",
    detail: string,
  ) {
    super(detail);
    this.name = "WeftOpenError";
  }
}

// ===========================================================================
// Status projection
// ===========================================================================

function projectStatus<T>(runtime: ClientRuntime<T>, schema: SchemaDescriptor): SyncStatus {
  const state = runtime.state;
  if (state === null) {
    throw new Error("this database is not started");
  }
  const { durable, ephemeral } = state;

  let pending = 0;
  let awaitingVisibility = 0;
  for (const txn of Object.values(durable.pendingTransactions)) {
    if (txn.slotState.kind === "terminal_awaiting_cursor") awaitingVisibility += 1;
    else if (txn.slotState.kind !== "terminal_finalized") pending += 1;
  }
  const held = heldIntentPressure(durable, schema);
  // §2.12 held intent is unsettled work too.
  pending += held.count;

  const phases = (["handshake", "push", "pull", "snapshot", "txn_status", "retire_writer"] as const).filter(
    (kind) => carrierOf(ephemeral, kind) !== null,
  );

  return {
    started: runtime.started,
    online: ephemeral.online,
    sessionEstablished: ephemeral.sessionId !== null,
    outstandingPhases: phases,
    pendingIntentCount: pending,
    heldIntentCount: held.count,
    heldIntentBytes: held.bytes,
    heldIntentLimitBytes: held.limitBytes,
    heldIntentAtLimit: held.atLimit,
    awaitingVisibilityCount: awaitingVisibility,
    resyncRequired: durable.resyncRequired,
    blockedClock: durable.blockedClock,
    writerPaused: ephemeral.statusScan !== null,
    clientTransactionOpen: runtime.clientTransactionOpen,
    writesWaitingOnClientTransaction: runtime.writesWaitingOnClientTransaction,
    quarantinedCount: Object.keys(durable.quarantine).length,
    cursor: durable.lastRelaySeq,
    epoch: durable.writerEpoch,
    schemaGeneration: durable.schemaGeneration,
    schemaRefusal: durable.schemaRefusal,
    writerId: durable.writerId,
  };
}

/**
 * §7.11 / §5.7 / §6.3 / §2.12. Derived from `SyncStatus`.
 * `attention` comes first: its causes are durable and a user cannot
 * recover unaided.
 */
function projectHealth(status: SyncStatus): SyncHealth {
  const reasons: ("resync_required" | "blocked_clock" | "quarantined" | "held_intent_limit")[] = [];
  if (status.resyncRequired) reasons.push("resync_required");
  if (status.blockedClock) reasons.push("blocked_clock");
  if (status.quarantinedCount > 0) reasons.push("quarantined");
  // §2.12: at the bound every further write is refused, which is the one
  // point where a paused client stops accepting the user's work.
  if (status.heldIntentAtLimit) reasons.push("held_intent_limit");
  if (reasons.length > 0) return { kind: "attention", reasons };

  if (!status.started) return { kind: "stopped" };
  if (!status.online) {
    return { kind: "offline", pendingIntentCount: status.pendingIntentCount };
  }
  if (status.outstandingPhases.length > 0) return { kind: "syncing" };
  return { kind: "idle" };
}

/**
 * A `ClientRuntime` in this process, as a `DatabaseHost`. Projections live
 * here so `Database` is the same whether state is local or a port away.
 */
export function localHost<DomainTx>(
  runtime: ClientRuntime<DomainTx>,
  schema: SchemaDescriptor,
  extras?: { readonly debug?: WeftDebug },
): DatabaseHost {
  return {
    start: () => runtime.start(),
    stop: () => runtime.stop(),
    setOnline: (online) => runtime.setOnline(online),
    wake: () => runtime.wake(),
    mutate: (intent) => runtime.mutate(intent),
    beginClientTransaction: () => runtime.beginClientTransaction(),
    applyClientTransaction: (op) => runtime.applyClientTransaction(op),
    queryClientTransaction: (table, rowUid) => runtime.queryClientTransaction(table, rowUid),
    queryClientTransactionMatches: (query) => runtime.queryClientTransactionMatches(query),
    commitClientTransaction: () => runtime.commitClientTransaction(),
    rollbackClientTransaction: () => runtime.rollbackClientTransaction(),
    resolveQuarantined: (id, decision) => runtime.resolveQuarantined(id, decision),

    status: () => projectStatus(runtime, schema),
    subscribeStatus: (listener) => {
      // Subscribe through `observeStatus`. `observe` fires only for a
      // committed change to visible state (§5.9), so a connectivity move
      // would leave a status line stuck on whatever it read at startup.
      const subscription = runtime.observeStatus(listener);
      return () => subscription.unsubscribe();
    },
    listQuarantine: async () => {
      const state = runtime.state;
      if (state === null) return [];
      return Object.values(state.durable.quarantine).map((intent) => quarantineEntry(intent, schema, state.durable));
    },
    intentStatus: async (handle) => projectIntent(runtime, handle, schema),
    observeChanges: (listener) => {
      const subscription = runtime.observe((notice) => {
        listener(diffChanges(notice));
      });
      return () => subscription.unsubscribe();
    },
    ...(extras?.debug === undefined ? {} : { debug: extras.debug }),
  };
}

// ===========================================================================
// Op construction
// ===========================================================================

export interface OpeningField {
  readonly field: FieldName;
  readonly value: CanonicalBytes;
  readonly mode: LocalFieldMergeMode;
}

/**
 * §7.13. A `create` op followed by a `set` for each opening field, every set
 * targeting the row the create makes (`{ kind: "created", opIndex: 0 }`).
 */
export function buildCreateRowOps(table: TableName, fields: readonly OpeningField[]): LocalMutationOp[] {
  const ops: LocalMutationOp[] = [{ kind: "create", table }];
  for (const opening of fields) {
    ops.push({
      kind: "set",
      target: { kind: "created", opIndex: 0 },
      field: opening.field,
      value: opening.value,
      mode: opening.mode,
    });
  }
  return ops;
}

// ===========================================================================
// The database
// ===========================================================================

class Database<S extends SchemaShape> implements WeftDatabase<S> {
  private closed = false;
  private ambient: AmbientTxn | null = null;
  private guardedQuery: QueryContext | null = null;

  constructor(
    readonly schema: SchemaDescriptor,
    private readonly conn: Connection,
    private readonly options: OpenOptions,
    private readonly release: () => Promise<void>,
  ) {}

  get query(): QueryContext {
    const inner = this.conn.query;
    this.guardedQuery ??= {
      get engine() {
        return inner.engine;
      },
      get rows() {
        return inner.rows;
      },
      get select() {
        return inner.select;
      },
      watch: (query) => inner.watch(query),
      unwatch: (query) => inner.unwatch(query),
      once: async (query) => {
        // A client transaction owns the write connection, so this read would
        // wait on a lock the caller itself holds.
        if (this.ambient !== null) throw new MutationError({ kind: "transaction_open" });
        return inner.once(query);
      },
    };
    return this.guardedQuery;
  }

  get debug(): WeftDebug | undefined {
    return this.conn.host.debug;
  }

  // ---- lifecycle -------------------------------------------------------

  async start(): Promise<void> {
    // Send the credential before the session that needs it begins. A remote
    // runtime cannot see the accessor supplied to `open()`. Only send when
    // this database has an accessor; sending `null` would clobber a worker's
    // static-token configuration. `refreshCredential()` remains for rotation.
    if (this.options.credential !== undefined) {
      await this.conn.host.setCredential?.(this.options.credential() ?? null);
    }
    await this.conn.host.start();
  }

  stop(): Promise<void> {
    return this.conn.host.stop();
  }

  setOnline(online: boolean): Promise<void> {
    return this.conn.host.setOnline(online);
  }

  wake(): Promise<void> {
    return this.conn.host.wake();
  }

  async refreshCredential(): Promise<void> {
    const token = this.options.credential?.() ?? null;
    const host = this.conn.host;
    if (host.setCredential !== undefined) {
      // SharedWorker: send the token; the runtime cannot see this accessor.
      await host.setCredential(token);
      return;
    }
    // In-process: nothing stores the credential; the transport re-reads the
    // accessor on its next connect.
    await host.wake();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.release();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  // ---- status ----------------------------------------------------------

  status(): SyncStatus {
    return this.conn.host.status();
  }

  health(): SyncHealth {
    return projectHealth(this.status());
  }

  observeStatus(listener: (status: SyncStatus) => void): Subscription {
    return asSubscription(this.conn.host.subscribeStatus(() => listener(this.status())));
  }

  observeChanges(listener: ChangeObserver): Subscription {
    return asSubscription(this.conn.host.observeChanges(listener));
  }

  statusOf(handle: IntentHandle): Promise<IntentStatus> {
    return this.conn.host.intentStatus(handle);
  }

  observeIntent(handle: IntentHandle, listener: (status: IntentStatus) => void): Subscription {
    // Re-asked on each status move: an intent only changes as part of a
    // transition, and a transition always moves `SyncStatus`.
    return asSubscription(
      this.conn.host.subscribeStatus(() => {
        void this.conn.host.intentStatus(handle).then(listener);
      }),
    );
  }

  // ---- mutations (§7.13) -----------------------------------------------

  async create<T extends TableOf<S>>(table: T, openingFields: Partial<RowOf<S, T>>): Promise<CreateCommit> {
    this.assertWritable();
    const ops = this.createOps(table, openingFields);
    if (this.ambient !== null) {
      let rowUid: RowUid | null = null;
      // `createOps` numbers the opening-field sets against its own array, where
      // the create is op 0. Inside a transaction the ops join a list that
      // already holds earlier ones, so the index the create actually took is
      // what the sets have to name. Sending 0 attributed a second create's
      // opening fields to the transaction's first create, and materialization
      // then refused a field that table does not declare.
      let createdAt: number | null = null;
      for (const op of ops) {
        const targeted =
          op.kind === "set" && op.target.kind === "created" && createdAt !== null
            ? { ...op, target: { kind: "created" as const, opIndex: createdAt } }
            : op;
        const applied = await this.conn.host.applyClientTransaction(targeted);
        if (applied.rowUid !== undefined) {
          rowUid = applied.rowUid;
          if (op.kind === "create") {
            createdAt = applied.opIndex;
            // Opening-field sets also return this uid. Recording them would
            // make later ops CREATED-name a set, and `tableOfCreated` would miss.
            this.ambient.created.set(String(applied.rowUid), applied.opIndex);
          }
        }
      }
      if (rowUid === null) {
        throw new MutationError({ kind: "not_authorable", detail: "create allocated no row uid" });
      }
      return { handle: this.ambient.handle, held: false, rowUid };
    }
    const commit = await this.conn.host.mutate({ ops });
    return this.createCommitOf(commit);
  }

  async set<T extends TableOf<S>, F extends FieldOf<S, T>>(
    table: T,
    rowUid: RowUid,
    field: F,
    value: RowOf<S, T>[F],
  ): Promise<MutationCommit> {
    this.assertWritable();
    const op = this.setOp(table, rowUid, field, value);
    return this.emit(op);
  }

  async delete<T extends TableOf<S>>(table: T, rowUid: RowUid): Promise<MutationCommit> {
    this.assertWritable();
    const descriptor = this.requireTable(table);
    if (descriptor.kind === "eventLog") {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)} is an event log; its rows cannot be deleted`,
      });
    }
    return this.emit({
      kind: "delete",
      target: this.targetOf(descriptor.table, rowUid),
    });
  }

  async restore<T extends TableOf<S>>(table: T, rowUid: RowUid): Promise<MutationCommit> {
    this.assertWritable();
    const descriptor = this.requireTable(table);
    if (descriptor.kind === "eventLog") {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)} is an event log; its rows cannot be restored`,
      });
    }
    return this.emit({
      kind: "restore",
      target: this.targetOf(descriptor.table, rowUid),
    });
  }

  async update<T extends TableOf<S>>(table: T, rowUid: RowUid, fields: Partial<RowOf<S, T>>): Promise<MutationCommit> {
    this.assertWritable();
    const ops = this.updateOps(table, rowUid, fields);
    if (ops.length === 0) {
      throw new MutationError({
        kind: "schema_violation",
        detail: "update requires at least one field",
      });
    }
    if (this.ambient !== null) {
      for (const op of ops) await this.conn.host.applyClientTransaction(op);
      return { handle: this.ambient.handle, held: false };
    }
    // Several fields, one slot. Without this, each `set` would be its own
    // writer slot.
    const result = await this.transact(async (tx) => {
      await tx.update(table, rowUid, fields);
    });
    return mutationCommitOf(result);
  }

  async transact<T>(
    fn: (tx: ClientTransaction<S>) => Promise<T> | T,
    options?: TransactOptions,
  ): Promise<TransactionResult<T>> {
    if (this.ambient !== null) {
      throw new MutationError({ kind: "transaction_open" });
    }
    this.assertWritable();
    const maxDurationMs = options?.maxDurationMs ?? DEFAULT_CLIENT_TRANSACTION_MS;
    const begun = await this.conn.host.beginClientTransaction();
    const handle: IntentHandle = {
      logicalIntentId: begun.logicalIntentId,
      localTxnRecordId: begun.localTxnRecordId,
      txnId: null,
      writerId: null,
      deviceTxnSeq: null,
    };
    const ambient: AmbientTxn = { handle, created: new Map() };
    this.ambient = ambient;
    const tx = this.clientTx();
    const deadline = Date.now() + maxDurationMs;
    try {
      const value = await Promise.resolve(fn(tx));
      if (Date.now() > deadline) {
        await this.conn.host.rollbackClientTransaction();
        throw new MutationError({ kind: "transaction_expired" });
      }
      const committed = await this.conn.host.commitClientTransaction();
      return transactionResultOf(committed, value);
    } catch (error) {
      if (error instanceof TransactionRollback) {
        await this.conn.host.rollbackClientTransaction();
        return { kind: "rolled_back" };
      }
      try {
        await this.conn.host.rollbackClientTransaction();
      } catch {
        // Already rolled back or never begun on the host.
      }
      throw error;
    } finally {
      this.ambient = null;
    }
  }

  // ---- quarantine (§7.11, §3.16) ---------------------------------------

  readonly quarantine: QuarantineView = {
    list: () => this.conn.host.listQuarantine(),
    // Off `SyncStatus`, so a badge costs nothing and matches the rest of status.
    count: () => this.status().quarantinedCount,
    subscribe: (listener) =>
      asSubscription(
        this.conn.host.subscribeStatus(() => {
          void this.conn.host.listQuarantine().then(listener);
        }),
      ),
    recover: (id) => this.quarantine.resolve(id, "recover"),
    discard: (id) => this.quarantine.resolve(id, "discard"),
    resolve: (id, decision) => this.conn.host.resolveQuarantined(id, decision),
  };

  // ---- internals -------------------------------------------------------

  private tableOf(table: string) {
    return this.schema.tables.find((t) => String(t.table) === table) ?? null;
  }

  private requireTable(table: string) {
    const descriptor = this.tableOf(table);
    if (descriptor === null) {
      throw new MutationError({
        kind: "schema_violation",
        detail: `unknown table ${String(table)}`,
      });
    }
    return descriptor;
  }

  private assertWritable(): void {
    if (this.conn.host.status().resyncRequired) {
      throw new MutationError({ kind: "resync_required" });
    }
  }

  private createOps(table: string, openingFields: object): LocalMutationOp[] {
    const descriptor = this.requireTable(table);
    const fields: OpeningField[] = [];
    for (const [name, value] of Object.entries(openingFields)) {
      if (value === undefined) continue;
      const field = descriptor.fields.find((f) => String(f.field) === name);
      if (field === undefined) {
        throw new MutationError({
          kind: "schema_violation",
          detail: `${String(table)} has no field ${name}`,
        });
      }
      fields.push({
        field: field.field,
        value: field.codec.encode(value),
        mode: field.merge === "diff3" ? "exact_base" : "lww",
      });
    }
    return buildCreateRowOps(descriptor.table, fields);
  }

  private setOp(table: string, rowUid: RowUid, field: string, value: unknown): LocalMutationOp {
    const descriptor = this.requireTable(table);
    if (descriptor.kind === "eventLog") {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)} is an event log; its rows cannot be set`,
      });
    }
    const declared = descriptor.fields.find((f) => String(f.field) === String(field));
    if (declared === undefined) {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)} has no field ${String(field)}`,
      });
    }
    if (declared.merge === "immutable") {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)}.${String(field)} is immutable (§7.2)`,
      });
    }
    return {
      kind: "set",
      target: this.targetOf(descriptor.table, rowUid),
      field: declared.field,
      value: declared.codec.encode(value),
      mode: declared.merge === "diff3" ? "exact_base" : "lww",
    };
  }

  private updateOps(table: string, rowUid: RowUid, fields: object): LocalMutationOp[] {
    const descriptor = this.requireTable(table);
    if (descriptor.kind === "eventLog") {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)} is an event log; its rows cannot be updated`,
      });
    }
    const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
    for (const [name] of entries) {
      const declared = descriptor.fields.find((f) => String(f.field) === name);
      if (declared === undefined) {
        throw new MutationError({
          kind: "schema_violation",
          detail: `${String(table)} has no field ${name}`,
        });
      }
      if (declared.merge === "immutable") {
        throw new MutationError({
          kind: "schema_violation",
          detail: `${String(table)}.${name} is immutable (§7.2)`,
        });
      }
    }
    return entries.map(([name, value]) => this.setOp(table, rowUid, name, value));
  }

  private targetOf(
    table: TableName,
    rowUid: RowUid,
  ): LocalMutationOp["kind"] extends never ? never : Extract<LocalMutationOp, { kind: "set" }>["target"] {
    const created = this.ambient?.created.get(String(rowUid));
    if (created !== undefined) return { kind: "created", opIndex: created };
    return { kind: "row", row: { table, rowUid } };
  }

  private async emit(op: LocalMutationOp): Promise<MutationCommit> {
    if (this.ambient !== null) {
      // Joins the open transaction; `transact`'s result reports `held`.
      await this.conn.host.applyClientTransaction(op);
      return { handle: this.ambient.handle, held: false };
    }
    const commit = await this.conn.host.mutate({ ops: [op] });
    if (commit === null) {
      throw new MutationError({ kind: "not_authorable", detail: "the core produced no commit" });
    }
    return { handle: handleOf(commit), held: commit.incarnation === null };
  }

  private createCommitOf(commit: LocalMutationCommit | null): CreateCommit {
    if (commit === null) {
      throw new MutationError({ kind: "not_authorable", detail: "the core produced no commit" });
    }
    const handle = handleOf(commit);
    const held = commit.incarnation === null;
    if (held) {
      return { handle, held: true, rowUid: commit.createdRowUids[0] ?? null };
    }
    const rowUid = commit.createdRowUids[0];
    if (rowUid === undefined) {
      throw new MutationError({ kind: "not_authorable", detail: "create allocated no row uid" });
    }
    return { handle, held: false, rowUid };
  }

  private clientTx(): ClientTransaction<S> {
    return {
      create: async (table, openingFields) => {
        const created = await this.create(table, openingFields);
        if (created.rowUid === null) {
          throw new MutationError({
            kind: "not_authorable",
            detail: "create allocated no row uid",
          });
        }
        return created.rowUid;
      },
      set: async (table, rowUid, field, value) => {
        await this.set(table, rowUid, field, value);
      },
      delete: (async (table: TableOf<S>, target: RowUid | { readonly where: ReactiveSqlQuery }) => {
        if (typeof target === "string") {
          await this.delete(table, target);
          return undefined;
        }
        const descriptor = this.requireTable(table);
        const ids = await this.conn.host.queryClientTransactionMatches(target.where.compiled);
        for (const rowUid of ids) {
          await this.conn.host.applyClientTransaction({
            kind: "delete",
            target: this.targetOf(descriptor.table, rowUid),
          });
        }
        return ids.length;
      }) as ClientTransaction<S>["delete"],
      restore: async (table, rowUid) => {
        await this.restore(table, rowUid);
      },
      update: async (table, rowUid, fields) => {
        await this.update(table, rowUid, fields);
      },
      rollback: (): never => {
        throw new TransactionRollback();
      },
      get: async (table, rowUid) => {
        const snapshot = await this.conn.host.queryClientTransaction(this.requireTable(table).table, rowUid);
        if (snapshot === null) return null;
        return rowOfSnapshot(this.requireTable(table), snapshot);
      },
      once: async (query) => {
        const ids = await this.conn.host.queryClientTransactionMatches(query.compiled);
        const rows: MaterializedRow[] = [];
        for (const rowUid of ids) {
          const snapshot = await this.conn.host.queryClientTransaction(query.tableName, rowUid);
          if (snapshot === null) continue;
          rows.push(Object.freeze({ rowUid, fields: new Map(snapshot.fields) }));
        }
        return rows;
      },
    };
  }
}

class TransactionRollback extends Error {
  constructor() {
    super("client transaction rollback");
    this.name = "TransactionRollback";
  }
}

interface AmbientTxn {
  readonly handle: IntentHandle;
  /** Create-op indexes only; see `create()`, where opening-field sets share the uid. */
  readonly created: Map<string, number>;
}

function mutationCommitOf<T>(result: TransactionResult<T>): MutationCommit {
  if (result.kind === "authored") return { handle: result.handle, held: false };
  if (result.kind === "held") return { handle: result.handle, held: true };
  throw new MutationError({
    kind: "not_authorable",
    detail: "update produced no durable intent",
  });
}

function transactionResultOf<T>(committed: ClientTxnCommitResult, value: T): TransactionResult<T> {
  if (committed.empty) return { kind: "empty", value };
  const handle = handleOf(committed.commit);
  if (committed.commit.incarnation === null) {
    return {
      kind: "held",
      handle,
      value,
      materialized: committed.materialized,
      createdRowUids: committed.materialized
        ? committed.commit.createdRowUids
        : padCreated(committed.commit.createdRowUids, committed.createCount),
    };
  }
  return {
    kind: "authored",
    handle,
    value,
    createdRowUids: committed.commit.createdRowUids,
  };
}

function padCreated(uids: readonly RowUid[], createCount: number): readonly (RowUid | null)[] {
  const out: (RowUid | null)[] = [...uids];
  while (out.length < createCount) out.push(null);
  return out;
}

function rowOfSnapshot<S extends SchemaShape>(
  descriptor: SchemaDescriptor["tables"][number],
  snapshot: ClientTxnPreviewRow,
): RowOf<S, TableOf<S>> {
  const row: Record<string, unknown> = {};
  for (const field of descriptor.fields) {
    if (snapshot.fields.has(field.field)) {
      row[String(field.field)] = snapshot.fields.get(field.field);
    } else if ((field as { readonly fallback?: unknown }).fallback !== undefined) {
      row[String(field.field)] = (field as { readonly fallback?: unknown }).fallback;
    }
  }
  return row;
}

function handleOf(commit: {
  readonly localTxnRecordId: IntentHandle["localTxnRecordId"];
  readonly logicalIntentId: IntentHandle["logicalIntentId"];
  readonly incarnation: {
    readonly txnId: IntentHandle["txnId"];
    readonly writerId: IntentHandle["writerId"];
    readonly deviceTxnSeq: IntentHandle["deviceTxnSeq"];
  } | null;
}): IntentHandle {
  // A §2.12 held intent has the two identities independent of incarnation.
  // Lookups use `logicalIntentId`, so the handle still answers.
  const incarnation = commit.incarnation;
  return {
    logicalIntentId: commit.logicalIntentId,
    localTxnRecordId: commit.localTxnRecordId,
    txnId: incarnation?.txnId ?? null,
    writerId: incarnation?.writerId ?? null,
    deviceTxnSeq: incarnation?.deviceTxnSeq ?? null,
  };
}

/**
 * §2.12. Located by `logicalIntentId`, never by local record id: §3.17 gives
 * one intent a new local record, and a lookup by the minted id stops
 * answering at writer migration.
 */
function projectIntent<T>(runtime: ClientRuntime<T>, handle: IntentHandle, schema: SchemaDescriptor): IntentStatus {
  const state = runtime.state;
  if (state === null) return { kind: "unknown", handle };
  const { durable } = state;

  for (const txn of Object.values(durable.pendingTransactions)) {
    if (txn.logicalIntentId !== handle.logicalIntentId) continue;
    const slot = txn.slotState;
    switch (slot.kind) {
      case "unprocessed":
        return {
          kind: "pending",
          handle,
          transmitting: carrierOf(state.ephemeral, "push") !== null,
        };
      case "retryable":
        return {
          kind: "repairing",
          handle,
          rebaseAttempts: txn.rebaseAttempts,
          skewAttempts: txn.skewAttempts,
          // §3.20 durable budget: the ceiling of retries, used as the
          // warning that an edit is about to be aborted into quarantine.
          retryLimit: schema.clientRetryLimit,
        };
      case "diverged":
        return { kind: "classifying", handle, classification: txn.recoveryClassification };
      case "terminal_awaiting_cursor":
        return { kind: "awaiting_visibility", handle, outcome: slot.receipt.outcome };
      case "terminal_finalized":
        return { kind: "settled", handle, outcome: slot.receipt.outcome };
    }
  }

  // §2.12. Located by `logicalIntentId`, which a hold keeps onto the authored
  // incarnation, so one handle answers across the transition.
  for (const held of Object.values(durable.heldIntents)) {
    if (held.logicalIntentId === handle.logicalIntentId) return { kind: "held", handle };
  }

  for (const entry of Object.values(durable.quarantine)) {
    if (entry.logicalIntentId !== handle.logicalIntentId) continue;
    return { kind: "quarantined", handle, entry: quarantineEntry(entry, schema, durable) };
  }

  // §1.6 receipts are bounded metadata and §3.11 GCs them, so an old handle
  // legitimately stops answering.
  return { kind: "unknown", handle };
}

function quarantineEntry(
  intent: QuarantinedIntent,
  schema: SchemaDescriptor,
  durable: ClientState["durable"],
): QuarantineEntry {
  // §3.15 historically_ambiguous: no evidence of execution, no automatic path out.
  const undecidable = intent.recoveryClassification === "historically_ambiguous";
  // Read from the core, never re-derived: a second copy could drift.
  const recoverable = isRecoverable(intent.reason) && recoverSafe(intent.ops, durable);

  return {
    id: intent.id,
    intent,
    handle: {
      logicalIntentId: intent.logicalIntentId,
      localTxnRecordId: intent.id as IntentHandle["localTxnRecordId"],
      txnId: intent.txnId,
      writerId: intent.originalWriterId,
      deviceTxnSeq: intent.originalDeviceTxnSeq,
    },
    recoverable,
    undecidable,
    risk: {
      recoverRisk: undecidable
        ? "this work may already have executed; recovering it may duplicate it"
        : "recovering re-submits this work as a new transaction",
      discardRisk: undecidable
        ? "this work may never have executed; discarding it may lose it"
        : "discarding abandons this work permanently",
    },
    ops: opViews(intent, schema, durable),
  };
}

/**
 * §7.11. What the user wrote, beside what is authoritative now. Values come
 * from protocol state, never domain columns. Authoritative values are
 * nullable: §2.10 absence, and §6.8 purge removing the row.
 */
function opViews(
  intent: QuarantinedIntent,
  schema: SchemaDescriptor,
  durable: ClientState["durable"],
): readonly QuarantinedOpView[] {
  return intent.ops.map((op) => {
    const row = { table: op.table, rowUid: op.rowUid };
    const authoritativeRow = durable.shadow.rows[rowKeyOf(row)] ?? null;
    if (op.kind !== "set") {
      return { op, localValue: null, authoritativeField: null, authoritativeRow };
    }
    const address = { ...row, field: op.field };
    const declared = schema.tables.find((t) => t.table === op.table)?.fields.find((f) => f.field === op.field);
    return {
      op,
      // A field dropped by a later schema version cannot decode; raw null is
      // honest, inventing a rendering would not be.
      localValue: declared === undefined ? null : declared.codec.decode(op.value),
      authoritativeField: durable.shadow.fields[fieldKeyOf(address)] ?? null,
      authoritativeRow,
    };
  });
}

// Change sets: diff previous vs next durable state

const diffCache = new WeakMap<LocalChangeNotice, import("./api.ts").ChangeSet>();

/**
 * Diffs previous against next when `notify_local_observers` fires.
 * Exported for connectors; not part of the application surface.
 *
 * §8.21: a pull under an owning overlay changes `_weft_relay_*` and not the
 * domain column. Ordinary queries must not invalidate; a conflict view must.
 */
export function diffChanges(notice: LocalChangeNotice): import("./api.ts").ChangeSet {
  const cached = diffCache.get(notice);
  if (cached !== undefined) return cached;
  const computed = computeChangeSet(notice.previous, notice.next, notice.event, notice.revision);
  diffCache.set(notice, computed);
  return computed;
}

function computeChangeSet(
  previous: ClientState["durable"],
  next: ClientState["durable"],
  event: { readonly kind: string },
  revision: ChangeSetRevision,
): import("./api.ts").ChangeSet {
  const cause = causeOf(event.kind);

  // §5.14 set replacement: a row-by-row diff is enormous and misleading
  // (omitted rows are gone, §5.15).
  if (cause === "snapshot") {
    return { revision, cause, resetAll: true, rows: [], tables: [] };
  }

  const rows = new Map<string, import("./api.ts").ChangedRow>();
  const touch = (table: TableName, rowUid: RowUid): import("./api.ts").ChangedRow => {
    const key = `${String(table)}${KEY_SEP}${String(rowUid)}`;
    const existing = rows.get(key);
    if (existing !== undefined) return existing;
    const fresh = {
      address: { table, rowUid },
      visibleFields: [] as FieldName[],
      shadowOnlyFields: [] as FieldName[],
      livenessChanged: false,
      purged: false,
    };
    rows.set(key, fresh);
    return fresh;
  };

  // Visible liveness is the overlay's when unsettled local intent owns the
  // row. A `delete`/`restore` is overlay-only at commit, so reading liveness
  // from the shadow alone reported no change and archived rows stayed on screen.
  const livenessBefore = previous.overlay.rows;
  const livenessAfter = next.overlay.rows;
  for (const key of unionKeys(livenessBefore, livenessAfter)) {
    if (livenessBefore[key] === livenessAfter[key]) continue;
    const parsed = parseRowKey(key);
    if (parsed === null) continue;
    const row = touch(parsed.table, parsed.rowUid);
    (row as { livenessChanged: boolean }).livenessChanged = true;
  }

  const overlayBefore = previous.overlay.fields;
  const overlayAfter = next.overlay.fields;
  for (const key of unionKeys(overlayBefore, overlayAfter)) {
    if (overlayBefore[key] === overlayAfter[key]) continue;
    const parsed = parseFieldKey(key);
    if (parsed === null) continue;
    const row = touch(parsed.table, parsed.rowUid);
    (row.visibleFields as FieldName[]).push(parsed.field);
  }

  const shadowBefore = previous.shadow.fields;
  const shadowAfter = next.shadow.fields;
  for (const key of unionKeys(shadowBefore, shadowAfter)) {
    if (shadowBefore[key] === shadowAfter[key]) continue;
    const parsed = parseFieldKey(key);
    if (parsed === null) continue;
    const row = touch(parsed.table, parsed.rowUid);
    if (!row.visibleFields.includes(parsed.field)) {
      (row.shadowOnlyFields as FieldName[]).push(parsed.field);
    }
  }

  const rowsBefore = previous.shadow.rows;
  const rowsAfter = next.shadow.rows;
  for (const key of unionKeys(rowsBefore, rowsAfter)) {
    const before = rowsBefore[key];
    const after = rowsAfter[key];
    if (before === after) continue;
    const parsed = parseRowKey(key);
    if (parsed === null) continue;
    const row = touch(parsed.table, parsed.rowUid);
    if (after === undefined) {
      (row as { purged: boolean }).purged = true;
    } else if (before?.liveness.state !== after.liveness.state) {
      (row as { livenessChanged: boolean }).livenessChanged = true;
    }
  }

  const list = [...rows.values()];
  const tables = [...new Set(list.map((r) => r.address.table))];
  return { revision, cause, resetAll: false, rows: list, tables };
}

type ChangeSetRevision = import("./api.ts").ChangeSet["revision"];

function causeOf(eventKind: string): import("./api.ts").ChangeCause {
  switch (eventKind) {
    case "local_mutation":
      return "local_mutation";
    case "resolve_quarantined":
      return "quarantine";
    case "migrate_writer":
      return "migration";
    default:
      return "pull";
  }
}

function unionKeys(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>) {
  return new Set([...Object.keys(a), ...Object.keys(b)]);
}

/** `table\0rowUid\0field`: the shadow's key shape. */
function parseFieldKey(key: string): { table: TableName; rowUid: RowUid; field: FieldName } | null {
  const parts = key.split(KEY_SEP);
  if (parts.length < 3) return null;
  return {
    table: parts[0] as TableName,
    rowUid: parts[1] as RowUid,
    field: parts[2] as FieldName,
  };
}

function parseRowKey(key: string): { table: TableName; rowUid: RowUid } | null {
  const parts = key.split(KEY_SEP);
  if (parts.length < 2) return null;
  return { table: parts[0] as TableName, rowUid: parts[1] as RowUid };
}

// ===========================================================================
// configureClient
// ===========================================================================

interface Entry {
  readonly connection: Connection;
  /** One descriptor per identity; repeat holders share it. */
  readonly schema: SchemaDescriptor;
  readonly options: OpenOptions;
  holders: number;
}

/**
 * Open databases of this process, not of one `configureClient` call.
 *
 * A module-local map is wrong under HMR: the new module finds nothing open
 * and starts a second client on the same storage under the same writer id.
 * The new handshake takes a fresh fence; the previous client's outstanding
 * intent becomes `historically_ambiguous` (§3.13 / §3.15). The registry
 * outlives the module so a leaked holder reuses the connection instead of
 * diverging the writer.
 */
const REGISTRY = Symbol.for("weft.open-databases");

function registry(): Map<string, Entry> {
  const host = globalThis as { [REGISTRY]?: Map<string, Entry> };
  host[REGISTRY] ??= new Map<string, Entry>();
  return host[REGISTRY];
}

/**
 * Held at module scope. Generated by codegen so the page and worker cannot
 * disagree about the schema.
 */
export interface WeftClient<S extends SchemaShape> {
  open(scopeId: ScopeId | string, options?: OpenOptions): Promise<WeftDatabase<S>>;
}

/**
 * Held at module scope. Codegen emits a wrapper that binds `S` and supplies
 * `schema`, so an application never names its schema type. The type parameter
 * is on the client, not on `open`. A parameter only in a return type infers
 * from nothing, so `open<S>()` would silently widen to `SchemaShape`.
 */
export function configureClient<S extends SchemaShape>(config: ClientConfig): WeftClient<S> {
  const namespace = config.namespace ?? DEFAULT_NAMESPACE;
  const open = registry();

  return {
    async open(scopeId: ScopeId | string, options: OpenOptions = {}): Promise<WeftDatabase<S>> {
      const identity: DatabaseIdentity = { namespace, scopeId: String(scopeId) };
      const key = weftDatabaseKey(identity.scopeId, identity.namespace);
      const schema = config.schema(scopeId as ScopeId);

      let entry = open.get(key);

      // A registry that outlives the module must not outlive the schema. Under
      // HMR a hash change means the old connection's DDL is stale; holders
      // belong to a module that no longer exists.
      if (entry !== undefined && entry.schema.schemaHash !== schema.schemaHash) {
        open.delete(key);
        await entry.connection.dispose();
        entry = undefined;
      }

      if (entry === undefined) {
        entry = {
          connection: await config.storage(identity, schema, options),
          schema,
          options,
          holders: 0,
        };
        open.set(key, entry);
      } else if (entry.options.credential !== options.credential && options.credential !== undefined) {
        // Per-holder options (`onError`) may differ; shared-connection
        // configuration may not.
        throw new WeftOpenError(
          "conflicting_options",
          `a database is already open for ${key} with a different credential source`,
        );
      }
      entry.holders += 1;

      const current = entry;
      return new Database<S>(current.schema, current.connection, options, async () => {
        current.holders -= 1;
        if (current.holders > 0) return;
        open.delete(key);
        await current.connection.dispose();
      });
    },
  };
}
