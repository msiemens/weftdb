---
title: Packages
description: The three packages, the subpaths an application imports from, the environment each one runs in, and the dependencies.
sidebar:
  order: 4
---

Three packages are published: `weftdb`, the runtime; `weftdb-cli`, which provides the `weft`
command; and `weftdb-react`, the React binding. `demos/` holds four further workspace packages
that are not published.

## Published packages

| Package        | Provides                                             | Install in                                           |
| -------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| `weftdb`       | Schema, codegen, client, relay, and protocol modules | Every application built with weftdb                  |
| `weftdb-cli`   | The `weft` command                                   | A project that generates artifacts or runs the relay |
| `weftdb-react` | Hooks and a provider over an open `WeftDatabase`     | React applications                                   |

`weftdb` depends on neither of the others. [CLI reference](/reference/cli/) holds the command
surface.

## Dependencies

| Package        | Depends on                                                                         |
| -------------- | ---------------------------------------------------------------------------------- |
| `weftdb`       | `kysely` (`^0.29.5`) and `wa-sqlite`, pinned to a commit of `rhashimoto/wa-sqlite` |
| `weftdb-cli`   | `weftdb`                                                                           |
| `weftdb-react` | `weftdb` and `react` (`>=18.0.0`), both as peer dependencies                       |

`wa-sqlite` is loaded by dynamic import on the first `browserSqlite` open, so a build that uses
another connector pulls no WebAssembly.

## Subpath exports

There is no bare `weftdb` specifier, so every import names a subpath, and a build pulls in what it
names and nothing else. The subpaths below are the ones an application imports from. The package
declares further subpaths that the runtime, the command line, and the generated artifacts use
between themselves, and the `exports` map in `weftdb`'s `package.json` is the authority on the whole
set.

### Schemas and artifacts

| Subpath                   | Provides                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------- |
| `weftdb/schema`           | `S`, `defineSchema`, `schemaHash`, and `buildSchemaDescriptor`                        |
| `weftdb/codegen`          | Client DDL, Kysely table types, relationship helpers, and the additive-evolution lint |
| `weftdb/codegen/dsl`      | The schema types the DSL builds, and `schemaHash`                                     |
| `weftdb/codegen/generate` | `generate`, which returns one schema's files as strings                               |

### Device databases

| Subpath                      | Provides                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------- |
| `weftdb/client`              | `configureClient`, the connectors, the transports, `startWeftWorker`, and the database types |
| `weftdb/client/query`        | The query context, reactive statements, and the external-store adapters                      |
| `weftdb/client/storage/node` | `nodeSqlite`, a connector over `node:sqlite`                                                 |

### Relay processes

| Subpath                            | Provides                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------------------- |
| `weftdb/relay/http/serve`          | `startRelay`, `serveOptionsFromEnv`, `main`, and the `ServeOptions` and `RunningRelay` types |
| `weftdb/relay/http/handler`        | `createRelayHttpHandler`, `staticTokenAuthenticator`, and `authContext`                      |
| `weftdb/relay`                     | `RelayRuntime`, the store interfaces, the in-memory store, and `createRelayProtocol`         |
| `weftdb/relay/storage/node-sqlite` | `openSqliteExecutor`, an executor over `node:sqlite`                                         |

### Identifiers and SQL ports

| Subpath                      | Provides                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------- |
| `weftdb/core/protocol`       | Branded identifiers, wire messages, and hybrid logical clock (HLC) comparison |
| `weftdb/shared/sql/executor` | `SqlExecutor` and `AsyncSqlExecutor`, the ports a SQLite binding satisfies    |

`weftdb/client/storage/node` and `weftdb/relay/storage/node-sqlite` import `node:sqlite`, and
`weftdb/relay/http/handler` imports `node:crypto`. `weftdb/relay/http/serve` imports `node:crypto`,
`node:http`, and `node:stream`, and opens `node:sqlite` when it is given a database path. Those
subpaths need Node, and every other subpath above imports in a browser and in Node alike.

`weftdb/relay` leaves out the HTTP and socket adapters, so a relay hosted in a browser worker
assembles itself from that subpath and supplies its own transport.

Some exports of `weftdb/client` need a browser at call time even though the subpath imports in both
environments: `browserSqlite` reaches for IndexedDB, `sharedWorker` constructs a `SharedWorker`, and
`startWeftWorker` wires the worker global's `onconnect`.

## Command and binding entry points

`weftdb-cli` exports one entry point and installs the `weft` binary from it. `weftdb-react` exports
one entry point holding `WeftProvider`, `useWeft`, `useWeftDatabase`, `useWeftQueryContext`,
`useWeftStatus`, and `conflictsIn`.

## Workspace packages

`weftdb-demo-shared`, `weftdb-demo-todo`, `weftdb-demo-chat`, and `weftdb-demo-issues` are private
workspace packages. `weftdb-demo-shared` holds what the three applications have in common: opening
a database, tab identity, the development relay, and shared styles.

## SQLite bindings

`weftdb` names no SQLite build in its own code. `weftdb/relay/storage/node-sqlite` and
`weftdb/client/storage/node` open `node:sqlite`, part of Node's standard library. The `sqlite`
connector from `weftdb/client` takes an `AsyncSqlExecutor` the caller opened, so any binding that
satisfies that port serves it. `browserSqlite` is the shipped WebAssembly path, and it registers an
IndexedDB store per database. [Storing data on the device](/guides/device-storage/) covers the
choice.
