---
title: CLI reference
description: Every weft command, its flags, its defaults, its output, and its exit code.
sidebar:
  order: 2
---

`weft` is the command-line interface (CLI) the `weftdb-cli` package installs. Its commands are
`generate`, `doctor`, `hash`, `client-ddl`, `server-ddl`, `serve`, `export`, and `rehydrate`. An
unrecognised command, or none, prints the usage text to stderr and sets the exit code to 1.

## Flag syntax

A flag takes its value as the next argument: `weft generate --schema src/schema.ts`. A value that
starts with `--` counts as no value, and the command fails with `missing <flag>`. `serve` also
accepts `--flag=value`, because it parses its own arguments into environment variables.

Where a command takes `--out`, the value is a file for `hash`, `client-ddl`, `server-ddl`,
`export`, and `rehydrate`, and a directory for `generate` and `doctor`. Missing parent directories
are created. Omitting `--out` on a command that writes one file sends that file to stdout instead.

## `generate`

Synopsis: `weft generate --schema <file> [--out <dir>] [--schema-module <specifier>]`.

Writes the artifacts a schema derives. [Generating artifacts](/guides/generating-artifacts/)
covers what each one holds.

| Flag                          | Required | Default                                  | Meaning                                                   |
| ----------------------------- | -------- | ---------------------------------------- | --------------------------------------------------------- |
| `--schema <file>`             | yes      | none                                     | schema module or JSON file, see schema resolution         |
| `--out <dir>`                 | no       | `weft-generated`                         | directory the artifacts are written into                  |
| `--schema-module <specifier>` | no       | the path from `--out` back to `--schema` | specifier the generated `client.ts` imports the schema by |

The artifacts are `database.ts`, `client.ts`, `mutators.ts`, `hooks.ts`, `client.sql`, and
`weft.lock.json`, plus `relationships.ts` when at least one collection declares a relationship.
Each written file prints one `weft generate: <absolute path>` line to stdout.

`weft.lock.json` holds the schema the artifacts were last generated from. When it is present in
`--out`, `generate` lints the change from it to the schema being generated, and refuses the whole
run before writing anything if the change is not additive. The refusal names one issue per line
and sets the exit code to 1. [Schema changes](/guides/schema-changes/) covers which changes are
additive.

## `doctor`

Synopsis: `weft doctor [--schema <file>] [--out <dir>]`.

Validates a schema and checks it against the recorded lock file.

| Flag              | Required | Default          | Meaning                                                        |
| ----------------- | -------- | ---------------- | -------------------------------------------------------------- |
| `--schema <file>` | no       | discovered       | schema module or JSON file, see schema resolution              |
| `--out <dir>`     | no       | `weft-generated` | directory the `weft.lock.json` to compare against is read from |

When the schema loads, these lines go to stdout in the order given:

| Line                                                                                              | Reports                                                            |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `weft doctor: schema <path>`                                                                      | the file the schema was loaded from                                |
| `weft doctor: version <n>`                                                                        | the schema's `schemaVersion`                                       |
| `weft doctor: hash <hash>`                                                                        | the schema hash                                                    |
| `weft doctor: collections <n>`                                                                    | how many collections the schema declares                           |
| `weft doctor: evolution from weft.lock.json is additive`                                          | the lock file was read and the change from it is additive          |
| `weft doctor: no weft.lock.json in <dir>; evolution not checked (run generate first)`             | `--out` holds no lock file                                         |
| `weft doctor: warning: <collection>.<relationship> references missing table <table>`              | a relationship names a collection the schema does not declare      |
| `weft doctor: warning: <collection>.<relationship> references missing field <collection>.<field>` | a relationship names a local or foreign field that is not declared |
| `weft doctor: ok`                                                                                 | validation finished                                                |

Warnings leave the exit code at 0. The exit code is 1 when no schema file is found, when the
schema fails to load or validate, or when the change recorded in `weft.lock.json` to the current
schema is not additive.

## `hash`

Synopsis: `weft hash --schema <file> [--out <file>]`.

| Flag              | Required | Default | Meaning                                           |
| ----------------- | -------- | ------- | ------------------------------------------------- |
| `--schema <file>` | yes      | none    | schema module or JSON file, see schema resolution |
| `--out <file>`    | no       | stdout  | file the hash is written to                       |

The hash is followed by a newline either way.

## `client-ddl`

Synopsis: `weft client-ddl --schema <file> [--out <file>]`.

Prints the data definition language (DDL) for the device's SQLite database: one
`CREATE TABLE IF NOT EXISTS` statement per collection, its liveness index, and one index per field
declared with `index: true`.

| Flag              | Required | Default | Meaning                                           |
| ----------------- | -------- | ------- | ------------------------------------------------- |
| `--schema <file>` | yes      | none    | schema module or JSON file, see schema resolution |
| `--out <file>`    | no       | stdout  | file the DDL is written to                        |

`weft generate` writes the same statements to `client.sql`, prefixed with a
`-- weft schema <version> <hash>` comment line.

## `server-ddl`

Synopsis: `weft server-ddl [--out <file>]`.

Prints the relay's DDL. It reads no schema, because the relay stores every application's data in
the same protocol tables.

| Flag           | Required | Default | Meaning                    |
| -------------- | -------- | ------- | -------------------------- |
| `--out <file>` | no       | stdout  | file the DDL is written to |

## `serve`

Synopsis: `weft serve [flags]`.

Runs a relay. [Running the relay](/guides/running-the-relay/) covers deployment, and
[Authenticating devices](/guides/authentication/) covers the token and JSON Web Token (JWT) models.

| Flag                           | Environment variable       | Default    | Meaning                                                        |
| ------------------------------ | -------------------------- | ---------- | -------------------------------------------------------------- |
| `--host <address>`             | `WEFT_HOST`                | `0.0.0.0`  | address to listen on                                           |
| `--port <number>`              | `WEFT_PORT`                | `8787`     | port to listen on, `0` to `65535`                              |
| `--db <path>`                  | `WEFT_DB`                  | none       | SQLite file relay state is kept in                             |
| `--keepalive-ms <number>`      | `WEFT_KEEPALIVE_MS`        | `30000`    | socket ping interval; `0` turns the keepalive off              |
| `--gc-interval-ms <number>`    | `WEFT_GC_INTERVAL_MS`      | `86400000` | tombstone sweep interval; `0` turns the sweep off              |
| `--tokens <entries>`           | `WEFT_TOKENS`              | none       | `token:subject:scope1\|scope2` entries, comma-separated        |
| `--tokens-file <path>`         | `WEFT_TOKENS_FILE`         | none       | the same list, read from a file                                |
| `--jwt-algorithms <list>`      | `WEFT_JWT_ALGORITHMS`      | none       | comma-separated accepted algorithms                            |
| `--jwt-secret <value>`         | `WEFT_JWT_SECRET`          | none       | shared secret, for `HS256`, `HS384`, or `HS512`                |
| `--jwt-secret-file <path>`     | `WEFT_JWT_SECRET_FILE`     | none       | the same secret, read from a file                              |
| `--jwt-public-key <pem>`       | `WEFT_JWT_PUBLIC_KEY`      | none       | public key, for `RS256`, `RS384`, `RS512`, `ES256`, or `ES384` |
| `--jwt-public-key-file <path>` | `WEFT_JWT_PUBLIC_KEY_FILE` | none       | the same key, read from a file                                 |
| `--jwt-issuer <value>`         | `WEFT_JWT_ISSUER`          | none       | required `iss` claim, if set                                   |
| `--jwt-audience <value>`       | `WEFT_JWT_AUDIENCE`        | none       | required `aud` claim, if set                                   |

Every flag sets the environment variable beside it, and a flag wins where both are set.
[Configuration](/reference/configuration/) holds the rules each variable is validated against.

`--help` or `-h` prints the flag list and returns without starting a relay. On success the process
writes one `weft relay: listening on <url>, storage <storage>` line to stdout and runs until
`SIGINT` or `SIGTERM`. A configuration error writes one `weft relay: <error>` line per error to
stderr; a failure to bind writes `weft relay: could not start: <message>`. Both set the exit code
to 1.

`--db` names the SQLite file the relay keeps its state in, and the file is created where it does
not exist. The startup line names that file, as in
`weft relay: listening on http://127.0.0.1:8787, storage /data/weft.sqlite`.

An unset or empty `--db` holds relay state in memory instead, and the startup line reads
`weft relay: listening on http://127.0.0.1:8787, storage in-memory (nothing is persisted)`. A relay
holding its state in memory loses every scope on restart, and each device resyncs by snapshot.

## `export`

Synopsis: `weft export --db <file> --scope <id> [--out <file>]`.

Reads one scope out of a relay SQLite file as newline-delimited JSON (NDJSON), in the shape the
relay serves a snapshot in. The file is the one `weft serve --db` writes.

| Flag           | Required | Default | Meaning                       |
| -------------- | -------- | ------- | ----------------------------- |
| `--db <file>`  | yes      | none    | relay SQLite file to read     |
| `--scope <id>` | yes      | none    | scope to export               |
| `--out <file>` | no       | stdout  | file the NDJSON is written to |

Each line is an object with a `type` of `row` or `field` and a `record`. Row records come first.
A scope the file does not hold fails with `scope <id> is not in <file>`.

## `rehydrate`

Synopsis: `weft rehydrate --snapshot <file> [--out <file>]`.

Turns the NDJSON `export` produces into `INSERT` statements for a reporting database.

| Flag                | Required | Default | Meaning                    |
| ------------------- | -------- | ------- | -------------------------- |
| `--snapshot <file>` | yes      | none    | NDJSON snapshot to read    |
| `--out <file>`      | no       | stdout  | file the SQL is written to |

Output starts with a `-- rehydrated from a weft snapshot` comment line, then one `INSERT` per row,
columns in alphabetical order. Each row carries `_weft_row_uid` and `_weft_liveness_state` beside
its domain columns, and rows whose latest record is a tombstone are emitted with
`_weft_liveness_state` set to `deleted`. The result is a projection for querying. It cannot be
loaded into a relay or into a device database.

## Schema resolution

`generate`, `doctor`, `hash`, and `client-ddl` read a schema. `server-ddl`, `serve`, `export`, and
`rehydrate` do not.

A path ending in `.json` is parsed as JSON, and the parsed value is the schema itself rather than a
wrapper around it. Any other path is imported as a module, and the schema is taken from a `schema`
named export, then a `default` export, then the first exported value with a `collections` object
and a numeric `schemaVersion`.

`generate`, `hash`, and `client-ddl` require `--schema`. `doctor` accepts it, and without it looks
in the working directory for the first of `weft.schema.ts`, `schema.ts`, `weft.schema.json`, and
`schema.json` that exists.

The loaded value is validated before any command uses it:

- `schemaVersion` is an integer of 1 or more.
- `collections` is an object, and each collection is an object with a non-empty `fields` object.
- Each field's `type` is one of `string`, `number`, `boolean`, `json`, `date`, or `enum`.
- Each field's `merge`, where present, is one of `lww`, `diff3`, or `immutable`.
- Each field's `nullable`, where present, is a boolean.
- Each field's `values`, where present, is a non-empty array of distinct strings.
- Each field's `jsonType`, where present, sits on a `json` field and has a non-empty `as`.
- No field name starts with the reserved `_weft_` prefix.

Every failing rule is reported, not only the first. The schema builder in
[Defining a schema](/guides/defining-a-schema/) enforces the same rules at compile time, so these
checks bind on a schema written as JSON.

## Exit codes

| Code | Meaning                                                                                                                                                                                       |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | the command completed, warnings included                                                                                                                                                      |
| 1    | the command name was not recognised, a required flag was missing, a schema failed to load or validate, a schema change was not additive, `doctor` found no schema, or `serve` could not start |

A failure prints `weft <command>: <message>` to stderr. To check that committed artifacts match
the schema, run `weft generate` again and compare its output with what is committed: an unchanged
schema writes identical bytes, so any difference means the committed artifacts are behind.
