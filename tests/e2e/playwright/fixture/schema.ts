/**
 * Fixture schema, same shape as `examples/browser/schema.ts` so the demo
 * can change without breaking these specs.
 */
import { S, defineSchema } from "../../../../packages/weftdb/src/schema.ts";

export const schema = defineSchema({
  notes: S.collection({
    title: S.string(),
    // Left absent by `create` (§2.10); §4.6 treats the first arrival as
    // its first present version. The read-time default is what a reader
    // sees meanwhile.
    body: S.string({ merge: "diff3", default: "" }),
    pinned: S.boolean(),
    archivedAt: S.date({ nullable: true }),
  }),
});
