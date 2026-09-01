# weftdb-demo-chat

A chat room you open in two tabs. Each tab is a separate device with its own database, outbox,
clock and sync cursor, and the relay pushes to each of them, so a message posted in one tab arrives
in the other as soon as the relay says the room moved. The message log is an event log: rows are created once and are never
edited or deleted.

Both tabs are the same person: they share one scope, and what the demo shows is a device talking to
its own other device, not two people in a room. Nothing here is collaborative.

```sh
pnpm --filter weftdb-demo-chat dev
```

Open the printed URL in two tabs.

## Things worth trying

| Try this                                   | What happens                                                                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Post in one tab                            | It appears in the other as soon as the relay says the room moved.                                                       |
| Close a tab                                | Its chip on the device strip goes quiet within 15 seconds, because its heartbeat stops.                                 |
| Go offline in one tab and keep posting     | Messages land in the outbox, the unsent count climbs, and they drain in order when you come back.                       |
| Post from both tabs while both are offline | Every message survives. Append-class rows are written once, so two devices writing at the same moment produce two rows. |
| Reload a tab with unsent messages          | They are still there. The device's own database holds the client's state.                                               |

## How it is put together

```
src/schema.ts          the schema: one event log, one mutable collection
src/generated/         weft generate output: row types, decoders, watches, mutators
src/scope.ts           what this demo calls itself, and what its scopes are prefixed with
src/store.ts           what codegen cannot know: the statements, the writes, the presence rule
src/app.tsx            the page
src/storage-worker.ts  this origin's databases, and the sync sessions beside them
src/relay-worker.ts    the relay, as a SharedWorker of this browser
dev.ts                 the page, through Vite's API
```

### The schema

Two collections, and the difference between them is the point:

```ts title="src/schema.ts"
messages: S.eventLog({ body: S.string(), device: S.string(), author: S.string(), created: S.number() }),
devices: S.collection({ device_id: S.string({ merge: "immutable" }), label: S.string(), last_seen: S.number() }),
```

`S.eventLog` declares an append-class collection. The generated mutators for `messages` carry
`create` and nothing else: there is no `update` and no `delete`, because the rows accept no write
after the transaction that created them, and the relay rejects one that arrives anyway. Two devices posting at the same moment produce two rows, so nothing has
to merge. `devices` is an ordinary collection, rewritten by each tab every 5 seconds, and its
fields merge last-writer-wins.

Run `pnpm --filter weftdb-demo-chat generate` after editing the schema. The output is committed so
the page builds without a codegen step.

### Live updates

A static page has no server behind it, so `src/relay-worker.ts` runs a real `RelayRuntime` in a
`SharedWorker` and every tab reaches it over a `MessagePort`. The page hands that port to its
storage worker before opening the database, and the sync session runs in there beside the client.
One line per database, because a line is one port and so one connection identity at the relay.

The relay names the scope to every connected tab but the one that moved it, and a device answers a
notice with an ordinary pull. The notice holds no rows, so nothing about current state travels on
it. The chip in the header reads `live` once a device has a session.

There is no socket to open in a network panel here, so the demos print every envelope to the
console instead (`weftdb-demo-shared/wire-log`). Post in one tab and the other's `← advance` and the
`→ pull` that answers it are both in the log. Envelope shape and record counts only; never the text
of a message.

### Presence

There is no presence service. Each tab writes one row into `devices` on start and every 5 seconds
after that, holding its label and `last_seen`. The strip is a compiled statement, with the ordering
and the guard against a row whose label has not arrived yet both in SQL, and it marks a device
connected if its heartbeat is under 15 seconds old. Closing a tab stops the heartbeat, so the chip
goes quiet on its own.

The order is by `device_id`, which is declared `immutable` and refused after the transaction that
wrote it, so chips keep their places while `last_seen` moves under them. That id is also how a tab
finds the row it wrote last time, which is what keeps a reload from adding a second chip for one
device.

### Identity

Two levels, from `weftdb-demo-shared/identity`. The scope lives in `localStorage`, so every tab of
one browser joins the same room and another visitor gets their own. The per-tab key lives in
`sessionStorage`, and the tab's database is named after it: each tab gets its own client, its own
file and its own writer, under the one scope the browser shares. Reloading keeps unsent work, and a
new tab is a new device.

The relay authorises nobody, because every device it serves is a tab of one person's browser and
the rows never leave the machine. One visitor's rows are separated from another's by the scope id
being long and random. That is unguessable rather than authorised, and anything modelled on this
relay needs the scope taken out of the caller's hands first.

## Scripts

| Script          | What it does                                               |
| --------------- | ---------------------------------------------------------- |
| `pnpm dev`      | the page                                                   |
| `pnpm page`     | the same, through Vite's binary (`WEFT_DEMO_PORT`: `5174`) |
| `pnpm build`    | production build of the page                               |
| `pnpm generate` | regenerate `src/generated/` from the schema                |
