---
title: Generating artifacts
description: What weft generate writes, where the output belongs, when to re-run it, and calling the generator from a build script.
sidebar:
  order: 2
---

`weft generate` reads a schema module and writes the artifacts, the generated files an application
imports. Those are the row types, the typed mutators, the live queries, the table types statements
are compiled against, and the SQL that creates the local tables. It also writes `weft.lock.json`,
a copy of the schema the artifacts were last generated from. The command lives in `weftdb-cli`,
which installs `weft` on the path.

## Writing the artifact set

```sh
weft generate --schema src/schema.ts --out src/generated
```

`--schema` names the module exporting the schema, read from the `schema` export, the default
export, or the sole export carrying `collections` and `schemaVersion`. `--out` names the directory
to write into and defaults to `weft-generated` in the working directory. The command writes:

| Artifact           | What it holds                                                                       |
| ------------------ | ----------------------------------------------------------------------------------- |
| `database.ts`      | the `Database` interface: one property per collection, domain and `_weft_` columns  |
| `client.ts`        | `AppSchema`, and a `configureClient` bound to it                                    |
| `mutators.ts`      | `create`, `set`, `update`, `delete`, and `restore` per collection, typed on its row |
| `hooks.ts`         | a row type, a decoder, and a `watch<Collection>` store per collection               |
| `relationships.ts` | one lookup function and result type per relationship, where the schema declares any |
| `client.sql`       | the `CREATE TABLE` and `CREATE INDEX` statements for the local database             |
| `weft.lock.json`   | the schema this run generated from, read by the next run and by `weft doctor`       |

The `Database` interface in `database.ts` is written for Kysely, a TypeScript SQL query builder;
[Reading data](/guides/reading-data/) covers the statements it checks. Where no collection
declares a relationship, `relationships.ts` is left out rather than written empty. `client.sql`
opens with a comment naming the schema version and hash it came from.

Each generated module imports its siblings by fixed filenames, and `hooks.ts` imports
`relationships.ts` where it exists, so moving one file out of the directory breaks the set.
`--schema-module` overrides the specifier `client.ts` imports the schema by, which is otherwise
computed as a path from `--out` back to `--schema`.

## Placing and committing the output

Write the artifacts beside the schema, as every demo does with `src/generated`, and commit them in
the same commit as the schema edit that produced them. A build then imports `src/generated`
directly and never runs the generator, and a schema edit's effect on generated code shows up as an
ordinary diff in the change that caused it.

Everything the command writes is derived from the schema object. No timestamp and no random value
enters an artifact, so running it twice against an unchanged schema writes identical bytes.

## Regenerating after a schema edit

Run `weft generate` after every edit to the schema; nothing rebuilds the artifacts on its own. A
device computes its schema hash from the module it was built with, so a stale artifact set is a
device that disagrees with the schema it ships.

Before writing anything, the command compares the schema against the `weft.lock.json` in `--out`.
An edit that removes or reshapes what earlier builds wrote is refused. The offending paths are
named and no file is touched:

```sh
$ weft generate --schema src/schema.ts --out src/generated

weft generate: schema evolution is not additive; nothing written
  todos.notes: todos.notes changed merge from lww to diff3 [changed_field_merge]
  (weft.lock.json records the schema these artifacts were last generated from)
```

[Changing the schema](/guides/schema-changes/) lists which edits pass and how a change rolls out
to devices and the relay.

## Checking a schema without writing

`weft doctor` validates a schema and lints it against the lock file without writing anything. With
no `--schema` it looks for `weft.schema.ts`, `schema.ts`, `weft.schema.json`, and `schema.json`,
in that order:

```sh
$ weft doctor --schema src/schema.ts --out src/generated

weft doctor: schema src/schema.ts
weft doctor: version 1
weft doctor: hash da8b4c89d463cca58cad237f122138da13ca83d2bec07d3cc1b4a1235abc05aa
weft doctor: collections 2
weft doctor: evolution from weft.lock.json is additive
weft doctor: ok
```

It exits non-zero on a refused schema change, which is what makes it usable as a build step. Where
`--out` holds no lock file it says so and checks the schema alone.

## Printing one artifact

Three commands print a single value, to standard output or to `--out`:

- `weft hash --schema src/schema.ts` prints the schema hash.
- `weft client-ddl --schema src/schema.ts` prints the device DDL, without the provenance comment
  `weft generate` adds.
- `weft server-ddl` prints the relay's DDL. It takes no schema, because the relay's tables depend
  on none.

## Calling the generator from a script

The command wraps `generate` from `weftdb/codegen/generate` and `generateClientDdl` from
`weftdb/codegen`. Both are importable, for a project whose build script writes the artifacts
itself:

```ts title="scripts/generate.ts"
import { mkdir, writeFile } from "node:fs/promises";
import { generateClientDdl } from "weftdb/codegen";
import { generate } from "weftdb/codegen/generate";
import { schema } from "../src/schema.ts";

const files = generate(schema, {
  clientModule: "weftdb/client",
  queryModule: "weftdb/client/query",
  runtimeModule: "weftdb/schema",
  // Relative to the output directory, which is where the generated files sit.
  schemaModule: "../schema.ts",
});

await mkdir("src/generated", { recursive: true });
for (const [name, contents] of Object.entries(files)) {
  await writeFile(`src/generated/${name}`, contents);
}
await writeFile("src/generated/client.sql", generateClientDdl(schema));
```

`generate` returns the TypeScript files keyed by filename. `client.sql` and `weft.lock.json` are
the command's own work, so a script replacing it writes those two itself. The four module
specifiers are emitted into the generated imports verbatim, and the values above are what
`weft generate` passes.
