---
title: Storing data on the device
description: Choosing a connector, opening a database, serving one from a shared worker, bundling it for Vite, naming it, and running on Node.
sidebar:
  order: 6
---

A device keeps its rows in SQLite. Which SQLite, and which context holds it, is the connector
passed to `configureClient` as `storage`. The generated `client.ts` supplies the schema, so an
application supplies the connector, an optional namespace, and the scope to `open`.

## Choosing a connector

| Connector        | Imported from                | Where the database lives                               |
| ---------------- | ---------------------------- | ------------------------------------------------------ |
| `browserSqlite`  | `weftdb/client`              | wa-sqlite over IndexedDB, in the calling context       |
| `sqlite`         | `weftdb/client`              | an `AsyncSqlExecutor` the caller supplies              |
| `nodeSqlite`     | `weftdb/client/storage/node` | a file, through Node's own `node:sqlite`               |
| `sharedWorker`   | `weftdb/client`              | a `SharedWorker` this connector constructs from a URL  |
| `workerEndpoint` | `weftdb/client`              | a worker already reachable over a port the caller has  |
| `inProcess`      | `weftdb/client`              | a store, transport, and query context the caller holds |

`nodeSqlite` sits behind its own specifier so `node:sqlite` stays out of a browser bundle.
`browserSqlite` loads wa-sqlite by dynamic import on first open, so a bundle that never opens one
pulls no WebAssembly.

`browserSqlite`, `sqlite`, and `nodeSqlite` own a database. `sharedWorker` and `workerEndpoint`
own none: they proxy a worker that does. Only a connector that owns a database can be handed to
`startWeftWorker`, which refuses one that cannot expose its rows.

## Opening a database from a page

A browser application puts the database in one `SharedWorker` per origin and reaches it with
`sharedWorker`. The page names the worker script; the browser routes every tab naming that script
to one worker:

```ts title="src/store.ts"
import { sharedWorker } from "weftdb/client";
import { configureClient } from "./generated/client.ts";
import storageWorkerUrl from "./storage-worker.ts?sharedworker&url";

const client = configureClient({
  storage: sharedWorker({ url: storageWorkerUrl }),
  namespace: "todo",
});

export const db = await client.open("user-1", {
  credential: () => localStorage.getItem("weft-token"),
  onError: (error) => {
    console.error(error);
  },
});

await db.start();
```

`open` returns a `WeftDatabase` and starts nothing. `start()` loads durable state, hydrates the
sync loop, and begins; until it is called the database reads and writes locally and reaches no
relay.

`credential` is a function, because the transport holds its own credential and a different one
means a new transport. The page owns it: a worker has no `localStorage` and no redirect to read a
token out of, so `start()` sends the current value across and `refreshCredential()` sends a rotated
one. `onError` receives failures with no caller to reject, such as a reconnect that failed or an
observer that threw; a refused mutation rejects its own promise instead.

## Serving databases from a shared worker

The worker script calls `startWeftWorker`, which claims `onconnect` and multiplexes every database
the origin opens over the arriving ports:

```ts title="src/storage-worker.ts"
import { browserSqlite, startWeftWorker, websocket, type ScopeId } from "weftdb/client";
import { buildSchemaDescriptor } from "weftdb/schema";
import { schema } from "./schema.ts";

startWeftWorker({
  schema: (scopeId: ScopeId) => buildSchemaDescriptor(schema, { scopeId }),
  storage: browserSqlite({
    definition: schema,
    relay: websocket({ url: "wss://relay.example.com" }),
  }),
  // The runtime that owns the session is the one that sees envelopes.
  openOptions: { debug: true },
});
```

The schema is built per scope, because a descriptor carries the scope it belongs to. Build it from
the same schema module the page was built from: the worker's tables come from its own copy, so a
page built from a different one selects columns that database has never had.

`websocket({ url })` and `http({ url })` are the shipped transports, and
[Syncing over a WebSocket](/guides/sync-over-websocket/) covers the difference. A relay that is not
at a URL is reached by passing a `RelayTransport` of your own, which is how the demos reach a relay
running in a second worker of the same browser.

`startWeftWorker` returns a handle whose `stop()` closes every database it opened and detaches
`onconnect`.

## Bundling the worker for Vite

`"./storage-worker.ts?sharedworker&url"` runs the worker module through Vite's worker pipeline and
resolves to the URL of the built chunk. `new URL("./storage-worker.ts", import.meta.url)` resolves
to the unbuilt TypeScript file, which a browser cannot execute, so a Vite build must not use it.

A project declares the `?sharedworker&url` suffix, which TypeScript does not know as a source file.

```ts title="src/workers.d.ts"
declare module "*?sharedworker&url" {
  const url: string;
  export default url;
}
```

The storage worker is a module `SharedWorker`, and `startWeftWorker` reaches its connector through
dynamic imports, which Vite's default `iife` worker format cannot hold. A project sets:

```ts title="vite.config.ts"
import { defineConfig } from "vite";

export default defineConfig({
  worker: { format: "es" },
  optimizeDeps: { exclude: ["wa-sqlite"] },
});
```

`worker: { format: "es" }` builds the worker as an ES module. `wa-sqlite` loads its `.wasm` file
relative to its own module URL, and Vite's dependency prebundling would move that module elsewhere;
excluding it keeps the relative load pointing at the file Vite serves.

A project's `tsconfig.json` compiles `weftdb`'s sources along with its own, because the package's
`exports` point at `.ts` files with no build step. `weftdb/client` is typed against browser globals
such as `SharedWorker` and `MessageEvent` regardless of which file uses them, so `lib` needs `DOM`
and `DOM.Iterable` even in a project whose own code touches neither.

## Naming a database

A database is identified by a namespace and a scope together. The namespace defaults to `weft` and
separates applications inside one origin; the scope is the unit of sync, which
[Scopes](/concepts/scopes/) covers. Two `open` calls that agree on both share one connection, one
client, one writer, and one set of unsettled intent, and the database closes when the last handle on
it closes.

Two calls that differ in either open two databases that share nothing, even under one scope. That
is what lets a demo make each tab a separate device. A namespace per tab gives every tab its own
client and its own writer inside the one worker, while the scope keeps the rows one list.

An `open` that cannot proceed rejects with a `WeftOpenError`. `conflicting_options` means a
database is already open for that identity under a different credential accessor; `schema_mismatch`
means the descriptor does not match the one the connection was built with.

## Configuring the sync loop

`sqlite`, `browserSqlite`, and `nodeSqlite` take a `sync` object, and leave every field it omits at
its default:

| Field              | Default  | Controls                                                    |
| ------------------ | -------- | ----------------------------------------------------------- |
| `requestTimeoutMs` | `120000` | how long a request may be outstanding before the loop wakes |
| `pollIntervalMs`   | `30000`  | the idle re-poll, which a relay notice shortens             |
| `maxClockSkewMs`   | `60000`  | the future-clock allowance, which must match the relay's    |

```ts
browserSqlite({
  definition: schema,
  relay: websocket({ url: "wss://relay.example.com" }),
  sync: { pollIntervalMs: 5_000 },
});
```

A shorter poll costs a request per interval per device. The idle re-poll is what covers a notice
that was dropped and a device that was away when one was owed. Setting it long therefore delays a
peer's write reaching a device whose socket missed the notice.

## Running on Node

`nodeSqlite` takes a file path and installs the DDL before first use. A test or a script opens the
same `WeftDatabase` a page does, without a worker in between:

```ts title="src/agent.ts"
import { websocket } from "weftdb/client";
import { nodeSqlite } from "weftdb/client/storage/node";
import { configureClient } from "./generated/client.ts";
import { schema } from "./schema.ts";

const client = configureClient({
  storage: nodeSqlite({
    file: "./todo.db",
    definition: schema,
    relay: websocket({ url: "ws://localhost:8787" }),
  }),
});

const db = await client.open("user-1", {
  credential: () => process.env["WEFT_TOKEN"] ?? null,
});

await db.start();
```

Pass `:memory:` as the file for a throwaway database. `sqlite` takes an `AsyncSqlExecutor`
directly, for storage neither of the shipped bindings covers.

## Managing the database lifetime

`stop()` releases the timers and the transport and leaves durable state untouched, so a stopped
database is not an offline one: it still reads and writes locally. `setOnline(false)` is the
opposite, keeping the loop and telling it the transport is unusable; writes keep landing and drain
when it comes back.

`close()` releases this holder's claim and is idempotent. `WeftDatabase` is an `AsyncDisposable`,
so `await using db = await client.open(...)` closes it at the end of the block.

`wake()` asks the sync loop to run now rather than at the next poll. It resolves when the wake is
processed, not when the relay answers, so it is a request and not a round trip.

## Inspecting a running database

Opening with `debug: true` puts a `debug` object on the database, holding the protocol's own view
of this device and a log of the last `wireLogLimit` envelopes, 64 by default. The field is absent
without the option, so the inspector is unreachable in a production build.

`debug.inspect()` resolves to a `DebugSnapshot`: this device's identity, cursor, clock, and session
state, its held and pending intent, its quarantine, and the fields and rows where its overlay
differs from its shadow. `debug.observeInspect(listener)` calls the listener with a fresh snapshot
on every status change. `debug.wireLog()` resolves to the envelopes held in the log, and
`debug.observeWire(listener)` calls the listener with each envelope as it is sent or received.
[Configuration](/reference/configuration/) lists every field a snapshot and a logged envelope
carry.

Enable it on the runtime that owns the session. A tab talking to a worker only proxies what that
worker already records, so the option belongs in `startWeftWorker`'s `openOptions` as well as, or
instead of, the page's `open`.
