---
title: Merge model
description: The merge annotations, the primitive each one emits, three-way merge and its markers, event logs, and absent fields.
sidebar:
  order: 3
---

A field's `merge` option decides how two devices editing it while apart converge. It is one of
`lww`, `diff3`, or `immutable`, and there are no others. A field written without the option is
`lww`. A `diff3` field must be declared with `S.string()`.

```ts title="src/schema.ts"
import { defineSchema, S } from "weftdb/schema";

export const schema = defineSchema({
  tasks: S.collection({
    title: S.string(),
    notes: S.string({ merge: "diff3", default: "" }),
    rank: S.string({ index: true }),
    external_ref: S.string({ merge: "immutable", nullable: true }),
  }),
  task_events: S.eventLog({
    status: S.string(),
    changed_at: S.number({ index: true }),
  }),
});
```

## Where the annotation acts

The annotation lives in the schema and never in the value. A `diff3` field is a plain `string` to
the code that reads and writes it, so no call site has to unwrap a merge-specific shape.

Its one effect on the wire is the primitive the device emits for a write. An `lww` field emits an
ordinary set. A `diff3` field emits a conditional set that names the exact version it is a successor
to. An `immutable` field emits no set after the row exists.

The relay stores no interpreted copy of the schema, so it cannot see which annotation a field
carries. It applies whichever primitive arrives.
[Architecture](/concepts/architecture/) covers what the relay enforces without a schema, and where
that puts the correctness boundary.

## Last-writer-wins

Each field carries a hybrid logical clock (HLC) reading of the write that set it, and the higher HLC
wins. [Clocks](/concepts/clocks/) covers how a reading is built and compared.

The comparison is per field and per row, so two devices editing different fields of one record each
keep their edit. A losing candidate leaves the register alone and the transaction still commits.

Two writes carrying the same HLC are resolved by content rather than by arrival order. Identical
bytes are the same write arriving twice and count as a duplicate. Different bytes under one HLC are
refused as `hlc_reuse`, which is terminal.

## Prose merge with diff3

A conditional set, an exact-base set in the protocol, names its ancestor: the HLC and the content
hash of the value this device last held for that field. The relay applies the write when both match
what it holds. Naming the hash as well as the HLC is what stops a value that changed and changed
back from passing as an ancestor.

A mismatch stores a retryable `merge_required` receipt carrying the relay's exact field state. The
device then runs a three-way merge over its own value, the ancestor it recorded, and the value the
receipt reported. Versions of equal line count merge line by line, keeping whichever side changed a
line and either side's text where both changed it alike.

A line the two sides changed differently is wrapped. So is a whole version whose line count differs
from the ancestor's:

```text
<<<<<<< WEFT_LOCAL
the local line
=======
the remote line
>>>>>>> WEFT_REMOTE
```

The merged value becomes a new attempt in the same slot. It is stamped above the version it merged
against, and names that version as its ancestor. A device finds a conflicted field by scanning for
markers with `hasConflictMarkers`, which is exported from `weftdb/client`. Neither side stores a
record of which fields are in conflict, so the text is the one place it lives and cannot fall out of
step with itself.

[Handling conflicts](/guides/handling-conflicts/) covers presenting a conflicted field to a person.

## Repeated edits to one field

Editing one `diff3` field twice before either write settles queues two conditional sets, and each
records its own ancestor. The first names the version the device last held from the relay. The
second names the value the first one wrote, since that is the version standing locally when the
second was authored.

Repairing the first write does not re-author the second. The second keeps the value the application
gave it and the ancestor it recorded, and the version it names follows the repaired write. When the
second write is itself refused, it merges its own value against its own ancestor and the state its
receipt reports, the way any conditional set does.

[The sync protocol](/concepts/sync-protocol/) covers how the device records the link between two
such writes and what that link constrains.

## Repair budgets

A device carries a durable retry budget per slot, `clientRetryLimit`, which defaults to 5. Rebase
repairs and clock repairs are counted separately, because a transaction rewritten only because it
followed a corrected stamp spends no budget of its own. A restart does not reset either count.

Reaching the budget sends an explicit abort for the open slot and moves the transaction to
quarantine. The relay enforces no retry policy of its own; its ceiling on retryable receipts sits
far above any conforming device's budget.

## Immutable fields

Codegen omits an `immutable` field from the generated update input, so the generated types cannot
pass it to an update after the row exists. The device also refuses such a write before it becomes
durable, reporting `schema_violation`.

The relay applies a set against that field as it applies any ordinary write, because it cannot see
the declaration. Choose `immutable` for a value that must not change once a row exists, in an
application whose writes all go through the generated mutators.

## Event logs

A collection declared with `S.eventLog()` rather than `S.collection()` gets a `create` mutator and
nothing else. Codegen emits no set, delete, or restore for it, and the device refuses one that is
built by hand.

Rows created that way converge without any comparison. Each row is written once, so there is never
a second write to reconcile, and two devices creating rows draw their identities from separate
namespaces. Choose `S.eventLog()` for records that stand alone once created, such as a task's status
history.

The relay stores no row class, so this is a client-side declaration throughout. A device that writes
to an event-log row anyway is outside the convergence claim, and the relay treats the write as an
ordinary one.

## Absent fields

A field that was never written is absent. Absence is a stored state of its own, distinct from a
field holding null. An omitted field on a create is absent, and the first write to it is a first
version rather than a replacement.

Absence reaches an application through the field's `default`, a read-time value that is never stored
or transmitted. A field added in a later schema version is absent on every row written before it, so
a non-nullable addition needs a `default`. [Schema changes](/guides/schema-changes/) covers what
`weft generate` refuses.

## Ordering a list

There is no merge annotation for manual order. An application that needs one stores a sort key in an
ordinary `lww` string field and sorts ascending on it. Moving a row then writes one field, and the
rows around it keep the keys they had.

Two devices moving the same row to different places is a real disagreement, and the later edit wins
like any other `lww` field. Two devices inserting at the same position concurrently must not compute
the same key, so a key carries something that differs per device.
