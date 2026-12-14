/**
 * What remains once the library and codegen have taken their parts: the
 * statements the page reads, the writes it makes, and the presence rule.
 *
 * Row types, decoders, watches and mutators come from `src/generated`, which
 * `weft generate` writes from the schema. The database, the worker holding it
 * and the sync session come from `openDemoDatabase`.
 *
 * Nothing here holds the database. A component reads it from `WeftProvider`
 * and passes it in, so no value in this module can be read before something
 * has subscribed to it.
 */

import { openDemoDatabase, type DemoDatabase, type DemoOpenOverrides } from "weftdb-demo-shared/open";
import { tabIdentity, type KeyValueStorage, type TabIdentity } from "weftdb-demo-shared/identity";
import type { RowUid, WeftDatabase } from "weftdb/client";
import type { ExternalStore } from "weftdb/client/query";
import { DEMO } from "./scope.ts";
import relayWorkerUrl from "./relay-worker.ts?sharedworker&url";
import storageWorkerUrl from "./storage-worker.ts?sharedworker&url";
import { configureClient, type AppSchema } from "./generated/client.ts";
import { watchDevices, watchMessages, type DevicesRow, type MessagesRow } from "./generated/hooks.ts";
import { createDevices, createMessages, updateDevices } from "./generated/mutators.ts";

export type { DevicesRow, MessagesRow };
export type ChatDatabase = WeftDatabase<AppSchema>;

/** How often a tab rewrites its own device record. */
export const HEARTBEAT_MS = 5_000;
/** How long after its last heartbeat a device still counts as connected. */
export const PRESENT_MS = 15_000;

/** A message as the log needs it, the generated row type plus what only the client knows. */
export interface MessageView extends MessagesRow {
  /** Local work no relay has acknowledged, read off `_weft_dirty` (§2.12). */
  readonly dirty: boolean;
  /** Written by this tab. */
  readonly mine: boolean;
}

/** A device record extended with what the row itself cannot say. */
export interface DeviceView extends DevicesRow {
  readonly here: boolean;
  readonly self: boolean;
}

// ===========================================================================
// Opening
// ===========================================================================

export interface WindowStorages {
  readonly sessionStorage: KeyValueStorage;
  readonly localStorage: KeyValueStorage;
}

export interface ChatApp {
  readonly identity: TabIdentity;
  readonly database: DemoDatabase<AppSchema>;
  readonly db: ChatDatabase;
}

/**
 * Opens this tab's database.
 *
 * The scope comes from local storage, so every tab of this browser joins the
 * same room while another visitor gets their own. The namespace comes from
 * session storage, so each tab is a database of its own, which is what puts a
 * second chip on the device strip when a second tab opens.
 */
export async function openChatApp(window: WindowStorages, overrides?: DemoOpenOverrides): Promise<ChatApp> {
  const identity = await tabIdentity(window.sessionStorage, window.localStorage, { demo: DEMO });
  const database = await openDemoDatabase<AppSchema>({
    configure: configureClient,
    identity,
    storageWorker: storageWorkerUrl,
    relayWorker: relayWorkerUrl,
    ...(overrides === undefined ? {} : { overrides }),
  });
  return { identity, database, db: database.db };
}

// ===========================================================================
// Statements
// ===========================================================================

/** The log, oldest first, which is the order the page reads in. */
export function messagesStore(db: ChatDatabase): ExternalStore<readonly MessagesRow[] | undefined> {
  return watchMessages(db.query, { query: (statement) => statement.orderBy("created") });
}

/**
 * The device strip. The `where` guards against a device row whose label has
 * not arrived yet, such as a create still crossing or a partial pull, which
 * would otherwise render as a nameless chip.
 *
 * The order is a total one over a key the row cannot change, because
 * `device_id` is `immutable` (§7.2) and refused after the transaction that
 * wrote it, so the strip holds still while heartbeats land. `last_seen` is
 * what every heartbeat rewrites, which makes it the one field a stable order
 * cannot read.
 */
export function devicesStore(db: ChatDatabase): ExternalStore<readonly DevicesRow[] | undefined> {
  return watchDevices(db.query, { query: (statement) => statement.where("label", "!=", "").orderBy("device_id") });
}

/** Messages this device holds unsettled intent for (§2.12). */
export function unsentMessagesStore(db: ChatDatabase): ExternalStore<readonly MessagesRow[] | undefined> {
  return watchMessages(db.query, { query: (statement) => statement.where("_weft_dirty", "!=", 0) });
}

/** Adds what only the client knows to a decoded message. */
export function messageView(row: MessagesRow, identity: TabIdentity, dirty: ReadonlySet<string>): MessageView {
  return {
    ...row,
    dirty: dirty.has(String(row.rowUid)),
    mine: row.device === identity.deviceId,
  };
}

/**
 * Who is in the room. A row whose last heartbeat is older than the window
 * reads as gone, which the row itself cannot say because it holds a time and
 * not a verdict.
 */
export function presence(rows: readonly DevicesRow[], identity: TabIdentity, nowMs: number): readonly DeviceView[] {
  const cutoff = nowMs - PRESENT_MS;
  return rows.map((row) => ({
    ...row,
    here: row.last_seen >= cutoff,
    self: row.device_id === identity.deviceId,
  }));
}

// ===========================================================================
// Writes
// ===========================================================================

/** Posts a message. Append-class rows take no update, so this is the only write there is. */
export async function sendMessage(db: ChatDatabase, identity: TabIdentity, body: string, nowMs: number): Promise<void> {
  const trimmed = body.trim();
  if (trimmed === "") return;
  await createMessages(db, {
    body: trimmed,
    device: identity.deviceId,
    author: identity.label,
    created: nowMs,
  });
}

/**
 * Writes this tab's first device record and answers with the row it took.
 *
 * Separate from `touchDevice` because creating is the one thing a tab must do
 * exactly once. The caller holds the answer, and a second call would put a
 * second row on the strip under one device id.
 */
export async function claimDeviceRow(db: ChatDatabase, identity: TabIdentity, nowMs: number): Promise<RowUid> {
  const created = await createDevices(db, {
    device_id: identity.deviceId,
    label: identity.label,
    last_seen: nowMs,
  });
  if (created.rowUid === null) {
    throw new Error("the device record was accepted without a row uid");
  }
  return created.rowUid;
}

/**
 * Rewrites this tab's device record. A device record is a current value; a
 * message is a fact that already happened.
 */
export async function touchDevice(
  db: ChatDatabase,
  identity: TabIdentity,
  rowUid: RowUid,
  nowMs: number,
): Promise<void> {
  await updateDevices(db, rowUid, { label: identity.label, last_seen: nowMs });
}

/** This tab's device row among the ones on screen, by the id it wrote. */
export function ownDeviceRow(rows: readonly DevicesRow[], identity: TabIdentity): RowUid | null {
  return rows.find((row) => row.device_id === identity.deviceId)?.rowUid ?? null;
}
