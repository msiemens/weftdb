---
title: Syncing over a WebSocket
description: The socket and HTTP transports, advance notices, reconnection, keepalive, and the token format the upgrade requires.
sidebar:
  order: 9
---

A device reaches the relay through a `RelayTransport`, passed to its connector as `relay`, and
`weftdb/client` ships two: `websocket` and `http`. Both carry the same envelopes, the messages of
[the sync protocol](/concepts/sync-protocol/), and the protocol behaves the same over either. What
differs is delivery.

## Choosing a transport

```ts title="src/transport.ts"
import { http, websocket } from "weftdb/client";

export const overSocket = websocket({ url: "wss://relay.example.com" });
export const overHttp = http({ url: "https://relay.example.com" });
```

Pass one as `relay` to `browserSqlite`, `sqlite`, or `nodeSqlite`, as
[Storing data on the device](/guides/device-storage/) covers.

`websocket` is the default choice for a deployment. The relay speaks when a scope moves, and over
HTTP that means either holding a request open against proxy idle timeouts or waiting for the next
poll. `http` is the answer where a socket cannot be held open, and it is a complete transport: a
device on it converges through the idle re-poll instead of the notice.

Both accept an injected platform object for an environment with no global one: `WebSocket` for
the socket transport and `fetch` for the HTTP transport.

## Connecting a socket

The transport dials on its first send rather than at open, because a device is allowed to stay
offline indefinitely. It dials again after a drop, on the next send the sync loop makes.

The upgrade is accepted on any path the relay serves, so the URL names the host and whatever path
a proxy routes. The connection offers two subprotocols: `weft.sync.v1`, which the relay must see
to accept the upgrade at all, and `weft.token.<token>` carrying the bearer token.

Nothing is queued inside the transport. A device's unsent work is already held durably, so a send
that fails while the socket is down is retried by the sync loop instead of being buffered by the
socket.

## Receiving advance notices

When a scope advances, the relay writes an advance notice to the connections attached to it. The
notice carries no payload. A device receiving one wakes its sync loop and pulls from where it left
off, and what it installs is whatever the scope holds beyond that point.

The relay skips the connection whose own request moved the scope, because its response already
reports the new head. A sweep that prunes tombstones advances a scope with nothing having pushed
it, so a notice arrives for that too.

Delivery is best effort. A notice that fails to send is not retried, and the idle re-poll is what
makes a device that missed one converge anyway. Shortening `pollIntervalMs` shortens that worst
case and costs a request per interval per device.

## Reconnecting

A socket that closes is forgotten, and the next send opens a new one. The sync loop's request
timeout, 120 seconds by default, bounds how long a request may be outstanding before the loop
retries. A send that throws is reported as the transport going offline, and the loop reconnects.

Re-delivering records a device already holds costs nothing. A device reports how far it has
installed, and applying a record it already applied changes no state. A socket that died
mid-delivery is therefore recovered by the next pull rather than by tracking what arrived.

## Keeping the connection alive

The relay pings every connection every 30 seconds and drops one that answered neither the
previous ping nor anything else in that window. A connection an idle network device has quietly
dropped looks healthy until something is written to it, which is what the ping supplies.

`--keepalive-ms` (`WEFT_KEEPALIVE_MS`) changes the interval, and `0` turns pinging off.

## Framing the connection

The relay implements RFC 6455 framing itself rather than depending on a WebSocket library. It
closes the connection, rather than guessing, on:

- A frame it cannot parse, or one with reserved bits set.
- An unmasked frame from a client.
- A continuation frame with nothing to continue.
- A new message beginning before the last one finished.

A payload larger than 8 MiB closes the connection, and a fragmented message is refused once its
reassembled length passes the same limit. A response larger than that is written as RFC 6455
continuation fragments, which the platform `WebSocket` reassembles on the device.

## Issuing a token that fits a subprotocol

A browser's `WebSocket` constructor cannot set headers, which is why the token travels as a
subprotocol. It is kept out of the query string, where it would land in every access log between
the device and the relay.

RFC 6455 requires a subprotocol value to be a valid HTTP token, and the `WebSocket` constructor
throws on a value that is not one. A token holding a separator character, a colon among them,
never opens the socket. A deployment issuing tokens for socket-connected devices therefore checks
each one is a legal subprotocol value before issuing it.
