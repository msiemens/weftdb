/**
 * Application-facing exports. Connector, storage, and transport internals stay
 * importable from their own modules but are not part of this surface.
 *
 * Named exports only: `export *` would make today's internals tomorrow's
 * public API without anyone choosing that.
 */

export { configureClient, WeftOpenError, type WeftClient } from "./open.ts";
export type { ClientConfig, OpenOptions } from "./host.ts";

export type { Temporal } from "@js-temporal/polyfill";

// `nodeSqlite` is omitted: re-exporting it would pull `node:sqlite` into every
// browser bundle. Import it from `client/storage/node`.
export { sqlite, type SqliteConnectorOptions } from "./connectors/sqlite.ts";
export { inProcess, type InProcessOptions } from "./connectors/in-process.ts";
// wa-sqlite loads dynamically on first open, so unused server bundles pull no WASM.
export { browserSqlite, type BrowserSqliteOptions } from "./connectors/browser.ts";
export { SecondRuntimeError, type RuntimeLock } from "./storage/runtime-lock.ts";

// Tab connector and worker entry belong here: a browser app needs both,
// and a deep import for either is a gap in this surface.
export {
  sharedWorker,
  workerEndpoint,
  type SharedWorkerConnectorOptions,
  type WorkerEndpoint,
  type WorkerEndpointConnectorOptions,
} from "./connectors/shared-worker.ts";
export { startWeftWorker, type StartWeftWorkerOptions, type WeftWorker, type WeftWorkerScope } from "./worker/index.ts";

export { websocket, http, type RelayTransport } from "./transport/relay.ts";
export { CredentialRejectedError, MissingCredentialError } from "./transport/socket.ts";
export { setWeftLogger, type WeftLogEvent, type WeftLogger, type WeftLogLevel } from "./log.ts";

// §4.10 can leave conflict markers in application-visible text.
export { hasConflictMarkers } from "./diff3.ts";

// `S.rank()`'s key algorithm: the demos' `weftdb-demo-shared/rank` ported to
// the library.
export {
  RANK_CORE_LIMIT,
  RANK_TIE_BREAK_SEPARATOR,
  rankAfterLast,
  rankBetween,
  ranksForAppend,
  ranksForInsertion,
  ranksForMove,
  ranksForNarrowedMove,
  rebalanceRanks,
  type MoveDirection,
  type RankChange,
  type RankInsertion,
  type Ranked,
} from "./rank.ts";

// A text editor over a synchronized field needs somewhere to hold an arriving
// value while the caret is in the box. Application-facing for the same reason
// `hasConflictMarkers` is.
export { Diff3EditorBuffer, type BufferedRemoteEdit } from "./editor.ts";

export type {
  ChangeCause,
  ChangeObserver,
  ChangeSet,
  ChangedRow,
  ClientTransaction,
  CreateCommit,
  DecisionRisk,
  IntentHandle,
  IntentStatus,
  MutationCommit,
  MutationRefusal,
  QuarantineEntry,
  QuarantineView,
  QuarantinedOpView,
  Subscription,
  SyncHealth,
  SyncStatus,
  TransactionResult,
  TransactOptions,
  WeftDatabase,
} from "./api.ts";
export { DEFAULT_CLIENT_TRANSACTION_MS, MutationError, sameSyncStatus } from "./api.ts";

export type {
  DebugCarrier,
  DebugClock,
  DebugCursor,
  DebugFieldDiff,
  DebugHeldIntent,
  DebugIdentity,
  DebugPendingTxn,
  DebugQuarantine,
  DebugRowLiveness,
  DebugSession,
  DebugSnapshot,
  DebugWireDirection,
  DebugWireEvent,
  DebugWireRecord,
  WeftDebug,
} from "./debug.ts";
export { DEFAULT_WIRE_LOG_LIMIT } from "./debug.ts";

export type { FieldCodec, FieldMergeMode, FieldOf, RowOf, SchemaDescriptor, SchemaShape, TableOf } from "./schema.ts";

export type {
  FieldRecord,
  Hlc,
  InstallationId,
  LivenessState,
  MutationOp,
  RowRecord,
  RowUid,
  ScopeId,
} from "../core/protocol/index.ts";

export type { QuarantineDecision, QuarantinedIntent, RecoveryClassification } from "../core/client/index.ts";
