/**
 * A relationship that links on the target's protocol identity (`S.rowUid`)
 * rather than a declared field: `defineSchema` validation, and
 * `generateRelationshipHelpers` output.
 */
import { describe, expect, it } from "vitest";

import { S, defineSchema } from "./dsl.ts";
import { generateRelationshipHelpers } from "./index.ts";

const schema = defineSchema({
  categories: S.collection({ name: S.string() }),
  items: S.collection(
    { title: S.string(), categoryRowUid: S.string({ nullable: true }) },
    { category: S.hasOne("categories", "categoryRowUid", S.rowUid) },
  ),
});

describe("a relationship declared with S.rowUid", () => {
  it("does not require the target to declare a matching field", () => {
    expect(() => schema).not.toThrow();
  });

  it("still refuses an unresolvable local field", () => {
    expect(() =>
      defineSchema({
        categories: S.collection({ name: S.string() }),
        items: S.collection(
          { title: S.string() },
          // `categoryRowUid` is not declared on `items`.
          { category: S.hasOne("categories", "categoryRowUid" as "title", S.rowUid) },
        ),
      }),
    ).toThrow(/categoryRowUid/u);
  });

  it("still refuses an unresolvable target table", () => {
    expect(() =>
      defineSchema({
        items: S.collection(
          { title: S.string(), categoryRowUid: S.string() },
          { category: S.hasOne("categories" as "items", "categoryRowUid", S.rowUid) },
        ),
      }),
    ).toThrow(/categories/u);
  });
});

describe("generateRelationshipHelpers with a rowUid-linked relationship", () => {
  const output = generateRelationshipHelpers(schema, { clientModule: "weft/client" });

  it("imports RowUid from the client module", () => {
    expect(output).toContain('import type { RowUid } from "weft/client";');
  });

  it("indexes the target by its decoded rowUid, not the raw column", () => {
    expect(output).toContain('const key = String(target["rowUid"]);');
    expect(output).not.toContain("_weft_row_uid");
  });

  it("binds the target generic to the protocol identity, not a declared field", () => {
    expect(output).toContain("export function items_categoryRelation<Target extends { readonly rowUid: RowUid }>(");
  });

  it("still looks the source up by its declared local field", () => {
    expect(output).toContain('index.get(String(source["categoryRowUid"]))');
  });
});

describe("generateRelationshipHelpers with only declared-field relationships", () => {
  const fieldLinked = defineSchema({
    todos: S.collection({ id: S.string() }, { items: S.hasMany("items", "id", "todoId") }),
    items: S.collection({ todoId: S.string() }),
  });

  it("omits the RowUid import", () => {
    const output = generateRelationshipHelpers(fieldLinked, { clientModule: "weft/client" });
    expect(output).not.toContain("RowUid");
  });
});
