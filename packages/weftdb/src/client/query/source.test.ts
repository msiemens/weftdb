/**
 * `useSyncExternalStore`-shaped helpers generated hooks are built from.
 * Snapshot identity must be preserved while nothing changed: the
 * `getSnapshot` contract a naive `.map()` on every call would break.
 */
import { describe, expect, it } from "vitest";

import type { FieldName, RowUid, TableName } from "../../core/protocol/index.ts";
import {
  combineExternalStores,
  mapExternalStore,
  useWeftQuerySnapshot,
  type ExternalStore,
  type QueryContext,
} from "./source.ts";
import { LIVENESS_STATE_COLUMN } from "./kysely.ts";
import {
  reactiveSqlQuery,
  SubscriptionEngine,
  type LocalRow,
  type MaterializedRow,
  type ReactiveSqlQuery,
  type RowSelect,
} from "./subscriptions.ts";

const TABLE = "todos" as TableName;

function row(rowUid: string, rev: number, title: string): LocalRow {
  return {
    tableName: TABLE,
    rowUid: rowUid as RowUid,
    rev,
    liveness: "live",
    fields: new Map([["title" as FieldName, title]]),
  };
}

const liveTodos = reactiveSqlQuery({
  tableName: TABLE,
  query: { sql: `SELECT _weft_row_uid FROM "todos" WHERE ${LIVENESS_STATE_COLUMN} = 'live'`, parameters: [] },
});

/**
 * `QueryContext` shaped like the real ones: `rows` and the watched uid
 * list are filled by `watch` and later changes, never by a reader.
 */
class TestContext implements QueryContext {
  readonly engine = new SubscriptionEngine();
  readonly rows = new Map<string, LocalRow>();
  watches = 0;
  unwatches = 0;
  #results: readonly RowUid[] | undefined;

  readonly select: RowSelect = () => this.#results;

  watch(_query: ReactiveSqlQuery): Promise<void> {
    this.watches += 1;
    return Promise.resolve();
  }

  unwatch(_query: ReactiveSqlQuery): void {
    this.unwatches += 1;
  }

  onceAnswer: readonly MaterializedRow[] = [];

  once(_query: ReactiveSqlQuery): Promise<readonly MaterializedRow[]> {
    return Promise.resolve(this.onceAnswer);
  }

  /** A resolved `watch` or a landed change. */
  deliver(rows: readonly LocalRow[]): void {
    for (const loaded of rows) this.rows.set(`${TABLE}\0${loaded.rowUid}`, loaded);
    this.#results = rows.map((loaded) => loaded.rowUid);
    this.engine.notify();
  }
}

describe("useWeftQuerySnapshot", () => {
  it("registers the query while subscribed and releases it on unsubscribe", () => {
    const context = new TestContext();
    const store = useWeftQuerySnapshot(context, liveTodos);
    expect(context.watches).toBe(0);

    const unsubscribe = store.subscribe(() => {});
    expect(context.watches).toBe(1);
    expect(context.unwatches).toBe(0);

    unsubscribe();
    expect(context.unwatches).toBe(1);
  });

  it("renders rows delivered after subscription and reuses unchanged snapshots", () => {
    const context = new TestContext();
    const store = useWeftQuerySnapshot(context, liveTodos);
    const unsubscribe = store.subscribe(() => {});

    // `select` answering undefined is pending, not empty.
    expect(store.getSnapshot()).toEqual([]);

    context.deliver([row("a", 1, "first")]);
    const first = store.getSnapshot();
    expect(first.map((r) => r.fields.get("title" as FieldName))).toEqual(["first"]);
    expect(store.getSnapshot()).toBe(first);

    context.deliver([row("a", 1, "first"), row("b", 1, "second")]);
    expect(store.getSnapshot().map((r) => String(r.rowUid))).toEqual(["a", "b"]);
    unsubscribe();
  });

  it("renders the statement's result, not the whole row cache", () => {
    const context = new TestContext();
    const store = useWeftQuerySnapshot(context, liveTodos);
    const unsubscribe = store.subscribe(() => {});
    context.deliver([row("a", 1, "first")]);
    // A row another watch put in the shared cache. It matched no statement
    // of ours, so it is not ours to render.
    context.rows.set(`${TABLE}\0z`, row("z", 1, "someone else's"));
    context.engine.notify();

    expect(store.getSnapshot().map((r) => String(r.rowUid))).toEqual(["a"]);
    unsubscribe();
  });

  it("notifies subscribers through the engine", () => {
    const context = new TestContext();
    const store = useWeftQuerySnapshot(context, liveTodos);

    let notified = false;
    const unsubscribe = store.subscribe(() => {
      notified = true;
    });
    context.engine.notify();
    return new Promise<void>((resolve) => {
      queueMicrotask(() => {
        expect(notified).toBe(true);
        unsubscribe();
        resolve();
      });
    });
  });
});

describe("mapExternalStore", () => {
  function fakeStore(values: () => readonly number[]): ExternalStore<readonly number[]> {
    return { subscribe: () => () => {}, getSnapshot: values };
  }

  it("reuses the decoded array while the underlying snapshot reference is unchanged", () => {
    const snapshot: readonly number[] = [1, 2, 3];
    const mapped = mapExternalStore(
      fakeStore(() => snapshot),
      (n) => n * 2,
    );
    const first = mapped.getSnapshot();
    expect(first).toEqual([2, 4, 6]);
    expect(mapped.getSnapshot()).toBe(first);
  });

  it("recomputes when the underlying snapshot reference changes", () => {
    let snapshot: readonly number[] = [1];
    const mapped = mapExternalStore(
      fakeStore(() => snapshot),
      (n) => n * 10,
    );
    const first = mapped.getSnapshot();
    snapshot = [1, 2];
    const second = mapped.getSnapshot();
    expect(second).not.toBe(first);
    expect(second).toEqual([10, 20]);
  });
});

describe("combineExternalStores", () => {
  function fakeStore<T>(value: () => T): ExternalStore<T> {
    return { subscribe: () => () => {}, getSnapshot: value };
  }

  it("recombines only when at least one side's snapshot reference changes", () => {
    const a: readonly number[] = [1];
    let b: readonly string[] = ["x"];
    let combineCalls = 0;
    const combined = combineExternalStores(
      fakeStore(() => a),
      fakeStore(() => b),
      (left, right) => {
        combineCalls += 1;
        return `${left.join(",")}/${right.join(",")}`;
      },
    );

    const first = combined.getSnapshot();
    expect(first).toBe(combined.getSnapshot());
    expect(combineCalls).toBe(1);

    b = ["y"];
    const second = combined.getSnapshot();
    expect(second).toBe("1/y");
    expect(combineCalls).toBe(2);
  });

  it("unsubscribes both underlying stores", () => {
    let unsubscribedA = false;
    let unsubscribedB = false;
    const combined = combineExternalStores(
      { subscribe: () => () => (unsubscribedA = true), getSnapshot: () => 1 },
      { subscribe: () => () => (unsubscribedB = true), getSnapshot: () => 2 },
      (left, right) => left + right,
    );
    const unsubscribe = combined.subscribe(() => {});
    unsubscribe();
    expect(unsubscribedA).toBe(true);
    expect(unsubscribedB).toBe(true);
  });
});
