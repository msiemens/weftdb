# weftdb-cli

Command-line tools for WeftDB.

## Commands

```sh
weft generate --schema src/schema.ts --out src/generated
weft doctor --schema src/schema.ts
weft doctor --schema src/schema.ts --against main:src/schema.ts
weft client-ddl --schema src/schema.ts
weft server-ddl
weft serve --db relay.sqlite --tokens dev-token:user-1:user-1
weft export --db relay.sqlite --scope user-1 --out snapshot.ndjson
weft rehydrate --snapshot snapshot.ndjson --out rehydrated.sql
```

`weft` with no command, or one it does not know, prints the usage text to stderr and exits 1. `--out`
names a directory on `generate` and `doctor` and a file everywhere else; a command that writes one
file and is given no `--out` writes it to stdout.

## Schema Modules

```ts
import { defineSchema, S } from "weftdb/schema";

export const schema = defineSchema({
  tasks: S.collection({
    title: S.string(),
  }),
});
```

`--schema` accepts a TypeScript module or JSON schema file. TypeScript modules may export
the schema as `schema`, as the default export, or as the only schema-shaped export. `doctor` takes
the flag but does not need it, looking in the working directory for `weft.schema.ts`, `schema.ts`,
`weft.schema.json` and `schema.json` in that order.

## Generated Files

`weft generate` writes `database.ts`, `client.ts`, `mutators.ts`, `hooks.ts` and `client.sql` into
`--out`, which defaults to `weft-generated`, plus `relationships.ts` when a collection declares a
relationship. Every file written prints a line to stdout.

## Client DDL

```sh
weft client-ddl --schema src/schema.ts
```

`client-ddl` prints the device's DDL, the same statements `generate` puts in `client.sql`.

## Doctor

```sh
weft doctor --schema src/schema.ts
weft doctor --schema src/schema.ts --against ../baseline/schema.ts
weft doctor --schema src/schema.ts --against main:src/schema.ts
```

Reports the schema's path and collection count. It checks field types, merge modes, enum values,
`jsonType`, and the reserved `_weft_` prefix, and warns where a relationship names a table or field
the schema does not declare.

`--against <schema module | git ref:path>` lints the schema against a baseline: a type change, a
merge or collection-kind change, a string narrowed to an enum, removed enum values, a nullability or
default change, and a new non-nullable field with no default on a collection the baseline already
had. Removed fields and collections are not reported. Findings print as `evolution:` lines and never change the exit code. A `git ref:path`
baseline is loaded with `git show` into a file beside `--schema` and removed again; it is never
written back to the working tree.

## Relay

`serve` runs the relay, and is the same entry point the container image runs. Its flags are
`--host`, `--port`, `--db`, `--keepalive-ms`, `--gc-interval-ms`, the authentication pair `--tokens`
/ `--tokens-file`, and the `--jwt-*` set that verifies signed tokens instead of listing them;
`weft serve --help` prints all of them. Every flag has an environment variable beside it
(`WEFT_HOST`, `WEFT_DB`, `WEFT_JWT_ISSUER`, and so on), which is what the container is configured
with, and a flag wins over the environment.

`--db` names the SQLite file the relay keeps its state in. Without one it keeps that state in memory
and loses every scope on restart.

`serve` and `export` are the two commands that load the relay's runtime, and both import it at the
moment they are asked for, so `weft generate` in a build step never loads the socket stack or the
SQLite binding.

## Operator SQL

```sh
weft server-ddl
weft export --db relay.sqlite --scope user-1 --out snapshot.ndjson
weft rehydrate --snapshot snapshot.ndjson --out rehydrated.sql
```

`server-ddl` prints the relay's tables and reads no schema, because the relay stores every
application's data in the same protocol tables. `export` reads one scope out of the file `serve --db`
writes, as the NDJSON a snapshot travels in, and `rehydrate` turns that into `INSERT` statements for
a reporting database. What `rehydrate` produces is a projection to query; it cannot be loaded back
into a relay or into a device.
