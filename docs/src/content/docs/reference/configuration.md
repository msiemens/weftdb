---
title: Configuration
description: Relay environment variables, the relay and client options objects, sync status, and the limits weftdb compiles in.
sidebar:
  order: 3
---

The relay reads its configuration from environment variables and from no configuration file. An
application that assembles a relay or a client for itself passes options objects instead. A further
set of numbers is compiled in and has no configuration surface. [CLI reference](/reference/cli/)
holds the `weft serve` flags, each of which sets one of the environment variables below.

## Relay environment variables

| Variable                   | Default                           | Meaning                                                                    |
| -------------------------- | --------------------------------- | -------------------------------------------------------------------------- |
| `WEFT_HOST`                | `0.0.0.0`                         | address the relay binds to                                                 |
| `WEFT_PORT`                | `8787`                            | port the relay binds to, `0` to `65535`                                    |
| `WEFT_DB`                  | unset                             | SQLite file relay state is kept in; unset or empty keeps it in memory      |
| `WEFT_KEEPALIVE_MS`        | `30000`                           | how often a sync socket is pinged; `0` turns the keepalive off             |
| `WEFT_GC_INTERVAL_MS`      | `86400000`                        | how often every known scope is offered a tombstone sweep; `0` turns it off |
| `WEFT_TOKENS`              | required unless JWT is configured | static token entries, separated by commas                                  |
| `WEFT_TOKENS_FILE`         | unset                             | path the entries are read from, with any whitespace run treated as a comma |
| `WEFT_JWT_ALGORITHMS`      | unset                             | comma-separated algorithms this deployment accepts                         |
| `WEFT_JWT_SECRET`          | unset                             | shared secret, for `HS256`, `HS384`, or `HS512`                            |
| `WEFT_JWT_SECRET_FILE`     | unset                             | path `WEFT_JWT_SECRET` is read from                                        |
| `WEFT_JWT_PUBLIC_KEY`      | unset                             | public key, for `RS256`, `RS384`, `RS512`, `ES256`, or `ES384`             |
| `WEFT_JWT_PUBLIC_KEY_FILE` | unset                             | path `WEFT_JWT_PUBLIC_KEY` is read from                                    |
| `WEFT_JWT_ISSUER`          | unset                             | required `iss` claim, if set                                               |
| `WEFT_JWT_AUDIENCE`        | unset                             | required `aud` claim, if set                                               |
| `WEFT_LOG`                 | `info`                            | lowest level the relay still logs: `error`, `warn`, `info`, or `debug`     |

A file named by `WEFT_TOKENS_FILE`, `WEFT_JWT_SECRET_FILE`, or `WEFT_JWT_PUBLIC_KEY_FILE` replaces
the corresponding variable. Exactly one authentication source is required: a token list together
with any `WEFT_JWT_*` variable is refused at startup, and so is neither of them.

`WEFT_LOG` is read by the logger rather than by the startup configuration, so an unrecognised value
falls back to `info` instead of refusing to start. Log lines are `key=value` pairs on stderr and
carry scope, writer, client, and request identifiers, envelope kinds, and outcome codes. No token,
credential, or field value reaches them.

### Static tokens

One entry is `token:subject:scope1|scope2`. Commas separate entries, and pipes separate the scopes
one entry authorises, because the comma is already taken. An entry with no token or no subject is
reported and skipped, and a list that yields no usable entry is refused.

The relay compares the bearer token against this table and takes the subject and the authorised
scopes from the entry that matches.

### JWT verification

Configuring any `WEFT_JWT_*` variable puts the relay into JSON Web Token (JWT) mode.
`WEFT_JWT_ALGORITHMS` is then required, and the token's own `alg` header never widens it. Accepted
algorithms are `HS256`, `HS384`, `HS512`, `RS256`, `RS384`, `RS512`, `ES256`, and `ES384`.

| Rule                                                           | Refusal                                                                        |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| A key is set with no `WEFT_JWT_ALGORITHMS`                     | `WEFT_JWT_ALGORITHMS is required when a JWT key is set`                        |
| Neither a secret nor a public key is set                       | `set WEFT_JWT_SECRET for HMAC algorithms, or WEFT_JWT_PUBLIC_KEY for the rest` |
| Both a secret and a public key are set                         | `WEFT_JWT_SECRET and WEFT_JWT_PUBLIC_KEY are both set`                         |
| `HS*` and `RS*`/`ES*` appear in one list                       | `WEFT_JWT_ALGORITHMS mixes HMAC and public-key algorithms`                     |
| An `HS*` algorithm is paired with a public key, or the reverse | the algorithm names the variable it needs                                      |
| The secret is shorter than the algorithm requires              | `WEFT_JWT_SECRET must be at least <n> bytes`                                   |

A shared secret must be at least 32 bytes for `HS256`, 48 for `HS384`, and 64 for `HS512`. Where
several `HS*` algorithms are listed, the longest one sets the minimum.

The subject comes from the `sub` claim, and a token without one is rejected. Authorised scopes come
from a space-separated `scope` claim, or from a `scopes` array where `scope` is absent. A verified
token with no scopes authorises nothing and is still a valid credential. Expiry and not-before are
checked against the current time with a tolerance of 60 seconds.

## Relay options

### Startup options

`startRelay`, from `weftdb/relay/http/serve`, takes a `ServeOptions`.

| Field           | Type                    | Default             | Meaning                                                        |
| --------------- | ----------------------- | ------------------- | -------------------------------------------------------------- |
| `host`          | `string`                | none, required      | address to bind to                                             |
| `port`          | `number`                | none, required      | port to bind to                                                |
| `authenticator` | `Authenticator<string>` | none, required      | resolves a bearer token to a subject and its authorised scopes |
| `store`         | `LinearizableStore`     | from `databasePath` | where relay state is held                                      |
| `databasePath`  | `string`                | unset               | SQLite file the store is opened on                             |
| `keepaliveMs`   | `number`                | `30000`             | socket ping interval; `0` turns the keepalive off              |
| `gcIntervalMs`  | `number`                | `86400000`          | tombstone sweep interval; `0` turns the sweep off              |
| `authMode`      | `string`                | `custom`            | label the startup log line carries                             |
| `logger`        | `Logger`                | the stderr logger   | where structured lines go                                      |
| `nowMs`         | `() => number`          | `Date.now`          | clock the relay reads                                          |

A `store` the caller passes wins over `databasePath`. The relay creates the file `databasePath`
names where it does not exist, and installs the tables `weft server-ddl` prints. A relay given
neither a `store` nor a `databasePath` holds its state in a process-local in-memory store, and the
process exit discards it.

`serveOptionsFromEnv`, from the same module, builds `host`, `port`, `authenticator`, `authMode`,
`databasePath`, `keepaliveMs`, and `gcIntervalMs` from an environment map, and reports every
configuration error it finds rather than the first one. `main` composes it with `envFromArgv` and
`resolveTokenSource`, and is what `weft serve` runs.

`startRelay` returns a `RunningRelay`, holding the bound URL, a `storage` description, the runtime,
the socket hub, and a `close` function. `storage` is what the startup line reports: the value of
`databasePath`, `in-memory (nothing is persisted)`, or `external` where the caller passed a `store`.

The relay answers `GET /health` with `{"ok":true}` before authentication, takes one protocol
envelope per `POST` with a bearer token, and upgrades a WebSocket connection that offers both the
`weft.sync.v1` subprotocol and a `weft.token.<token>` subprotocol.

### HTTP handler options

`createRelayHttpHandler`, from `weftdb/relay/http/handler`, takes a runtime and these options.

| Field    | Type     | Default           | Meaning                                 |
| -------- | -------- | ----------------- | --------------------------------------- |
| `logger` | `Logger` | the stderr logger | where the handler's structured lines go |

The handler answers one status per refused request:

| Status | Condition                                           |
| ------ | --------------------------------------------------- |
| `405`  | a method other than `POST`                          |
| `401`  | no bearer token, or one that fails verification     |
| `400`  | a body that is not JSON, or not a protocol envelope |
| `500`  | an error inside the runtime                         |
| `502`  | the runtime produced no response for this request   |

`createRequestListener`, the Node adapter around the handler, answers `413` with
`payload_too_large` for a body over the cap.

### Protocol limits

`createRelayProtocol`, from `weftdb/relay`, takes a `RelayConfig` whose `limits` field is a
`RelayLimits`. `weft serve` passes `DEFAULT_RELAY_LIMITS` and exposes no way to change it.

| Limit                              | Default                | Meaning                                                                 |
| ---------------------------------- | ---------------------- | ----------------------------------------------------------------------- |
| `maxRetryableReceiptsPerSlot`      | `16`                   | retryable receipts one open writer slot may accumulate                  |
| `maxUnackedTerminalSlotsPerWriter` | `64`                   | terminal slots one writer may leave unacknowledged                      |
| `maxClockSkewMs`                   | `60000`                | how far ahead of relay time a stamp may be, before it is refused        |
| `tombstoneTtlMs`                   | `2592000000` (30 days) | how long a tombstone generation is retained before a sweep may purge it |

These are resource ceilings against a client that misbehaves. A device stops at its own retry
budget well below them; see the client retry limit under [Fixed limits](#fixed-limits).

`RelayConfig`'s other fields are the primitives `startRelay` already supplies: `digest` and
`parseRowUid`, exported from `weftdb/relay` as `digestCanonicalBytes` and `parseRowUid`, and
`mintEpoch`, which mints a fresh epoch for a scope's first handshake. Pass different ones only when
calling `createRelayProtocol` directly, for a host `startRelay` does not cover.

## Client options

### Client configuration

`configureClient`, from `weftdb/client`, takes a `ClientConfig` and returns a `WeftClient` whose
`open(scopeId, options)` resolves to a database.

| Field       | Type                                     | Default        | Meaning                                   |
| ----------- | ---------------------------------------- | -------------- | ----------------------------------------- |
| `schema`    | `(scopeId: ScopeId) => SchemaDescriptor` | none, required | builds the descriptor for one scope       |
| `storage`   | `Connector`                              | none, required | where the device database lives           |
| `namespace` | `string`                                 | `weft`         | identity of the database beside the scope |

The generated `client.ts` exports a wrapper that supplies `schema` from the schema module, so an
application passes `storage` and `namespace` only. Two `open` calls naming one namespace and one
scope share a connection, and the database closes when the last holder has closed. Opening the same
identity with a different `credential` accessor throws a `WeftOpenError` with reason
`conflicting_options`.

### Open options

`open` takes an `OpenOptions`.

| Field          | Type                     | Default | Meaning                                                                |
| -------------- | ------------------------ | ------- | ---------------------------------------------------------------------- |
| `credential`   | `() => string \| null`   | unset   | credential the sync session runs under, re-read by `refreshCredential` |
| `onError`      | `(error: Error) => void` | unset   | failures with no caller to reject, such as a reconnect that failed     |
| `debug`        | `boolean`                | `false` | exposes `db.debug` for inspection and the envelope log                 |
| `wireLogLimit` | `number`                 | `64`    | envelopes the log retains when `debug` is set                          |

A mutation that does not become durable throws a `MutationError` at the caller rather than reaching
`onError`.

### Connectors

A connector decides where the device database lives. `sqlite`, `browserSqlite`, `inProcess`,
`sharedWorker`, and `workerEndpoint` come from `weftdb/client`; `nodeSqlite` comes from
`weftdb/client/storage/node`. [Storing data on the device](/guides/device-storage/) covers which to
use.

| Connector        | Options                                                      | Notes                                                     |
| ---------------- | ------------------------------------------------------------ | --------------------------------------------------------- |
| `sqlite`         | `executor`, `definition`, `relay`, `sync`, `timers`, `nowMs` | takes an `AsyncSqlExecutor` the caller opened             |
| `browserSqlite`  | `definition`, `relay`, `name`, `sync`, `timers`, `nowMs`     | loads wa-sqlite over an IndexedDB store on first open     |
| `nodeSqlite`     | `file`, `definition`, `relay`, `sync`, `timers`, `nowMs`     | opens `node:sqlite` on `file`; `:memory:` for a throwaway |
| `inProcess`      | `store`, `transport`, `query`, `timers`, `nowMs`             | takes storage, transport, and query from the caller       |
| `sharedWorker`   | `url`, `name`, `workerType`, `deadlineMs`                    | constructs the `SharedWorker` and joins it                |
| `workerEndpoint` | `endpoint`, `deadlineMs`                                     | joins a worker through a port the caller already holds    |

`definition` is the `SchemaDefinition` the schema module exports, and `relay` is a `RelayTransport`.
`name` on `browserSqlite` pins every identity to one database file, so it suits a build that opens
one scope and one namespace. `workerType` defaults to `module`, because the worker entry point is an
ES module and the platform default is `classic`. `deadlineMs` is how long a tab waits for the worker
to answer one request, and defaults to 20000.

`browserSqlite`, `sharedWorker`, and `workerEndpoint` need a browser. `nodeSqlite` needs Node.
`sqlite` and `inProcess` run in both.

### Storage worker

`startWeftWorker`, from `weftdb/client`, is what a `SharedWorker` script calls.

| Field         | Type                                     | Default                   | Meaning                                         |
| ------------- | ---------------------------------------- | ------------------------- | ----------------------------------------------- |
| `schema`      | `(scopeId: ScopeId) => SchemaDescriptor` | none, required            | builds the descriptor for one scope             |
| `storage`     | `Connector`                              | none, required            | connector the worker opens each database with   |
| `openOptions` | `OpenOptions`                            | `{}`                      | applied to every database the worker opens      |
| `scope`       | `WeftWorkerScope`                        | the ambient worker global | object whose `onconnect` is wired to the router |

The connector passed as `storage` has to own its database, so a connector that proxies to another
worker is refused. A tab replaces the worker's starting credential by sending its own, and the
worker reconnects only where the token actually moved.

### Relay transports

`websocket` and `http`, from `weftdb/client`, each return a `RelayTransport` the connector calls
once per open. [Syncing over a WebSocket](/guides/sync-over-websocket/) covers the difference.

| Transport   | Options            | Meaning                                                         |
| ----------- | ------------------ | --------------------------------------------------------------- |
| `websocket` | `url`, `WebSocket` | where the relay is mounted, and the constructor to open it with |
| `http`      | `url`, `fetch`     | where the relay is mounted, and the fetch implementation to use |

A socket presents its credential at connect time, so a rotated token needs a new connection. The
HTTP transport reads the credential accessor per request.

### Sync timing

The `sync` option on the SQLite connectors is a partial `ClientSyncConfig`. Anything left out keeps
its default.

| Field              | Default  | Meaning                                                                    |
| ------------------ | -------- | -------------------------------------------------------------------------- |
| `requestTimeoutMs` | `120000` | when the device re-opens the window for a request it has not seen answered |
| `pollIntervalMs`   | `30000`  | how often a device pulls without a hint from the relay                     |
| `maxClockSkewMs`   | `60000`  | future-clock allowance; it has to match the relay's                        |

A timeout below the round trip retires every window and stalls progress, and a long one only delays
a retry for a request that was actually lost.

## Sync status

`db.status()` returns a `SyncStatus`, and `db.observeStatus(listener)` streams it. Every field is
read off protocol state, and none is derived by the surface that reports it.

| Field                              | Type                       | Meaning                                                              |
| ---------------------------------- | -------------------------- | -------------------------------------------------------------------- |
| `started`                          | `boolean`                  | `start()` has run and `stop()` has not                               |
| `online`                           | `boolean`                  | the transport's own opinion of the connection                        |
| `sessionEstablished`               | `boolean`                  | a session exists; a handshake is next where it does not              |
| `outstandingPhases`                | `readonly CarrierKind[]`   | phases with a request in flight                                      |
| `pendingIntentCount`               | `number`                   | local writes that have not settled                                   |
| `awaitingVisibilityCount`          | `number`                   | writes whose outcome is known and whose cursor has not arrived       |
| `resyncRequired`                   | `boolean`                  | the cursor fell below the tombstone floor; only a snapshot clears it |
| `blockedClock`                     | `boolean`                  | every stamp this device would write is one the relay would refuse    |
| `writerPaused`                     | `boolean`                  | transmission is paused for a status scan; authoring continues        |
| `clientTransactionOpen`            | `boolean`                  | a `transact` call holds the write connection                         |
| `writesWaitingOnClientTransaction` | `boolean`                  | at least one write is queued behind that transaction                 |
| `quarantinedCount`                 | `number`                   | entries waiting on a human decision                                  |
| `cursor`                           | `RelaySeq`                 | how far this device has installed authoritative state                |
| `epoch`                            | `Epoch \| null`            | the relay incarnation this device authors under, or none yet         |
| `schemaGeneration`                 | `SchemaGeneration \| null` | the generation the relay accepted this build under                   |
| `schemaRefusal`                    | `SchemaRefusal \| null`    | why the relay refused this build's schema identity                   |
| `writerId`                         | `WriterId`                 | the protocol identity this device writes under                       |

`outstandingPhases` holds `handshake`, `push`, `pull`, `snapshot`, `txn_status`, and
`retire_writer`. `schemaRefusal` is `schema_hash_mismatch`, `schema_mismatch`, or
`schema_upgrade_blocked`. A refused device acquires no writer fence and pushes nothing. It goes on
authoring where it already holds a `schemaGeneration`, and holds its writes where it does not.

`db.health()` reduces the same values to `stopped`, `offline`, `syncing`, `idle`, or `attention`.
`attention` is reported ahead of the rest and names its reasons: `resync_required`,
`blocked_clock`, and `quarantined`.

## Debug snapshot

`db.debug`, present where `open` or `startWeftWorker` was given `debug: true`, exposes `inspect()`,
`observeInspect(listener)`, `wireLog()`, and `observeWire(listener)`. The two `inspect` methods
resolve to, and stream, a `DebugSnapshot`; the two `wire` methods resolve to, and stream, the
envelope log.

| Field         | Type                          | Meaning                                                                                     |
| ------------- | ----------------------------- | ------------------------------------------------------------------------------------------- |
| `atMs`        | `number`                      | when the snapshot was taken                                                                 |
| `identity`    | `DebugIdentity`               | client, scope, installation, and writer identity, and the schema pair this device presents  |
| `cursor`      | `DebugCursor`                 | the relay sequence this device has installed, the known relay head, and the tombstone floor |
| `clock`       | `DebugClock`                  | whether this device's clock is blocked, and its observed floor and last emitted HLC         |
| `session`     | `DebugSession`                | connection state, the requests in flight, and a status scan in progress                     |
| `held`        | `readonly DebugHeldIntent[]`  | accepted intent this device has not yet authored a transaction for                          |
| `pending`     | `readonly DebugPendingTxn[]`  | authored transactions awaiting a terminal outcome, one entry per writer slot                |
| `quarantine`  | `readonly DebugQuarantine[]`  | quarantined intent, whether it is recoverable, and whether recovery is undecidable          |
| `overlayDiff` | `readonly DebugFieldDiff[]`   | overlay field values that differ from the shadow, decoded through the field codec           |
| `overlayRows` | `readonly DebugRowLiveness[]` | overlay row liveness that differs from the shadow                                           |

A logged envelope is a `DebugWireEvent`: `direction` (`"out"` or `"in"`), `envelopeKind` and
`bodyKind`, `requestId`, `sessionId`, and a `summary` of the fields that identify the request or
outcome. Its `records` are the field and row changes a push, pull, or snapshot carries. Each names a
`table`, `rowUid`, `field` where it has one, `hlc`, `relaySeq`, `liveness` where it writes one, and
a JSON-rendered `value` decoded through the field codec.

## Fixed limits

These numbers are compiled in. None has an environment variable or a flag.

| Limit                    | Value            | Applies to                                                                      |
| ------------------------ | ---------------- | ------------------------------------------------------------------------------- |
| Request body cap         | `8 MiB`          | one HTTP request body; over it the relay answers `413` with `payload_too_large` |
| WebSocket payload cap    | `8 MiB`          | one WebSocket frame; a longer answer is split across frames                     |
| Worker request deadline  | 20 seconds       | how long a tab waits for its storage worker to answer one request               |
| Client transaction bound | 10 seconds       | default `maxDurationMs` for `transact`; over it the transaction rolls back      |
| Client retry limit       | `5`              | rebase, re-stamp, and clock repairs one write may take before it is quarantined |
| Reconnect delay base     | 500 milliseconds | the ceiling for the first retry after a socket drops                            |
| Reconnect delay ceiling  | 30 seconds       | the ceiling doubles per attempt and stops growing here                          |
| Envelope log length      | `64`             | envelopes retained when a database is opened with `debug`                       |

The reconnect delay is half the current ceiling plus a random amount up to that half, so a fleet
that lost one relay does not retry in lockstep. The first retry therefore falls between 250 and 500
milliseconds.

`buildSchemaDescriptor`, from `weftdb/schema`, accepts a `clientRetryLimit`. The generated
`client.ts` calls it without one, so an application built on the generated client gets 5.
