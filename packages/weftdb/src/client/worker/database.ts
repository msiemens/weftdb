/**
 * Shares one `DatabaseHost` across connected tabs.
 *
 * Protocol answers (`status`, quarantine, intent) are forwarded, not
 * recomputed. This file owns fan-out: tab connections, aggregated
 * per-query watch refcounts, and turning one `observeChanges` into one
 * delta broadcast.
 */
import type { DatabaseHost } from "../host.ts";
import type { RowUid, TableName } from "../../core/protocol/index.ts";
import type { SchemaArtifactHash } from "../schema.ts";
import { joinKey } from "../../core/shared/index.ts";
import { reactiveSqlQuery, type LocalRow, type ReactiveSqlQuery } from "../query/index.ts";
import type { RowSource } from "../query/index.ts";
import type { CompiledQuery } from "../query/index.ts";
import { MutationError, type ChangeSet } from "../api.ts";
import { createSerialQueue, type SerialQueue } from "../shared/serial-queue.ts";
import {
  ARTIFACT_MISMATCH_ERROR_NAME,
  type Endpoint,
  type WireCause,
  type WorkerDeltaPush,
  type WorkerRequest,
  type WorkerResponseValue,
  type WorkerWatchResult,
  type WorkerWirePush,
} from "./transport.ts";

export interface SharedDatabaseOptions {
  readonly host: DatabaseHost;
  readonly rows: RowSource;
  /** The schema this database was opened under; checked against every tab's `hydrate`. */
  readonly artifactHash: SchemaArtifactHash;
  /** After the last connected tab disconnects. */
  readonly onIdle?: () => void;
  /**
   * Applies an `auth` token to this database's transport credential.
   * Owned by `startWeftWorker`. When absent, `auth` is refused outright.
   */
  readonly setCredential?: (token: string | null) => Promise<void>;
}

export function shareDatabase(options: SharedDatabaseOptions): SharedDatabase {
  return new SharedDatabase(options);
}

interface HostConnection {
  readonly port: Endpoint;
  readonly listener: (event: MessageEvent) => void;
  /** cacheKey → local registrations this connection holds, so `disconnect` can release them all. */
  readonly watching: Map<string, number>;
}

interface WatchedQuery {
  readonly query: ReactiveSqlQuery;
  refs: number;
}

const NO_IDS: readonly RowUid[] = [];

export class SharedDatabase {
  readonly #host: DatabaseHost;
  readonly #rows: RowSource;
  readonly #artifactHash: SchemaArtifactHash;
  readonly #onIdle: (() => void) | undefined;
  readonly #setCredential: ((token: string | null) => Promise<void>) | undefined;
  readonly #connections = new Set<HostConnection>();
  /** Registrations keyed by `ReactiveSqlQuery.cacheKey`. */
  readonly #watched = new Map<string, WatchedQuery>();
  /** `${tableName}\0${rowUid}` keys in the last broadcast, to compute `removed`. */
  #knownRowKeys = new Set<string>();
  readonly #unobserve: () => void;
  readonly #unobserveWire: (() => void) | undefined;
  #serving = true;
  #idle = false;
  /** Last-broadcast `SyncStatus` JSON, so the post-request check fires only on a real change. */
  #lastStatusJson: string | undefined;
  /**
   * Connection that opened the current client transaction. Apply/commit/query
   * are that tab only. A second begin waits on write exclusion rather than
   * racing. Disconnect of the owner rolls the SQL txn back so the lock is
   * not leaked.
   */
  #txnOwner: HostConnection | null = null;
  /**
   * `#broadcast` is fire-and-forget from `observeChanges` and from
   * `#broadcastStatusIfChanged`, so overlapping calls are tail-chained to
   * keep a slower earlier broadcast from overwriting a faster later one.
   */
  readonly #broadcastQueue: SerialQueue = createSerialQueue();

  constructor(options: SharedDatabaseOptions) {
    this.#host = options.host;
    this.#rows = options.rows;
    this.#artifactHash = options.artifactHash;
    this.#onIdle = options.onIdle;
    this.#setCredential = options.setCredential;
    // Seed so the first post-request check after a no-op does not broadcast.
    this.#lastStatusJson = JSON.stringify(options.host.status());
    this.#unobserve = options.host.observeChanges((change) => {
      void this.#broadcastQueue.run(() => this.#broadcast(change));
    });
    const debug = options.host.debug;
    this.#unobserveWire =
      debug === undefined ? undefined : debug.observeWire((event) => this.#pushWire(event)).unsubscribe;
  }

  get connections(): number {
    return this.#connections.size;
  }

  get watching(): readonly string[] {
    return [...this.#watched.keys()];
  }

  connect(port: Endpoint, replay: readonly WorkerRequest[] = []): void {
    if (!this.#serving) return;
    const listener = (event: MessageEvent): void => {
      this.#accept(connection, event.data as unknown);
    };
    const connection: HostConnection = { port, listener, watching: new Map() };
    this.#connections.add(connection);
    port.addEventListener("message", listener);
    port.start?.();
    for (const request of replay) this.#accept(connection, request);
  }

  /**
   * Detaches every connection and stops watching. Does not stop the
   * `DatabaseHost`: that lifecycle belongs to `router.ts`; the same host
   * outlives any one `SharedDatabase`.
   */
  stop(): void {
    this.#serving = false;
    this.#unobserve();
    this.#unobserveWire?.();
    for (const connection of [...this.#connections]) this.#drop(connection);
    this.#watched.clear();
  }

  #accept(connection: HostConnection, message: unknown): void {
    if (!this.#serving) return;
    if (typeof message !== "object" || message === null || typeof (message as WorkerRequest).id !== "number") return;
    const request = message as WorkerRequest;
    void Promise.resolve()
      .then(() => this.#handle(connection, request))
      .then(
        (value) => {
          this.#post(connection, { id: request.id, ok: true, value });
        },
        (error: unknown) => {
          const causes = causeChain(error);
          this.#post(connection, {
            id: request.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            ...(causes.length === 0 ? {} : { errorCauses: causes }),
            ...(error instanceof Error && typeof error.stack === "string" ? { errorStack: error.stack } : {}),
            ...(error instanceof MutationError
              ? { errorName: "MutationError", refusal: error.refusal }
              : error instanceof Error && error.name !== "Error"
                ? { errorName: error.name }
                : {}),
          });
        },
      )
      .then(() => {
        // Tab-side `status()` is a cache whose only refresh is a push.
        // Connectivity-only requests (`setOnline`) emit no `observeChanges`.
        this.#broadcastStatusIfChanged();
        if (!this.#idle) return;
        this.#idle = false;
        this.#onIdle?.();
      });
  }

  #handle(connection: HostConnection, request: WorkerRequest): Promise<WorkerResponseValue> | WorkerResponseValue {
    switch (request.type) {
      case "hydrate":
        this.#requireMatchingSchema(request.artifactHash);
        return {
          status: this.#host.status(),
          debug: this.#host.debug !== undefined,
          ...(this.#host.installationId === undefined ? {} : { installationId: this.#host.installationId }),
        };
      case "auth": {
        const apply = this.#setCredential;
        if (apply === undefined) {
          throw new Error("auth: this worker was started without a credential sink, so a token cannot be applied");
        }
        return apply(request.token).then(() => null);
      }
      case "mutate":
        return this.#host.mutate(request.intent);
      case "resolveQuarantined":
        return this.#host.resolveQuarantined(request.quarantineId, request.decision).then(() => null);
      case "wake":
        return this.#host.wake().then(() => null);
      case "setOnline":
        return this.#host.setOnline(request.online).then(() => null);
      case "watch":
        return this.#watch(connection, request.cacheKey, request.tableName, request.query);
      case "unwatch":
        this.#unwatch(connection, request.cacheKey);
        return null;
      case "once":
        return this.#once(request.tableName, request.query);
      case "disconnect":
        return this.#disconnect(connection);
      case "listQuarantine":
        return this.#host.listQuarantine();
      case "intentStatus":
        return this.#host.intentStatus(request.handle);
      case "transactBegin":
        return this.#beginTxn(connection);
      case "transactApply":
        this.#requireTxnOwner(connection);
        return this.#host.applyClientTransaction(request.op);
      case "transactQuery":
        this.#requireTxnOwner(connection);
        return this.#host.queryClientTransaction(request.table, request.rowUid);
      case "transactSelect":
        this.#requireTxnOwner(connection);
        return this.#host.queryClientTransactionMatches(request.query);
      case "transactCommit":
        return this.#commitTxn(connection);
      case "transactRollback":
        return this.#rollbackTxn(connection);
      case "inspect":
        return this.#requireDebug().inspect();
      case "wireLog":
        return this.#requireDebug().wireLog();
      case "undeclared":
        return this.#requireDebug().undeclared();
    }
  }

  #requireDebug() {
    const debug = this.#host.debug;
    if (debug === undefined) throw new Error("debug is not enabled");
    return debug;
  }

  #requireMatchingSchema(presented: SchemaArtifactHash): void {
    if (presented === this.#artifactHash) return;
    const mismatch = new Error(
      `this tab and its worker were built from different schema artifacts (${presented} vs ${this.#artifactHash})`,
    );
    mismatch.name = ARTIFACT_MISMATCH_ERROR_NAME;
    throw mismatch;
  }

  async #beginTxn(connection: HostConnection): Promise<WorkerResponseValue> {
    const begun = await this.#host.beginClientTransaction();
    // Begin holds the write lock before this tab is recorded as owner. A
    // disconnect in that window would otherwise leave the lock held.
    if (!this.#connections.has(connection)) {
      await this.#host.rollbackClientTransaction();
      throw new Error("the tab disconnected before the client transaction began");
    }
    this.#txnOwner = connection;
    return begun;
  }

  async #commitTxn(connection: HostConnection): Promise<WorkerResponseValue> {
    this.#requireTxnOwner(connection);
    try {
      return await this.#host.commitClientTransaction();
    } finally {
      this.#txnOwner = null;
    }
  }

  async #rollbackTxn(connection: HostConnection): Promise<null> {
    this.#requireTxnOwner(connection);
    this.#txnOwner = null;
    await this.#host.rollbackClientTransaction();
    return null;
  }

  #requireTxnOwner(connection: HostConnection): void {
    if (this.#txnOwner !== connection) {
      throw new Error("this connection does not own the open client transaction");
    }
  }

  #disconnect(connection: HostConnection): Promise<null> | null {
    if (!this.#connections.has(connection)) return null;
    const owned = this.#txnOwner === connection;
    if (owned) this.#txnOwner = null;
    for (const [cacheKey, count] of connection.watching) {
      for (let index = 0; index < count; index += 1) this.#release(cacheKey);
    }
    this.#drop(connection);
    if (!owned) return null;
    // Owner gone: abort rather than leave the write lock held for a tab
    // that can never commit.
    return this.#host.rollbackClientTransaction().then(() => null);
  }

  /** Stops listening on a port and forgets it. The port is the tab's to close. */
  #drop(connection: HostConnection): void {
    if (this.#txnOwner === connection) {
      this.#txnOwner = null;
      void this.#host.rollbackClientTransaction();
    }
    this.#connections.delete(connection);
    connection.watching.clear();
    connection.port.removeEventListener("message", connection.listener);
    if (this.#serving && this.#connections.size === 0) this.#idle = true;
  }

  async #watch(
    connection: HostConnection,
    cacheKey: string,
    tableName: TableName,
    compiled: CompiledQuery,
  ): Promise<WorkerWatchResult> {
    const existing = this.#watched.get(cacheKey);
    const query: ReactiveSqlQuery = existing?.query ?? reactiveSqlQuery({ tableName, query: compiled });
    if (existing !== undefined) existing.refs += 1;
    else this.#watched.set(cacheKey, { query, refs: 1 });
    connection.watching.set(cacheKey, (connection.watching.get(cacheKey) ?? 0) + 1);

    const ids = await this.#rows.select(query);
    const fetched = ids.length === 0 ? new Map<RowUid, LocalRow>() : await this.#rows.fetch(tableName, ids);
    for (const key of fetched.keys()) this.#knownRowKeys.add(joinKey(tableName, key));
    return { ids, rows: [...fetched.values()] };
  }

  async #once(tableName: TableName, compiled: CompiledQuery): Promise<WorkerWatchResult> {
    const query = reactiveSqlQuery({ tableName, query: compiled });
    const ids = await this.#rows.select(query);
    const fetched = ids.length === 0 ? new Map<RowUid, LocalRow>() : await this.#rows.fetch(tableName, ids);
    return { ids, rows: [...fetched.values()] };
  }

  #unwatch(connection: HostConnection, cacheKey: string): void {
    const held = connection.watching.get(cacheKey) ?? 0;
    if (held === 0) return;
    if (held === 1) connection.watching.delete(cacheKey);
    else connection.watching.set(cacheKey, held - 1);
    this.#release(cacheKey);
  }

  #release(cacheKey: string): void {
    const entry = this.#watched.get(cacheKey);
    if (entry === undefined) return;
    entry.refs -= 1;
    if (entry.refs <= 0) this.#watched.delete(cacheKey);
  }

  /**
   * `change` is a committed `ChangeSet` from `observeChanges`, or `null` from
   * `#broadcastStatusIfChanged` (status moved with no commit). Either way
   * every watched query is refetched: `change` is a protocol-level row/field
   * diff, not "which compiled SQL now matches which rows".
   */
  async #broadcast(change: ChangeSet | null): Promise<void> {
    const byTable = new Map<TableName, RowUid[]>();
    const resultsByQuery = new Map<string, readonly RowUid[]>();

    for (const [cacheKey, entry] of this.#watched) {
      const ids = await this.#rows.select(entry.query);
      resultsByQuery.set(cacheKey, ids);
      const bucket = byTable.get(entry.query.tableName) ?? [];
      bucket.push(...ids);
      byTable.set(entry.query.tableName, bucket);
    }

    const allRows = new Map<string, LocalRow>();
    for (const [tableName, ids] of byTable) {
      if (ids.length === 0) continue;
      const fetched = await this.#rows.fetch(tableName, ids);
      for (const [rowUid, row] of fetched) allRows.set(joinKey(tableName, rowUid), row);
    }

    const nextKnownKeys = new Set(allRows.keys());
    const removed = [...this.#knownRowKeys].filter((key) => !nextKnownKeys.has(key));
    this.#knownRowKeys = nextKnownKeys;

    const rows = [...allRows.values()];
    const status = this.#host.status();
    this.#lastStatusJson = JSON.stringify(status);
    for (const connection of [...this.#connections]) {
      const results: (readonly [string, readonly RowUid[]])[] = [];
      for (const cacheKey of connection.watching.keys()) {
        results.push([cacheKey, resultsByQuery.get(cacheKey) ?? NO_IDS]);
      }
      const push: WorkerDeltaPush = { push: "delta", status, change, rows, removed, results };
      this.#post(connection, push);
    }
  }

  #broadcastStatusIfChanged(): void {
    const json = JSON.stringify(this.#host.status());
    if (json === this.#lastStatusJson) return;
    void this.#broadcastQueue.run(() => this.#broadcast(null));
  }

  #pushWire(event: WorkerWirePush["event"]): void {
    const push: WorkerWirePush = { push: "wire", event };
    for (const connection of [...this.#connections]) this.#post(connection, push);
  }

  #post(connection: HostConnection, message: unknown): void {
    if (!this.#serving) return;
    connection.port.postMessage(message);
  }
}

/** Depth cap: a cause cycle would otherwise never terminate. */
const MAX_CAUSE_DEPTH = 8;

/**
 * The `cause` chain below an error, outermost first.
 *
 * A worker's console reaches no page, so a tab that receives only the
 * outermost message is told a commit failed and nothing about why.
 */
function causeChain(error: unknown): readonly WireCause[] {
  const chain: WireCause[] = [];
  let cursor: unknown = error instanceof Error ? error.cause : undefined;
  const seen = new Set<unknown>();
  while (cursor !== undefined && cursor !== null && chain.length < MAX_CAUSE_DEPTH) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    if (cursor instanceof Error) {
      chain.push(
        cursor.name === "Error" ? { message: cursor.message } : { message: cursor.message, name: cursor.name },
      );
      cursor = cursor.cause;
      continue;
    }
    chain.push({ message: describeCause(cursor) });
    break;
  }
  return chain;
}

/** A `cause` need not be an `Error`; anything may be thrown. */
function describeCause(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return JSON.stringify(value) ?? "a cause that does not serialise";
}
