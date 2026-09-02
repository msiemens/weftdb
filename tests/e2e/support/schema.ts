/**
 * Schema shared by every Node integration test.
 *
 * `note` is `diff3` (merge-mode beyond LWW). `archivedAt` is nullable so a
 * create can leave it §2.10 absent. A NOT NULL column would fail that insert.
 * `done` is plain boolean LWW.
 */
import { S, defineSchema } from "../../../packages/weftdb/src/schema.ts";

export const testSchema = defineSchema({
  items: S.collection({
    title: S.string(),
    note: S.string({ merge: "diff3" }),
    done: S.boolean(),
    archivedAt: S.date({ nullable: true }),
  }),
});
