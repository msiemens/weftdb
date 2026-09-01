import type { ClientTransaction, CreateCommit, MutationCommit, RowUid, WeftDatabase } from "weftdb/client";
import type { AppSchema } from "./client.ts";

export function createMessages(
  db: WeftDatabase<AppSchema>,
  openingFields: Partial<AppSchema["messages"]["row"]> & Pick<AppSchema["messages"]["row"], "body" | "device" | "author" | "created">,
): Promise<CreateCommit>;
export function createMessages(
  tx: ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["messages"]["row"]> & Pick<AppSchema["messages"]["row"], "body" | "device" | "author" | "created">,
): Promise<RowUid>;
export function createMessages(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["messages"]["row"]> & Pick<AppSchema["messages"]["row"], "body" | "device" | "author" | "created">,
): Promise<CreateCommit | RowUid> {
  return db.create("messages", openingFields);
}

export function createDevices(
  db: WeftDatabase<AppSchema>,
  openingFields: Partial<AppSchema["devices"]["row"]> & Pick<AppSchema["devices"]["row"], "device_id" | "label" | "last_seen">,
): Promise<CreateCommit>;
export function createDevices(
  tx: ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["devices"]["row"]> & Pick<AppSchema["devices"]["row"], "device_id" | "label" | "last_seen">,
): Promise<RowUid>;
export function createDevices(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["devices"]["row"]> & Pick<AppSchema["devices"]["row"], "device_id" | "label" | "last_seen">,
): Promise<CreateCommit | RowUid> {
  return db.create("devices", openingFields);
}

export type DevicesSettableField = "label" | "last_seen";

export function setDevices<F extends DevicesSettableField>(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["devices"]["row"][F],
): Promise<MutationCommit>;
export function setDevices<F extends DevicesSettableField>(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["devices"]["row"][F],
): Promise<void>;
export function setDevices<F extends DevicesSettableField>(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["devices"]["row"][F],
): Promise<MutationCommit | void> {
  return db.set("devices", rowUid, field, value);
}

export function updateDevices(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["devices"]["row"], DevicesSettableField>>,
): Promise<MutationCommit>;
export function updateDevices(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["devices"]["row"], DevicesSettableField>>,
): Promise<void>;
export function updateDevices(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["devices"]["row"], DevicesSettableField>>,
): Promise<MutationCommit | void> {
  return db.update("devices", rowUid, fields);
}

export function deleteDevices(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit>;
export function deleteDevices(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<void>;
export function deleteDevices(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit | void> {
  return db.delete("devices", rowUid);
}

export function restoreDevices(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit>;
export function restoreDevices(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<void>;
export function restoreDevices(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit | void> {
  return db.restore("devices", rowUid);
}
