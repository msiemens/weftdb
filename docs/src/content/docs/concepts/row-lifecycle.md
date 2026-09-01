---
title: Row lifecycle
description: Row identity from a writer's namespace, the four mutation primitives, the liveness register, tombstone generations, and the purge.
sidebar:
  order: 4
---

A row is created, its fields are set, and it is deleted and restored through a register that field
writes never touch. Keeping deletion in its own register is what lets a late field write land on a
deleted row without reviving it, and lets a delete and a restore converge whatever order they arrive
in.

## Row identity

A row's identity is `(creator writer id, creator row seq)`, encoded as one string. The writer is the
protocol identity of the device that created the row, described in
[Writers and recovery](/concepts/writers-and-recovery/). The sequence is that writer's own counter.
An application mints no identifiers; a create returns the `RowUid` the protocol allocated.

The relay refuses a create as `row_uid_collision` unless the identity names the pushing writer and
agrees with the sequence the operation declares. The sequence must also sit strictly above that
writer's creation watermark, and no row the relay holds may already carry the identity.

The watermark is retained for the life of the scope, including after a purge has removed the row
itself. A row identity that was used once cannot be used again, so a delayed message carrying an old
create cannot resurrect a purged row under its old identity.

## The four operations

Every mutation reaches the relay as one of four primitives, and there are no others.

| Operation | Relay behaviour                                                                       |
| --------- | ------------------------------------------------------------------------------------- |
| `create`  | establishes a live row, or `row_uid_collision`                                        |
| `set`     | writes one field register, or `missing_row` when the relay holds no record of the row |
| `delete`  | writes the liveness register to deleted, or `missing_row`                             |
| `restore` | writes the liveness register to live, or `missing_row`                                |

A `set` never reads or writes liveness. A field write against a deleted row updates the field and
leaves the row deleted. `delete` and `restore` carry no precondition beyond the row existing, and
never touch field values.

## The liveness register

The register is one value: a state and the HLC that set it. A hybrid logical clock (HLC) reading is
described in [Clocks](/concepts/clocks/). While the state is deleted, the register also carries the
tombstone generation the row belongs to and the relay time at which that generation opened.

```ts
import type { RowRecord } from "weftdb/client";

type Liveness = RowRecord["liveness"];
```

A `delete` or `restore` whose HLC is above the register's replaces it. Two writes carrying the same
HLC are resolved by content: the same target state is a duplicate, and contradictory target states
are refused as `hlc_reuse`. A lower HLC loses and changes nothing, and its transaction still
commits.

Leaving field values in place is what lets a restore return a complete row. If a delete discarded
them, a device that reconnected after a restore and pushed one changed field would leave a row
holding that field alone.

## Tombstone generations

A live row moving to deleted opens a generation, stamped with the relay sequence number of that
transaction and with the relay's safe time. A later delete against an already-deleted row moves the
register's HLC and leaves the generation and its time anchor alone, so a repeated delete cannot
extend how long a row survives.

A restore clears the generation outright. A delete after that restore opens a new one.

## The floor and the purge

Purging is a prefix sweep over current generations. The relay finds the greatest generation whose
age exceeds the retention period, removes every deleted row at or below it together with that row's
fields, and installs that generation as the scope's tombstone floor. The default retention period is
30 days.

Age is measured against a relay clock that never moves backward. An implausible forward jump pauses
the sweep rather than making a generation eligible early, so uncertainty can hold data longer than
the configured period and cannot shorten it. Device HLCs order a delete against a restore and never
measure how long a tombstone has existed.

A sweep that removes at least one row advances the scope's relay sequence once, so the change
reaches devices through an ordinary pull. Each device drops its own copy on the same boundary, using
the tombstone generation rather than the row's mutable sequence number. Floor processing runs after
that pull's rows and fields have been applied, so a restore delivered in the same cut is installed
before the old generation is judged against the floor.

A device whose cursor sits below the floor missed a purge, and no incremental pull can be correct
for it. The relay answers `cursor_below_tombstone_floor`, the device records that it owes a
snapshot, and mutations are refused with `resync_required` until one has been applied. Below the
floor a row's absence from a snapshot is the only signal left that it was deleted.

## Consequences of an independent register

- A late field write does not revive a deleted row. The field moves; the row's visibility does not.
- A late write is not dropped either. A device holding unsettled edits for a row that turns out to
  be deleted quarantines the whole transaction and leaves the decision to a person, as
  [Handling conflicts](/guides/handling-conflicts/) covers.
- A delete and a restore issued at once converge on the same outcome everywhere, because both
  compare against one register and the higher HLC always wins.
- A write against a purged row is refused rather than treated as an implicit create, so no device
  can recreate a row the relay holds no record of.

[Deleting rows and pruning tombstones](/guides/retention-and-deletion/) covers configuring the
retention period
and the sweep interval.
