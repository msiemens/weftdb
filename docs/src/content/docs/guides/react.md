---
title: Using React
description: Mounting the provider, binding a generated store, writing from a handler, rendering sync status, and editing a diff3 field.
sidebar:
  order: 5
---

`weftdb-react` holds the open database for a component subtree and binds the framework-free stores
`weft generate` writes. It exports `WeftProvider`, `useWeft`, `useWeftDatabase`,
`useWeftQueryContext`, `useWeftStatus`, and `conflictsIn`, and nothing else.

There is no query hook and no mutation hook. A read is a store passed to `useWeft`, and a write is
a generated mutator called with the database.

## Mounting the provider

Opening a database is asynchronous and shaped by the application, so `WeftProvider` takes one that
is already open. Await the open before the first render, and suspend or splash around that await
with whatever the application already uses:

```tsx title="src/main.tsx"
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WeftProvider } from "weftdb-react";
import { App } from "./app.tsx";
// `openTodoApp` opens this tab's database; see "Storing data on the device".
import { openTodoApp } from "./store.ts";

const container = document.querySelector("#root");
if (container === null) throw new Error("the page has no #root to mount into");

const app = await openTodoApp(window);

createRoot(container).render(
  <StrictMode>
    <WeftProvider database={app.db}>
      <App />
    </WeftProvider>
  </StrictMode>,
);
```

`useWeftDatabase<AppSchema>()` reads the database back, typed on the application's schema. The
context holds it as the general `SchemaShape`, so the type argument is what restores the row types
a mutator checks against. `useWeftQueryContext()` returns `db.query` alone, for a component that
reads and never writes.

## Reading rows in a component

`useWeft` subscribes to a store and returns its current snapshot. Build the store from `db.query`
through a generated `watch<Collection>`, as [Reading data](/guides/reading-data/) covers:

```tsx title="src/todo-list.tsx"
import { useMemo, type ReactNode } from "react";
import { useWeft, useWeftDatabase } from "weftdb-react";
import type { AppSchema } from "./generated/client.ts";
import { todosStore } from "./store.ts";

export function TodoList(): ReactNode {
  const db = useWeftDatabase<AppSchema>();
  const todos = useWeft(useMemo(() => todosStore(db), [db]));
  return (
    <ul>
      {todos.map((todo) => (
        <li key={String(todo.rowUid)}>{todo.title}</li>
      ))}
    </ul>
  );
}
```

Store identity is held by the query layer, keyed on the query context and the statement's compiled
SQL and parameters. A callback that builds a fresh statement on every render therefore still
resolves to one store and one subscription, and two components reading the same list share both.

A snapshot is stable between two reads that observed no change, so `useSyncExternalStore` under
`useWeft` cannot tear, and an unchanged row is the same object it was on the previous render.
`React.memo` on a row component then costs a reference comparison rather than a repaint.

:::note
Reads are synchronous once the database is open, so there is no per-query Suspense. Suspend once,
around the await that opens the database.
:::

## Writing from an event handler

A generated mutator takes the database as its first argument, which is why no hook wraps it. Every
mutator returns a promise, and a DOM handler has nowhere to await one, so discard it with `void`:

```tsx title="src/done-button.tsx"
import type { ReactNode } from "react";
import { useWeftDatabase } from "weftdb-react";
import type { RowUid } from "weftdb/client";
import type { AppSchema } from "./generated/client.ts";
import { updateTodos } from "./generated/mutators.ts";

export function DoneButton(props: { readonly rowUid: RowUid; readonly done: boolean }): ReactNode {
  const db = useWeftDatabase<AppSchema>();
  const toggle = (): void => {
    void updateTodos(db, props.rowUid, { done: !props.done });
  };
  return <button onClick={toggle}>{props.done ? "Undo" : "Done"}</button>;
}
```

Nothing renders from that promise. The write is durable and visible when it resolves, and the row
reaches the component through the store it already subscribes to. Await the promise where the
handler has something left to do, such as closing a dialog, or catching a `MutationError` to
report a refusal.

## Rendering sync status

`useWeftStatus()` returns the current `SyncStatus` and re-renders when a field of it moves. The
projection allocates a fresh object on every read, so the store compares field by field and hands
back the previous object where nothing changed.

```tsx title="src/status-bar.tsx"
import type { ReactNode } from "react";
import { useWeftDatabase, useWeftStatus } from "weftdb-react";
import type { AppSchema } from "./generated/client.ts";

export function StatusBar(): ReactNode {
  const db = useWeftDatabase<AppSchema>();
  const status = useWeftStatus();
  return (
    <p>
      <button onClick={() => void db.setOnline(!status.online)}>{status.online ? "online" : "offline"}</button>
      {status.outstandingPhases.length > 0 ? <span>syncing</span> : <span>idle</span>}
      {status.pendingIntentCount > 0 ? <span>{status.pendingIntentCount} unsent</span> : null}
    </p>
  );
}
```

`quarantinedCount`, `resyncRequired`, and `blockedClock` are the fields a person cannot recover
from unaided, and [Handling conflicts](/guides/handling-conflicts/) covers what to offer for each.

## Editing a diff3 field

A field annotated `merge: "diff3"` can receive another device's edit while the caret is inside it.
Applying that value straight to the input moves text under the caret, so hold it back with
`Diff3EditorBuffer`:

```tsx title="src/notes-field.tsx"
import { useEffect, useRef, useState } from "react";
import { Diff3EditorBuffer, type RowUid } from "weftdb/client";
import type { FieldName, TableName } from "weftdb/client/query";

const TODOS = "todos" as TableName;
const NOTES = "notes" as FieldName;

export function useNotesDraft(rowUid: RowUid, value: string): [string, (next: string) => void] {
  const [draft, setDraft] = useState(value);
  const buffer = useRef(new Diff3EditorBuffer());

  useEffect(() => {
    for (const edit of buffer.current.receiveRemote({ tableName: TODOS, rowUid, fieldName: NOTES, value })) {
      setDraft(edit.value);
    }
  }, [rowUid, value]);

  // The caller wires `focus` and `blur` on the input to the buffer, and debounces
  // the write; see the todo list demo for the whole hook.
  return [draft, setDraft];
}
```

`receiveRemote` passes arriving values through while the field is unfocused and holds them while
it is focused. `blur()` returns whatever it held, for the caller to apply where nothing was typed
in the meantime. Flush the pending write on unmount and on `visibilitychange` as well as on blur,
or an edit made just before a tab is backgrounded goes with it.

## Showing conflict markers

Two devices editing the same lines of a `diff3` field leave marker syntax in the text itself, and
nothing else records that the row is in that state. `hasConflictMarkers(value)` answers for one
decoded field:

```ts
import { hasConflictMarkers } from "weftdb/client";

const conflicted = hasConflictMarkers(todo.notes);
```

`conflictsIn(rows)` from `weftdb-react` answers for a list of `MaterializedRow`, returning the
row, field, and value of every marked `diff3` field it finds. It is a plain function over rows the
caller already holds, so it subscribes to nothing and works outside React.

## Running in several tabs

One `SharedWorker` per origin holds the database, and every tab reaches it over a port of its own.
A component reads the same rows and writes through the same client in every tab, and a tab
coordinates nothing itself. [Multi-tab coordination](/concepts/multi-tab/) covers what one worker
per origin settles.
