/**
 * `generate` file set: `relationships.ts` only when the schema declares a
 * relationship, and cross-file imports matching the filenames `generate`
 * emits. Typecheck of the emitted files together is `fixtures/generated/`,
 * via `pnpm typecheck`.
 */
import { describe, expect, it } from "vitest";

import { S, defineSchema } from "./dsl.ts";
import { generate } from "./generate.ts";

const withRelationship = defineSchema({
  todos: S.collection(
    { id: S.string({ merge: "immutable" }), title: S.string() },
    { items: S.hasMany("items", "id", "todoId") },
  ),
  items: S.collection({ todoId: S.string() }),
});

const withoutRelationship = defineSchema({
  notes: S.collection({ body: S.string() }),
});

const options = {
  clientModule: "weft/client",
  runtimeModule: "weft/schema",
  schemaModule: "./schema",
  queryModule: "weft/client/query",
};

describe("generate", () => {
  it("emits relationships.ts with the rest of the file set when a relationship is declared", () => {
    const files = generate(withRelationship, options);
    expect(Object.keys(files).sort()).toEqual([
      "client.ts",
      "database.ts",
      "hooks.ts",
      "mutators.ts",
      "relationships.ts",
    ]);
  });

  it("omits relationships.ts when the schema declares none", () => {
    const files = generate(withoutRelationship, options);
    expect(Object.keys(files).sort()).toEqual(["client.ts", "database.ts", "hooks.ts", "mutators.ts"]);
  });

  it("mutators.ts and hooks.ts import from the filenames generate() emits", () => {
    const files = generate(withRelationship, options);
    expect(files["mutators.ts"]).toContain('from "./client.ts"');
    expect(files["hooks.ts"]).toContain('from "./relationships.ts"');
  });
});
