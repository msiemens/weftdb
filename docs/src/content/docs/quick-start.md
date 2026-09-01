---
title: Quick start
description: Add the packages, define a schema, generate the artifacts, run a relay, and sync two devices.
sidebar:
  order: 2
---

Two devices share data once a project has the packages, a schema describing its tables, the
artifacts generated from that schema, and a relay both devices can reach. The relay is the small
server devices sync through. It holds their data and knows nothing about the schema.

## Install

Add the library, the command-line tool, and a TypeScript runner:

```sh
pnpm add weftdb weftdb-cli
pnpm add --save-dev tsx
```

`weftdb` is the package an application imports from. `weftdb-cli` provides the `weft` command,
which turns a schema into the files a project needs. `tsx` runs a TypeScript file under Node
without a build step, which is how the schema and the script below are run.

## Define a schema

Describe the data once, in TypeScript, with `defineSchema` and the `S` field builders:

```ts title="src/schema.ts"
import { defineSchema, S } from "weftdb/schema";

export const schema = defineSchema({
  tasks: S.collection({
    title: S.string(),
    notes: S.string({ merge: "diff3", default: "" }),
    done: S.boolean(),
  }),
});
```

Every field carries a `merge` option that decides how two devices' edits to it combine. Left at
its default, a field keeps whichever edit was made later, and every device decides which one that
was by reading the same clock the same way; `title` and `done` behave that way here. `notes` is
annotated `diff3`, which merges edits to different lines of one text where neither device changed
how many lines it has. `default` is what a read returns for a row that carries no value for the
field.
[Defining a schema](/guides/defining-a-schema/) covers every field type and option, and the
[merge model](/concepts/merge-model/) covers every annotation in full.

## Generate the artifacts

Run `weft generate` after writing the schema, and again after every edit to it:

```sh
pnpm exec weft generate --schema src/schema.ts --out src/generated
```

That writes `database.ts`, `client.ts`, `mutators.ts`, `hooks.ts`, `client.sql`, and
`weft.lock.json` into `src/generated`. `client.ts` holds a client already bound to this schema,
`mutators.ts` the typed write helpers, and `hooks.ts` the typed read queries. `weft.lock.json`
records the schema the artifacts came from, and a later run refuses a schema change that is not
additive rather than writing over them.
[Generating artifacts](/guides/generating-artifacts/) lists every file it writes and when to
commit them.

## Run a relay

The CLI starts one. Leave it running in its own terminal:

```sh
$ pnpm exec weft serve --tokens dev-token:user-1:user-1

weft relay: listening on http://127.0.0.1:8787, storage in-memory (nothing is persisted)
```

`--tokens` maps each bearer token to the subject presenting it and the groups of records it may
reach, as `token:subject:scope1|scope2`. A relay with no way to authenticate anyone refuses to
run. `--host` and `--port` move it off `0.0.0.0:8787`, and `GET /health` answers without a token,
for a process manager to poll. The command above names no database, so this run keeps its state in
memory, and stopping it discards every record the devices pushed.
[Running the relay](/guides/running-the-relay/) covers deployment and the file a relay keeps its
state in, along with the authentication a relay reachable from outside a laptop needs.

## Sync two devices

With the relay running in one terminal, write this file and run it in another:

```ts title="sync.ts"
import { http } from "weftdb/client";
import { nodeSqlite } from "weftdb/client/storage/node";
import { schema } from "./src/schema.ts";
import { configureClient } from "./src/generated/client.ts";
import { createTasks } from "./src/generated/mutators.ts";
import { watchTasks, type TasksRow } from "./src/generated/hooks.ts";

const credential = () => "dev-token";

function device(name: string) {
  return configureClient({
    namespace: name,
    storage: nodeSqlite({
      file: `${name}.db`,
      definition: schema,
      relay: http({ url: "http://127.0.0.1:8787" }),
    }),
  });
}

const laptop = await device("laptop").open("user-1", { credential });
await laptop.start();
await createTasks(laptop, { title: "Write the quick start", done: false });

const phone = await device("phone").open("user-1", { credential });
await phone.start();

const tasks = watchTasks(phone.query);
const arrived = new Promise<readonly TasksRow[]>((resolve) => {
  const stop = tasks.subscribe(() => {
    const rows = tasks.getSnapshot();
    if (rows.length === 0) return;
    stop();
    resolve(rows);
  });
});

for (const task of await arrived) {
  console.log(task.title);
}

await laptop.close();
await phone.close();
```

Running it with `pnpm exec tsx sync.ts` prints `Write the quick start`.

`configureClient` comes from the generated `client.ts` and is already bound to the schema.
`open` names the group of records to sync, `user-1` here, and `namespace` separates two databases
that share it, which is what makes `laptop` and `phone` two devices rather than two views of one.
They leave `laptop.db` and `phone.db` behind; delete both to start over.

`createTasks` is a generated write helper. It resolves as soon as the row is durable on `laptop`,
before the relay has seen it. `watchTasks` is a generated read query: it returns a store whose
snapshot is the matching rows and whose subscription fires when they change, which is the same
store a React component binds to. The `http` transport sends one request and waits for its answer.
A socket connection also lets the relay tell a device that something changed, which
[WebSocket sync](/guides/sync-over-websocket/) covers.

## Where to go next

The [todo list demo](/demos/todo/) runs the same push and pull across two browser tabs, with the
unsent count, live updates, and conflicts visible as they happen instead of printed to a console.
[React bindings](/guides/react/) wire a generated query to a component, in place of subscribing to
its store by hand.
