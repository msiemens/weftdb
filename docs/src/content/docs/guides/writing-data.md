---
title: Writing data
description: Generated mutators, addressing a row, grouping writes into one transaction, and what a durable but unsent write looks like.
sidebar:
  order: 4
---

Application code writes through the mutators `weft generate` writes per collection. A collection
gets `create`, `set`, `update`, `delete`, and `restore`; an event log gets `create` alone. Each
takes the database as its first argument, so nothing has to be held beyond the database itself.

A write is durable and locally visible when its promise resolves. Nothing waits on the relay, and
nothing is applied provisionally and undone later.

## Creating a row

`create<Collection>` takes the opening fields and hands back the row's identity. The generated
signature requires every field the schema declares as non-nullable with no `default`, and accepts
the rest.

```ts title="src/store.ts"
import type { RowUid, WeftDatabase } from "weftdb/client";
import type { AppSchema } from "./generated/client.ts";
import { createTodos } from "./generated/mutators.ts";

export type TodoDatabase = WeftDatabase<AppSchema>;

export async function addTodo(db: TodoDatabase, title: string, rank: string): Promise<RowUid | null> {
  const created = await createTodos(db, {
    id: crypto.randomUUID(),
    title,
    done: false,
    rank,
    status: "open",
  });
  return created.rowUid;
}
```

A field left out is absent rather than null, and a device reads the field's `default` for it, or
`null` where the field is nullable. [Row lifecycle](/concepts/row-lifecycle/) covers the difference.

`created.rowUid` is the row's protocol identity, allocated from the creating writer's own
namespace. It is what every later mutator addresses the row by, and it is not a declared field: an
`id` a join reads is the application's own, declared in the schema. `rowUid` is `null` only for a
create held while the device is replacing its writer, because the namespace the identity would come
from does not exist yet. Every other held create is allocated its identity when it is held.

## Changing a row

`set<Collection>` writes one field, and `update<Collection>` writes several as one unit of work.

```ts title="src/store.ts"
import { setTodos, updateTodos } from "./generated/mutators.ts";

export async function renameTodo(db: TodoDatabase, rowUid: RowUid, title: string): Promise<void> {
  await setTodos(db, rowUid, "title", title);
}

export async function closeTodo(db: TodoDatabase, rowUid: RowUid): Promise<void> {
  await updateTodos(db, rowUid, { done: true, status: "done" });
}
```

Both are typed on the collection's row, so a field name the schema does not declare and a value of
the wrong type are compile errors. A field annotated `merge: "immutable"` is left out of both
signatures, and calling the untyped surface with one throws a `MutationError` carrying
`schema_violation`.

`update` is one writer slot, so its fields reach the relay together and are adjudicated together.
Calling `set` twice instead is two slots. Which merge primitive each field emits follows its
annotation and is not a parameter; [Merge model](/concepts/merge-model/) covers what each one does.

## Deleting and restoring a row

`delete<Collection>` and `restore<Collection>` write the row's liveness register and take no other
argument. Neither is written for an event log.
[Deleting rows and pruning tombstones](/guides/retention-and-deletion/) covers what a delete leaves
behind and what a restore brings back.

## Grouping writes into one transaction

`transact` runs several mutators as one SQLite commit, one writer slot, and one chain of attempts
at the relay. Mutators called with the transaction handle join it, and `create` on that handle
returns the row uid directly rather than a commit:

```ts title="src/store.ts"
import { createTodoEvents, createTodos } from "./generated/mutators.ts";

export async function addTodoWithHistory(db: TodoDatabase, title: string, rank: string, actor: string): Promise<void> {
  await db.transact(async (tx) => {
    const rowUid = await createTodos(tx, {
      id: crypto.randomUUID(),
      title,
      done: false,
      rank,
      status: "open",
    });
    await createTodoEvents(tx, { todo_id: String(rowUid), kind: "added", actor, created: Date.now() });
  });
}
```

Both rows become durable together or neither does. That is what keeps an event log honest: an entry
naming a row nobody created would outlive the write it describes.

`transact` resolves with a result naming what happened. `authored` and `held` carry the handle, the
callback's return value, and `createdRowUids` in the order the creates ran. `empty` means the
callback wrote nothing, and `rolled_back` means it aborted.

A transaction owns the database's write connection while it is open, so other durable writes queue
behind it rather than being cancelled. `maxDurationMs` bounds how long it may hold that connection
and defaults to 10 seconds; running past it rolls back and throws `transaction_expired`. Nesting
one inside another throws `transaction_open`.

## Rolling a transaction back

`tx.get` reads one row on the transaction's own connection, so it sees the writes made earlier in
the same callback. `tx.rollback()` aborts, and `transact` returns `rolled_back` rather than
throwing:

```ts title="src/store.ts"
export async function closeIfOpen(db: TodoDatabase, rowUid: RowUid): Promise<boolean> {
  const result = await db.transact(async (tx) => {
    const todo = await tx.get("todos", rowUid);
    if (todo === null || todo.done) return tx.rollback();
    await tx.update("todos", rowUid, { done: true, status: "done" });
    return todo.title;
  });
  return result.kind !== "rolled_back";
}
```

`tx.get` is a one-shot read on the write connection and is not the reactive path. Do not await a
`db.query` store inside the callback; take what the callback needs as an argument instead.

## Writing while authoring is paused

A write can succeed and still have no protocol attempt behind it. The mutation is durable, the row
is on screen, and the device has not yet authored anything to send. `statusOf(handle)` reports
`held` for such a write, and `SyncStatus.pendingIntentCount` counts it alongside authored work.

These authoring pauses are readable off `SyncStatus`:

| Condition                                                    | Reads as                     |
| ------------------------------------------------------------ | ---------------------------- |
| The relay has never told this device an epoch                | `epoch` is `null`            |
| The relay has never accepted this build's schema generation  | `schemaGeneration` is `null` |
| Every stamp this device would write is one the relay refuses | `blockedClock` is true       |

All three values are durable and survive a restart. Authoring also pauses while the device is
replacing its writer, which `SyncStatus` does not name.
[Writers and recovery](/concepts/writers-and-recovery/) covers the whole set, what a held intent is,
and what resumes it.

`schemaRefusal` is not one of these conditions. A device that already holds a schema generation and
is then refused keeps authoring, and its work accumulates unsent because a refused device acquires
no writer fence. A device refused before it was ever told a generation holds its writes under the
second condition above. [Changing the schema](/guides/schema-changes/) covers the remedy for both.

`writerPaused` is not one of them either. It reports that transmission is paused for a status scan,
and authoring continues throughout one.

:::caution
Held work is unsent work. An application that reports "saved" and shows no pending count leaves a
person with no way to tell an edit that reached other devices from one waiting on a paused writer.
:::

## Following a write to its outcome

Every mutator returns a handle on its intent, and `transact` returns one for the whole group. Pass
it to `statusOf` for the current state, or to `observeIntent` for a listener on every transition.
[Handling conflicts](/guides/handling-conflicts/) covers each state, the refusals a mutator throws,
and what to offer for work the relay would not take.

`observeChanges(listener)` is the other half: a callback fired after every committed transition,
naming the rows that moved, the fields on each, and what caused the change. Generated stores are
built on it, so an application reading through them subscribes to nothing extra.
