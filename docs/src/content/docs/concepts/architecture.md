---
title: Architecture
description: The two databases, the schema-blind relay, current-state records, and the layers between an application and the wire.
sidebar:
  order: 1
---

A weftdb application runs two SQLite databases. The device holds typed tables generated from the
application schema. The relay holds protocol records with no domain columns. Neither database is a
replica of the other, and the two share no application schema.

## Device storage

One database file belongs to one namespace and one scope together.
[Scopes](/concepts/scopes/) covers what a scope is and why it bounds a file.

The durable protocol state sits in framework tables the schema has no part in.
`_weft_client_shadow_field` and `_weft_client_shadow_row` hold the relay's records as this device
last admitted them, and `_weft_client_overlay_field` and `_weft_client_overlay_row` hold the local
values sitting over them. `_weft_client_doc` holds one row: the revision the state was written at,
and the rest of the state as JSON. A commit writes the keys it changed and leaves the others where
they are.

Each collection the schema declares becomes a table of its own, keyed by `_weft_row_uid` and
carrying one domain column per declared field. Beside each domain column the same table holds the
relay's view of that field and the clock reading it arrived under, and the same pair for the row's
liveness. A clock reading is a hybrid logical clock (HLC), described in
[Clocks](/concepts/clocks/), and [Protocol columns](/reference/protocol-columns/) lists every
column with its type.

Generated queries read the unprefixed columns, so an application sees its own writes as soon as they
commit. The `_weft_relay_` columns are what a rebase compares against and what reconciliation
installs once an outcome is known. Sending them to the relay would offer it a value that meant
something only on the device that recorded it.

## Relay storage

The relay's schema is fixed by the protocol. `generateRelayDdl()` takes no argument, so adding a
field to an application schema changes nothing the relay stores and requires no relay migration.

| Table                  | Holds                                                                     |
| ---------------------- | ------------------------------------------------------------------------- |
| `fields`               | one row per scope, table, row uid, and field: value, HLC, relay sequence  |
| `rows`                 | one row per scope, table, and row uid: liveness state, its HLC, tombstone |
| `scope_state`          | epoch, relay sequence, tombstone floor, schema selection, safe relay time |
| `schema_versions`      | append-only bindings from a schema version to a schema hash               |
| `writers`              | per writer: fence, processed sequence, creation watermark, open slot      |
| `txn_attempt_receipts` | bounded attempt outcomes, kept for retry identity and historical outcome  |

A field's value is stored as opaque bytes. The relay compares two candidates by HLC, and compares a
conditional write's declared ancestor by HLC and by a hash of those bytes. It reads no value.

## The schema-blind relay

None of what the relay enforces requires knowledge of an application schema:

| Rule               | What it settles                                                     |
| ------------------ | ------------------------------------------------------------------- |
| writer fencing     | an older connection cannot create a state transition                |
| writer sequencing  | a writer's slot N+1 waits for slot N to become terminal             |
| attempt identity   | re-sending identical bytes returns the stored outcome               |
| row liveness       | a write against a row the relay has no record of is refused         |
| tombstone floors   | a device whose cursor is below the floor is told to take a snapshot |
| schema generations | compared as opaque identities and never interpreted                 |

Merge annotations and application immutability are absent from that list. The relay stores no
interpreted copy of the schema, so it cannot see which fields an application declared `diff3` or
`immutable`. [Merge model](/concepts/merge-model/) covers how a client chooses the primitive its
declaration calls for.

## Current state, not a log

Neither database keeps a history of values. A device's domain column holds whatever that field is
now. The relay's `fields` row is overwritten in place, so a superseded value can be discarded as
soon as its successor commits.

Field absence is a stored state of its own. A field that was never written, a field holding `NULL`,
and a field holding an empty string are three different registers, and a write that names an absent
ancestor is satisfied only by genuine absence.

Deletion is the one fact current-state storage cannot express by removal, because a missing record
does not say whether it was deleted or never existed. Both sides record deletion on the row and keep
the row's field values in place, so a restore returns a whole row.
[Row lifecycle](/concepts/row-lifecycle/) covers the register that holds it and the sweep that
eventually purges it.

## Layers on the device

```mermaid
flowchart TB
  app["Application code"]
  generated["Generated mutators and hooks"]
  database["WeftDatabase"]
  core["ClientProtocol"]
  store["SqliteClientStore"]
  transport["RelayTransport"]
  runtime["RelayRuntime"]
  relayCore["RelayProtocol"]
  relayStore["LinearizableStore"]

  app --> generated
  generated --> database
  database --> core
  database --> store
  core --> transport
  transport --> runtime
  runtime --> relayCore
  runtime --> relayStore
```

Every protocol decision is taken in `ClientProtocol` and `RelayProtocol`, which are pure functions
from state and one event to the next state and a list of effects. `WeftDatabase` turns a call into
an event and projects state for rendering. `RelayRuntime` authenticates, runs one serialised write
transaction per state-changing request, and sends effects only after that transaction commits.

## The correctness boundary

Convergence holds for clients that use the generated mutation surface and follow their own schema.
Those clients emit the primitive each field's declaration calls for, refuse a write against an
`immutable` field, and refuse anything but a create against an event log.

The relay enforces every universal rule against every authenticated client, including one that does
not conform. A client that treats a `diff3` field as ordinary last-writer-wins is inside the rules
the relay checks and outside the convergence claim.
