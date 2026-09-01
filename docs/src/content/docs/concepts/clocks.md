---
title: Clocks
description: The hybrid logical clock, its total order, how a device emits and observes readings, the skew allowance, and a blocked clock.
sidebar:
  order: 6
---

Which of two writes to one field is later is decided by a clock reading that every device compares
the same way. That reading is a hybrid logical clock (HLC). A comparison reads only the two values
it is given, and nothing from the comparing device's own clock.

## The parts of a reading

A reading is a wall-clock time in milliseconds, a logical counter, and the writer that produced it.
The writer is the device's protocol identity, described in
[Writers and recovery](/concepts/writers-and-recovery/).

```ts
import { hlcLt, type Hlc, type WriterId } from "weftdb/core/protocol";

const laptop = "writer-1" as WriterId;
const earlier: Hlc = { wallMs: 1_700_000_000_000, logicalCounter: 0, writerId: laptop };
const later: Hlc = { wallMs: 1_700_000_000_000, logicalCounter: 1, writerId: laptop };

hlcLt(earlier, later);
```

Wall-clock time on its own is insufficient, because two writes on two devices can share a
millisecond and a clock reset backwards would rank a later write below an earlier one. A counter on
its own is insufficient, because it says nothing about how far a device's clock has drifted, which
is what the skew allowance below measures.

## Comparison

`hlcLt`, `hlcGt`, and `hlcEq` compare a reading's parts in order: wall-clock time, then the counter,
then the writer. The writer is the final tiebreak, so two distinct readings always have a strict
order and equality always means the same version rather than an unresolved tie.

That order is what an `lww` field rests on, and it is the same order the relay uses to refuse a
contradictory repeat. [Merge model](/concepts/merge-model/) covers which fields decide by clock
order alone.

## Emission and the observation floor

A device stamps a write above its emission floor, which is the greater of the last reading it
emitted and its observation floor. When the system clock has moved past that floor's wall-clock
value, the new reading takes the system value and a counter of 0. When it has not, the counter
advances instead. A device's own readings therefore never repeat and never move backward, whatever
its system clock does.

The observation floor holds current-epoch readings the device knows were authoritative or accepted.
Readings that were queued and later rejected do not enter it, so a correction after a rejection is
not forced above a value the relay already refused.

Uniqueness across devices is not a protocol invariant. Copying a database file, rolling storage
back, and repairing a clock can each produce a reading a writer has already used. Two writes under
one reading are resolved by content: identical content is a duplicate, and contradictory content is
refused as `hlc_reuse`.

## Clock skew

The relay refuses a reading whose wall-clock component is more than its allowance ahead of trusted
relay time, and stores a retryable `clock_skew` receipt. The default allowance is 60 seconds, and
the same value is configured on both sides. The receipt reports relay time and the highest
wall-clock value it would have accepted.

Repair pauses transmission and authoring for that writer, acquires a fresh fence, and rewrites the
unresolved suffix in causal order inside one device transaction. References between pending
transactions are rewritten with it, so a transaction whose ancestor moved still names where that
ancestor landed. A transaction rewritten only because it followed the corrected sequence spends no
repair budget of its own.

## A blocked clock

Repair has no valid answer when the observation floor's wall-clock value is already beyond relay
time plus the allowance. Every correction would have to be greater than the floor, and every value
greater than the floor is one the relay refuses.

Authoring then pauses, and local writes are accepted and held rather than refused.
`SyncStatus.blockedClock` reports it. The condition is durable, survives a restart, and has no
bounded duration; it clears on its own once relay time has moved far enough forward.

## Relay time

The relay keeps a safe time that never moves backward, advanced from the arrival time of each
request against a scope. It measures how long a tombstone has existed, which decides when a purge
may remove it. Device readings order a delete against a restore; they measure no duration.
[Row lifecycle](/concepts/row-lifecycle/) covers the sweep that reads it.

## What the ordering does not give you

Comparing two readings gives the same answer on every device. That answer says nothing about when
either write happened in real time. A device whose clock runs a little fast produces readings other
devices treat as later, for as long as the gap stays inside the allowance.

Two edits made without either device having seen the other are still totally ordered, and the winner
is decided by values that carry no meaning about intent. Every device applies the same answer, which
is enough where keeping one of two writes is the whole rule. It is not enough for prose, which is
what the three-way merge of a `diff3` field is for.
