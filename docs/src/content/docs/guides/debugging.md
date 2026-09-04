---
title: Debugging a running application
description: Attaching DevTools to the storage worker, the log weftdb emits, the inspection surface, and what a close code means.
sidebar:
  order: 13
---

A page using the `sharedWorker` connector runs its socket and its sync loop inside a storage
worker rather than in the tab that renders the application;
[Multi-tab coordination](/concepts/multi-tab/) covers the arrangement. A browser's DevTools
instance is scoped to the tab that opened it, so the worker's relay traffic, and anything the
worker logs, reaches neither that tab's Network tab nor its console.

## Watching the worker's own traffic

`chrome://inspect/#workers` lists every shared worker running in the browser, with an inspect
link beside each one. Opening it attaches a DevTools instance to the worker itself. Its Network
tab shows the WebSocket connection the worker holds and every frame on it, and its Console tab
shows what the worker's own code logs, weftdb's output included.

A worker started with `startWeftWorker` keeps running after every tab that opened it closes, so
an inspector opened after the fact still attaches to a live worker with its socket already open.

## Reading what weftdb reports

Every runtime prints through one sink: a line prefixed `[weft]` naming a topic and a message, at
`console.debug` or `console.error`. `open({ debug: true })`, or `openOptions.debug` on
`startWeftWorker`, adds a stream of every envelope the runtime sends or receives, meaning every
protocol message exchanged with the relay, and every phase change, all at the `console.debug`
level.

A separate set of lines reaches the console whether or not `debug` is set. A runtime that stopped
after an unhandled failure reports it, and a relay socket that closes before it finishes opening
reports the close code and reason. Neither would otherwise reach anyone: a tab whose sync stopped
without one of these lines would sit still and say nothing. Any close other than the ordinary
1000 teardown triggers the second line, and it names 1008 as a policy violation, commonly a
rejected credential, when the code matches.

## Inspecting client state without the log

Opening with `debug: true` also exposes `db.debug`, introduced in
[Storing data on the device](/guides/device-storage/) and listed field by field under
[Configuration](/reference/configuration/).

`wireLog()` and `observeWire()` hold the same envelopes the console prints, kept in a buffer past
the moment they crossed the wire, so an inspector opened after a failure still shows what was
exchanged. The buffer holds `wireLogLimit` entries, 64 by default.

`inspect()` and `observeInspect()` answer a different question: what state the client holds right
now. A snapshot carries this device's identity, cursor, clock, and session state, its held and
pending intent, its quarantine, and every field where the overlay differs from the shadow. The
overlay is the local values this device has written, and the shadow is the relay's records as
this device last admitted them; [Architecture](/concepts/architecture/) covers the two stores. A
field listed there is one whose local edit the relay has not yet confirmed. None of this appears
in the log at any level, because it is state rather than traffic.

## Reading a connection that closed

A relay refusing a credential completes the WebSocket handshake and then closes with code 1008
and a reason naming the refusal. Completing the handshake is the only way a reason reaches a
browser. A request refused before an upgrade, such as one refused before authentication runs,
answers with an HTTP status a browser's `WebSocket` never exposes.

A socket that never opens closes with code 1006 and an empty reason instead. The handshake failed
before the relay decided anything the client could read, and the WebSocket API reports nothing
more specific for it.

## Waiting on a credential the worker does not have

A storage worker cannot read the tab's storage and has no page to redirect for a token, so it
holds none until a tab sends one. [Multi-tab coordination](/concepts/multi-tab/) covers how a tab
supplies it and what changing it does to the connection.

Before the first credential arrives, the transport declines to dial rather than opening a socket
the relay would refuse. Dialling with an empty token would spend a signature verification at the
relay on an upgrade already known to fail. Declining produces no close code and no console line,
because no socket is ever opened. It reaches the application only through the `onError` callback
passed to `open()` or to `startWeftWorker`'s `openOptions`, as a `MissingCredentialError`.
