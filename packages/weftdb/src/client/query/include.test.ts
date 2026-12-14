import { describe, expect, it } from "vitest";

import type { FieldName, RowUid, TableName } from "../../core/protocol/index.ts";
import { watchWithIncludes, type IncludeTables } from "./include.ts";
import { compileOnlyKysely } from "./kysely.ts";
import type { QueryContext } from "./source.ts";
import {
  SubscriptionEngine,
  type LocalRow,
  type MaterializedRow,
  type ReactiveSqlQuery,
  type RowSelect,
} from "./subscriptions.ts";

interface Database {
  readonly projects: { readonly _weft_row_uid: string; readonly id: string };
  readonly issues: { readonly _weft_row_uid: string; readonly project_id: string };
}

function decode(row: MaterializedRow): object {
  return { rowUid: row.rowUid, ...Object.fromEntries(row.fields) };
}

const tables: IncludeTables = {
  projects: {
    name: "projects",
    decode,
    select: () => compileOnlyKysely<Database>().selectFrom("projects").select("_weft_row_uid"),
    relationships: { issues: { table: "issues", many: true, localField: "id", foreignField: "project_id" } },
  },
  issues: {
    name: "issues",
    decode,
    select: () => compileOnlyKysely<Database>().selectFrom("issues").select("_weft_row_uid"),
    relationships: {},
  },
};

function row(table: string, rowUid: string, field: string, value: string): LocalRow {
  return {
    tableName: table as TableName,
    rowUid: rowUid as RowUid,
    rev: 1,
    liveness: "live",
    fields: new Map([[field as FieldName, value]]),
  };
}

class ManualContext implements QueryContext {
  readonly engine = new SubscriptionEngine();
  readonly rows = new Map<string, LocalRow>();
  readonly watched: ReactiveSqlQuery[] = [];
  readonly #results = new Map<string, readonly RowUid[]>();

  readonly select: RowSelect = (query) => this.#results.get(query.cacheKey);

  watch(query: ReactiveSqlQuery): Promise<void> {
    this.watched.push(query);
    return new Promise(() => undefined);
  }

  unwatch(): void {}

  once(): Promise<readonly MaterializedRow[]> {
    return Promise.resolve([]);
  }

  deliver(table: string, rows: readonly LocalRow[]): void {
    const query = this.watched.find((watched) => String(watched.tableName) === table);
    if (query === undefined) throw new Error(`nothing watches ${table}`);
    for (const loaded of rows) this.rows.set(`${table}\0${String(loaded.rowUid)}`, loaded);
    this.#results.set(
      query.cacheKey,
      rows.map((loaded) => loaded.rowUid),
    );
    this.engine.notify();
  }
}

describe("watchWithIncludes", () => {
  it("has no snapshot until the parent and every relationship have a result", () => {
    const context = new ManualContext();
    const store = watchWithIncludes(context, tables, "projects", { include: { issues: true } });
    const unsubscribe = store.subscribe(() => undefined);
    expect(store.getSnapshot()).toBeUndefined();

    context.deliver("projects", [row("projects", "p1", "id", "a")]);
    expect(store.getSnapshot()).toBeUndefined();

    context.deliver("issues", [row("issues", "i1", "project_id", "a")]);
    expect(store.getSnapshot()).toEqual([{ rowUid: "p1", id: "a", issues: [{ rowUid: "i1", project_id: "a" }] }]);
    unsubscribe();
  });

  it("gives an empty list, not undefined, for a result with no rows", () => {
    const context = new ManualContext();
    const store = watchWithIncludes(context, tables, "projects", { include: { issues: true } });
    const unsubscribe = store.subscribe(() => undefined);

    context.deliver("projects", []);
    context.deliver("issues", []);

    expect(store.getSnapshot()).toEqual([]);
    unsubscribe();
  });
});
