---
title: Introduction
description: What weftdb is, how it keeps one person's devices in step, and what it does not do.
sidebar:
  order: 1
---

weftdb is a TypeScript library for building applications whose data lives on the user's own
devices. You describe your tables once, and it generates the local database, the row types, the
write helpers, and the queries that keep one person's devices in step with each other.

Reads and writes go to a database on the device, so the interface never waits for a server and an
edit is saved before any request is sent. When a connection is available, devices exchange changes
through a small server you run yourself. A device that has been offline for a month catches up
when it comes back.

## How it works

**On the device** there is a SQLite database with ordinary typed tables, generated from a schema
you write in TypeScript. Every read the interface makes goes to this database. Every write lands
here first, in the same SQLite transaction that records the intent to send it, so nothing is saved
without also being queued.

**On the relay**, the server devices sync through, there is one record per field and one per row.
The relay stores the table name, the field name, and the value as text it never interprets. It has
none of your tables and never learns your schema, so adding a field to your application is
something you deploy to the device. The relay needs no migration and no redeploy.

**Between them**, a device sends what it changed and receives what other devices changed. Changes
are merged one field at a time, so two devices that edit different fields of the same record each
keep their edit. When both edit the same field, the later edit wins, and which one is later is
decided by a clock reading that every device compares the same way.

The relay keeps the current value of each field and nothing older, so its storage does not grow
with the number of edits a record has seen. Deleting is recorded rather than implied: a removed
record leaves a marker behind, because a record that is missing cannot tell a device whether it
was deleted or never existed. The relay sweeps those markers once they are old enough. A device
that has been away longer than that receives a full copy of the current state, in place of the
changes since it last synced.

## What you get

| Capability             | What it means                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| Local reads and writes | Every query runs against SQLite on the device and answers without a round trip                       |
| Offline writes         | An edit is durable before any request is sent, and survives reloads and long offline stretches       |
| Field-level merge      | Two devices that edit different fields of one record both keep their edit                            |
| Text that merges       | A field can be annotated so edits to different lines combine, where neither side added a line        |
| Generated code         | One schema produces the local SQL, the row types, the write helpers, and the typed read queries      |
| React bindings         | A generated query re-renders a component when the rows it matches change                             |
| Visible conflicts      | An edit that cannot be applied is set aside, with what the device wrote beside what is authoritative |

## What it does not do

**One person, several devices.** There is no sharing and no collaboration. Records are grouped by
the person they belong to, a credential reaches one such group and no other, and there is nothing
finer than that: no per-record permissions and no way to invite anyone.
[Scopes](/concepts/scopes/) covers how the grouping is enforced.

**Self-hosted only.** You run the relay. There is no service to sign up for.

**No live co-editing of text.** A text field can be annotated to merge against the value both
devices started from, so two devices that edit it while apart are combined when they sync.
Overlapping edits to the same lines leave conflict markers for a person to resolve, and so does an
edit that changes how many lines the field holds. There is no character-level merge, so two people
typing into one field at the same moment is not supported.
This is a limit on text fields alone. Edits to different fields of the same record all survive,
whatever the field holds.

**One relay process.** A relay reads its database file once at startup and holds the scope's state
in the process from then on. Two relay processes cannot serve one person's records together, and
pointing both at one file does not make them.
[Running the relay](/guides/running-the-relay/) covers what happens when they are.

## Where to go next

Follow the [Quick start](/quick-start/) to define a schema, run a relay, and sync a first record.
Read [Architecture](/concepts/architecture/) for why the relay holds records it never interprets,
and what follows from that.
