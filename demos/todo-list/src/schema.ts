import { defineSchema, S } from "weftdb/schema";

/**
 * A shared todo list. Each field says how it merges when two tabs touch it
 * while apart, which is the only place this application says anything about
 * sync. §7.2 makes the declaration the client's alone, because the relay is
 * blind to it (§1.2) and only ever sees which primitive the client emitted.
 */
export const schema = defineSchema({
  todos: S.collection({
    title: S.string(),
    // Prose merges line by line instead of last-writer-wins, so two tabs
    // editing different lines of one note both keep their work. §7.2 makes
    // this the one merge mode that emits an exact-base set (§4.7), and §4.9
    // is where a rebase runs the three-way merge.
    notes: S.string({ merge: "diff3", default: "" }),
    done: S.boolean(),
    // Ordering is a fractional index, so dragging one row is a single field
    // write and the rows below it keep the keys they had. The index is what
    // keeps ordering by it from sorting the whole collection on every render.
    // `weftdb-demo-shared/rank` mints the keys; the field merges like any
    // other, because ordering is an application concern and not a protocol one.
    rank: S.string({ index: true }),
    due_at: S.number({ nullable: true }),
    auto_delete_days: S.number({ nullable: true }),
  }),
  // §4.4 append-class rows are created once and never edited or deleted, so
  // two tabs writing history at the same moment add two rows and have nothing
  // to merge. Codegen emits `create` alone for these.
  todo_events: S.eventLog({
    todo_id: S.string(),
    // The activity panel selects on it, so the statement it runs after every
    // mutation reads an index.
    kind: S.string({ index: true }),
    actor: S.string(),
    // Stamped by the writer. The protocol orders rows by HLC (§2.8) and does
    // not expose that as a column, so a panel that wants newest-first needs a
    // value of its own to order by.
    created: S.number({ index: true }),
  }),
});
