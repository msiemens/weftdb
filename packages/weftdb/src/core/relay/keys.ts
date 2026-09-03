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
// set of maps. §2.14 records also include `scopeId`. Joining is from
// `core/shared` so relay and client cannot diverge on escaping; what each
// side keys BY stays its own.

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

export function entriesInScope<T>(
  map: StringKeyed<T>,
  index: StringKeyed<ReadonlySet<string>>,
  scopeId: ScopeId,
): readonly (readonly [string, T])[] {
  const keys = index[scopeKey(scopeId)];
  if (keys === undefined) return [];
  const out: (readonly [string, T])[] = [];
  for (const key of keys) {
    const value = map[key];
    if (value !== undefined) out.push([key, value]);
  }
  return out;
}

export function deriveScopeIndex<T extends { readonly scopeId: ScopeId }>(
  map: StringKeyed<T>,
): StringKeyed<ReadonlySet<string>> {
  const index: Record<string, Set<string>> = {};
  for (const [key, value] of Object.entries(map)) {
    const sk = scopeKey(value.scopeId);
    (index[sk] ??= new Set()).add(key);
  }
  return index;
}

export function indexAdd(
  index: StringKeyed<ReadonlySet<string>>,
  scopeId: ScopeId,
  keys: ReadonlySet<string>,
): StringKeyed<ReadonlySet<string>> {
  if (keys.size === 0) return index;
  const sk = scopeKey(scopeId);
  const next = new Set(index[sk] ?? []);
  for (const key of keys) next.add(key);
  return { ...index, [sk]: next };
}

export function indexRemove(
  index: StringKeyed<ReadonlySet<string>>,
  scopeId: ScopeId,
  keys: ReadonlySet<string>,
): StringKeyed<ReadonlySet<string>> {
  const sk = scopeKey(scopeId);
  const existing = index[sk];
  if (existing === undefined || keys.size === 0) return index;
  const next = new Set(existing);
  for (const key of keys) next.delete(key);
  return { ...index, [sk]: next };
}
