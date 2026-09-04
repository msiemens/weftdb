---
title: Introduction
description: What weftdb is, how an application built on it holds and syncs data, and where the model stops.
sidebar:
  order: 1
---

weftdb is a database for building local-first applications with built-in synchronisation, written
in TypeScript. Every read and every write goes to the database on the device. The interface never
waits on a network round trip, and an edit is saved before any request leaves the machine. A
device that spends a month offline keeps accepting edits the whole time and catches up when a
connection returns.

You describe the tables once, in TypeScript, and a generator turns that description into the local
database, the row types, the typed write functions, and the live queries the interface renders
from. Each device keeps its own SQLite database, and a relay server you run yourself keeps them in
step.

## The shape of an application

On each device sits a SQLite database with ordinary typed tables, created from the schema you
wrote. A write lands there first, and the same transaction records that the change still has to be
sent, so nothing can be saved without being queued.

Devices exchange changes through the relay, a server that holds one record per field and one per
row. It stores each value as text it never reads, so it holds none of your tables and never learns
their shape. Adding a field to the application is a change you ship to devices; the relay needs no
migration and no redeploy for it.

Changes merge one field at a time. Two devices that edit different fields of the same record each
keep their edit. When both edit the same field, the later edit wins, and which one is later is
decided by a clock reading that every device compares the same way. A text field can opt into a
line-based merge instead, so notes edited on two devices combine rather than one copy winning
whole.

The relay keeps only the current value of each field, so its storage does not grow with the number
of edits a record has seen. A deleted record leaves a marker behind, because a record that is
missing cannot tell a returning device whether it was deleted or never existed. Markers old enough
are swept away, and a device that stayed away longer than that takes a fresh copy of the current
state in place of the changes it missed.

## What you get

| Capability             | What it means                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| Local reads and writes | Every query runs against SQLite on the device and answers without a network request          |
| Offline writes         | An edit is durable before anything is sent, and survives reloads and long offline stretches  |
| Field-level merge      | Two devices that edit different fields of one record both keep their edit                    |
| Text that merges       | A text field can be annotated so edits to different lines of it combine                      |
| Generated code         | One schema produces the local SQL, the row types, the write functions, and the typed queries |
| React bindings         | A generated query re-renders a component when the rows it matches change                     |
| Visible conflicts      | An edit that cannot be applied is kept and shown, with what the device wrote beside what won |

## What it does not do

**No per-record permissions.** A credential is authorised for a fixed set of records, all of it or
none. There is no read-only access for one person while another gets write access, and no way to
share just some of those records with someone else. [Scopes](/concepts/scopes/) covers what a
credential is authorised for.

**No hosted service.** You run the relay yourself; there is nothing to sign up for.

**No live co-editing of text.** A text field annotated for merging combines edits made to
different lines while the devices were apart. Edits that touch the same lines, and edits that
change how many lines the field holds, leave conflict markers in the text for a person to resolve.
This limit applies to text fields alone; edits to different fields of one record always both
survive.

**No multiple relay processes.** A relay reads its database file once at startup and holds the
state in the process from then on. Two relay processes cannot serve the same records together, and
pointing both at one file does not make them one relay.
[Running the relay](/guides/running-the-relay/) covers what goes wrong when two are run.

## Where to go next

The [Quick start](/quick-start/) defines a schema, runs a relay, and syncs a first record between
two devices. [Architecture](/concepts/architecture/) explains why the relay holds records it never
reads, and what follows from that arrangement.
