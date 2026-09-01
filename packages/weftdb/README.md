# weftdb

Main WeftDB runtime package.

A scope is the unit of sync and of authorization: one relay holds many scopes side by side, and a
scope holds one person's data across their devices. A bearer token resolves to one scope and one
device, and that comparison is the only boundary enforced — there is no per-row permission, and no
sharing of a scope between identities.

## Install

```sh
pnpm add weftdb weftdb-cli
```

## Import Paths

There is no bare `weftdb` specifier. Every import names a subpath, so a build pulls in what it names
and nothing else:

```ts
import { defineSchema, S, buildSchemaDescriptor, schemaHash } from "weftdb/schema";
import { configureClient, http, websocket, sharedWorker, startWeftWorker } from "weftdb/client";
import { nodeSqlite } from "weftdb/client/storage/node";
import { compileOnlyKysely, reactiveSqlQuery } from "weftdb/client/query";
import { RelayRuntime, InMemoryLinearizableStore } from "weftdb/relay";
import { startRelay } from "weftdb/relay/http/serve";
```

Those are the subpaths an application names. The rest of the `exports` map covers what the runtime,
the `weft` command and the generated files import between themselves; `package.json` in this
directory is the authority on the whole set.

`weftdb/client/storage/node`, `weftdb/relay/storage/node-sqlite`, `weftdb/relay/http/handler` and
`weftdb/relay/http/serve` reach for Node built-ins. Everything else imports in a browser and in Node
alike, though `browserSqlite`, `sharedWorker` and `startWeftWorker` need a browser at call time.

## Schema

```ts
import { defineSchema, S } from "weftdb/schema";

export const schema = defineSchema({
  tasks: S.collection({
    title: S.string(),
    notes: S.string({ merge: "diff3", default: "" }),
    done: S.boolean(),
  }),
});
```

`weft generate --schema src/schema.ts --out src/generated` turns that into `database.ts`,
`client.ts`, `mutators.ts`, `hooks.ts`, `client.sql` and `weft.lock.json`. `client.ts` holds
`AppSchema` and a `configureClient` already bound to this schema, so an application never names its
own schema type.

## Client

`configureClient` runs once at module scope and returns a `WeftClient`. `open` names the scope and
resolves to a `WeftDatabase`, which is the surface in `src/client/api.ts`: mutations, `transact`,
sync lifecycle, status, change observation, and the quarantine inbox.

```ts
import { http } from "weftdb/client";
import { nodeSqlite } from "weftdb/client/storage/node";
import { schema } from "./schema.ts";
import { configureClient } from "./generated/client.ts";
import { createTasks } from "./generated/mutators.ts";

const client = configureClient({
  namespace: "laptop",
  storage: nodeSqlite({
    file: "./laptop.db",
    definition: schema,
    relay: http({ url: "http://127.0.0.1:8787" }),
  }),
});

const db = await client.open("user-1", { credential: () => "dev-token" });
await db.start();
await createTasks(db, { title: "Write README", notes: "", done: false });
```

A write resolves once the change is durable and visible on this device; none of them waits on a
round trip, and a refusal throws `MutationError`. `db.transact` puts several writes into one SQLite
commit and one writer slot. `db.status()` and `db.observeStatus` report unsettled intent, session
state and the two durable conditions a person has to act on. `db.quarantine` is the conflict inbox.

`namespace` is the half of a database's identity beside the scope; two namespaces over one scope are
two devices, which is what makes two browser tabs two devices.

## Reading

There is no read path on the database handle. Reads are the generated `watch<Collection>` stores,
each returning a `subscribe` / `getSnapshot` pair and running against `db.query`:

```ts
import { watchTasks } from "./generated/hooks.ts";

const tasks = watchTasks(db.query, (statement) => statement.where("done", "=", false));
const stop = tasks.subscribe(() => {
  render(tasks.getSnapshot());
});
```

The callback receives a Kysely builder typed against the generated `Database`, and must hand back
one that still selects `_weft_row_uid`. `weftdb/client/query` holds `compileOnlyKysely` and
`reactiveSqlQuery` for a statement the generated stores do not cover.

## Storage Worker

One `SharedWorker` per origin holds every database that origin has open, and each tab reaches it
over a port of its own. The worker script calls `startWeftWorker`:

```ts
// worker.ts
import { browserSqlite, startWeftWorker, websocket } from "weftdb/client";
import { buildSchemaDescriptor } from "weftdb/schema";
import { schema } from "./schema.ts";

startWeftWorker({
  schema: (scopeId) => buildSchemaDescriptor(schema, { scopeId }),
  storage: browserSqlite({
    definition: schema,
    relay: websocket({ url: "wss://sync.example.com" }),
  }),
});
```

`startWeftWorker` claims the worker global's `onconnect`. The page opens through the `sharedWorker`
connector naming that script:

```ts
import { sharedWorker } from "weftdb/client";

const client = configureClient({
  storage: sharedWorker({ url: new URL("./worker.ts", import.meta.url) }),
});
```

`browserSqlite` loads wa-sqlite by dynamic import on first open, over an IndexedDB VFS, so a build
using another connector pulls no WebAssembly.

## Relay

`weftdb-cli` runs the relay from the command line, and `weftdb/relay/http/serve` starts one inside a
process of your own:

```ts
import { authContext, staticTokenAuthenticator } from "weftdb/relay/http/handler";
import { startRelay } from "weftdb/relay/http/serve";

const relay = await startRelay({
  host: "0.0.0.0",
  port: 8787,
  databasePath: "./relay.sqlite",
  authenticator: staticTokenAuthenticator(new Map([["dev-token", authContext("user-1", ["user-1"])]])),
});
```

`startRelay` resolves to a `RunningRelay` holding the bound URL, the runtime, the socket hub and
`close`. A `store` passed beside these options is a `LinearizableStore` the caller implements, and it
wins over `databasePath`.

`weftdb/relay` leaves out the HTTP and socket adapters, so a relay hosted in a browser worker
assembles `RelayRuntime` from that subpath and supplies its own transport.
`weftdb/relay/persistence/sqlite` holds `SqliteRelayStore` and `installRelaySchema`, and
`weftdb/relay/persistence/ddl` holds `generateRelayDdl()`, which takes no argument: the relay's
tables are fixed by the protocol and never derived from an application schema.

## Codegen

```ts
import { generateClientDdl } from "weftdb/codegen";
import { generate } from "weftdb/codegen/generate";
import { schema } from "./schema.ts";

const files = generate(schema, {
  clientModule: "weftdb/client",
  queryModule: "weftdb/client/query",
  runtimeModule: "weftdb/schema",
  schemaModule: "../schema.ts",
});
const ddl = generateClientDdl(schema);
```

`generate` returns the TypeScript files keyed by filename. `client.sql` and `weft.lock.json` are the
command's own work, so a script replacing `weft generate` writes those two itself.
