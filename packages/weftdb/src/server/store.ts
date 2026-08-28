import type { DeviceId, RowId, SchemaHash, ScopeId, SetOp, TableName, WeftOp } from "weftdb/core";

export interface ScopeState {
  serverSeq: number;
  tombstoneFloorSeq: number;
  schemaHash?: SchemaHash;
  schemaVersion?: number;
  /**
   * Which run of this scope's history a sequence number belongs to, minted when the scope is
   * first seen here. A device compares it against the one it holds and takes a snapshot when they
   * differ, because a sequence number means nothing across a server that lost what it had.
   */
  epoch: string;
}

export interface DeviceRecord {
  scopeId: ScopeId;
  deviceId: DeviceId;
  lastSeen: number;
}

export type StoreKey = string & { readonly __storeKey: unique symbol };

export function rowKey(op: Pick<WeftOp, "scopeId" | "tableName" | "rowId">): StoreKey {
  return `${op.scopeId}\0${op.tableName}\0${op.rowId}` as StoreKey;
}

export function fieldKey(op: Pick<SetOp, "scopeId" | "tableName" | "rowId" | "field">): StoreKey {
  return `${op.scopeId}\0${op.tableName}\0${op.rowId}\0${op.field}` as StoreKey;
}

export function isFieldForRow(key: StoreKey, scopeId: ScopeId, tableName: TableName, rowId: RowId): boolean {
  return key.startsWith(`${scopeId}\0${tableName}\0${rowId}\0`);
}

export function deviceKey(scopeId: ScopeId, deviceId: DeviceId): string {
  return `${scopeId}\0${deviceId}`;
}
