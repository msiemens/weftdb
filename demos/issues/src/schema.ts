import { defineSchema, S } from "weftdb/schema";

/**
 * Projects hold issues, and issues hold comments.
 *
 * The second argument on each collection names the joins. `weft generate`
 * makes each an `include` on the collection's watch, which the client
 * resolves against its own database, so no join runs on the relay, which §1.2
 * keeps blind to all of this.
 *
 * A join reads declared fields, and a row's protocol identity (`RowUid`, §2.6)
 * is not one of them, so each joined collection declares an `id` the
 * application mints. It is `immutable` (§7.2), which the client refuses to
 * write again after the transaction that created the row, so a foreign key
 * cannot be pointed somewhere else later.
 */
export const schema = defineSchema({
  projects: S.collection(
    {
      id: S.string({ merge: "immutable" }),
      name: S.string(),
      // A fractional index turns reordering one project into a single field
      // write, with no renumbering of the rows after it. The keys come from
      // `weftdb-demo-shared/rank`, and the field merges last-writer-wins like
      // any other, because ordering is the application's concern.
      rank: S.string({ index: true }),
    },
    {
      issues: S.hasMany("issues", "id", "project_id"),
    },
  ),
  issues: S.collection(
    {
      id: S.string({ merge: "immutable" }),
      // The rail narrows the list to one project, so this is what the
      // statement reads.
      project_id: S.string({ index: true }),
      title: S.string(),
      // Prose merges line by line, so two tabs editing different lines both
      // keep their work. §7.2 makes this the one merge mode emitting an
      // exact-base set (§4.7).
      body: S.string({ merge: "diff3", default: "" }),
      // The set of values is fixed, because the generated row type is the
      // union, the mutators refuse anything else, and the column takes a CHECK
      // saying the same thing to SQLite.
      status: S.enum(["open", "started", "closed"], { index: true }),
      rank: S.string({ index: true }),
    },
    {
      project: S.hasOne("projects", "project_id", "id"),
      comments: S.hasMany("comments", "id", "issue_id"),
    },
  ),
  // §4.4 append-class rows, so the relay refuses any later `set` or `delete`
  // against them for every client and codegen emits `create` alone.
  comments: S.log(
    {
      id: S.string({ merge: "immutable" }),
      // Every statement against this collection narrows to one issue's thread,
      // which is why the column is indexed.
      issue_id: S.string({ index: true }),
      body: S.string(),
      // The thread's order. A comment's rank is set when it is created and
      // never changes.
      rank: S.string({ index: true }),
      created: S.number({ index: true }),
      author_label: S.string(),
      author_device: S.string(),
    },
    {
      issue: S.hasOne("issues", "issue_id", "id"),
    },
  ),
});
