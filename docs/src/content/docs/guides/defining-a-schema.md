---
title: Defining a schema
description: Collections, event logs, field types, merge annotations, relationships, and the rules names must satisfy.
sidebar:
  order: 1
---

A schema is one TypeScript module exporting a `SchemaDefinition`, built with `defineSchema` and
the `S` field builders from `weftdb/schema`. Everything a device runs is derived from it:
`weft generate` reads the module and writes the local SQLite tables, the row types, the typed
mutators, and the live queries. The module also fixes the
[schema hash](/guides/schema-changes/), the value a device presents to the relay to prove which
shape of the data it was built from.

```ts title="src/schema.ts"
import { defineSchema, S } from "weftdb/schema";

export const schema = defineSchema({
  todos: S.collection(
    {
      id: S.string({ merge: "immutable" }),
      title: S.string(),
      notes: S.string({ merge: "diff3", default: "" }),
      done: S.boolean(),
      rank: S.string({ index: true }),
      status: S.enum(["open", "blocked", "done"], { index: true }),
      due_at: S.number({ nullable: true }),
      labels: S.json({ as: "readonly string[]", default: [] }),
    },
    { events: S.hasMany("todo_events", "id", "todo_id") },
  ),
  todo_events: S.eventLog({
    todo_id: S.string({ index: true }),
    kind: S.string(),
    actor: S.string(),
    created: S.number({ index: true }),
  }),
});
```

## Declaring a collection or an event log

`S.collection()` and `S.eventLog()` each take a record of field definitions, and a collection
optionally takes a record of relationships. The difference is what `weft generate` writes for the
result. A collection gets `create`, `set`, `update`, `delete`, and `restore`. An event log gets
`create` alone, so no generated code revises or removes one of its rows after it is written, and
two devices appending to one history add two rows with nothing to merge.

The distinction lives on the device. The relay keeps no record of which collection is an event
log, so it applies whatever operation reaches it, and a device built against a different schema is
not refused. Pick `S.eventLog()` for records that stand alone once created, such as an activity
history.

## Choosing a field type

Each builder returns a field definition carrying a type, a merge annotation, and a nullable flag.
The type fixes both the TypeScript type application code sees and the SQLite column the value is
stored in:

| Builder       | TypeScript type                  | SQLite column         |
| ------------- | -------------------------------- | --------------------- |
| `S.string()`  | `string`                         | `TEXT`                |
| `S.number()`  | `number`                         | `INTEGER`             |
| `S.boolean()` | `boolean`                        | `INTEGER`, 0 or 1     |
| `S.date()`    | `Temporal.Instant`               | `TEXT`                |
| `S.enum()`    | the union of the declared values | `TEXT` with a `CHECK` |
| `S.json()`    | the declared type, or `unknown`  | `TEXT`                |

`S.enum()` takes a non-empty array of strings as its first argument and refuses a repeated value.
`S.date()` decodes to a `Temporal.Instant` and stores it as the canonical string its `toString()`
produces. Passing `{ nullable: true }` to any builder adds `| null` to the decoded type.

Every domain column is declared without `NOT NULL`, whatever the field's `nullable` flag says. A
field left out of a `create` is stored as absent rather than as null, and
[Row lifecycle](/concepts/row-lifecycle/) covers what a device reads for it.

### Typing a json field

A `json` field decodes as `unknown` unless the schema names a type. `as` gives the TypeScript type
to emit, and `from` names the module to import it from:

```ts
labels: S.json({ as: "readonly string[]", default: [] }),
metadata: S.json({ as: "TodoMetadata", from: "../metadata.ts", nullable: true }),
```

`from` is resolved relative to the `--out` directory, because the generated files are what import
it. Leave it off for a type expression that needs no import. A name given with `from` must be a
single identifier, and `defineSchema` throws on anything else.

The generated `database.ts` carries a compile-time check that the declared type holds only values
JSON can represent, so declaring `Date` or `Map` fails to compile rather than failing at encode
time. Values are encoded through a stable stringify, so two devices writing the same object
produce the same bytes whatever order they built its keys in.

## Choosing a merge annotation

Every field carries a `merge` option, and [Merge model](/concepts/merge-model/) covers the
mechanics behind each value:

| Value       | What it does                                                                          |
| ----------- | ------------------------------------------------------------------------------------- |
| `lww`       | Keeps whichever edit carries the later clock reading, the same answer on every device |
| `diff3`     | Merges edits to different lines of one text value, where the line count is unchanged  |
| `immutable` | Refuses every write after the transaction that created the row                        |

`lww` is the default. `diff3` is accepted only on `S.string()`, and any other builder throws as
soon as the field is declared. Two versions of a `diff3` field with unequal line counts, which is
what inserting or deleting a line produces, conflict as a whole rather than line by line.
`immutable` is enforced on the device: `set` and `update` throw a `MutationError` carrying
`schema_violation` before anything reaches the relay.

## Indexing a field

`index: true` adds `CREATE INDEX <collection>_<field>` to the generated DDL. Index a field a
statement narrows or orders on, such as `rank` and `status` above. SQLite keeps table names and
index names in one shared pool of identifiers, so an index whose generated name matches a
collection name throws at definition time.

## Defaulting an absent field

`default` supplies a read-time value for a field a row does not carry. It is never written, never
sent, and excluded from the schema hash. Its purpose is rows created before the field existed:
`notes` above reads as `""` on a row an earlier build wrote. `weft doctor`, the schema check
command that [Generating artifacts](/guides/generating-artifacts/) covers, requires either a
`default` or `nullable: true` on a field added to an existing collection.

## Declaring a relationship

A collection's second argument declares its relationships, built with
`S.hasMany(table, localField, foreignField)` and `S.hasOne(table, localField, foreignField)`.
`defineSchema` resolves each declaration against the schema and throws when the table or either
field is missing. `weft generate` turns each one into a lookup function and a joined live query,
which [Reading data](/guides/reading-data/) covers.

A join reads declared fields only. Every row also carries a row uid, the identity the sync
protocol allocates at create ([Row lifecycle](/concepts/row-lifecycle/) covers it), and that
identity is not a declared field. A collection on either side of a join therefore declares an `id`
field of its own, as `todos` does above. Marking it `merge: "immutable"` is what keeps a foreign
key from being pointed somewhere else once the row exists.

## Naming collections and fields

`defineSchema` checks every collection and field name and throws on the first it refuses:

- An empty name.
- A name holding a control character, which cannot survive as a column name.
- A name beginning with `_weft_`, the prefix reserved for the columns codegen adds.
- Two collections, or two fields of one collection, that differ only in the case of an ASCII
  letter, because SQLite reads them as one identifier.

`weft generate` adds one more check. It capitalises each collection name into a TypeScript
identifier, so `todo_events` and `todoEvents` produce the same one, and the command refuses to run
rather than let one collection's generated code overwrite the other's. Renaming one of the two is
the only fix.

## Setting the schema version

`defineSchema` takes the schema version as its second argument, defaulting to `1`. The relay binds
each version to the hash it first saw for it and refuses any later handshake presenting that
version with a different hash. [Changing the schema](/guides/schema-changes/) covers when to raise
the version and how the relay treats each combination.
