---
title: Deleting rows and pruning tombstones
description: Deleting and restoring a row, what a delete leaves behind, the relay's tombstone sweep, and what a device below the floor does.
sidebar:
  order: 12
---

Deleting a row writes a liveness register rather than removing anything from it. The register sits
beside the row's fields, so a delete is never compared against a field edit and a field edit is
never compared against a delete. Both devices' work survives the comparison, and only the liveness
register has a winner.

## Deleting a row

`delete(table, rowUid)` writes that register as deleted, stamped with this device's clock reading.
It takes no precondition and reads no expected value, so it is one last-writer-wins write:

```ts
import { deleteTodos } from "./generated/mutators.ts";

await deleteTodos(db, rowUid);
```

The row stops appearing in reads as soon as the promise resolves. Every statement the query layer
compiles constrains `_weft_liveness_state` to `live` on each table it reads, so a deleted row
leaves a result without the statement mentioning deletion. A statement cannot ask for deleted rows;
the filter is appended whatever the statement says.

The row's field values stay where they are, on the device and on the relay. That is what makes a
restore complete rather than handing back a row holding one field.

## Restoring a row

`restore(table, rowUid)` writes the same register as live, stamped with the device's clock reading.
Two devices disagreeing about a row are resolved by comparing those two readings alone.

```ts
import { restoreTodos } from "./generated/mutators.ts";

await restoreTodos(db, rowUid);
```

A device that pulls a delete folds the deletion's clock reading into its own clock, so a restore it
issues afterwards carries the later reading and wins. A device holding unsent edits to a row
deleted elsewhere does not lose them: the edits reach quarantine with the row recorded as
`missing_row`, and [Handling conflicts](/guides/handling-conflicts/) covers the decision that
follows.

## Excluding event logs

A row created through `S.eventLog()` cannot be deleted or restored. Both calls throw a
`MutationError` carrying `schema_violation` before any intent is written, and `weft generate`
writes neither mutator for such a collection.

The device is what enforces this. The relay stores no record of which collection is an event log,
so a device that sends a delete anyway has it applied.

## Sweeping tombstones on the relay

A tombstone is kept so a device that was away can be told the row is gone rather than left to read
its absence as a row it never had. Keeping every tombstone for ever means storage that only grows,
so the relay sweeps them.

A sweep considers one scope. It takes every deleted row whose tombstone is older than the retention
window, purges those rows and their fields, and advances the scope's tombstone floor to cover them.
The window is 30 days. Where a scope's relay clock has moved implausibly far forward, the sweep
declines rather than treating tombstones as prematurely eligible.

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
purges nothing still advances the floor where a generation has become eligible, and a repeat call
against a caught-up scope changes no state.

:::danger
A relay that never sweeps keeps every tombstone it has written and leaves its floor at zero.
Storage grows without bound, and no device is ever told to take a snapshot, so a scope's deleted
rows are carried for the life of the deployment.
:::

## Handling a floor a device fell below

A device whose cursor sits below a scope's tombstone floor cannot be brought forward incrementally,
because the rows it missed have been purged and nothing is left to describe them. The relay refuses
its pull, the device sets `resyncRequired`, and the sync loop requests a snapshot instead.

Mutations throw `resync_required` until that snapshot lands, because authoring against state known
to be wrong would emit values derived from it. `resyncRequired` is durable, so it survives a
restart and has to render after a cold start.

A device that is up to date processes a floor advance rather than resyncing. Rows below the new
floor leave the device, and the change reaches an observer as a row marked purged. A view holding
one on screen is told, rather than left showing a row nothing can answer for.

## Removing a row's data

A delete does not remove data. It marks the row, and the values stay until a sweep purges them,
which is at least the retention window later and only once the relay has run one. A deployment that
must remove a value sooner overwrites it first and deletes the row afterwards.

Nothing removes a row's data from a device that is offline. It arrives when that device next syncs,
as the purge above, and a device that never reconnects keeps what it holds.
