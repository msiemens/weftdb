/**
 * Fixture schema: imported `json` type, `hasMany`, and a `log` beside
 * ordinary collections. `fixtures/generate.ts` runs `generate()`;
 * `pnpm typecheck` compiles `fixtures/generated/`.
 */
import { S, defineSchema } from "../dsl.ts";
import type { Tags } from "./types.ts";

export const schema = defineSchema({
  todos: S.collection(
    {
      // Declared, not injected: a relationship's local field must be a field
      // the collection has. `_weft_row_uid` is protocol identity; this is an
      // ordinary domain field the application populates.
      id: S.string({ merge: "immutable" }),
      title: S.string(),
      notes: S.string({ merge: "diff3" }),
      done: S.boolean(),
      priority: S.number({ nullable: true }),
      status: S.enum(["open", "closed"]),
      // Relative to `generate()` output (`fixtures/generated/`), not this
      // file: the same `from` rule any application schema must follow.
      tags: S.json<Tags>({ as: "Tags", from: "../types.ts" }),
    },
    {
      items: S.hasMany("items", "id", "todoId"),
      events: S.hasMany("events", S.rowUid, "todoUid"),
    },
  ),
  items: S.collection(
    {
      todoId: S.string(),
      label: S.string(),
      rank: S.rank({ scope: "todoId" }),
    },
    {
      todo: S.hasOne("todos", "todoId", "id"),
    },
  ),
  events: S.log(
    {
      kind: S.string(),
      todoUid: S.string(),
    },
    {
      todo: S.hasOne("todos", "todoUid", S.rowUid),
    },
  ),
});
