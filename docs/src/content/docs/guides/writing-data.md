---
title: Writing data
description: Generated mutators, addressing a row, grouping writes into one transaction, and the write that is saved but not yet sent.
sidebar:
  order: 4
---

Application code writes through the mutators `weft generate` writes per collection. A collection
gets `create`, `set`, `update`, `delete`, and `restore`; an event log gets `create` alone. Each
takes the database as its first argument, so nothing has to be held beyond the database itself.

A write is durable and locally visible when its promise resolves. Nothing waits on the relay, and
nothing is applied provisionally and undone later. Committing the change also commits an intent,
the durable record that the change still has to reach the relay, in the same SQLite transaction.
[Writers and recovery](/concepts/writers-and-recovery/) covers what happens to an intent from
there.

## Creating a row

`create<Collection>` takes the opening fields and returns the row's identity. The generated
signature requires every field the schema declares as non-nullable with no `default`, and accepts
the rest:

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

A field left out is stored as absent rather than as null. A read returns the field's `default` for
it, or `null` where the field is nullable, and [Row lifecycle](/concepts/row-lifecycle/) covers
the difference.

`created.rowUid` is the row uid: the identity the protocol allocates for the row, which every
later mutator addresses it by. It is not a declared field; an `id` a join reads is the
application's own, declared in the schema. The row uid is allocated by the writer, the protocol
identity the device authors under. It is therefore `null` only for a create made while the device
is replacing its writer; every other create is allocated its identity at once.
[Writers and recovery](/concepts/writers-and-recovery/) covers when a writer is replaced.

## Changing a row

`set<Collection>` writes one field, and `update<Collection>` writes several as one unit.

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

The fields of one `update` reach the relay together and are decided together. Calling `set` twice
is two independent writes, each decided on its own. How each field's edit is compared against
another device's follows its merge annotation and is not a parameter;
[Merge model](/concepts/merge-model/) covers what each annotation does.

## Deleting and restoring a row

`delete<Collection>` and `restore<Collection>` take the row uid and no other argument, and neither
is written for an event log.
[Deleting rows and pruning tombstones](/guides/retention-and-deletion/) covers what a delete
leaves behind and what a restore brings back.

## Grouping writes into one transaction

`transact` runs several mutators as one SQLite commit and one unit of work at the relay. Mutators
called with the transaction handle join it, and `create` on that handle returns the row uid
directly.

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

Both rows become durable together or neither does, which is what keeps an event log honest: an
entry naming a row nobody created would outlive the write it describes.

`transact` resolves with a result naming what happened. `authored` and `held` carry the handle,
the callback's return value, and `createdRowUids` in the order the creates ran. `empty` means the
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

`tx.get` is a one-shot read on the write connection, not the reactive path. Do not await a
`db.query` store inside the callback; take what the callback needs as an argument instead.

## Writing while the device cannot send

A write can succeed with nothing yet prepared for the relay. The device pauses its own sending
under a handful of conditions, such as before the relay has ever accepted this build's schema;
[Writers and recovery](/concepts/writers-and-recovery/) lists them all. A write made during such a
pause is held: durable, visible on screen, and waiting.

Held work still counts. `statusOf(handle)` reports `held` for such a write, and
`SyncStatus.pendingIntentCount` counts it alongside work already prepared to send. The conditions
are durable and survive a restart, and none of them has a bounded duration.

:::caution
Held work is unsent work. An application that reports "saved" and shows no pending count gives a
person no way to tell an edit that reached other devices from one waiting out a pause.
:::

## Following a write to its outcome

Every mutator returns a handle on its intent, and `transact` returns one for the whole group. Pass
it to `statusOf` for the write's current state, or to `observeIntent` for a listener on every
transition. [Handling conflicts](/guides/handling-conflicts/) covers each state, the refusals a
mutator throws, and what to offer for work the relay would not take.

`observeChanges(listener)` watches from the other side: a callback fired after every committed
change, naming the rows that moved, the fields on each, and what caused it. Generated stores are
built on it, so an application reading through them subscribes to nothing extra.
