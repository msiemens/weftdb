---
title: Defining a schema
description: Collections, event logs, field types, merge annotations, relationships, and naming rules.
sidebar:
  order: 1
---

A schema is one TypeScript module exporting a `SchemaDefinition`, built with `defineSchema` and the
`S` field builders from `weftdb/schema`. `weft generate` reads that module and writes the local
SQLite tables, the row types, the typed mutators, and the read hooks from it. The same module fixes
the schema hash, the value a device and the relay compare to confirm they were built from one
shape of the data.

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

## Choosing a collection or an event log

`S.collection()` and `S.eventLog()` both take a record of field definitions and an optional record
of relationships. They differ in what `weft generate` writes for the result. A collection gets
`create`, `set`, `update`, `delete`, and `restore`; an event log gets `create` alone, so nothing in
the generated interface revises or removes a row after it is written.

The kind stops at the device. The relay stores no record of which collection is an event log, so it
applies whatever operation reaches it, and a device built against a different schema is not refused.
Two devices appending to one history add two rows and have nothing to merge.

## Choosing a field type

Every builder returns a field definition carrying a type, a merge annotation, and a nullable flag.
The type decides the TypeScript type of the decoded value and the SQLite column the value is stored
in:

| Builder       | TypeScript type                  | SQLite column         |
| ------------- | -------------------------------- | --------------------- |
| `S.string()`  | `string`                         | `TEXT`                |
| `S.number()`  | `number`                         | `INTEGER`             |
| `S.boolean()` | `boolean`                        | `INTEGER`, 0 or 1     |
| `S.date()`    | `string`                         | `TEXT`                |
| `S.enum()`    | the union of the declared values | `TEXT` with a `CHECK` |
| `S.json()`    | the declared type, or `unknown`  | `TEXT`                |

`S.enum()` takes a non-empty array of strings as its first argument and refuses a repeated value.
`S.date()` holds whatever string the application writes; the library imposes no format on it.
Passing `{ nullable: true }` to any builder adds `| null` to the decoded type.

Every domain column is declared without `NOT NULL`, whatever the field's `nullable` flag says. A
field left out of a `create` is absent rather than null, and [Row
lifecycle](/concepts/row-lifecycle/) covers what a device reads for it.

### Typing a json field

A `json` field reads as `unknown` until the schema says otherwise. `as` names the TypeScript type
to emit instead, and `from` names the module to import it from:

```ts
labels: S.json({ as: "readonly string[]", default: [] }),
metadata: S.json({ as: "TodoMetadata", from: "../metadata.ts", nullable: true }),
```

`from` is resolved relative to the `--out` directory, because the generated files are what import
it. Leave `from` off for a type expression that needs no import. A name given with `from` must be a
single identifier, and `defineSchema` throws on anything else.

The generated `database.ts` carries a compile-time check that each declared type holds only values
JSON can represent, so declaring `Date` or `Map` fails to compile rather than failing at encode
time. A `json` value is encoded through a stable stringify, so two devices writing the same object
produce the same bytes whatever order they built its keys in.

## Annotating a field

### Choosing a merge annotation

Every field carries a `merge` option. [Merge model](/concepts/merge-model/) covers the mechanics:

| Value       | What it does                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------- |
| `lww`       | Keeps whichever edit carries the later clock reading, compared the same way on every device  |
| `diff3`     | Merges edits to different lines of one text field, where neither side changed the line count |
| `immutable` | Refuses every write after the transaction that created the row                               |

`lww` is the default. A `diff3` field whose two versions have unequal line counts, which is what
inserting or deleting a line produces, conflicts as a whole rather than line by line. `diff3` is
accepted only on `S.string()`, and any other builder throws as soon as the field is declared.
`immutable` is refused locally: `set` and `update` throw a `MutationError` carrying
`schema_violation` rather than reaching the relay.

### Indexing a field

`index: true` adds `CREATE INDEX <collection>_<field>` to the client DDL. Index it where a
statement narrows or orders on the field, such as `rank` and `status` above. SQLite keeps indexes
and tables in one namespace, so an index name that collides with a collection name throws.

### Defaulting an absent field

`default` is a read-time value for a field a row does not carry. Nothing writes it, nothing sends
it, and it is excluded from the schema hash. It covers rows created before the field existed:
`notes` above reads as `""` on a row written by an earlier build. `weft doctor` requires either a
default or `nullable: true` on a field added to an existing collection.

## Declaring a relationship

A collection's second argument declares its relationships, built with
`S.hasMany(table, localField, foreignField)` and `S.hasOne(table, localField, foreignField)`.
`defineSchema` resolves each one against the schema and throws when the table or either field is
not declared. `weft generate` turns each declaration into a lookup function and a joined read hook,
which [Reading data](/guides/reading-data/) covers.

A join reads declared fields. The row uid the protocol allocates is not one of them, so a
collection on either side of a join declares an `id` field of its own, as `todos` does above.
Marking it `merge: "immutable"` is what stops a foreign key from being pointed somewhere else after
the row exists.

## Naming collections and fields

`defineSchema` checks every collection and field name before returning the schema, and throws on
the first name it refuses:

- An empty name.
- A name holding a control character, which cannot survive as a column name.
- A name beginning with `_weft_`, the prefix reserved for the columns codegen adds.
- Two collections, or two fields of one collection, that differ only in the case of an ASCII
  letter, because SQLite reads them as one identifier.

`weft generate` adds one more check. It capitalises each collection name into a TypeScript
identifier, so `todo_events` and `todoEvents` produce the same one, and the command refuses to run
rather than let one collection's hooks and mutators overwrite the other's. Renaming one of the two
is the only fix.

## Setting the schema version

`defineSchema` takes the schema version as its second argument, defaulting to `1`. The relay binds
a version to the hash it first saw for it and refuses any later handshake presenting that version
with a different hash. [Changing the schema](/guides/schema-changes/) covers when to raise it and
what the relay does with each outcome.
