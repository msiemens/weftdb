/**
 * Query-layer exports. Named exports only, matching `client/index.ts`: a
 * generated or hand-written hook imports a fixed list, not whatever these
 * files happen to export today.
 */

export type { RowSource, QueryContext, ExternalStore } from "./source.ts";
export { useWeftQuerySnapshot, mapExternalStore, observedStore } from "./source.ts";

export type {
  IncludedRow,
  IncludeMap,
  IncludeRelationship,
  IncludeTable,
  IncludeTables,
  IncludeValue,
  NarrowFor,
  SchemaTypes,
  StrictInclude,
  WatchOptions,
} from "./include.ts";
export { watchWithIncludes } from "./include.ts";

// Branded `FieldName`/`TableName` key `MaterializedRow` and `QueryKey`;
// anything reading those shapes needs them beside the row types.
export type { FieldName, TableName } from "../../core/protocol/index.ts";

export type {
  LocalRow,
  MaterializedRow,
  QueryDelta,
  QuerySnapshot,
  ReactiveSqlQuery,
  RowSelect,
} from "./subscriptions.ts";
export {
  reactiveSqlQuery,
  RowIdentityCache,
  SubscriptionEngine,
  executorRowSelect,
  compiledRowUidStatement,
} from "./subscriptions.ts";

export type { RowUidQuery } from "./kysely.ts";
export { LIVENESS_STATE_COLUMN, compileOnlyKysely, compileOnlyKyselyWithDefaults } from "./kysely.ts";
export { weftDecodeError, weftField, type WeftFieldKind } from "./decode.ts";

export type { CompiledQuery } from "./compiled.ts";
export { queryCacheKey } from "./compiled.ts";
