# weftdb-demo-todo

A shared todo list you open in two tabs. Each tab is a **separate device** with its own database,
its own outbox, its own clock and its own sync cursor, syncing through a real relay. Nothing is
scripted and nothing is simulated: this is the same client, relay, schema and merge machinery the
tests run against, wired up the way an application would wire it.

```sh
pnpm demo          # from the repo root
```

Then open the printed URL **in two tabs** and try to break it.

## Things worth trying

| Try this                                                 | What you should see                                                                                                                                                                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add something in one tab                                 | It appears in the other as soon as the relay says the scope moved.                                                                                                                                        |
| Go offline in one tab and keep editing                   | The list stays live, the unsent count climbs, nothing is lost. Come back online and it drains.                                                                                                            |
| Offline in both: rename in one, tick done in the other   | Both survive. Merging is per field, so two people touching one row do not overwrite each other.                                                                                                           |
| Offline in both: edit _different lines_ of the same note | diff3 merges the prose. Nobody is asked to resolve anything.                                                                                                                                              |
| Offline in both: edit _the same line_                    | Both versions come back behind `WEFT_LOCAL` / `WEFT_REMOTE` markers. Resolving is an ordinary edit, and no conflict record is left behind.                                                                |
| Delete a row in one tab while the other edits it offline | The edit is **quarantined**, not dropped and not forced through. You decide what happens to it.                                                                                                           |
| Reload a tab with unsent work                            | It is still there. The device's own database is the application's state, not a cache of the relay's.                                                                                                      |
| Reorder with ↑ / ↓                                       | One field write, a fractional index, so two tabs reordering at once do not undo each other. A key that has grown past `RANK_CORE_LIMIT` takes the rows around it along, respaced in the same transaction. |

## How it is put together

```
src/schema.ts          the schema, the only place merge behaviour is declared
src/generated/         weft generate output: row types, decoders, watches, mutators
src/store.ts           what codegen cannot know: the statements, the writes, the seed
src/app.tsx            the page
src/storage-worker.ts  this origin's databases, and the sync sessions beside them
src/relay-worker.ts    the relay, as a SharedWorker of this browser
dev.ts                 the page, through Vite's API
```

**Codegen is what an application would otherwise write by hand.**
`pnpm --filter weftdb-demo-todo generate` writes `src/generated/` from `src/schema.ts`:

```tsx
const rows = useWeft(useMemo(() => todosStore(db), [db])); // rows typed from the schema
await updateTodos(db, todo.rowUid, { done: true }); // a field the schema lacks is a type error
```

A row type, a decoder that reads each field as the type it was declared as, a statement builder
typed against the schema, and mutators per collection, with no `update` or `delete` for an
append-class collection because those rows are written once. The activity panel is the statement
builder in use: the `where`, the ordering and the bound go down to SQLite in the storage worker, so
eight rows cross the port instead of every event the scope has ever recorded. Regenerate after
touching the schema; the output is committed so the page builds without a codegen step.

**Rows are addressed by `RowUid`.** The protocol allocates one from the creating writer's namespace
(§2.6). The application mints no ids, and `todo_events.todo_id` stores that uid as its own value.

**One database per tab.** A browser normally wants one database per person however many tabs are
open, which is what one `SharedWorker` per origin gives, and a demo about two devices merging has
nothing to show under that. Each tab therefore passes a `namespace` of its own, derived from the
per-tab device key in `sessionStorage`. A database is a namespace and a scope together, so that is
one client, one file and one writer per tab, under the one scope every tab of this browser shares.
What a second tab is here is what a second laptop is in a deployment.

**Identity.** Two levels, in `weftdb-demo-shared/identity`. The _scope_ lives in `localStorage`, so
every tab of one browser opens the same list and another visitor opens their own; it survives reload
and is minted once. The per-tab key lives in `sessionStorage`, which is what the namespace is named
after: reloading keeps your unsent work, and a new tab is a new device.

**The relay is in the browser.** A static page has no server behind it, so `src/relay-worker.ts`
runs a real `RelayRuntime` in a `SharedWorker` and every tab reaches it over a `MessagePort`. That
stands in for a deployment rather than for a transport: the envelopes are the envelopes, and a push
is accepted or refused for the same reasons. It authorises nobody, because every device it serves is
a tab of one person's browser. Anything modelled on it needs the scope taken out of the caller's
hands before a second person can reach it. The scope's history lasts as long as the worker: close
every tab and the relay's copy is gone, while each tab keeps its own rows in its own database.

**Sync.** The page hands the relay's port to its storage worker before opening the database, and the
sync session runs in there beside the client. One line per database, because a line is one port and
so one connection identity at the relay. Going offline stops that device's session where the session
actually runs, so edits keep landing in the outbox and drain when it comes back.

**Watch the protocol in the console.** There is no socket to open in a network panel, because the
relay is a `SharedWorker` and the traffic is `postMessage`. The demos open with `debug: true` and
print every envelope instead, so the console shows the same sequence a deployment's socket would:

```
weft tab 1 · 0l6u → push          req…15:12 writerId=w:4b5e… deviceTxnSeq=5 attemptNo=0
weft tab 1 · 0l6u ← push_receipt  req…15:12 deviceTxnSeq=5 outcome=committed
weft tab 2 · 1ipk ← advance       scopeId=todo-0irs…
weft tab 2 · 1ipk → pull          req…2:4 fromSeq=4
weft tab 2 · 1ipk ← pull          req…2:4 fromSeq=4 throughSeq=5 fields=6 rows=1
```

That is §5.22 in three lines: the relay tells the _other_ tab its scope moved, and that tab answers
with an ordinary pull. The notice names a scope and nothing else, so no row travels on it, and the
tab that pushed is not told about its own write. The log records envelope shape and record counts
and never field values, so what you typed does not reach the console.

## Scripts

| Script          | What it does                                       |
| --------------- | -------------------------------------------------- |
| `pnpm dev`      | the page                                           |
| `pnpm page`     | the same, through Vite's binary (`WEFT_DEMO_PORT`) |
| `pnpm build`    | production build of the page                       |
| `pnpm generate` | regenerate `src/generated/` from the schema        |

`tests/demo-todo.test.ts` drives this demo as two devices under Node, against the relay it ships.
