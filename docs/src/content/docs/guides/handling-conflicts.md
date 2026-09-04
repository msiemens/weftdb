---
title: Handling conflicts
description: Refusals thrown at the call, following a write to its outcome, reading quarantine, and the decision an entry needs.
sidebar:
  order: 10
---

A local write is durable and visible when its promise resolves, and its outcome at the relay
arrives later. Most writes the relay will not take are repaired and resent without the application
seeing anything. What survives that lands in quarantine, kept with the reason it was set aside and
waiting on a person.

## Refusing a write outright

A mutation that produces no durable write throws `MutationError` instead of returning. The
`refusal` property names the case:

| `refusal.kind`        | Meaning                                                                    |
| --------------------- | -------------------------------------------------------------------------- |
| `schema_violation`    | A write against an event log, an `immutable` field, or an undeclared field |
| `resync_required`     | This device must replace its copy of the scope before it may write         |
| `not_authorable`      | The client protocol accepted nothing for the call and committed no change  |
| `transaction_open`    | `transact` called while this database already has one open                 |
| `transaction_expired` | A client transaction ran past `maxDurationMs`                              |

`schema_violation` is decided on the device, before anything reaches the relay, because the relay
never sees the declaration. `detail` carries the collection and field it refers to:

```ts
import { MutationError } from "weftdb/client";
import { updateTodos } from "./generated/mutators.ts";

try {
  await updateTodos(db, rowUid, { title: "Write the quick start" });
} catch (error) {
  if (error instanceof MutationError && error.refusal.kind === "schema_violation") {
    report(error.refusal.detail);
  }
}
```

A write that succeeds while the device cannot send is not a refusal. Such a write is held:
durable, visible, and counted in `pendingIntentCount`, as [Writing data](/guides/writing-data/)
covers.

## Following one write

Every mutator hands back a handle. `statusOf(handle)` reads the write's current state, and
`observeIntent(handle, listener)` fires on every transition:

| `IntentStatus.kind`   | The write is                                                        |
| --------------------- | ------------------------------------------------------------------- |
| `held`                | accepted and visible, with nothing yet prepared for the relay       |
| `pending`             | sent, awaiting the relay's answer                                   |
| `repairing`           | rebased or re-stamped after an answer that permits another try      |
| `classifying`         | being placed after a writer change, rather than resent              |
| `awaiting_visibility` | decided, with the outcome not yet reflected in the rows             |
| `settled`             | decided and reflected                                               |
| `quarantined`         | set aside, carrying the entry that describes it                     |
| `unknown`             | not retained, because outcome records are bounded and are collected |

`unknown` is what an old handle answers once its outcome record has been collected, and it is not
a failure. A view that renders "saved" from a settled outcome is reporting an old receipt rather
than the current value of the row.

## Repairing a write automatically

A `diff3` write the relay answers with a newer value is rebased: the device merges its edit
against what the relay now holds and resends. A clock reading the relay finds too far ahead of its
own time is re-stamped and resent. Both count against a durable budget, and `repairing` carries
`rebaseAttempts`, `skewAttempts`, and the `retryLimit` they are measured against.

The limit defaults to 5 and is set with `clientRetryLimit` on `buildSchemaDescriptor`. Exhausting
it aborts the write into quarantine as `retry_exhausted`, so a rising attempt count is the warning
that an edit is about to need a person.

The abort waits where a later unsettled write of this device edited the same field and named this
write's value as its starting point. Such a write stays `repairing` past its budget until the one
that names it settles. [The sync protocol](/concepts/sync-protocol/) covers that reference and why
nothing can be withdrawn while it stands.

## Reading quarantine

`db.quarantine` is the conflict inbox. `count()` reads off the status, so a badge costs nothing.
`list()` builds the entries, and `subscribe(listener)` fires when the set gains or loses one:

```tsx title="src/quarantine.tsx"
import { useEffect, useState, type ReactNode } from "react";
import { useWeftDatabase, useWeftStatus } from "weftdb-react";
import type { QuarantineEntry } from "weftdb/client";
import type { AppSchema } from "./generated/client.ts";

export function Quarantine(): ReactNode {
  const db = useWeftDatabase<AppSchema>();
  const { quarantinedCount } = useWeftStatus();
  const [entries, setEntries] = useState<readonly QuarantineEntry[]>([]);

  useEffect(() => {
    const subscription = db.quarantine.subscribe(setEntries);
    void db.quarantine.list().then(setEntries);
    return () => subscription.unsubscribe();
  }, [db]);

  if (quarantinedCount === 0) return null;
  return (
    <ul>
      {entries.map((entry) => (
        <li key={entry.id}>
          <code>{entry.intent.reason}</code>
          {entry.recoverable ? (
            <button onClick={() => void db.quarantine.recover(entry.id)}>Try it again</button>
          ) : null}
          <button onClick={() => void db.quarantine.discard(entry.id)}>Discard it</button>
        </li>
      ))}
    </ul>
  );
}
```

`entry.intent.reason` says why the write was set aside:

| Reason              | What happened                                              |
| ------------------- | ---------------------------------------------------------- |
| `missing_row`       | The row the write edits is not on this device              |
| `inbox`             | The device changed writer while the write was unresolved   |
| `retry_exhausted`   | Rebasing or re-stamping ran out of budget                  |
| `lineage_uncertain` | The device cannot prove which writer the write belonged to |
| `writer_diverged`   | Two copies of this database wrote under one writer         |
| `other`             | Anything else the protocol set aside                       |

`entry.ops` carries each operation twice over. `localValue` is what the person wrote, decoded
through the field's codec, and `authoritativeField` and `authoritativeRow` are what this device
last admitted the relay holds. Either authoritative value may be null, for a field the row never
carried or a row that has since left the device, and those two render differently.

## Deciding what to do with an entry

`recover(id)` resubmits the work as a new transaction with fresh clock readings, and for a create
a fresh row uid. `discard(id)` abandons it. `resolve(id, decision)` is the same pair under one
name. All are idempotent, and an id that has left the inbox is a no-op.

Offer `recover` only where `entry.recoverable` is true. It is false for `writer_diverged` and
`other`, and false where a write targets a row this device does not hold, and the call is refused
rather than silently doing nothing.

`entry.undecidable` marks an entry the protocol cannot settle on its own.
`entry.risk.recoverRisk` and `entry.risk.discardRisk` state that entry's two costs in words a
person can read, and the surface recommends neither. Show them together with both buttons, and let
the person choose.

:::caution
There is no resolve-everything call and no policy parameter.
[Writers and recovery](/concepts/writers-and-recovery/) covers why one rule cannot be right for a
whole set of entries.
:::

## Showing a conflict marker

Two devices editing different lines of a `diff3` field merge cleanly and reach the relay with
nothing for an interface to show, as long as neither changed how many lines the field holds. Two
editing the same line, and a version whose line count differs from the ancestor's, merge into
marker syntax inside the text: `<<<<<<< WEFT_LOCAL`, a `=======` separator, and
`>>>>>>> WEFT_REMOTE` around the two versions.

Nothing else records that a row is in that state, so `hasConflictMarkers(value)` finds one by
reading the field's current value. Show the text as it stands, both halves included. A person
resolves it by editing the markers out, which is an ordinary write to the field, and nothing is
left to update once they are gone. [Using React](/guides/react/) covers editing such a field
without moving text under the caret.

## Handling a status that needs a person

Three fields of `SyncStatus` are durable, survive a restart, and cannot be cleared by waiting
alone. `health()` reports them together as `attention`, with the reasons that applied:

- `quarantinedCount` above zero means the inbox above has work in it.
- `resyncRequired` means this device missed a purge of deleted rows on the relay, and its copy
  can only be replaced whole. The sync loop requests that snapshot on its own, and mutations
  throw `resync_required` until it lands.
  [Deleting rows and pruning tombstones](/guides/retention-and-deletion/) covers how a device
  gets here.
- `blockedClock` means every clock reading this device would stamp is one the relay would
  reject, so nothing is sent. It clears itself once relay time moves past the device's own.

`schemaRefusal` is the fourth thing to render. It names why the relay refused this build's
schema, and [Changing the schema](/guides/schema-changes/) covers each value. A refused device
pushes nothing and goes on accepting writes, so an interface that hides it shows an application
whose edits quietly stopped syncing.
