# weftdb

TypeScript local-first sync for single-user, multi-device apps.

One relay serves many users side by side, each in a scope of their own; within a scope the data
belongs to one person and syncs across their devices. There is no collaboration: merges and the
repair UI both assume the person resolving a conflict is the person who made both sides of it.
Devices may be offline for months.

WeftDB provides:

- Typed schema definitions.
- Local client state with outbox, tombstones, conflict handling, and durable persistence.
- A browser storage worker: SQLite over WebAssembly in one `SharedWorker` per origin, serving every tab.
- A schema-blind relay/server.
- Generated SQL, TypeScript types, mutators, and typed watch stores.

## Packages

- [`weftdb`](./packages/weftdb/README.md) - runtime package and subpath exports.
- [`weftdb-react`](./packages/weftdb-react/README.md) - React hooks.
- [`weftdb-cli`](./packages/weftdb-cli/README.md) - `weft` command.

Demos live under [`demos/`](./demos) and are not published:

- [`weftdb-demo-todo`](./demos/todo-list/README.md) - a shared todo list, one device per browser tab.
- [`weftdb-demo-issues`](./demos/issues/README.md) - projects, issues and comments, joined through the schema.
- [`weftdb-demo-chat`](./demos/chat/README.md) - an append-only message log, pushed to every open tab.
- `weftdb-demo-shared` - identity, the storage worker each demo ships, and the relay they run in the browser.

## Install

In an application:

```sh
pnpm add weftdb weftdb-cli
```

In this repository:

```sh
pnpm install
```

## Try The Demo

```sh
pnpm demo
```

## Define A Schema

```ts
import { defineSchema, S } from "weftdb/schema";

export const schema = defineSchema({
  tasks: S.collection({
    title: S.string(),
    notes: S.string({ merge: "diff3", default: "" }),
    done: S.boolean(),
    rank: S.string({ index: true }),
  }),
  task_events: S.eventLog({
    task_id: S.string(),
    status: S.string(),
  }),
});
```

A field's `merge` option is one of `lww`, `diff3` or `immutable`, and `lww` is the default. Ordering
by hand is an ordinary `lww` string holding a sort key the application mints — see
`demos/shared/src/rank.ts` for one way to do it.

## Generate Artifacts

```sh
weft generate --schema src/schema.ts --out src/generated
```

That writes `database.ts`, `client.ts`, `mutators.ts`, `hooks.ts`, `client.sql` and
`weft.lock.json`. A project that would rather write them from its own build script calls the
generator directly:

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

## Open A Database

`configureClient` comes out of the generated `client.ts`, already bound to the schema. It takes a
storage connector, which is where the relay transport is named too, and `open` names the scope.

```ts
import { http } from "weftdb/client";
import { nodeSqlite } from "weftdb/client/storage/node";
import { schema } from "./schema.ts";
import { configureClient } from "./generated/client.ts";
import { createTasks } from "./generated/mutators.ts";
import { watchTasks } from "./generated/hooks.ts";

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

await createTasks(db, {
  title: "Write the sync spec",
  notes: "",
  done: false,
  rank: "m:laptop",
});

const tasks = watchTasks(db.query);
const stop = tasks.subscribe(() => {
  console.log(tasks.getSnapshot());
});
```

A write resolves once the change is durable and visible on this device, and rejects with a
`MutationError` when it was refused; none of them waits on a round trip. `db.transact` puts several
writes into one transaction. There is no read path on the database handle: reads are the generated
`watch<Collection>` stores, run against `db.query`.

`namespace` is the half of a database's identity beside the scope, so two namespaces over one scope
are two devices rather than two views of one. `packages/weftdb/package.json` is the authority on the
export surface; an application usually names `weftdb/schema`, `weftdb/client`, `weftdb/client/query`
and one storage subpath, and the generated files import the rest.

## Run The Relay

```sh
weft serve --db ./relay.sqlite --tokens dev-token:user-1:user-1
```

A `--tokens` entry is `token:subject:scope1|scope2`, and a relay with no way to authenticate anyone
refuses to start. Every flag has an environment variable of the same name — `WEFT_DB`,
`WEFT_TOKENS`, `WEFT_HOST`, `WEFT_PORT` — and the flag wins.

Docker:

```sh
docker build -t weftdb-server .
docker run -p 8787:8787 -v weft-data:/data -e WEFT_TOKENS=dev-token:user-1:user-1 weftdb-server
```

`pnpm build:server` is what the image builds with: it bundles the workspace into `dist/server.mjs`,
and the image sets `WEFT_DB=/data/weft.sqlite` over the volume it declares.

## Development

```sh
pnpm typecheck
pnpm test
pnpm build
```

Testing details are in [TESTING.md](./TESTING.md).
