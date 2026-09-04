---
title: Quick start
description: Install the packages, define a schema, generate the artifacts, run a relay, and sync a record between two devices.
sidebar:
  order: 2
---

By the end of this walk, something you write on one device shows up on a second device. Getting
there takes the packages, a schema describing the data, the files generated from that schema, and
a relay both devices can reach. The relay is the server devices sync through; it holds their
records and knows nothing about their shape.

## Install

Add the library, the command-line tool, and a TypeScript runner:

```sh
pnpm add weftdb weftdb-cli
pnpm add --save-dev tsx
```

`weftdb` is what application code imports from. `weftdb-cli` installs the `weft` command, which
turns a schema into the files a project imports. `tsx` runs a TypeScript file under Node without a
build step, which is how the script below is run.

## Define a schema

The schema is one TypeScript module, built with `defineSchema` and the `S` field builders:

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

The `merge` option on a field decides how edits from two devices combine when they meet. Without
it, a field keeps whichever edit carries the later clock reading, which is how `title` and `done`
behave here. `notes` is annotated `diff3`, the line-based text merge: edits to different lines of
one value combine, provided neither device changed how many lines it holds. `default` is the value
a read returns for a row that carries none.
[Defining a schema](/guides/defining-a-schema/) covers every field type and option, and
[Merge model](/concepts/merge-model/) covers each annotation in full.

## Generate the artifacts

`weft generate` reads the schema and writes the artifacts, the generated files an application
imports:

```sh
pnpm exec weft generate --schema src/schema.ts --out src/generated
```

That writes `database.ts`, `client.ts`, `mutators.ts`, `hooks.ts`, `client.sql`, and
`weft.lock.json` into `src/generated`. `client.ts` holds a client bound to this schema,
`mutators.ts` the typed write functions, and `hooks.ts` the typed live queries. `weft.lock.json`
records the schema this run generated from. A later run compares the schema against it and refuses
an edit that removes or reshapes anything already generated; an addition passes. Run the command
again after every schema edit.
[Generating artifacts](/guides/generating-artifacts/) lists every file, and
[Changing the schema](/guides/schema-changes/) covers which edits pass that check.

## Run a relay

The CLI starts one. Leave it running in its own terminal:

```sh
$ pnpm exec weft serve --tokens dev-token:user-1:user-1

weft relay: listening on http://127.0.0.1:8787, storage in-memory (nothing is persisted)
```

`--tokens` declares who may connect, as `token:subject:scope1|scope2` entries. The subject names
who a token belongs to, and each scope names a group of records the token may reach;
[Authenticating devices](/guides/authentication/) covers the first and
[Scopes](/concepts/scopes/) the second. A relay with no way to authenticate anyone refuses to
start. `--host` and `--port` move it off `0.0.0.0:8787`, and `GET /health` answers without a
token, for a process manager to poll. This run names no database file, so its state lives in
memory and stopping it discards everything the devices pushed.
[Running the relay](/guides/running-the-relay/) covers persistence and deployment.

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

`configureClient` comes from the generated `client.ts` and is already bound to the schema. `open`
names the scope to sync, `user-1` here, the same value the token was issued for. `namespace`
separates two databases that share a scope, which is what makes `laptop` and `phone` two devices
rather than two views of one. The run leaves `laptop.db` and `phone.db` behind; delete both to
start over.

`createTasks` is a generated write function. Its promise resolves as soon as the row is durable on
`laptop`, before the relay has seen anything. `watchTasks` is a generated live query: it returns a
store whose snapshot is the matching rows and whose subscription fires when they change, the same
store a React component binds to. The `http` transport sends one request per message and waits for
the answer. A WebSocket connection also lets the relay announce changes to a device, which
[Syncing over a WebSocket](/guides/sync-over-websocket/) covers.

## Where to go next

The [todo list demo](/demos/todo/) runs the same push and pull across two browser tabs, with the
unsent count, live updates, and conflicts visible as they happen.
[Using React](/guides/react/) binds a generated query to a component, in place of subscribing to
its store by hand.
