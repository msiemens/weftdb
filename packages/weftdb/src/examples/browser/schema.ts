import { S, defineSchema } from "../../schema.ts";

export const schema = defineSchema({
  notes: S.collection({
    title: S.string(),
    // `addNote` leaves this absent (§2.10); §4.6 treats the first arrival as
    // its first present version. The empty default answers that absence for
    // a reader; for diff3-merged text the empty document is the honest one.
    body: S.string({ merge: "diff3", default: "" }),
    pinned: S.boolean(),
    archivedAt: S.date({ nullable: true }),
  }),
});
