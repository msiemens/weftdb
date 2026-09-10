/**
 * Tab<->worker wire types and request/response transport.
 *
 * Transport only. Payloads are already schema-decorated; this file
 * forwards them. `database.ts` and `mirror.ts` give them meaning.
 */
import type {
  LocalMutationCommit,
  LocalMutationIntent,
  LocalMutationOp,
  QuarantineDecision,
} from "../../core/client/index.ts";
import type { InstallationId, RowUid, TableName } from "../../core/protocol/index.ts";
import type { SchemaArtifactHash } from "../schema.ts";
import {
  MutationError,
  type ChangeSet,
  type IntentHandle,
  type IntentStatus,
  type MutationRefusal,
  type QuarantineEntry,
  type SyncStatus,
} from "../api.ts";
import type { CompiledQuery } from "../query/index.ts";
import type { LocalRow } from "../query/index.ts";
import type {
  ClientTxnApplyResult,
  ClientTxnBeginResult,
  ClientTxnCommitResult,
  ClientTxnPreviewRow,
} from "../runtime.ts";
import type { DebugSnapshot, DebugUndeclaredValue, DebugWireEvent } from "../debug.ts";

/** Error name for schema artifact hash mismatch in `hydrate` rejection. */
export const ARTIFACT_MISMATCH_ERROR_NAME = "ArtifactMismatch";

// ===========================================================================
// 1. The endpoint this transport runs over
// ===========================================================================

/**
 * Channel under the request/response transport: a browser `MessagePort` or
 * one end of a `node:worker_threads` `MessageChannel` in a test.
 */
export interface Endpoint {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  /** Required before a queued `MessagePort` delivers. */
  start?(): void;
  close?(): void;
}

// ===========================================================================
// 2. Requests, tab -> host
// ===========================================================================

/**
 * First message on every connection. The rest queue until the database
 * exists (`router.ts` may still be opening it). Reply seeds `status()`
 * before any push; the shared `ClientRuntime` is started once, not per tab.
 */
interface HydrateRequest {
  readonly type: "hydrate";
  readonly namespace: string;
  readonly scopeId: string;
  /** This tab's build; checked against the schema the worker was started with. */
  readonly artifactHash: SchemaArtifactHash;
}

/** §7.13, forwarded to `DatabaseHost.mutate`. */
interface MutateRequest {
  readonly type: "mutate";
  readonly intent: LocalMutationIntent;
}

/** §3.16, forwarded to `DatabaseHost.resolveQuarantined`. */
interface ResolveQuarantinedRequest {
  readonly type: "resolveQuarantined";
  readonly quarantineId: string;
  readonly decision: QuarantineDecision;
}

/** `DatabaseHost.wake`. */
interface WakeRequest {
  readonly type: "wake";
}

/** `DatabaseHost.setOnline`. */
interface SetOnlineRequest {
  readonly type: "setOnline";
  readonly online: boolean;
}

/**
 * Registers a reactive query. `query` must select `_weft_row_uid` and
 * constrain the visible liveness column (`reactiveSqlQuery` enforces both).
 * `tableName` names the `LocalRow`s this `cacheKey`'s answers describe.
 */
interface WatchRequest {
  readonly type: "watch";
  readonly cacheKey: string;
  readonly tableName: TableName;
  readonly query: CompiledQuery;
}

interface UnwatchRequest {
  readonly type: "unwatch";
  readonly cacheKey: string;
}

/** One-shot read: like `watch`, but registers nothing. */
interface OnceRequest {
  readonly type: "once";
  readonly tableName: TableName;
  readonly query: CompiledQuery;
}

/**
 * Releases this connection's watch registrations. A `MessagePort` does not
 * reliably announce close, so the tab must say so itself.
 */
interface DisconnectRequest {
  readonly type: "disconnect";
}

/**
 * §7.11 conflict inbox. Request/response because entries are large, unlike
 * `quarantinedCount` on every delta. Answers `listQuarantine` verbatim.
 */
interface ListQuarantineRequest {
  readonly type: "listQuarantine";
}

/**
 * §2.12. Lookup by `handle.logicalIntentId`, never the local record id,
 * which §3.17 replaces on writer migration.
 */
interface IntentStatusRequest {
  readonly type: "intentStatus";
  readonly handle: IntentHandle;
}

/**
 * Replaces the worker's sync-session credential. A worker cannot read
 * `localStorage`, so a tab must send the token. Last token wins (refresh,
 * not identity reconciliation). `null` is sign-out, not "leave it alone".
 */
interface AuthRequest {
  readonly type: "auth";
  readonly token: string | null;
}

/** Opens a client transaction on the worker's write connection. */
interface TransactBeginRequest {
  readonly type: "transactBegin";
}

/** Appends one op to the open client transaction and previews domain columns. */
interface TransactApplyRequest {
  readonly type: "transactApply";
  readonly op: LocalMutationOp;
}

/** Snapshot-by-uid on the write connection, including uncommitted ops. */
interface TransactQueryRequest {
  readonly type: "transactQuery";
  readonly table: TableName;
  readonly rowUid: RowUid;
}

/** Matching row uids over the write connection, seeing this transaction's own ops. */
interface TransactSelectRequest {
  readonly type: "transactSelect";
  readonly query: CompiledQuery;
}

interface TransactCommitRequest {
  readonly type: "transactCommit";
}

interface TransactRollbackRequest {
  readonly type: "transactRollback";
}

/** `WeftDebug.inspect`, forwarded to the runtime that owns state. */
interface InspectRequest {
  readonly type: "inspect";
}

/** `WeftDebug.wireLog`, the envelope ring at the runtime owner. */
interface WireLogRequest {
  readonly type: "wireLog";
}

/** `WeftDebug.undeclared`, forwarded to the runtime that owns state. */
interface UndeclaredRequest {
  readonly type: "undeclared";
}

export type WorkerRequestBody =
  | AuthRequest
  | HydrateRequest
  | MutateRequest
  | ResolveQuarantinedRequest
  | WakeRequest
  | SetOnlineRequest
  | WatchRequest
  | UnwatchRequest
  | OnceRequest
  | DisconnectRequest
  | ListQuarantineRequest
  | IntentStatusRequest
  | TransactBeginRequest
  | TransactApplyRequest
  | TransactQueryRequest
  | TransactSelectRequest
  | TransactCommitRequest
  | TransactRollbackRequest
  | InspectRequest
  | WireLogRequest
  | UndeclaredRequest;

/** Request body plus the correlation id `WorkerPortTransport` assigns. */
export type WorkerRequest = WorkerRequestBody & { readonly id: number };

// ===========================================================================
// 3. Response values, per request type
// ===========================================================================

export interface WorkerHydrated {
  readonly status: SyncStatus;
  /** True when the worker runtime was opened with `debug: true`. */
  readonly debug: boolean;
  /** `DatabaseHost.installationId`, forwarded once at hydrate. */
  readonly installationId?: InstallationId;
}

/** Answer to `watch` and `once`: current matches, decoded and ready to cache. */
export interface WorkerWatchResult {
  readonly ids: readonly RowUid[];
  readonly rows: readonly LocalRow[];
}

// `resolveQuarantined` / `wake` / `setOnline` / `unwatch` / `transactRollback`
// answer `null`; `mutate` answers `LocalMutationCommit | null`; `listQuarantine`
// and `intentStatus` answer the host's already-decorated types; `transactSelect`
// answers the matching row uids.
export type WorkerResponseValue =
  | WorkerHydrated
  | WorkerWatchResult
  | LocalMutationCommit
  | readonly QuarantineEntry[]
  | IntentStatus
  | ClientTxnBeginResult
  | ClientTxnApplyResult
  | ClientTxnCommitResult
  | ClientTxnPreviewRow
  | readonly RowUid[]
  | DebugSnapshot
  | readonly DebugWireEvent[]
  | readonly DebugUndeclaredValue[]
  | null;

export type WorkerResponse =
  | { readonly id: number; readonly ok: true; readonly value: WorkerResponseValue }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: string;
      readonly errorName?: string;
      /** The `cause` chain below `error`, outermost first. */
      readonly errorCauses?: readonly WireCause[];
      /** Where the error was actually thrown, inside the worker. */
      readonly errorStack?: string;
      readonly refusal?: MutationRefusal;
    };

export interface WireCause {
  readonly message: string;
  readonly name?: string;
}

// ===========================================================================
// 4. Pushes, host -> tab, unsolicited
// ===========================================================================

/**
 * One push of status, rows, and watched results so they cannot desync from
 * `change.revision`. `rows`/`removed` are the union across every query any
 * connection watches (mirrors ignore unrelated rows). `results` is
 * per-connection: only this connection's cache keys.
 *
 * `change` is the committed `ChangeSet`, or `null` for a connectivity-only
 * status push (`setOnline`) that emits no commit.
 */
export interface WorkerDeltaPush {
  readonly push: "delta";
  readonly status: SyncStatus;
  readonly change: ChangeSet | null;
  readonly rows: readonly LocalRow[];
  /** `${tableName}\0${rowUid}` keys no longer in any watch. */
  readonly removed: readonly string[];
  readonly results: readonly (readonly [string, readonly RowUid[]])[];
}

/** One envelope the worker runtime sent or received. */
export interface WorkerWirePush {
  readonly push: "wire";
  readonly event: DebugWireEvent;
}

export type WorkerPush = WorkerDeltaPush | WorkerWirePush;

export type WorkerMessage = WorkerResponse | WorkerPush;

export function isWorkerPush(message: WorkerMessage): message is WorkerPush {
  return "push" in message;
}

// ===========================================================================
// 5. The transport: request/response correlation, and pushes fanned out
// ===========================================================================

export interface WorkerPortTransportOptions {
  /** Milliseconds before an unanswered request is rejected. */
  readonly deadlineMs?: number;
}

const REQUEST_DEADLINE_MS = 20_000;

/**
 * Correlates each request `id` to one `WorkerResponse`. Anything else on
 * the port is a `WorkerPush`. Timeout is the only peer-gone signal: a
 * `MessagePort` announces neither close, so a timeout also fires `onClosed`.
 */
export class WorkerPortTransport {
  readonly #endpoint: Endpoint;
  #nextId = 1;
  readonly #pending = new Map<
    number,
    {
      readonly resolve: (value: WorkerResponseValue) => void;
      readonly reject: (error: Error) => void;
      readonly deadline: ReturnType<typeof setTimeout>;
    }
  >();
  readonly #pushHandlers = new Set<(push: WorkerPush) => void>();
  readonly #closedHandlers = new Set<() => void>();
  readonly #deadlineMs: number;
  #closed = false;

  constructor(endpoint: Endpoint, options: WorkerPortTransportOptions = {}) {
    this.#endpoint = endpoint;
    this.#deadlineMs = options.deadlineMs ?? REQUEST_DEADLINE_MS;
    this.#endpoint.addEventListener("message", this.#onMessage);
    this.#endpoint.start?.();
  }

  request(body: WorkerRequestBody): Promise<WorkerResponseValue> {
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        this.#giveUpOn(id);
      }, this.#deadlineMs);
      this.#pending.set(id, { resolve, reject, deadline });
      this.#endpoint.postMessage({ ...body, id } satisfies WorkerRequest);
    });
  }

  onPush(handler: (push: WorkerPush) => void): () => void {
    this.#pushHandlers.add(handler);
    return () => {
      this.#pushHandlers.delete(handler);
    };
  }

  onClosed(handler: () => void): void {
    this.#closedHandlers.add(handler);
  }

  /** Rejects outstanding requests and stops listening. The endpoint is the caller's to close. */
  dispose(reason = "worker transport disposed"): void {
    this.#endpoint.removeEventListener("message", this.#onMessage);
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.deadline);
      pending.reject(new Error(reason));
    }
    this.#pending.clear();
    this.#pushHandlers.clear();
    this.#closedHandlers.clear();
  }

  #giveUpOn(id: number): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    pending.reject(new Error(`the worker did not answer in ${String(this.#deadlineMs)}ms`));
    this.#announceClosed();
  }

  readonly #announceClosed = (): void => {
    if (this.#closed) return;
    this.#closed = true;
    for (const handler of [...this.#closedHandlers]) handler();
  };

  readonly #onMessage = (event: MessageEvent): void => {
    const message = event.data as WorkerMessage;
    if (isWorkerPush(message)) {
      for (const handler of [...this.#pushHandlers]) handler(message);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (pending === undefined) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.deadline);
    if (message.ok) pending.resolve(message.value);
    else
      pending.reject(named(message.error, message.errorName, message.refusal, message.errorCauses, message.errorStack));
  };
}

function named(
  message: string,
  name: string | undefined,
  refusal: MutationRefusal | undefined,
  causes: readonly WireCause[] | undefined,
  workerStack: string | undefined,
): Error {
  const cause = rebuildCause(causes);
  if (name === "MutationError" && isRefusal(refusal)) {
    const refused = new MutationError(refusal);
    if (cause !== undefined) refused.cause = cause;
    markWorkerOrigin(refused, workerStack);
    return refused;
  }
  const error = cause === undefined ? new Error(message) : new Error(message, { cause });
  if (name !== undefined) error.name = name;
  markWorkerOrigin(error, workerStack);
  return error;
}

/** `error.stack` from `new Error()` above names this function; `workerStack` names the worker call that threw. */
function markWorkerOrigin(error: Error, workerStack: string | undefined): void {
  if (workerStack === undefined) return;
  error.stack = `${workerStack}\n    (revived from the storage worker)`;
}

/** Rebuilds the chain innermost first, so each error becomes the next one's `cause`. */
function rebuildCause(causes: readonly WireCause[] | undefined): Error | undefined {
  if (causes === undefined || causes.length === 0) return undefined;
  let built: Error | undefined;
  for (let index = causes.length - 1; index >= 0; index -= 1) {
    const link = causes[index];
    const error = built === undefined ? new Error(link.message) : new Error(link.message, { cause: built });
    if (link.name !== undefined) error.name = link.name;
    built = error;
  }
  return built;
}

function isRefusal(value: unknown): value is MutationRefusal {
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  const kind = (value as { readonly kind: unknown }).kind;
  return (
    kind === "resync_required" ||
    kind === "blocked_clock" ||
    kind === "schema_violation" ||
    kind === "held_intent_limit" ||
    kind === "not_authorable" ||
    kind === "transaction_open" ||
    kind === "transaction_expired"
  );
}
