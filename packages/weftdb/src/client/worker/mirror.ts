/**
 * Tab-side handle onto a worker-hosted database.
 *
 * Implements both `DatabaseHost` (proxy) and `QueryContext`. Holds no
 * protocol state: every `LocalRow`, `SyncStatus`, `QuarantineEntry`,
 * `IntentStatus`, and `ChangeSet` is forwarded from the worker verbatim.
 */
import type {
  LocalMutationCommit,
  LocalMutationIntent,
  LocalMutationOp,
  QuarantineDecision,
} from "../../core/client/index.ts";
import type { RowUid, SchemaHash, TableName } from "../../core/protocol/index.ts";
import type { ChangeSet, IntentHandle, IntentStatus, QuarantineEntry, SyncStatus } from "../api.ts";
import { WeftOpenError, type DatabaseHost } from "../database.ts";
import type { WeftDebug, DebugSnapshot, DebugWireEvent } from "../debug.ts";
import { SubscriptionEngine, type LocalRow, type ReactiveSqlQuery, type RowSelect } from "../query/index.ts";
import type { CompiledQuery, MaterializedRow, QueryContext } from "../query/index.ts";
import type {
  ClientTxnApplyResult,
  ClientTxnBeginResult,
  ClientTxnCommitResult,
  ClientTxnPreviewRow,
} from "../runtime.ts";
import {
  SCHEMA_MISMATCH_ERROR_NAME,
  WorkerPortTransport,
  type Endpoint,
  type WorkerDeltaPush,
  type WorkerHydrated,
  type WorkerPush,
  type WorkerRequestBody,
  type WorkerWatchResult,
} from "./transport.ts";

export interface WorkerMirrorOptions {
  readonly endpoint: Endpoint;
  readonly namespace: string;
  readonly scopeId: string;
  /** This tab's schema; presented at `hydrate` for the worker to check against its own. */
  readonly schemaHash: SchemaHash;
  /** Unique per mirror instance. */
  readonly engine?: SubscriptionEngine;
  readonly onError?: (error: Error) => void;
  readonly deadlineMs?: number;
}

interface MirrorWatch {
  readonly query: ReactiveSqlQuery;
  refs: number;
  ready: Promise<void>;
}

export class WorkerMirror implements DatabaseHost, QueryContext {
  readonly rows = new Map<string, LocalRow>();
  readonly engine: SubscriptionEngine;
  readonly #namespace: string;
  readonly #scopeId: string;
  readonly #schemaHash: SchemaHash;
  readonly #transport: WorkerPortTransport;
  readonly #onError: (error: Error) => void;
  readonly #watched = new Map<string, MirrorWatch>();
  readonly #results = new Map<string, readonly RowUid[]>();
  readonly #offPush: () => void;
  readonly #statusListeners = new Set<() => void>();
  readonly #changeListeners = new Set<(change: ChangeSet) => void>();
  readonly #wireListeners = new Set<(event: DebugWireEvent) => void>();
  #status: SyncStatus | undefined;
  #hydrated: Promise<void> | null = null;
  #disposed = false;
  #debugEnabled = false;

  constructor(options: WorkerMirrorOptions) {
    this.#namespace = options.namespace;
    this.#scopeId = options.scopeId;
    this.#schemaHash = options.schemaHash;
    this.engine = options.engine ?? new SubscriptionEngine();
    this.#onError = options.onError ?? defaultOnError;
    this.#transport = new WorkerPortTransport(options.endpoint, { deadlineMs: options.deadlineMs });
    this.#offPush = this.#transport.onPush(this.#onPush);
  }

  // ---- QueryContext ------------------------------------------------------

  /** Cached result of a registered query. Undefined until `watch` resolves. */
  readonly select: RowSelect = (query) => this.#results.get(query.cacheKey);

  /** Registers a reactive query with the worker; ref-counted. */
  watch(query: ReactiveSqlQuery): Promise<void> {
    const existing = this.#watched.get(query.cacheKey);
    if (existing !== undefined) {
      existing.refs += 1;
      return existing.ready;
    }
    const entry: MirrorWatch = { query, refs: 1, ready: Promise.resolve() };
    this.#watched.set(query.cacheKey, entry);
    entry.ready = this.#register(query);
    return entry.ready;
  }

  unwatch(query: ReactiveSqlQuery): void {
    const entry = this.#watched.get(query.cacheKey);
    if (entry === undefined) return;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    this.#watched.delete(query.cacheKey);
    this.#results.delete(query.cacheKey);
    this.#send({ type: "unwatch", cacheKey: query.cacheKey });
  }

  async once(query: ReactiveSqlQuery): Promise<readonly MaterializedRow[]> {
    const reply = (await this.#transport.request({
      type: "once",
      tableName: query.tableName,
      query: query.compiled,
    })) as WorkerWatchResult;
    const byUid = new Map(reply.rows.map((row) => [row.rowUid, row]));
    const rows: MaterializedRow[] = [];
    for (const rowUid of reply.ids) {
      const row = byUid.get(rowUid);
      if (row !== undefined) rows.push(Object.freeze({ rowUid: row.rowUid, fields: new Map(row.fields) }));
    }
    return rows;
  }

  // ---- DatabaseHost: lifecycle --------------------------------------------

  /**
   * Seeds `status()`. Idempotent, matching `ClientRuntime.start()`. The
   * shared runtime is started once by `router.ts`, not by each tab.
   */
  start(): Promise<void> {
    return this.hydrate();
  }

  /**
   * No-op. Stopping this tab must not stop the shared runtime other tabs
   * use: `router.ts` stops it when every tab has disconnected. Teardown of
   * this connection is `dispose()`.
   */
  stop(): Promise<void> {
    return Promise.resolve();
  }

  async setOnline(online: boolean): Promise<void> {
    await this.#transport.request({ type: "setOnline", online });
  }

  async wake(): Promise<void> {
    await this.#transport.request({ type: "wake" });
  }

  /**
   * Replaces the worker's sync-session credential. Last token sent wins
   * (refresh, not identity reconciliation). `null` is sign-out.
   */
  async setCredential(token: string | null): Promise<void> {
    // Hydrate first: `Database.start()` sends the credential before the
    // session begins, and the router queues messages until it sees `hydrate`.
    await this.hydrate();
    await this.#transport.request({ type: "auth", token });
  }

  // ---- DatabaseHost: mutation and quarantine ------------------------------

  /** §7.13, forwarded to the worker. */
  async mutate(intent: LocalMutationIntent): Promise<LocalMutationCommit | null> {
    const value = await this.#transport.request({ type: "mutate", intent });
    return value as LocalMutationCommit | null;
  }

  async beginClientTransaction(): Promise<ClientTxnBeginResult> {
    const value = await this.#transport.request({ type: "transactBegin" });
    return value as ClientTxnBeginResult;
  }

  async applyClientTransaction(op: LocalMutationOp): Promise<ClientTxnApplyResult> {
    const value = await this.#transport.request({ type: "transactApply", op });
    return value as ClientTxnApplyResult;
  }

  async queryClientTransaction(table: TableName, rowUid: RowUid): Promise<ClientTxnPreviewRow | null> {
    const value = await this.#transport.request({ type: "transactQuery", table, rowUid });
    return value as ClientTxnPreviewRow | null;
  }

  async queryClientTransactionMatches(query: CompiledQuery): Promise<readonly RowUid[]> {
    const value = await this.#transport.request({ type: "transactSelect", query });
    return value as readonly RowUid[];
  }

  async commitClientTransaction(): Promise<ClientTxnCommitResult> {
    const value = await this.#transport.request({ type: "transactCommit" });
    return value as ClientTxnCommitResult;
  }

  async rollbackClientTransaction(): Promise<void> {
    await this.#transport.request({ type: "transactRollback" });
  }

  /** §3.16, forwarded to the worker. */
  async resolveQuarantined(quarantineId: string, decision: QuarantineDecision): Promise<void> {
    await this.#transport.request({ type: "resolveQuarantined", quarantineId, decision });
  }

  /** Schema-decorated by the worker; forwarded verbatim. */
  async listQuarantine(): Promise<readonly QuarantineEntry[]> {
    const value = await this.#transport.request({ type: "listQuarantine" });
    return value as readonly QuarantineEntry[];
  }

  /**
   * §2.12. Forwarded verbatim. Located by `handle.logicalIntentId` on the
   * worker, never a local record id, which §3.17 replaces on writer migration.
   */
  async intentStatus(handle: IntentHandle): Promise<IntentStatus> {
    const value = await this.#transport.request({ type: "intentStatus", handle });
    return value as IntentStatus;
  }

  // ---- DatabaseHost: status and change observation ------------------------

  /**
   * Last-pushed `SyncStatus`, synchronous by contract. Throws before
   * `start`/`hydrate` has resolved once.
   */
  status(): SyncStatus {
    if (this.#status === undefined) throw new Error("this database is not started");
    return this.#status;
  }

  /** Fires when `status()` would return a different value. */
  subscribeStatus(listener: () => void): () => void {
    this.#statusListeners.add(listener);
    return () => {
      this.#statusListeners.delete(listener);
    };
  }

  /**
   * The worker's committed `ChangeSet`, forwarded verbatim, not
   * resynthesized from `LocalRow` deltas, which would be a second
   * `diffChanges`.
   */
  observeChanges(listener: (change: ChangeSet) => void): () => void {
    this.#changeListeners.add(listener);
    return () => {
      this.#changeListeners.delete(listener);
    };
  }

  /**
   * Proxies the worker runtime's inspect. Undefined unless hydrate reported
   * that the worker was opened with `debug: true`.
   */
  get debug(): WeftDebug | undefined {
    return this.#debugEnabled ? this.#debugApi : undefined;
  }

  // ---- Connection-building surface (not part of DatabaseHost/QueryContext) --

  /** Routing handshake and `status()` seed. Idempotent; `start()` shares the same request. */
  hydrate(): Promise<void> {
    this.#hydrated ??= this.#doHydrate();
    return this.#hydrated;
  }

  /** Detaches from the port; does not close the endpoint. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#offPush();
    this.#wireListeners.clear();
    this.#send({ type: "disconnect" });
    this.#transport.dispose();
  }

  // ---- internals -----------------------------------------------------------

  async #doHydrate(): Promise<void> {
    let reply: WorkerHydrated;
    try {
      reply = (await this.#transport.request({
        type: "hydrate",
        namespace: this.#namespace,
        scopeId: this.#scopeId,
        schemaHash: this.#schemaHash,
      })) as WorkerHydrated;
    } catch (error) {
      if (error instanceof Error && error.name === SCHEMA_MISMATCH_ERROR_NAME) {
        throw new WeftOpenError("schema_mismatch", error.message);
      }
      throw error;
    }
    this.#applyStatus(reply.status);
    this.#debugEnabled = reply.debug === true;
  }

  async #register(query: ReactiveSqlQuery): Promise<void> {
    let reply: WorkerWatchResult;
    try {
      reply = (await this.#transport.request({
        type: "watch",
        cacheKey: query.cacheKey,
        tableName: query.tableName,
        query: query.compiled,
      })) as WorkerWatchResult;
    } catch (error) {
      if (!this.#disposed) this.#onError(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    // Unwatched before registration completed; drop the answer.
    if (!this.#watched.has(query.cacheKey)) return;
    this.#applyRows(reply.rows);
    this.#results.set(query.cacheKey, reply.ids);
    this.engine.notify();
  }

  /** Fire-and-forget request; failures go to `onError`. */
  #send(body: WorkerRequestBody): void {
    void this.#transport.request(body).catch((error: unknown) => {
      if (this.#disposed) return;
      this.#onError(error instanceof Error ? error : new Error(String(error)));
    });
  }

  readonly #onPush = (push: WorkerPush): void => {
    if (push.push === "wire") {
      for (const listener of [...this.#wireListeners]) listener(push.event);
      return;
    }
    this.#applyStatus(push.status);
    this.#applyDelta(push);
    this.engine.notify();
    // `change === null` is a status-only push (`setOnline`); nothing to forward.
    if (push.change !== null) {
      for (const listener of [...this.#changeListeners]) listener(push.change);
    }
  };

  /** Updates cached `status()`; notifies only on an actual change. */
  #applyStatus(status: SyncStatus): void {
    if (this.#status !== undefined && sameStatus(this.#status, status)) return;
    this.#status = status;
    for (const listener of [...this.#statusListeners]) listener();
  }

  #applyDelta(delta: WorkerDeltaPush): void {
    for (const key of delta.removed) this.rows.delete(key);
    this.#applyRows(delta.rows);
    for (const [cacheKey, ids] of delta.results) {
      if (this.#watched.has(cacheKey)) this.#results.set(cacheKey, ids);
    }
  }

  /**
   * Incoming rows keyed `${tableName}\0${rowUid}`. `_weft_rev` is monotone:
   * out-of-order or duplicate delivery must not regress a row.
   */
  #applyRows(incoming: readonly LocalRow[]): void {
    for (const row of incoming) {
      const key = `${row.tableName}\0${row.rowUid}`;
      const existing = this.rows.get(key);
      if (existing !== undefined && existing.rev > row.rev) continue;
      this.rows.set(key, row);
    }
  }

  readonly #debugApi: WeftDebug = {
    inspect: async () => {
      const value = await this.#transport.request({ type: "inspect" });
      return value as DebugSnapshot;
    },
    observeInspect: (listener) => {
      let seq = 0;
      const unsubscribe = this.subscribeStatus(() => {
        const n = ++seq;
        void this.#debugApi.inspect().then((snapshot) => {
          if (n !== seq) return;
          listener(snapshot);
        });
      });
      return { unsubscribe };
    },
    wireLog: async () => {
      const value = await this.#transport.request({ type: "wireLog" });
      return value as readonly DebugWireEvent[];
    },
    observeWire: (listener) => {
      this.#wireListeners.add(listener);
      return {
        unsubscribe: () => {
          this.#wireListeners.delete(listener);
        },
      };
    },
  };
}

function defaultOnError(error: Error): void {
  console.error("weftdb: the storage worker reported a failure with no caller to tell", error);
}

function sameStatus(left: SyncStatus, right: SyncStatus): boolean {
  return (
    left.started === right.started &&
    left.online === right.online &&
    left.sessionEstablished === right.sessionEstablished &&
    left.pendingIntentCount === right.pendingIntentCount &&
    left.awaitingVisibilityCount === right.awaitingVisibilityCount &&
    left.resyncRequired === right.resyncRequired &&
    left.blockedClock === right.blockedClock &&
    left.writerPaused === right.writerPaused &&
    left.clientTransactionOpen === right.clientTransactionOpen &&
    left.writesWaitingOnClientTransaction === right.writesWaitingOnClientTransaction &&
    left.quarantinedCount === right.quarantinedCount &&
    left.cursor === right.cursor &&
    left.epoch === right.epoch &&
    left.schemaGeneration === right.schemaGeneration &&
    left.writerId === right.writerId &&
    sameStrings(left.outstandingPhases, right.outstandingPhases)
  );
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
