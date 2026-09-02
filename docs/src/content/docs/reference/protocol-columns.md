---
title: Protocol columns
description: The columns codegen adds to every collection table, with the type, the constraint, and the value each one holds.
sidebar:
  order: 5
---

`weft generate` writes one table per collection, keyed by `_weft_row_uid` and carrying one domain
column per declared field. Beside those it adds the columns the sync engine maintains, every one of
them prefixed `_weft_`. Each collection table carries the same set, and the per-field columns repeat
once per declared field.

The generated `Database` interface carries these columns and a decoded row does not.
[Reading data](/guides/reading-data/) covers narrowing a statement onto one of them, and
[Architecture](/concepts/architecture/) covers what the `_weft_relay_` columns are compared against.

## Columns on a collection table

A field's clock reading is a hybrid logical clock (HLC).

| Column                       | Type              | Holds                                                         |
| ---------------------------- | ----------------- | ------------------------------------------------------------- |
| `_weft_row_uid`              | `TEXT`            | the row's protocol identity, and the table's primary key      |
| `<field>`                    | the declared type | the value a query reads, with unsettled local writes applied  |
| `_weft_present_<field>`      | `INTEGER`         | `1` if `<field>` has a value, `0` if it has never been set    |
| `_weft_relay_<field>`        | `BLOB`            | the value the relay last reported, as canonical bytes         |
| `_weft_relay_hlc_<field>`    | `TEXT`            | the HLC the relay holds for that field                        |
| `_weft_liveness_state`       | `TEXT`            | `live` or `deleted`, with unsettled local writes applied      |
| `_weft_relay_liveness_state` | `TEXT`            | `live` or `deleted` as the relay last reported it             |
| `_weft_relay_liveness_hlc`   | `TEXT`            | the HLC the relay holds for that liveness value               |
| `_weft_deleted_hlc`          | `TEXT`            | the HLC the visible delete carries, and `NULL` on a live row  |
| `_weft_row_server_seq`       | `INTEGER`         | the relay sequence number of the row record                   |
| `_weft_tombstone_seq`        | `INTEGER`         | the tombstone generation a deleted row belongs to             |
| `_weft_dirty`                | `INTEGER`         | non-zero while this device holds unsettled intent for the row |
| `_weft_rev`                  | `INTEGER`         | the durable revision at which this row last changed           |

## Constraints and defaults

| Column                       | Constraint                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------- |
| `_weft_row_uid`              | `NOT NULL`, and the table's `PRIMARY KEY`                                       |
| `_weft_liveness_state`       | `NOT NULL DEFAULT 'live'`, restricted to `live` or `deleted`, and indexed       |
| `_weft_relay_liveness_state` | `live`, `deleted`, or `NULL` until this device holds a relay record for the row |
| `_weft_present_<field>`      | `NOT NULL DEFAULT 0`, restricted to `0` or `1`                                  |
| `_weft_rev`                  | `NOT NULL DEFAULT 0`                                                            |
| `_weft_dirty`                | `NOT NULL DEFAULT 0`                                                            |

Every other column above is nullable and carries no default.
