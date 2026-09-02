---
title: Debugging a running application
description: Watching a storage worker's own traffic, the log weftdb emits, the inspection surface, and what a closed socket's code means.
sidebar:
  order: 13
---

A page reaching the device through the `sharedWorker` connector runs its socket and its sync loop
inside a storage worker, not the tab that renders the application. [Multi-tab
coordination](/concepts/multi-tab/) covers how one worker serves every tab of an origin. A
browser's DevTools instance is scoped to the tab that opened it, so a storage worker's relay
traffic, and anything the worker logs, reaches neither that tab's Network tab nor its console.

## Watching the worker's own traffic

`chrome://inspect/#workers` lists every shared worker running in the browser, with an inspect link
beside each one. Opening it attaches a DevTools instance to the worker itself rather than to a tab.
Its Network tab shows the WebSocket connection the worker holds and every frame on it, and its
Console tab shows what the worker's own code logs, including weftdb's own output.

A worker started with `startWeftWorker` keeps running after every tab that opened it closes, so an
inspector opened after the fact still attaches to a live worker with its socket already open.

## Reading what weftdb reports

Every runtime prints through one sink, a line prefixed `[weft]` naming a topic and a message, at
`console.debug` or `console.error`. `open({ debug: true })`, or `openOptions.debug` on
`startWeftWorker`, turns on a stream of every envelope the runtime sends or receives and every
phase change, all at the `console.debug` level.

A separate set of lines reaches the console whether or not `debug` is set. A runtime that stopped
after an unhandled failure reports it, and a relay socket that closes before it finishes opening
reports the close code and reason. Neither would otherwise reach anyone: a tab whose sync has
stopped without one of these lines would sit still and say nothing. A close other than the ordinary
1000 teardown is what triggers the second case, and the line names 1008 as a policy violation,
commonly a rejected credential, when the code matches.

## Inspecting client state without the log

Opening with `debug: true` also exposes `db.debug`, covered on
[Storing data on the device](/guides/device-storage/) and listed field by field under
[Configuration](/reference/configuration/). `wireLog()` and `observeWire()` hold the same envelopes
the console prints, kept in a buffer past the moment they were sent or received. An inspector
opened after a failure already happened still shows what crossed the wire. `inspect()` and
`observeInspect()` answer a different question:
what state the client holds right now, including held and pending intent, quarantine, and the
fields where the overlay has not yet settled against the shadow. None of that appears in the log or
the console at any level, because it is not something the runtime sends or receives.

## Reading a connection that closed

A relay refusing a credential completes the WebSocket handshake and then closes with code 1008 and
a reason naming the refusal. Completing the handshake is the only way that reason reaches a
browser. A request refused before an upgrade, such as one refused before authentication runs,
answers with an HTTP status a `WebSocket` never exposes.

A socket that never opens closes with code 1006 and an empty reason instead. The handshake failed
before the relay decided anything the client could read, and the WebSocket API reports nothing more
specific than that for it.

## Waiting on a credential the worker does not have

A storage worker cannot read the tab's storage and has no page to redirect for a token, so it holds
none until a tab sends one. [Multi-tab coordination](/concepts/multi-tab/) covers how a tab supplies
it and what changing it does to the connection.

Before the first credential arrives, the transport declines to dial the relay rather than opening a
socket the relay would refuse. Dialling with an empty token would still spend a signature
verification at the relay for an upgrade already known to fail. This produces no close code and no
console line, because no socket is ever opened. It reaches the application only through the
`onError` callback passed to `open()` or to `startWeftWorker`'s `openOptions`, as an error named
`MissingCredentialError`.
