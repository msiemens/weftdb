import type {
  AttemptNo,
  DeviceTxnSeq,
  FieldAddress,
  RowAddress,
  ScopeId,
  StringKeyed,
  WriterId,
} from "../protocol/index.ts";
import { joinKey, KEY_SEP } from "../shared/index.ts";

// Every relay key is scope-prefixed: `RelayState` holds all scopes in one
// set of maps. §2.14 records also include `scopeId`, so scope is recoverable
// without decoding the key, which is how `entriesInScope` reads it. Joining
// is from `core/shared` so relay and client cannot diverge on escaping;
// what each side keys BY stays its own.

export const scopeKey = (scopeId: ScopeId): string => scopeId;

export const writerKey = (scopeId: ScopeId, writerId: WriterId): string => joinKey(scopeId, writerId);

export const rowKey = (scopeId: ScopeId, row: RowAddress): string => joinKey(scopeId, row.table, row.rowUid);

export const fieldKey = (scopeId: ScopeId, field: FieldAddress): string =>
  joinKey(scopeId, field.table, field.rowUid, field.field);

export const receiptKey = (
  scopeId: ScopeId,
  writerId: WriterId,
  deviceTxnSeq: DeviceTxnSeq,
  attemptNo: AttemptNo,
): string => joinKey(scopeId, writerId, deviceTxnSeq, attemptNo);

/** Every receipt key of one writer, for §3.11 GC and §3.13's slot scan. */
export const receiptPrefix = (scopeId: ScopeId, writerId: WriterId): string =>
  `${joinKey(scopeId, writerId)}${KEY_SEP}`;

export function entriesInScope<T extends { readonly scopeId: ScopeId }>(
  map: StringKeyed<T>,
  scopeId: ScopeId,
): readonly (readonly [string, T])[] {
  return Object.entries(map).filter(([, v]) => v.scopeId === scopeId);
}
