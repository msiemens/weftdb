# weftdb-react

React bindings for WeftDB.

`src/index.tsx` is the whole package: a provider holding one open database for a subtree, `useWeft`
to subscribe to the framework-free stores `weft generate` writes, and the accessors around them.
There is no query hook and no mutation hook. A read is a generated store passed to `useWeft`, and a
write is a generated mutator called with the database.

## Install

Use with `react` and `weftdb`.

## Provider

Opening a database is asynchronous and application-shaped, so `WeftProvider` takes one that is
already open. Await it before the first render, behind whatever splash or Suspense boundary the
application already has:

```tsx
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WeftProvider } from "weftdb-react";
import { TaskList } from "./task-list.tsx";
import { openApp } from "./store.ts";

const container = document.querySelector("#root");
if (container === null) throw new Error("the page has no #root to mount into");

const app = await openApp();

createRoot(container).render(
  <StrictMode>
    <WeftProvider database={app.db}>
      <TaskList />
    </WeftProvider>
  </StrictMode>,
);
```

`useWeftDatabase<AppSchema>()` reads that database back under the application's schema. The context
holds it as the general `SchemaShape`, so the type argument is what restores the row types a mutator
checks against. `useWeftQueryContext()` returns `db.query` alone, for a component that reads and
never writes.

## Reading and Writing

`useWeft` subscribes to a store and returns its current value. The stores are the generated
`watch<Collection>` functions run against `db.query`, and the generated mutators take the database
as their first argument, which is why no hook wraps them:

```tsx
import { useMemo, type ReactNode } from "react";
import { useWeft, useWeftDatabase } from "weftdb-react";
import type { AppSchema } from "./generated/client.ts";
import { watchTasks } from "./generated/hooks.ts";
import { updateTasks } from "./generated/mutators.ts";

export function TaskList(): ReactNode {
  const db = useWeftDatabase<AppSchema>();
  const tasks = useWeft(
    useMemo(() => watchTasks(db.query, { query: (statement) => statement.orderBy("title") }), [db]),
  );
  if (tasks === undefined) return <p>Loading</p>;

  return (
    <ul>
      {tasks.map((task) => (
        <li key={String(task.rowUid)}>
          <button type="button" onClick={() => void updateTasks(db, task.rowUid, { done: !task.done })}>
            {task.done ? "Undo" : "Done"}
          </button>
          {task.title}
        </li>
      ))}
    </ul>
  );
}
```

Store identity is held by the query layer, keyed on the query context and the compiled SQL and
parameters of the statement and of each include, so a narrowing callback that compiles a fresh statement on every render still
resolves to one store and one subscription. Two reads that saw no change return the same snapshot
array, so `useWeft` cannot tear.

Reads are synchronous once the database is open, so nothing suspends per query. Suspend once, around
the await that opens the database.

## Status

`useWeftStatus()` returns the current `SyncStatus` and re-renders when a field of it moves. The
projection allocates a fresh object on every read, so the store compares field by field and hands
back the previous object where nothing changed:

```tsx
import type { ReactNode } from "react";
import { useWeftDatabase, useWeftStatus } from "weftdb-react";
import type { AppSchema } from "./generated/client.ts";

export function StatusBar(): ReactNode {
  const db = useWeftDatabase<AppSchema>();
  const status = useWeftStatus();

  return (
    <p>
      <button type="button" onClick={() => void db.setOnline(!status.online)}>
        {status.online ? "online" : "offline"}
      </button>
      {status.pendingIntentCount > 0 ? <span>{status.pendingIntentCount} unsent</span> : null}
    </p>
  );
}
```

## Text fields

`useTextField(value, save, { saveAfterMs })` returns `value`, `onChange`, `onFocus` and `onBlur` to
spread onto an `<input>` or `<textarea>`. A value arriving from another device while the field has
focus is held until blur, so the text never moves under the caret. Typed text is saved once typing
pauses (600 ms by default), on blur, when the page is hidden, and on unmount.

```tsx
const field = useTextField(todo.notes, (notes) => void setTodos(db, todo.rowUid, "notes", notes));
return <textarea {...field} />;
```

## Conflicts

Two devices editing the same lines of a `merge: "diff3"` field leave marker syntax in the text
itself, and nothing else records that the row is in that state. `hasConflictMarkers` from
`weftdb/client` checks one decoded field for markers.
