/**
 * The `DatabaseHost`/`Connection` contract between `WeftDatabase` and its
 * storage, plus the `OpenOptions`, `Connector`, and `ClientConfig` shapes an
 * application opens one with.
 */

import type {
  LocalMutationCommit,
  LocalMutationIntent,
  LocalMutationOp,
  QuarantineDecision,
} from "../core/client/index.ts";
import type { InstallationId, RowUid, ScopeId, TableName } from "../core/protocol/index.ts";
import type {
  ClientTxnApplyResult,
  ClientTxnBeginResult,
  ClientTxnCommitResult,
  ClientTxnPreviewRow,
} from "./runtime.ts";
import type { CompiledQuery, QueryContext, RowSource } from "./query/index.ts";
import type { DatabaseIdentity } from "./storage/database-key.ts";
import type { SchemaDescriptor } from "./schema.ts";
import type { ChangeSet, IntentHandle, IntentStatus, QuarantineEntry, SyncStatus } from "./api.ts";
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

  /** §2.1 diagnostic identity, once durable state has loaded. */
  readonly installationId?: InstallationId;
}

/**
 * One database's runtime, as the deployment provides it.
 *
 * The worker layer returns a proxy over the tab's port; a test returns an
 * in-process bundle. `dispose` is called once, when the last handle opened
 * against this identity closes.
 */
export interface Connection {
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
  readonly online?: boolean;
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
