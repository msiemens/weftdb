---
title: Running the relay
description: Starting the process, keeping its state in a SQLite file, running it in a container, and what each surface answers.
sidebar:
  order: 7
---

The relay is a Node process serving one HTTP endpoint and one WebSocket upgrade. `weft serve`
starts it from the command line, reading the process environment and its own arguments. A flag wins
over the environment variable of the same name.

## Starting a relay

```sh
$ weft serve --tokens laptop-token:user-1:user-1

weft relay: listening on http://127.0.0.1:8787, storage in-memory (nothing is persisted)
```

`weft serve --help` prints the flags and stops. A relay with no way to authenticate a request
refuses to start rather than coming up and rejecting every one, so either a token list or the JWT
settings are required. [Authenticating devices](/guides/authentication/) covers both.

The startup line names where the relay keeps its state. The command above passes no `--db`, so this
one holds its state in memory. Nothing survives a restart, and a device whose cursor points into a
scope the relay has forgotten is told to take a snapshot.

## Persisting relay state

`--db` names the SQLite file the relay keeps its state in, and `WEFT_DB` names the same file:

```sh
$ weft serve --db ./relay.sqlite --tokens laptop-token:user-1:user-1

weft relay: listening on http://127.0.0.1:8787, storage ./relay.sqlite
```

The relay creates the file where it does not exist, and installs its own tables on every start. The
tables are the same whatever schema the application declares, and `weft server-ddl` prints them.
The relay stores field values as opaque bytes and never learns a collection's shape, which is why
adding a field is a change deployed to devices alone; [Architecture](/concepts/architecture/)
covers the arrangement.

A relay composed in a process of your own takes the file as `databasePath`:

```ts title="src/relay.ts"
import { authContext, staticTokenAuthenticator } from "weftdb/relay/http/handler";
import { startRelay } from "weftdb/relay/http/serve";

const relay = await startRelay({
  host: "0.0.0.0",
  port: 8787,
  databasePath: "./relay.sqlite",
  authenticator: staticTokenAuthenticator(new Map([["laptop-token", authContext("user-1", ["user-1"])]])),
});

process.on("SIGTERM", () => {
  void relay.close();
});
```

`startRelay` resolves to a `RunningRelay`. It holds the bound URL, the storage the startup line
reports, the runtime, the socket hub, and `close`. A `store` passed beside these options is a
`LinearizableStore` the caller implements, and it wins over `databasePath`. That is how a
deployment supplies storage the command line cannot name.
[Configuration](/reference/configuration/) lists every field `startRelay` reads, and the logger it
takes is never handed a token, a credential, or a field value.

A store backed by a SQLite binding other than `node:sqlite` keeps the same tables and the same
diff-only writes by calling `installRelaySchema` and `SqliteRelayStore`, from
`weftdb/relay/persistence/sqlite`, against an `SqlExecutor` of its own rather than
`openSqliteExecutor`'s. [Packages](/reference/packages/) covers how the subpaths compose.

## Configuring the process

Each flag sets the environment variable of the same name, so a container image fixes its command
and takes its configuration from the environment. [CLI reference](/reference/cli/) lists every flag
with its default.

`--tokens-file`, `--jwt-secret-file`, and `--jwt-public-key-file` read their value from a mounted
path, the way a Docker or Kubernetes secret arrives, and override the environment variable they
correspond to.

## Answering health checks

`GET /health` answers `{"ok": true}` with a 200 status before authentication runs, so a probe needs
no token. Every other request must be a POST carrying `Authorization: Bearer <token>`; anything
else answers 405.

One POST carries one protocol envelope and the response body carries the answer to it. The relay
answers 400 for a body that is not JSON or not an envelope, and 401 for a missing or rejected
token. It answers 500 for a handler failure, and 502 where the request produced no response.

## Limiting the request body

A request body is decoded into memory, so the relay caps it at 8 MiB. It refuses a request whose
`content-length` already declares more, and counts bytes as they arrive for one that declares no
length, refusing before the body is fully buffered. Either way the response is 413 with a JSON body
naming `payload_too_large`.

## Sweeping tombstones

A timer offers every scope the store knows about a tombstone sweep, every `--gc-interval-ms` and by
default once a day. Setting the interval to `0` turns the timer off.
[Deleting rows and pruning tombstones](/guides/retention-and-deletion/) covers what a sweep removes
and what it means for a device that was away.

## Running in a container

The `Dockerfile` in the repository builds the relay into one bundled file on a distroless base. It
sets `WEFT_DB=/data/weft.sqlite` and declares `VOLUME ["/data"]`, so an image built from it keeps
its state in a SQLite file under `/data`. Mount a volume there for the file to outlive the
container. Setting `WEFT_DB` to an empty value holds state in memory instead.

`WEFT_TOKENS` has no default and the image sets none, so a container is given its token list or its
JWT settings when it is run.

## Running behind a proxy

The relay listens over plain HTTP and applies no rate limiting to any request, authenticated or
not. Nothing limits how often a token can be tried or how many connections one caller can open.
Terminate TLS and add rate limiting in a proxy in front of the relay for any deployment reachable
from outside a trusted network.

## Running more than one process

Run one. Two relay processes must not share a database file, over either transport.

A relay holds its scope state in the process and reads the file once at startup, so two processes
each serialise writes against their own copy. Both allocate the same sequence numbers, both grant
writer authority from the same value, and each one's writes overwrite the other's. Devices then
disagree about what the scope holds, and nothing detects it.

A device that opens the WebSocket is pinned to the process holding that connection as well. Only
that process can write the scope's advance notices down it, so a second process moving the same
scope notifies nobody attached to the first.

## Exporting a scope

`weft export --db relay.sqlite --scope user-1` reads a scope out of the file `--db` names and
writes it as newline-delimited JSON, the same records a snapshot would serve a device.

`weft rehydrate --snapshot <path>` turns that file into one `INSERT` per row, with its columns in
alphabetical order. The result is a readable projection for a reporting database. It carries field
values and visible liveness alone, so it is not a database either a relay or a device can be
started from.
