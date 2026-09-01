---
title: Multi-tab coordination
description: One shared worker holding every database an origin has open, which database a port is served, and what each tab is sent.
sidebar:
  order: 8
---

Only one connection may hold the write lock over a database file, so several tabs of one origin
cannot each open the same file. A `SharedWorker` holds the database instead, and every tab reaches
it over a `MessagePort` of its own.

## One worker for the origin

A worker script calls `startWeftWorker`, which claims the worker's connection event. On the tab
side, the `sharedWorker` connector constructs a worker from a script URL and hands over its port,
and `workerEndpoint` takes a port a deployment already owns. The browser routes every tab naming the
same script URL, and the same optional worker name, to one instance.

Inside the worker, a router holds one database per namespace and scope together, shared by every tab
that names the pair. Each database is started once, not once per tab.

The `browserSqlite` connector, used without a worker, owns the database in the calling context. That
is a single-tab arrangement. [Storing data on the device](/guides/device-storage/) covers choosing
between them.

## The database a port is served

A port arrives carrying no statement of which database it wants. The first request on every port is
a hydrate, and it names the namespace and the scope. Anything the tab sent before that routing
settled is queued and replayed rather than dropped.

The reply to that request seeds the tab's copy of `SyncStatus` and says whether the worker's runtime
was opened with debugging enabled.

## Tabs and devices

Two tabs that agree on namespace and scope are two views of one device. They share a writer, a
cursor, and one set of unsettled intent, because they share the runtime those live in. A second such
tab produces no second participant in sync.

Two tabs that differ in either half are two databases: two runtimes in the worker, two writers, two
files, and no message from one reaching the other. The demo applications take a namespace from
session storage for exactly this reason, which makes each tab a device of its own.

## Delivery to each tab

The worker deduplicates watched statements by the cache key of the compiled statement and keeps a
reference count per connection. Two tabs rendering one list share a single execution.

Each committed change re-runs every watched statement once. Each tab is then sent the row identities
for the statements it watches, the row values behind them, the keys that left the result, and the
current `SyncStatus`. A request that changes status without committing anything, such as going
offline, broadcasts status on its own.

| Message                 | Direction      | Reaches                                 |
| ----------------------- | -------------- | --------------------------------------- |
| hydrate                 | tab to worker  | the tab that asked                      |
| mutate, transact, wake  | tab to worker  | the tab that asked                      |
| watch and unwatch       | tab to worker  | recorded against that tab's connection  |
| disconnect              | tab to worker  | releases that tab's registrations       |
| statement results       | worker to tabs | each tab, for the statements it watches |
| row values and removals | worker to tabs | every connected tab                     |
| sync status             | worker to tabs | every connected tab                     |

## Client transactions

A client transaction holds the write connection, so one tab at a time may own one. The worker
records the connection that began it, and refuses an apply, a read, or a commit from any other.
Another tab's begin waits on write exclusion rather than racing.

If the owning tab disconnects, the worker rolls the transaction back rather than leaving the write
lock held by a tab that can never commit.

## Credentials

The page holds the credential, because a worker cannot read `localStorage` and has no redirect to
read a token from. A tab sends it down, and the worker applies it to that database's transport.

A token equal to the one already held changes nothing, so the tabs that arrive after the first do
not disturb the session. A token that differs takes the connection offline and back online, which is
what makes a new socket present it.

## Leaving and coming back

Disconnecting releases what that tab registered. A worker outlives every tab of its origin, so a
registration nobody releases is a statement recomputed after every mutation for as long as the
browser keeps the worker.

The worker closes a database once its last tab has disconnected. A tab that comes back opens it
again and reads whatever committed. A request the worker does not answer within 20 seconds is
rejected, so the outcome of a mutation issued just before a worker went away is unknown to the page.
The hydrate that follows carries whatever committed.

## Opening the same database twice

Opening one namespace and scope more than once in a page shares a single connection, counted by
holder. The connection closes when the last holder closes. A second open that supplies a different
credential accessor is refused with a `WeftOpenError` whose reason is `conflicting_options`, because
that configuration belongs to the shared connection rather than to one holder.
