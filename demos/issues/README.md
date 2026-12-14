# weftdb-demo-issues

An issue tracker in three collections: `projects` hold `issues`, and `issues` hold `comments`. The
schema declares the joins between them, and the page renders the joined result. Each browser tab is
a separate device with its own database, outbox, clock, and sync cursor, syncing through the relay
this demo runs in the browser.

```sh
pnpm --filter weftdb-demo-issues dev
```

Open the printed URL in two tabs.

## What the relationships do here

The schema declares four relationships:

| Relationship      | Kind      | Resolves to                                                            |
| ----------------- | --------- | ---------------------------------------------------------------------- |
| `projects.issues` | `hasMany` | the issue count beside each project in the rail                        |
| `issues.project`  | `hasOne`  | the project name on each issue row and in the detail heading           |
| `issues.comments` | `hasMany` | the comment count on each issue row, and the thread in the detail view |
| `comments.issue`  | `hasOne`  | declared for the reverse lookup; the page does not read it             |

The generated `watchProjects` and `watchIssues` take an `include` naming the relationships to read.
`projectsStore` includes `issues`, and `issuesStore` includes `project` and `comments`, so each
row of the result carries `issues`, or `project` and `comments`, already joined. Each include is one
more statement selecting the target rows whose foreign field is in the parent statement's result.
No foreign key is written down anywhere on the page.

A join reads declared fields, and a row's protocol identity (`RowUid`) is not one, so each joined
collection declares an `id` the application mints. It is `immutable`, which the client refuses to
write again after the transaction that created the row, so a foreign key cannot be pointed
somewhere else later. Mutations still address rows by `RowUid`.

Counts are resolved from rows rather than stored on the row they describe. A comment arriving from
another device changes the count on the issue row without anything writing to the issue.

The rail's counts read every issue the tracker holds, which is why they do not move when the list
below them is narrowed. A comment thread is the other case: it is a statement narrowed to one
issue, run against SQLite in the storage worker, so only that thread crosses the port. A
relationship accessor answers a question about the tracker; a statement answers a question about
what to show.

Nothing cascades. Deleting a project leaves its issues in place, and their project name falls back
to `unknown project`. A row that points at a row this device does not hold is an ordinary state
while sync is in flight, so the page renders it rather than failing.

## Append-only comments

`comments` is declared with `S.log`, so its rows are append-class: they are written once and
are immutable from the next transaction on. The generated mutators carry `create` alone. The
client refuses a `set` or a `delete` on such a row before it reaches the outbox, and the relay
applies the same rule to anything a client sends. The thread renders as text.

Two devices commenting on one issue at the same moment produce two rows, so there is nothing to
merge.

## First-run data

A new scope is seeded once with two projects, five issues across all three statuses, and one
thread of three comments. `seedTracker` does it, guarded by a `localStorage` key beside the scope's
own. The guard is what makes it once per visitor: a second tab reads the same key, and a visitor who
deletes the seeded rows does not get them back. The ranks are chained as the seed is written rather
than read back per row, because React re-renders no subscription between two awaits inside that loop.

A device that opens empty is not evidence of a fresh scope, because every new tab is a new device
and stays empty until it has pulled. The key decides; the row count only keeps a cleared key from
seeding a scope that already holds rows.

## Comment authors

A comment's author is stored in two flat columns, `author_label` and `author_device`, and the page
reads them directly. Storing them on the row is what lets the thread render without a join back to
whatever wrote it.

## Merge behaviour

| Field                          | Annotation         | Effect                                                                                                                                                                   |
| ------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `issues.body`                  | `diff3`            | Two devices editing different lines both keep their work. Overlapping edits come back behind markers                                                                     |
| `issues.status`                | `enum` under `lww` | The later write wins, and the column rejects any value outside the set                                                                                                   |
| `projects.rank`, `issues.rank` | `lww`, indexed     | Reordering writes one field, and the run around a key that has grown past `RANK_CORE_LIMIT` with it. The keys are fractional indexes minted by `weftdb-demo-shared/rank` |
| `projects.id`, `issues.id`     | `immutable`        | Refused after the transaction that wrote it, so a join key cannot be repointed                                                                                           |

## Layout

```
src/schema.ts          collections, relationships, and merge annotations
src/generated/         weft generate output: row types, decoders, watches, mutators,
                       relationship accessors
src/store.ts           what codegen cannot know: the statements, the writes, the seed
src/app.tsx            the page
src/storage-worker.ts  this origin's databases, and the sync sessions beside them
src/relay-worker.ts    the relay, as a SharedWorker of this browser
dev.ts                 the page, through Vite's API
```

Run `pnpm --filter weftdb-demo-issues generate` after every schema edit. The output is committed, so
the page builds without a codegen step.

## Identity

Identity comes from `weftdb-demo-shared/identity` and has two levels. The scope lives in
`localStorage`, so every tab of one browser opens the same tracker and another visitor opens their
own. The per-tab key lives in `sessionStorage`, and this tab's database is named after it: a
database is a namespace and a scope together, so a namespace per tab is one client, one file and one
writer per tab. Reloading keeps your unsent work, and a new tab is a new device.

The relay authorises nobody, because every device it serves is a tab of one person's browser and
the rows never leave the machine. One visitor's rows are separated from the next visitor's by a
scope id that is long and random. That is unguessable rather than authorised, and anything modelled
on this relay needs the scope taken out of the caller's hands before a second person sees it.

## Watching the protocol

The relay is a `SharedWorker` and the traffic is `postMessage`, so there is no socket to open in a
network panel. The demos open with `debug: true` and print every envelope to the console instead
(`weftdb-demo-shared/wire-log`): the handshake and the fence it acquired, each push with its writer
slot and attempt hash, each receipt's outcome, and each pull with the cut it covers and how many
records came back. File an issue in one tab and the other tab's `← advance` and the `→ pull`
answering it are both there. Envelope shape and counts only, never field values.

## Scripts

| Script          | What it does                                               |
| --------------- | ---------------------------------------------------------- |
| `pnpm dev`      | the page                                                   |
| `pnpm page`     | the same, through Vite's binary (`WEFT_DEMO_PORT`: `5175`) |
| `pnpm build`    | production build of the page                               |
| `pnpm generate` | regenerate `src/generated/` from the schema                |
