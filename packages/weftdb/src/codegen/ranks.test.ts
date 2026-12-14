/**
 * `generateRankHelpers`: append/insert-before/insert-after/move-before/
 * move-after for an `S.rank()` field, overloaded for `WeftDatabase` vs
 * `ClientTransaction` like `mutators.ts`.
 */
import { describe, expect, it } from "vitest";

import { S, defineSchema } from "./dsl.ts";
import { generateRankHelpers, hasAnyRank } from "./ranks.ts";

const schema = defineSchema({
  items: S.collection({
    listId: S.string(),
    label: S.string(),
    rank: S.rank({ scope: "listId" }),
  }),
  todos: S.collection({
    title: S.string(),
  }),
});

const options = {
  clientModule: "weft/client",
  queryModule: "weft/client/query",
  databaseModule: "./database.ts",
  appSchemaModule: "./client.ts",
};

describe("hasAnyRank", () => {
  it("is true only for a schema with an S.rank() field", () => {
    expect(hasAnyRank(schema)).toBe(true);
    expect(hasAnyRank(defineSchema({ todos: S.collection({ title: S.string() }) }))).toBe(false);
  });
});

describe("generateRankHelpers", () => {
  it("emits nothing but an empty export when no table declares a rank field", () => {
    const generated = generateRankHelpers(defineSchema({ todos: S.collection({ title: S.string() }) }), options);
    expect(generated).toBe("export {};\n");
  });

  const output = generateRankHelpers(schema, options);

  it("imports the rank algorithm and mutation surface from the client module", () => {
    expect(output).toContain('from "weft/client"');
    expect(output).toContain("ranksForInsertion");
    expect(output).toContain("ClientTransaction");
    expect(output).toContain("WeftDatabase");
    expect(output).toContain("TransactionResult");
  });

  it("generates append/insert-before/insert-after/move-before/move-after for the rank field", () => {
    expect(output).toContain("export function appendItemsRank(");
    expect(output).toContain("export function insertItemsRankBefore(");
    expect(output).toContain("export function insertItemsRankAfter(");
    expect(output).toContain("export function moveItemsRankBefore(");
    expect(output).toContain("export function moveItemsRankAfter(");
  });

  it("says nothing about a table with no rank field", () => {
    expect(output).not.toContain("Todos");
  });

  it("overloads each helper for WeftDatabase (TransactionResult) and ClientTransaction (bare value)", () => {
    expect(output).toContain("db: WeftDatabase<AppSchema>");
    expect(output).toContain("tx: ClientTransaction<AppSchema>");
    expect(output).toContain("Promise<TransactionResult<RowUid>>");
    expect(output).toContain("Promise<RowUid>");
    expect(output).toContain("Promise<TransactionResult<void>>");
  });

  it("excludes the rank field and the scope field from a helper's opening-fields type", () => {
    expect(output).toContain(
      'Partial<Omit<AppSchema["items"]["write"], "rank" | "listId">> & Pick<AppSchema["items"]["write"], "label">',
    );
  });

  /** §7.3 */
  it("types the scope value by what a write accepts", () => {
    expect(output).toContain('scopeValue: AppSchema["items"]["write"]["listId"]');
    expect(output).not.toContain('["row"]');
  });

  it("filters neighbours by the scope value and orders by the rank column", () => {
    expect(output).toContain('.where("listId", "=", scopeValue as never)');
    expect(output).toContain('.orderBy("rank")');
  });

  /**
   * `isRankClientTransaction` is what tells a helper whether to open its own
   * `db.transact(...)` or join the caller's. Removing that check (asserted
   * below) turns this red because the ClientTransaction path would then be
   * unreachable from the generated source text.
   */
  it("checks which overload it was called with before deciding to open its own transaction", () => {
    expect(output).toContain("isRankClientTransaction(db)");
    expect(output).toContain("db.transact((tx) => run(tx))");
  });
});
