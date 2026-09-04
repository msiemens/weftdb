---
title: Reading data
description: Generated watch stores, narrowing a statement, protocol columns, relationship joins, and statements written by hand.
sidebar:
  order: 3
---

Application code reads through the `watch<Collection>` functions `weft generate` writes, one per
collection. Each takes `db.query` and returns an `ExternalStore`: a pair of `subscribe` and
`getSnapshot` whose snapshot is the decoded rows of that collection.
[Using React](/guides/react/) covers binding a store to a component; everything below is the store
itself.

## Reading a collection

`watchTodos(db.query)` is every live row of `todos`. A second argument narrows the result, and the
statement runs where the database is rather than over rows already on the page:

```ts title="src/store.ts"
import type { WeftDatabase } from "weftdb/client";
import type { ExternalStore } from "weftdb/client/query";
import type { AppSchema } from "./generated/client.ts";
import { watchTodos, type TodosRow } from "./generated/hooks.ts";

export type TodoDatabase = WeftDatabase<AppSchema>;

export function todosStore(db: TodoDatabase): ExternalStore<readonly TodosRow[]> {
  return watchTodos(db.query, (statement) => statement.orderBy("rank"));
}
```

Subscribing is what registers the statement. `getSnapshot()` answers `[]` until the first result
arrives, and the listener runs when it does:

```ts
const store = todosStore(db);
const unsubscribe = store.subscribe(() => {
  render(store.getSnapshot());
});
```

Unsubscribing releases the registration. Registrations are counted by the statement's compiled SQL
and parameters, so two callers reading one list share one statement and one result.

## Narrowing a statement

The callback receives a builder from Kysely, a TypeScript SQL query builder, typed against the
generated `Database` interface. A predicate naming a field the schema does not declare, or
comparing one against the wrong type, fails to compile. Chain `where`, `orderBy`, `limit`,
`offset`, and joins onto it:

```ts title="src/store.ts"
import { watchTodoEvents, type TodoEventsRow } from "./generated/hooks.ts";

export function activityStore(db: TodoDatabase): ExternalStore<readonly TodoEventsRow[]> {
  return watchTodoEvents(db.query, (statement) =>
    statement.where("kind", "in", ["added", "completed"]).orderBy("created", "desc").limit(8),
  );
}
```

The callback must return a builder that still selects `_weft_row_uid`, and its return type says
so. The row cache is keyed on that column, so a statement without it has nothing to key its
matches by.

The compiler appends `<table>._weft_liveness_state = 'live'` to every table the statement reads
from or joins to. A deleted row therefore leaves every result without the statement mentioning
deletion, and no statement can ask for deleted rows. [Row lifecycle](/concepts/row-lifecycle/)
covers what sets that column.

## Reading protocol columns

The `Database` interface carries the `_weft_` columns the sync engine maintains beside the
declared fields, so a statement may filter and order on them.
[Protocol columns](/reference/protocol-columns/) lists what each one holds. A decoded row carries
declared fields alone, so using one of these columns means narrowing on it, or selecting it in a
statement of your own.

A list that marks unsent work narrows on `_weft_dirty` as a statement of its own:

```ts title="src/store.ts"
export function unsentTodosStore(db: TodoDatabase): ExternalStore<readonly TodosRow[]> {
  return watchTodos(db.query, (statement) => statement.where("_weft_dirty", "!=", 0));
}
```

## Reading across a relationship

For each relationship the schema declares, `weft generate` writes a joined store named
`watch<Collection>With<Relationship>`. It reads both collections, indexes the target rows once,
and attaches each source row's matches under the relationship's name.

```ts title="src/store.ts"
import { watchTodosWithEvents } from "./generated/hooks.ts";

export function todosWithEventsStore(db: TodoDatabase) {
  return watchTodosWithEvents(db.query);
}
```

A `hasMany` attaches an array, and every source row with no match gets the same empty array, so an
unchanged row keeps its identity across reads. A `hasOne` attaches the target row or `undefined`,
which is what a row pointing at a row this device has not pulled yet reads as.

`relationships.ts` holds the lookup function each joined store is built from, named
`<collection>_<relationship>Relation`. It takes the target rows, indexes them, and returns a
function answering one source row, for a view that already holds both lists and joins them itself.

The generated joined store narrows neither side. One built by hand can, through
`combineExternalStores` from `weftdb/client/query`, the function every generated joined store
calls. It re-runs the combining function only when one of the two input snapshots has changed:

```ts title="src/store.ts"
import { combineExternalStores } from "weftdb/client/query";
import { todos_eventsRelation } from "./generated/relationships.ts";
import { watchTodos, watchTodoEvents } from "./generated/hooks.ts";

export function todosWithRecentEventsStore(db: TodoDatabase) {
  return combineExternalStores(
    watchTodos(db.query),
    watchTodoEvents(db.query, (statement) => statement.orderBy("created", "desc").limit(8)),
    (todos, events) => {
      const related = todos_eventsRelation(events);
      return todos.map((todo) => ({ ...todo, events: related(todo) }));
    },
  );
}
```

## Compiling a statement by hand

The generated stores do not cover every statement, such as an aggregate or a join across three
collections. Compile one with `compileOnlyKysely` and wrap it with `reactiveSqlQuery`:

```ts title="src/reports.ts"
import { compileOnlyKysely, reactiveSqlQuery, useWeftQuerySnapshot } from "weftdb/client/query";
import type { ExternalStore, MaterializedRow, QueryContext, TableName } from "weftdb/client/query";
import type { Database } from "./generated/database.ts";

// Built once: the statement takes no parameters, so every reader shares it.
const openTodos = reactiveSqlQuery({
  tableName: "todos" as TableName,
  query: compileOnlyKysely<Database>()
    .selectFrom("todos")
    .select("_weft_row_uid")
    .where("done", "=", false)
    .orderBy("rank")
    .compile(),
});

export function openTodosStore(context: QueryContext): ExternalStore<readonly MaterializedRow[]> {
  return useWeftQuerySnapshot(context, openTodos);
}
```

`useWeftQuerySnapshot` is a plain function despite the name; it returns a store and calls no React
hook. `reactiveSqlQuery` throws where the compiled SQL does not constrain `_weft_liveness_state`,
which `compileOnlyKysely` is what supplies.

## Decoding a row

A store built by hand yields `MaterializedRow`: a `rowUid` and a map of field values, the same
shape for every collection. The generated stores pair that with a decoder through
`mapExternalStore`, which is what produces the collection's typed row.

A value that cannot be decoded throws a `TypeError` naming the collection, the field, the declared
type, and the stored value. SQLite has no boolean and no object, so a `boolean` field is read back
from `0` or `1` and a `json` field is parsed from text. Casting the column instead would hand back
a number and a string.
