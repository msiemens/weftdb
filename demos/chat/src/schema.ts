import { defineSchema, S } from "weftdb/schema";

/**
 * A chat room. Two collections, and the difference between them is the whole
 * schema. A message is written once and never changes; a device record is
 * rewritten every few seconds.
 */
export const schema = defineSchema({
  // §4.4 append-class rows are created once, never edited and never deleted,
  // so two devices posting at the same moment add two rows. The relay rejects
  // a later `set`, `delete` or `restore` against them for every client, and
  // codegen emits `create` alone.
  messages: S.eventLog({
    body: S.string(),
    /** The writing device, so a tab can find its own messages in the log. */
    device: S.string(),
    /** What that device calls itself, kept on the row so the log reads without a join. */
    author: S.string(),
    /**
     * Stamped by the writer. §2.8 orders versions by HLC and does not expose
     * that as a column, so a log that reads oldest-first needs a value of its
     * own to order by.
     */
    created: S.number({ index: true }),
  }),
  // A mutable collection beside the log, one row per device, rewritten on
  // every heartbeat. Last-writer-wins is the right merge for a value whose
  // only reader wants the newest one.
  devices: S.collection({
    /**
     * The device this row is about. §7.2 `immutable` is refused locally after
     * the transaction that wrote it, which is what lets the strip order by it
     * and hold still while heartbeats land. A row is addressed by its `RowUid`
     * (§2.6); this is the value a tab finds its own record by after a reload.
     */
    device_id: S.string({ merge: "immutable", index: true }),
    label: S.string({ index: true }),
    last_seen: S.number(),
  }),
});
