---
title: The sync protocol
description: Session order, writer slots and attempts, retryable and terminal outcomes, receipts against current authority, and pull against snapshot.
sidebar:
  order: 2
---

A device reaches the relay over one session at a time. Within that session it acquires mutation
authority, learns current state, pushes one transaction at a time, and reads the results back. Every
message names the session it belongs to, and every request names the phase it answers.

## Session order

```mermaid
sequenceDiagram
  participant Device as ClientProtocol
  participant Relay as RelayProtocol
  Device->>Relay: handshake, acquiring a writer fence
  Relay-->>Device: session id, epoch, schema generation, relay sequence
  Device->>Relay: pull from the device's cursor
  Relay-->>Device: field and row records up to a captured sequence
  Device->>Relay: push one semantic attempt
  Relay-->>Device: an attempt receipt
  Device->>Relay: pull from the device's cursor
  Relay-->>Device: the records that carry that outcome into current state
```

Which request comes next follows from current state. A device with no session handshakes. A device
that owes a snapshot takes one before anything else. A device holding an eligible slot pushes it.
Otherwise it pulls, which is what settles an outcome already decided.

A push and a pull can be outstanding at the same time, because one request may be open per phase.
The pull that resolves a push's outcome does not wait for the push to answer.

## Writer slots and attempts

Every mutation belongs to a writer and takes that writer's next `deviceTxnSeq`, which names one
protocol slot. Slot N+1 is not eligible until slot N reaches a terminal outcome. Transactions from
different writers commit in any order.

One slot may need several semantic attempts. An attempt's identity is a hash over its canonical
body: the writer, the slot, the transaction id, the attempt number, the epoch and schema generation
it was authored under, and its operations. Transport metadata is excluded from that hash, so a
retransmission of identical bytes is the same attempt.

The relay binds a slot to one transaction identity as soon as its first attempt produces a retryable
outcome. Every later attempt for that slot must present that transaction id and the next attempt
number. Two copies of a device cannot occupy one slot with different work, and two repair branches
cannot both succeed one evaluated attempt.

## Outcomes and non-outcomes

An outcome is retryable when another attempt in the same slot could repair the condition:

| Outcome          | Repair                                                |
| ---------------- | ----------------------------------------------------- |
| `merge_required` | rebase onto the exact field state the receipt reports |
| `stamp_too_low`  | re-emit above the version the receipt names           |
| `clock_skew`     | correct the clock and re-stamp the unresolved suffix  |

Terminal outcomes are a commit, an explicit abort, or a rejection: `missing_row`,
`row_uid_collision`, `malformed_op`, `hlc_reuse`, or `protocol_retry_cap_exceeded`. A terminal
outcome closes the slot for good, and the next slot becomes eligible.

Some refusals are neither. A stale writer fence, a changed epoch, a changed schema generation, a
missing predecessor, a retired writer, a forbidden scope, and an already-terminal slot all create no
receipt. So do a conflicting slot identity, an invalid attempt progression, and a full receipt
window. They advance nothing and leave the slot binding where it was, so the device may present the
same attempt again once the condition clears.

## Dependencies between queued writes

A conditional set names the version of the field it edits. Where that version is one an earlier
unsettled write of the same device produced, the reference names that write's operation instead of a
relay version. The reference is device state alone. It travels on no message, and the attempt the
relay evaluates names an HLC and a content hash the way any other attempt does.

A write another unsettled write names cannot be withdrawn. Exhausting the repair budget therefore
does not close a slot on its own. The abort waits until nothing names the write any more, because an
emptied body would leave the dependent naming a version that will never exist. Removing a write for
any other reason takes its dependents with it, and they reach quarantine as `lineage_uncertain`.
[Writers and recovery](/concepts/writers-and-recovery/) covers that reason and the decision it
needs.

## Receipts and current authority

The separation between the two is absolute. A receipt records what happened to one attempt. A pull
or a snapshot installs current state. A receipt never writes a value into the device's copy of
relay state, and current state never reports an outcome.

A terminal receipt carries `outcomeRelaySeq`, the relay's sequence number when the attempt was
evaluated. The device's local values stay in place until an admitted pull or snapshot has moved its
cursor to at least that number. `SyncStatus.awaitingVisibilityCount` counts the transactions in that
window, where the outcome is known and the device's copy of relay state has yet to reach it.

Reaching the sequence is what installs the result even when the attempt lost. A candidate that lost
a last-writer-wins comparison allocated no sequence of its own, and the winner it lost to may have
landed after the device's last pull.

## Response admission

A handshake establishes a session id. Every request carries a request id, and a device admits a
response only when the session matches and that request id is still the outstanding one for its
phase. A response belonging to an old session, a superseded request, or an already-reconciled
attempt is discarded before its payload is read.

Closing a connection is a rule about which responses may be admitted. It is no evidence that a
request already transmitted cannot still execute. That proof comes from the writer fence, covered in
[Writers and recovery](/concepts/writers-and-recovery/).

## Pull and snapshot

A pull names an epoch, a schema generation, and `fromSeq`. It names no keys, because the device's
copy of relay state is complete for its cursor: every record whose latest sequence number is at or
below the cursor is already held. The protocol therefore defines no point read of current state.

The relay opens one read transaction and captures a sequence number, a tombstone floor, an epoch,
and a schema generation from it. It refuses a pull it cannot answer correctly with
`epoch_mismatch`, `schema_generation_changed`, `cursor_ahead`, or `cursor_below_tombstone_floor`.
The last of those means the cursor missed a purge, and only a snapshot can restore a trustworthy
copy.

An admitted pull is applied in one device transaction: fields, then rows, then tombstone-floor
processing, then reconciliation, then the new cursor. No reader sees an intermediate state.

Inside that transaction each incoming record is compared against the copy the device already holds.
A field record is versioned by the clock reading of the write that set it, and a row record by the
relay sequence of the change that produced it. A higher version replaces the copy held, and anything
else leaves it alone. A row's metadata moves as one bundle, so the liveness state, the tombstone
generation, and the sequence a device holds for a row all come from one relay transaction.

A snapshot replaces the authoritative set outright. Absence in a snapshot is authoritative for every
address except those an unsettled local write owns. Those are the rows and fields named by each
unsettled transaction's current attempt and by each held intent, whichever primitive the write used,
and they keep the local value the device is displaying.

A snapshot in a new epoch compares nothing against the copy it replaces, because versions from two
epochs are not comparable. It therefore keeps nothing: every held intent moves to quarantine, and so
does every unsettled transaction whose attempt named the old epoch.

## When a device talks to the relay

A device pulls when it holds work that only a pull can settle, or when its cursor is behind the
relay head the last handshake reported. It also pulls when a relay-initiated notice has arrived, and
when the poll interval has elapsed. The default interval is 30 seconds.

The interval is required. Evidence that a device is behind refreshes only by talking to the relay,
and a caught-up device holding nothing pending would otherwise never ask again. A notice shortens
that wait and does not replace it: it is best-effort, carries no payload, and an HTTP transport has
no channel for one.

## Transports

`websocket` is the default and carries relay-initiated advance notices. `http` sends one envelope
per request for deployments that cannot hold a socket open, and never receives a notice.
[Syncing over a WebSocket](/guides/sync-over-websocket/) covers configuring either one.

A socket presents its credential when it connects, so rotating a token builds a new socket. An HTTP
transport reads the credential accessor on every request.
