---
title: Changing the schema
description: What enters the schema hash, how the relay resolves a handshake, which changes are additive, and how to roll a scope back.
sidebar:
  order: 11
---

A schema change is deployed to devices. The relay stores field values as opaque bytes and never
learns a collection's shape, so adding a field runs no migration against it.
[Architecture](/concepts/architecture/) covers why its own tables never change.

What the relay does hold is a version and a hash per scope, as fencing metadata. A device presents
its build's pair at every handshake, and the relay decides from that pair alone whether the device
may sync.

## Hashing the schema

`schemaHash(schema)` from `weftdb/schema` hashes the schema version, each collection's kind, each
field's `type`, `merge` annotation, `nullable` flag, and allowed `values`, and each relationship's
target table, both field names, and arity. Fields are read as an object keyed by name, so renaming
one changes the hash exactly as changing its type does.

`index`, a `json` field's declared type, and a field's read-time `default` are excluded. They
change what codegen writes and leave the hash where it was, so changing one is a change to devices
that needs no version bump and no agreement from the relay.

## Resolving a handshake

The relay keeps a registry binding each version it has seen to the hash it first saw for that
version, alongside the version selected for the scope. A handshake resolves against both:

| The presented pair                               | Outcome                                             |
| ------------------------------------------------ | --------------------------------------------------- |
| A version in the registry, with a different hash | Refused as `schema_hash_mismatch`                   |
| Any pair, on a scope with no schema yet          | Adopted and registered                              |
| The selected version, with its bound hash        | Accepted                                            |
| A version below the selected one                 | Refused as `schema_mismatch`                        |
| A version above the selected one, while pinned   | Refused as `schema_upgrade_blocked`                 |
| A version above the selected one                 | Adopted, and the scope's schema generation advances |

A refusal reaches the device as `SyncStatus.schemaRefusal`, carrying one of those three values. A
refused device pushes nothing until it runs a build the relay accepts. It still takes a writer fence
where it needs one to settle work authored before the refusal, which
[Writers and recovery](/concepts/writers-and-recovery/) covers. Writes keep succeeding throughout,
and they accumulate. Render the refusal, or the application looks like one whose edits stopped
reaching anybody.

A device holds its writes instead of authoring them when the relay has never told it a schema
generation, and for as long as a refusal stands. A held write is accepted, durable, and visible,
with no protocol attempt for it. [Writing data](/guides/writing-data/) covers what a held
write is and how it reads off `SyncStatus`.

Once a version has been accepted for a scope, that association is protocol history. Re-releasing
one version number with a second contract is what `schema_hash_mismatch` refuses, whatever version
is selected at the time.

## Reconciling the local database

A device that upgrades finds a local database holding the columns an earlier schema created.
Opening it creates every table the current schema adds, and adds every column an existing table
lacks: the domain column, and the `_weft_relay_<field>` and `_weft_relay_hlc_<field>` columns
holding what the relay last reported for it.

This runs on every open, so a device that skipped several versions while offline catches up in one
pass. It only ever adds. It does not compare an existing column's declared type against the
field's, and it drops and renames nothing.

A column a schema edit adds is empty for every row written before it. That is absence rather than
null, so a non-nullable field added later needs a read-time `default` for those rows to decode.

## Choosing an additive change

`lintAdditiveEvolution` from `weftdb/codegen` compares two schema definitions and reports what is
not additive. `weft generate` runs it against `weft.lock.json` and writes nothing where it reports
anything; `weft doctor` runs it and exits non-zero:

| Change                                  | Reported as                      |
| --------------------------------------- | -------------------------------- |
| Removing a collection                   | `removed_collection`             |
| Removing a field                        | `removed_field`                  |
| Changing a field's type                 | `changed_field_type`             |
| Changing a field's merge annotation     | `changed_field_merge`            |
| Making a nullable field required        | `field_became_required`          |
| Adding a required field with no default | `required_field_without_default` |
| Changing an enum's allowed values       | `changed_enum_values`            |

Adding a collection, adding a nullable field, and adding a field with a `default` pass. Renaming a
field reads as a removal and an addition, so carry the value over in application code and keep the
old field until every device has been through the change.

A build step that has its own opinion about when to check calls the function directly:

```ts title="scripts/lint-schema.ts"
import { readFile } from "node:fs/promises";
import { lintAdditiveEvolution } from "weftdb/codegen";
import type { SchemaDefinition } from "weftdb/schema";
import { schema } from "../src/schema.ts";

const previous = JSON.parse(await readFile("src/generated/weft.lock.json", "utf8")) as SchemaDefinition;
const issues = lintAdditiveEvolution(previous, schema);
for (const issue of issues) {
  process.stderr.write(`${issue.path}: ${issue.message} [${issue.code}]\n`);
}
process.exitCode = issues.length === 0 ? 0 : 1;
```

## Deploying a schema change

1. Edit the schema, and raise the version, the second argument to `defineSchema`. A hash change
   under an unchanged version is refused permanently.
2. Run `weft generate` to refresh the artifacts, and commit them with the schema edit.
3. Ship the new build the way the application is normally deployed. There is no separate step.
4. The first device to hand the relay the new pair rolls the scope forward, and the scope's schema
   generation advances with it.
5. Every other device is refused with `schema_mismatch` until it runs the new build. A device that
   was offline throughout the change is in the same position when it returns, because the handshake
   reads which build it runs and not how long it was away.

```ts title="src/schema.ts"
import { defineSchema, S } from "weftdb/schema";

export const schema = defineSchema(
  {
    todos: S.collection({
      title: S.string(),
      notes: S.string({ merge: "diff3", default: "" }),
      done: S.boolean(),
      rank: S.string({ index: true }),
      // Added in version 2, so existing rows carry no value for it.
      assignee: S.string({ nullable: true }),
    }),
  },
  2,
);
```

:::caution
A device running a stale bundle computes the handshake from that bundle. Wait for a service worker
update to finish applying before opening the database, or the device presents the old pair on every
start after the new build has shipped.
:::

## Rolling a scope back

The handshake has no path to move a scope's version backwards; a lower version always mismatches.
Moving one back is an operator action against the relay's runtime.

```ts title="src/rollback.ts"
import type { SchemaHash, SchemaVersion, ScopeId } from "weftdb/core/protocol";
import type { RelayRuntime } from "weftdb/relay";

export function rollback(runtime: RelayRuntime<string>, scope: string, version: number, hash: string): Promise<void> {
  return runtime.rollbackSchema(scope as ScopeId, version as SchemaVersion, hash as SchemaHash);
}
```

`rollbackSchema` accepts a pair already in the scope's registry and refuses anything else, so it
cannot be a second route to changing what a released version means. It advances the schema
generation and pins the selection.

While a scope is pinned, a handshake presenting a higher version is refused with
`schema_upgrade_blocked` rather than rolling the scope forward again. Nothing lifts the pin. A
further `rollbackSchema` call moves the selection to another registered pair, and pins that one.
