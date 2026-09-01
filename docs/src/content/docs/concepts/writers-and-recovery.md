---
title: Writers and recovery
description: Writer identity, the fence that revokes mutation authority, epochs, held intent, classifying unresolved work, and quarantine.
sidebar:
  order: 5
---

A device's protocol identity is a writer, and a writer is disposable. Cloning a database file,
restoring a relay from backup, and rolling a device's storage back are all inside the failure model.
Each of them can leave a device unable to say whether work it authored ever executed. Fencing,
epochs, and a classification of unresolved work are what turn that question into an answer, or into
a decision a person takes.

## Writers and installations

A writer owns a sequence of transaction slots, numbered from 1, and belongs to exactly one epoch. It
is the identity that appears in a row's creation namespace, in an attempt's hash, and in the final
tiebreak of a clock reading.

An installation identifier sits beside it as diagnostic metadata. Copying a database file copies it,
so it cannot distinguish the failure it might appear to guard, and no protocol decision reads it.

Local storage is keyed by a record identifier that is never reused, and never by the writer's slot
number. A replacement writer starts its own slots at 1, so keying storage on a slot number would
overwrite the retired writer's record of slot 1 while that record is still needed.

One piece of work carries identifiers that are never conflated. The local record identifier names
durable storage. The logical intent identifier names the user's intent and survives re-authoring.
The transaction identifier names the protocol incarnation, and changes when a new body is authored.

## The writer fence

Each writer carries a fence, and a handshake that asks to acquire one advances it. Acquisition
revokes mutation authority from every connection holding an older fence. A request carrying a stale
fence may still read a receipt; it can create no new state transition.

A handshake that does not ask for a fence advances nothing and revokes nothing, so reconnecting does
not disturb another healthy copy of the same database.

Whether a handshake acquires a fence follows from the request and from the writer's own state. A
relay that refuses the device's build decides by that refusal what the device may execute, and
leaves its writer authority where it stood. A refused device therefore still takes a fence to read
the status of its unresolved slots and to retire its writer, which are the steps that settle work it
authored before the refusal. A retired writer, and a writer belonging to a superseded epoch, acquire
no fence whatever the handshake asks.

Fencing is the only rollback-proof evidence that an attempt will never execute. A device keeps no
record of what it transmitted, because such a record is device storage and device storage can roll
back. A restore could recover a state in which an already-sent attempt looks unsent.

## Epochs

An epoch is learned from the relay and never assumed. A device that has never had one confirmed
cannot author, because it would name an epoch the relay never issued.

Restoring a relay from backup mints a new epoch, which makes the replacement visible to the
protocol. Clock readings and sequence numbers from two epochs are not comparable, so a snapshot in a
new epoch installs a fresh authoritative set rather than merging into the old one. A receipt that
survived the restore may still establish what happened, and may not write anything into the new
epoch's state.

## Held intent

Authoring pauses without refusing the write under these conditions:

| Condition                      | What is missing                                         |
| ------------------------------ | ------------------------------------------------------- |
| genesis                        | no epoch has been confirmed for this device             |
| unnegotiated schema generation | the relay has not accepted this build's schema identity |
| blocked clock                  | no stamp this device could emit would be accepted       |
| writer migration               | the replacement writer has not been minted              |

Re-stamping the suffix after a clock-skew rejection is one step of the device's own state, so no
write is held for it.

The domain change and the record of intent commit in one device transaction, so the write is durable
and visible immediately. `IntentStatus` reports it as `held`, and `SyncStatus.pendingIntentCount`
counts it. Row identity is allocated at hold time except under migration, where the writer whose
namespace it would come from does not exist yet.

Being offline is not one of these conditions. A device that knows its epoch authors normally and
keeps its attempts until it can send them.

Neither condition has a bounded duration. A device never told a schema generation holds every write
until the relay accepts its build. A blocked clock lasts until relay time catches up. Held intent
would grow for as long as either lasts.

The client therefore declares a bound on it, measured as a charge for each operation plus the
length of each value. An empty queue accepts any write, however long, since a write the device
would have taken with authoring live is not one the pause may refuse. From the second write on, a
write
that would carry the queue past the bound is refused with `held_intent_limit` and everything
already held is kept, so nothing accepted is ever discarded.

`SyncStatus` reports the pressure ahead of that point. `heldIntentBytes` against
`heldIntentLimitBytes` is the warning, `heldIntentAtLimit` is the moment the queue closes, and
`heldIntentCount` separates work that cannot drain until the pause clears from the authored
remainder that `pendingIntentCount` also counts. `SyncHealth` raises `held_intent_limit` when the
queue closes, so an application can stop taking input and say why.

## Classifying unresolved intent

The absence of a receipt does not prove that an attempt will never run. Receipts are bounded
metadata and are collected once acknowledged, a response can be lost, and a restore can move a
device backwards.

A device therefore pauses transmission, acquires a fresh fence, and reads the status of each
unresolved slot under that fence:

| Classification           | What the evidence shows                                            |
| ------------------------ | ------------------------------------------------------------------ |
| `proven_unprocessed`     | no matching receipt, no foreign slot identity, a non-terminal slot |
| `proven_foreign`         | the slot was taken by a different transaction identity             |
| `historically_ambiguous` | retained evidence is insufficient to decide either way             |

None of the three is re-authored automatically. The first two warrant retiring the writer, and the
work itself moves to quarantine under the `inbox` reason. The third moves to quarantine as
`lineage_uncertain`. Both leave quarantine only by a person's decision.

## Writer migration

Proving work unprocessed or foreign means the writer has diverged from what the relay records. The
device aborts the bound retryable slot under the fence it acquired, retires the writer, reads
current state, and mints a replacement whose slots start at 1. Every unresolved transaction of the
retired writer moves to quarantine under the `inbox` reason. The replacement writer re-authors none
of it.

The retired writer's namespace is never reused, so nothing the replacement creates can collide with
a row identity the retired writer allocated.

## Quarantine and the recovery decision

Quarantine holds work that received its one reconciliation decision and now waits on a person.
Reconciliation is at transaction granularity: a transaction is never split into a quarantined half
and a still-pending half, whichever of its operations conflicts.

Work the device never transmitted and work the relay already rejected are kept apart. Work the
device has proven unprocessed, which current state shows would conflict, is never sent; the device
aborts the open slot and quarantines it. Work the relay has already rejected sits in a closed slot,
so no abort is sent and the transaction is quarantined as it stands.

| Reason              | Cause                                                          | `recoverable` |
| ------------------- | -------------------------------------------------------------- | ------------- |
| `missing_row`       | the target row is gone from the relay                          | yes           |
| `inbox`             | leftover work reclassified during migration                    | yes           |
| `retry_exhausted`   | the device's repair budget ran out and the slot was aborted    | yes           |
| `lineage_uncertain` | execution is undecidable                                       | yes           |
| `writer_diverged`   | the record belongs to a writer whose lineage cannot be trusted | no            |
| `other`             | a terminal outcome with no recovery path                       | no            |

The two decisions carry different risks and the surface recommends neither. Recovering may duplicate
work that already executed. Discarding may lose work that never ran. Recovery builds a new
transaction with fresh clock readings, a fresh logical intent, and a new row identity for a create,
so it is a new write rather than a replay. There is no bulk resolution and no policy parameter,
because either would be the automatic path the ambiguous case forbids.

Re-keying reaches no further than the entry being recovered. A create inside it takes a new row
identity, and that entry's own later operations are re-keyed onto it. An operation naming a row that
the entry does not create and the device's copy of relay state does not hold makes the entry
unrecoverable, and `recover` refuses it.

[Handling conflicts](/guides/handling-conflicts/) covers rendering an entry and taking the decision.
