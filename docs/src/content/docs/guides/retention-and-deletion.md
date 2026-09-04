---
title: Deleting rows and pruning tombstones
description: Deleting and restoring a row, what a delete leaves behind, the relay's tombstone sweep, and the floor a device can fall below.
sidebar:
  order: 12
---

Deleting a row writes a marker rather than removing anything. The marker lives in the row's
liveness register, one value held beside the row's fields;
[Row lifecycle](/concepts/row-lifecycle/) covers it. A delete is therefore never compared against
a field edit, and a field edit never against a delete. Both devices' work survives the
comparison, and only the register itself has a winner.

## Deleting a row

`delete(table, rowUid)` writes the register as deleted, stamped with this device's clock reading.
It takes no precondition and reads no expected value, so the later of two writes to the register
wins:

```ts
import { deleteTodos } from "./generated/mutators.ts";

await deleteTodos(db, rowUid);
```

The row stops appearing in reads as soon as the promise resolves. Every statement the query layer
compiles constrains `_weft_liveness_state` to `live` on each table it reads, so a deleted row
leaves every result without the statement mentioning deletion, and no statement can ask for
deleted rows.

The row's field values stay where they are, on the device and on the relay. That is what makes a
restore complete rather than handing back a row holding one field.

## Restoring a row

`restore(table, rowUid)` writes the same register as live, stamped with the device's clock
reading. Two devices disagreeing about a row are resolved by comparing those two readings alone.

```ts
import { restoreTodos } from "./generated/mutators.ts";

await restoreTodos(db, rowUid);
```

A device that pulls a delete folds the deletion's clock reading into its own clock, so a restore
it issues afterwards carries the later reading and wins. A device holding unsent edits to a row
deleted elsewhere does not lose them: the edits reach quarantine as `missing_row`, and
[Handling conflicts](/guides/handling-conflicts/) covers the decision that follows.

## Excluding event logs

A row created through `S.eventLog()` cannot be deleted or restored. Both calls throw a
`MutationError` carrying `schema_violation` before anything durable is written, and
`weft generate` writes neither mutator for such a collection.

The device is what enforces this. The relay keeps no record of which collection is an event log,
so a device that sends a delete anyway has it applied.

## Sweeping tombstones on the relay

The deletion marker is a tombstone. It is kept so a device that was away can be told the row is
gone; a missing row cannot be told apart from one the device never had. Keeping
every tombstone for ever means storage that only grows, so the relay sweeps them.

A sweep considers one scope. It purges every deleted row whose tombstone is older than the
retention window, together with those rows' fields. The scope's tombstone floor advances to cover
them: below that mark, nothing remains that can describe a purged row. The window is 30 days.
Where a
scope's relay clock has moved implausibly far forward, the sweep declines rather than treating
tombstones as eligible early.

A relay started by `weft serve` offers every scope it knows a sweep on a timer, once a day.
`--gc-interval-ms` (`WEFT_GC_INTERVAL_MS`) changes the interval, and `0` turns the timer off. A
relay composed by hand passes `gcIntervalMs` to `startRelay`, or drives the sweep itself:

```ts title="src/sweep.ts"
import type { ScopeId } from "weftdb/core/protocol";
import type { RelayRuntime } from "weftdb/relay";

export function sweep(runtime: RelayRuntime<string>, scopes: readonly string[]): Promise<void[]> {
  return Promise.all(scopes.map((scope) => runtime.gc(scope as ScopeId)));
}
```

`gc` decides nothing about eligibility; it offers the sweep and the protocol decides. A sweep that
purges nothing still advances the floor where one has become due, and a repeat call against a
caught-up scope changes no state.

:::danger
A relay that never sweeps keeps every tombstone it has written and leaves its floor at zero.
Storage grows without bound, and no device is ever told to take a snapshot, so a scope's deleted
rows are carried for the life of the deployment.
:::

## Handling a floor a device fell below

A device that last synced below a scope's tombstone floor cannot be brought forward change by
change, because the rows it missed have been purged and nothing is left to describe them. The
relay refuses its pull, the device sets `resyncRequired`, and the sync loop requests a snapshot
instead.

Mutations throw `resync_required` until that snapshot lands, because writing against state known
to be wrong would produce values derived from it. `resyncRequired` is durable, so it survives a
restart and has to render after a cold start.

A device that is up to date processes a floor advance without resyncing. Rows below the new floor
leave the device, and the change reaches an observer as a row marked purged. A view holding one
on screen is told, rather than left showing a row nothing can answer for.

## Removing a row's data

A delete does not remove data. It marks the row, and the values stay until a sweep purges them,
which is at least the retention window later and only once the relay has run one. A deployment
that must remove a value sooner overwrites it first and deletes the row afterwards.

Nothing removes a row's data from a device that is offline. The purge arrives when that device
next syncs, and a device that never reconnects keeps what it holds.
