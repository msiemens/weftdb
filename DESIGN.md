# weftdb — design specification

Single-user, multi-device. No collaboration. Devices may be offline for months.
SQLite on both ends. TypeScript throughout, no raw SQL anywhere in application code.

---

## 0. Packages and naming

_Weft_ is the thread carried across the warp; two thread systems crossing to make one
fabric. The metaphor is per-field merge, and it is why the internal column prefix is
`_weft_` rather than a bare `__`: generated columns should be greppable and obviously
framework-owned in any SQLite browser.

Three published packages. What began as seven collapsed into one runtime with subpath
exports: the split was a packaging decision standing in for a layering one, and the layering
is better expressed by what each entry point is allowed to import than by a `package.json`
per boundary. A deployment still takes only the half it runs — a relay never pulls the
client in — because the subpaths are the unit of import, not the package.

```
weftdb                      runtime
  /core                     HLC, merge functions, diff3, fractional index, protocol types
  /shared                   hashing, the wire-value codec, the two SqlExecutor ports
  /schema                   schema DSL, merge annotations, type-level inference
  /client                   sync client, outbox, subscription engine
  /client/sqlite            the client store over the asynchronous port
  /client/wasm-sqlite       WebAssembly SQLite over an application-chosen VFS
  /client/worker-entry      the SharedWorker that holds every database an origin has open
  /client/worker-host       WeftWorkerHost, the per-origin router behind that entry point
  /server                   field store, snapshot generation, skew + scope enforcement
  /server/sqlite            the durable server store
  /server/node-sqlite       a node:sqlite executor for it
  /server/snapshot          NDJSON snapshot generation
  /server/relay             the HTTP surface as a Request -> Response handler
  /server/serve             a Node listener around it, plus its configuration
  /server/websocket         the sync socket hub
  /server/websocket-frames  its frame codec
  /server/jwt               a TokenVerifier over signed JWTs
  /codegen                  client DDL, schema hash, typed row and mutator artifacts

weftdb-cli                  the `weft` binary: serve, generate, hash, server-ddl, doctor,
                            rehydrate, set-schema-hash
weftdb-react                hooks, useSyncExternalStore binding, row cache
```

The demos are workspace packages under `demos/` and are not published: `weftdb-demo-shared`
holds the identity, verifier and dev harness they have in common, and one package per demo
beside it.

All free unscoped on npm. A `@weft` scope is ambiguous from the registry API — verify via
the npm CLI before relying on it; `weftdb-*` unscoped avoids the question.

Reserved identifiers, all `_weft_`-prefixed so no domain field can collide:
`_weft_hlc_<field>`, `_weft_relay_<field>`, `_weft_relay_hlc_<field>`, `_weft_rev`,
`_weft_dirty`, `_weft_first_synced_at`. The codegen lint rejects any schema field beginning `_weft_`.
Framework-owned client tables are reserved: `outbox`, `outbox_quarantine`, `sync_state`.
`defineSchema` refuses a collection named after one of them through `assertDistinctSqlNames`,
which compares names as SQLite folds them, so `Outbox` is refused with `outbox`.

Check GitHub org availability and search the local-first ecosystem for an existing `weft`
project before committing publicly.

---

## 1. Architecture

### 1.1 Two databases, two shapes

There is a SQLite database on the client _and_ on the server. They are not replicas and
they do not share a schema.

**Client SQLite** (WASM, over IndexedDB) holds real, typed domain tables. Every UI read hits
it; every write lands in it first and is durable as soon as the write it made has
committed, online or not. It is the source of truth for the running app, which is what
makes a device usable after six months without connectivity.

**Server SQLite** holds a **generic field store** — an EAV table of
`(scope_id, table, row_id, field) → (value, hlc, server_seq)`. It has no domain tables, no
generated DDL, and no knowledge of your schema. It is the convergence point and the
durable backup: a single file, trivially self-hosted and backed up.

|                                             | Client                         | Server             |
| ------------------------------------------- | ------------------------------ | ------------------ |
| Typed domain tables                         | yes                            | no                 |
| Generic `fields` store                      | no                             | yes                |
| Liveness register                           | `_weft_deleted_hlc` on the row | `rows.deleted_hlc` |
| `outbox`, `outbox_quarantine`               | yes                            | —                  |
| `_weft_relay_*`, `_weft_rev`, `_weft_dirty` | yes                            | —                  |
| `first_seen_at`                             | mirrored                       | authoritative      |

The client-only columns are local by intent. `_weft_relay_notes` is _this device's_
last-synced value, so another device's ancestor is legitimately different. `_weft_rev` is
a render-optimisation counter with no meaning off-device.

Because the server file is EAV rather than readable domain tables, `weft rehydrate`
materialises a scope into ordinary SQLite tables using the client DDL, for inspection and
for backup verification.

SQLite on the client rather than IndexedDB because the data model is relational, because
real transactions make the `txn_id` atomicity in §5.3 meaningful, and because the same
compiled query text runs against `node:sqlite` in tests — which matters given how much
weight the property tests carry. IndexedDB is underneath it as a block store: `IDBMirrorVFS`
holds an open database in memory and mirrors it there. The cost is that such a VFS is
asynchronous, which is what makes the whole write path a promise and shapes all of §8. It is
also a ceiling: a database that outgrows the heap has nowhere to go, and `IDBBatchAtomicVFS`
is the same author's slower VFS with no such bound, reachable by changing the one function an
application hands `serveWeftStorageWorker`.

`IDBMirrorVFS` is not on npm. `wa-sqlite@1.0.0` is the only published version, from January
2024, and its `src/examples/` does not contain the file; master's does. So the dependency is
the GitHub repository pinned to commit `2bf1c59d89eb6497535a4217bc62fec68a0bb994` (10 August
2026), which is workable because that repository commits `dist/` — the build needs no
emscripten toolchain. Pin the commit and never a tag or a branch: the whole device storage
layer sits downstream of it. The dependency is named `wa-sqlite`, and resolves to that
commit rather than to the published version. The author's own framing of what is being
depended on, verbatim: "These examples are intended to help developers get started with writing
extensions, and to experiment with interesting approaches and techniques. Using them as-is in
production is not prohibited but that isn't their primary purpose."

### 1.2 Tables are the source of truth; there is no op log

Per-field HLC metadata lives in sidecar columns on the client row and in the field store
on the server. **Neither side keeps a log of values.** Each server field row _is_ its
current state, carrying the `server_seq` of its last update.

**Tombstones are the sole retained historical record**, and necessarily so: deletion is the
one fact current-state storage cannot express, because absence is ambiguous between
"deleted" and "never existed." Everything else — every value, every prior version — is
present-tense only.

This is what makes incremental pull and snapshot the same operation:

```
incremental:  SELECT … FROM fields WHERE scope_id = ? AND server_seq > ?
snapshot:     SELECT … FROM fields WHERE scope_id = ?
```

One code path, one predicate. Snapshot equivalence (§9, invariant 5) largely falls out by
construction rather than being a property to defend.

Log-as-truth event sourcing was rejected because a device opening twice a year would force
unbounded retention, fighting §7 all the way down.

### 1.3 The server is schema-blind — genuinely

The server does exactly five things: authenticate, check `scope_id`, check clock skew,
apply per-field HLC merge, and serve field ranges. None require types. Values are opaque
blobs; the server compares HLCs and hashes and nothing else.

Two enforcement rules look like exceptions and are not:

- **Base fields.** Every collection carries `id`, `scope_id`, and `created`, mandated by
  the framework rather than declared per schema. The server rejecting mutation of these
  three is _protocol_ knowledge — three fixed strings, universal across every collection,
  identical for every application. User-declared `immutable` fields beyond these three are
  enforced client-side only (lint plus mutator surface); the server does not know them.
- **Row class.** Append-only enforcement is derived from data, not schema. The op that
  creates a row carries `kind`, and the server stamps `rows.class` from it; thereafter any
  `set` or `delete` against an `append`-class row is rejected. The server learns the class
  from the first write rather than being told. This is per-row rather than per-table, so a
  malformed client could create mixed classes within one table — convergence is unaffected,
  and the generated mutator surface makes it unreachable in practice.

The consequences are the whole point:

- **No server DDL and no server migrations, ever.** Adding `show_archived` to
  `view_settings` is a client deploy. The server is version-independent of your schema
  for its entire life. This permanently eliminates the schema-push problem rather than
  relocating it.
- A schema _hash_ is exchanged at handshake purely to catch client version skew. The
  server stores it as an opaque string and compares for equality.

The exception that would break this — retention — is handled client-side (§7) precisely
to avoid teaching the server which field means "timestamp."

### 1.4 Authorization is `scope_id` equality, nothing more

Every row carries a denormalised, immutable `scope_id`. Sync scope is one indexed query;
authorization is one equality check. Scope is currently the user; the naming (rather than
`owner_id`) leaves room for a membership table later without a data migration.

### 1.5 Snapshot resync is the primary path

Because the field store holds current state rather than history, a device of _any_ age can
pull incrementally and be correct about values. The only thing that forces a full snapshot
is **deletion**: tombstoned rows are hard-purged at 30 days, so a client whose
`last_server_seq` predates the tombstone floor might miss a delete. That client resyncs.

Two consequences:

- Tombstone GC needs no per-device watermarks, no acknowledgment tracking, and no
  never-returning-device eviction. Below the floor, absence-from-snapshot _is_ the
  deletion signal.
- The schema-hash handshake blocks a stale client until it updates. A rarely-used device
  hits this on nearly every open, so the service-worker update must complete _before_
  handshake. If the update check is lazy, the device appears to fail sync every time.

---

## 2. Schema DSL and codegen

The schema object is the single source of every artifact. Generation is **hybrid**:
type-level inference where types are consumed, emitted files where an artifact must exist
on disk.

**Type-level inference** produces entity types, query result types, and mutator
signatures. One source of truth, no generate step to forget.

**Emitted files** produce client DDL and the schema hash. (There are no server-side
equivalents — see §1.3.) These are easier to debug than inference when something goes wrong
on a 25-field nested record.

**There are no migration files, on either side.** Reconciliation happens at open:
`SqliteClientStore.installSchema()` runs the generated DDL, then adds whatever columns the current
schema declares and the local database lacks — the field itself, its `_weft_hlc_<field>` stamp, and
the `_weft_relay_<field>` and `_weft_relay_hlc_<field>` columns holding the relay's copy of it. The
fixed per-row columns of §4.1 are reconciled the same way, so a database written by a build that
predates one of them gains it here. A device that skipped several schema versions while offline
catches up in one pass, with no ordered list of steps to keep, no record of which have run, and
nothing to go wrong when two devices arrive at the same version by different routes.

The cost is that reconciliation only ever _adds_. It decides what is missing by column name
alone, so it never drops a removed field's column and never alters one whose declared type
changed. `lintAdditiveEvolution` in `weftdb/codegen` reports both, along with a field that
became required; nothing runs it automatically, so a project that wants that guarantee wires
it into its own build. §5.10 covers what this means for a deploy.

Per-field annotations:

- `merge:` — `lww` | `diff3` | `fracIndex` | `immutable` (§6)
- relationship declarations — consumed to emit relation helpers (§3.3)
- `retentionAnchor:` — marks the field a retention policy is measured from (§7)
- `index:` — whether the generated DDL carries an index on the field
- `jsonType:` — the TypeScript type a `json` field holds, so the generator writes a name where
  it would otherwise write `unknown`

`index:` and `jsonType:` stay out of the wire schema and out of the schema hash. An index is a
fact about how one device reads its own file, and hashing either would make a device that set one
look like a device on another schema (§5.10).

---

## 3. Query layer

**No raw SQL in application code.** Queries are built with **Kysely**, typed from a
generated `Database` interface.

### 3.1 The generated interface

`Database` exposes domain columns only and is what application queries see. The sync engine's
own columns — `_weft_hlc_*`, `_weft_relay_*`, `_weft_rev`, `_weft_dirty`, `_weft_null_fields` —
are typed inside the engine, so they never appear in autocomplete for an application's row.

### 3.2 Worker boundary

The builder runs on the main thread; `.compile()` yields `{sql, parameters}`, which is what
crosses to the worker. Compiled SQL plus params hashes to the subscription cache key.
Kysely's `sql` template escape is lint-banned.

### 3.3 Relations

Codegen emits relation helpers from the `relationships` declarations already in the schema.
`tasks_categoryRelation(categories)` indexes the target rows on the foreign field once and returns
a function answering one source row from that index, so a join over rows the caller already holds
costs a lookup per row rather than a filter over every target. `hasOne` answers `undefined` where
the device has not synced the target; `hasMany` answers the same shared empty array.

The generic parameter is bound to the joined field's type rather than fixed to the generated row
type, so a caller holding a decorated row — one carrying a dirty flag, or a nested author — gets
that same row back.

### 3.4 Nested record reassembly

`view_settings` is 25 flat columns in storage and one nested object in the API. A field whose name
carries `__` is a leaf of a nested record, and the generated `map<Table>Row` moves each such column
to its path. It runs after the generated `decode<Table>`, which is the pass that reads a
`MaterializedRow` into the typed row. The query surface filters on flat column names; only read
results are nested.

### 3.5 Mutations

Typed mutators generated from the schema:

```ts
db.tasks.update(id, { status: "done" });
```

One worker call writes local SQLite, appends to the outbox, bumps `_weft_rev`, and
notifies. There is no raw-SQL escape hatch, so the outbox cannot be bypassed — no code
path exists that skips it.

**There is no optimistic layer and no rollback path in the normal case**: writes land in
local SQLite, which is the source of truth. But rejection is not purely bug-class, so §5.5
defines an explicit rejection taxonomy and a quarantine state.

---

## 4. Storage layout

### 4.1 Client

Codegen emits one HLC column per mergeable field, inline on the row.

```
tasks
  id                     TEXT NOT NULL
  scope_id               TEXT NOT NULL          -- immutable after insert
  title                  TEXT
  status                 TEXT
  rank                   TEXT                   -- "aU:d7f2" — device suffix embedded
  notes                  TEXT
  category_id            TEXT
  ...
  _weft_hlc_title        TEXT
  _weft_hlc_status       TEXT
  _weft_hlc_rank         TEXT
  _weft_hlc_notes        TEXT
  _weft_hlc_category_id  TEXT
  ...
  _weft_relay_title      TEXT      -- the relay's copy, LOCAL ONLY, never pushed
  _weft_relay_hlc_title  TEXT      -- and the stamp the relay holds it under
  ...
  _weft_first_synced_at  INTEGER   -- mirror of server first_seen_at; nullable
  _weft_rev              INTEGER NOT NULL DEFAULT 0
  _weft_dirty            INTEGER NOT NULL DEFAULT 0
  _weft_deleted_hlc      TEXT      -- what this device shows. NULL = live (§5.9)
  _weft_relay_deleted_hlc  TEXT    -- mirror of server deleted_hlc
  _weft_relay_register_hlc TEXT    -- mirror of server register_hlc
  _weft_server_seq       INTEGER   -- the row record's server_seq; NULL until the scope names it
  _weft_null_fields      TEXT      -- JSON array; which NULLs are values (§3.1)
  PRIMARY KEY (scope_id, id)
```

A declared field is stored in a column of its own type, so a field holding null and a field never
written both read back as SQL `NULL`. `_weft_null_fields` lists the fields that hold null, which is
what tells the two apart on hydrate. The `_weft_relay_<field>` columns stay wire-encoded, so a
`NULL` there is the relay saying nothing about the field and a JSON `null` is the relay holding it
as null.

**A row is held twice: as the relay last reported it, and as this device shows it.** The
`_weft_relay_*` columns are the first, written only where a relay record is applied — a pull, a
snapshot, or a push acknowledgement. Every other column is the second, which is the first with this
device's unsent and set-aside work replayed over it, and is the only one a query reads. The two
part for exactly as long as a write to the row is unsent.

Both are stored because neither derives from the other. The replay cannot be inverted, so the
relay's copy of a field cannot be recovered from the value a queued write is showing over it, and
the relay's register cannot be recovered from a register a local delete has already moved. Every
reader has to name which of the two it wants: the floor purge and the diff3 ancestor read the
relay's (§5.9, §5.4), and every query reads what the device shows.

Nested records are **flattened into merge-addressable leaf columns** and reassembled at the
API boundary (§3.4). Two devices changing `sort_order` and `column_width` must not conflict.

`_weft_dirty` cannot distinguish never-synced from synced-then-edited, which is why
`_weft_first_synced_at` exists separately. It is **server-authoritative**: it is taken from
whatever the row's record last carried, over a push ack, a pull or a snapshot, and is never
generated locally. If each device stamped its own, devices would purge the same row on different
days. The client follows the server's value rather than keeping the first one it saw, because a
purged id brought back by a later `create` is a new row with a new `first_seen_at` (§5.9), and a
device holding the old one would expire it on a different day.

`_weft_rev` increments on every local mutation and every applied remote field, and is what
makes row identity stable across query re-execution (§8.2).

```
outbox(seq INTEGER PK AUTOINCREMENT, scope_id, table_name, row_id,
       field, value, hlc, base_hash, base_value, txn_id, kind)
       -- kind: create | set | delete | restore | append
       -- base_value: the version a diff3 write was authored against (§5.4), SQL NULL
       --   where the write claims no ancestor, which is a different claim from a JSON null

outbox_quarantine(… same shape, seq not autoincrementing …,
                  rejected_at, reason, server_value, row_identity)
       -- row_identity: the first_seen_at of the row this write was made to (§5.8)

sync_state(scope_id PK, last_server_seq, hlc_last, resync_required, server_epoch)
```

Retry counts live in memory, so the bounds in §5.4 and §5.5 are per session and a restart sends
queued work again with its count at zero.

`HlcClock` holds two readings. One is the last stamp it emitted; the other is the highest stamp it
has been told about, from another device or from one of its own writes the relay accepted.
`observe` moves both, because a stamp that has arrived is one the next emitted stamp must clear.
`acknowledge` moves the observed reading alone and emits nothing, which is what lets an accepted
write floor the clock without manufacturing a stamp no write carries. `restampAfterSkew` computes
from the observed reading alone, so a correction may drop the inflated wall clock it was rejected
for and still cannot land under anything already accepted (§5.5). `highest()` is the greater of
the two.

`hlc_last` is `highest()`. `resync_required` records that this device's cursor is below the scope's
tombstone floor, and `server_epoch` records which run of the scope's history `last_server_seq` was
counted in (§5.1). All three are read back on hydrate: without the first, the next edit after a
reload can carry a stamp below work still in the outbox; without the second, a restart resumes
pulling incrementally from a point the relay has already purged; without the third, the first pull
after a restart reads the cursor as counted in whatever history the server holds now. Hydrate
`acknowledge`s `hlc_last` and every queued op's stamp rather than emitting from them, so a reload
floors the clock without spending stamps.

**A client delete queues a `delete` op and touches nothing else on the row.** The register the
person sees moves because the replay reads that op, and `_weft_relay_deleted_hlc` moves when the
relay says it has (§5.9). The field values and the `_weft_relay_*` copies stay where they are, so a
restore is the register moving back and needs nothing carried anywhere, and discarding the delete is
the op leaving the replay rather than a repair anything has to remember to make.

Because the row stays in its typed table, **every read has to filter on the register**. Queries are
built through `compileOnlyKysely`, which adds `<table>._weft_deleted_hlc is null` to each table a
statement reads, so a query author never writes the predicate and cannot leave it out;
`reactiveSqlQuery` refuses a compiled statement that arrived without one. `_weft_rev` is what makes
row identity stable across query re-execution (§8.2), and a delete leaves the key in the row map, so
a key gets a second life only by being purged and created again.

The register alone does not decide how long the row stays. A tombstone is dropped when the scope's
floor reaches its `_weft_server_seq` (§5.9), which is what stops a locally deleted row living on a
device for ever and blocking a `create` on its id. That rule reads `_weft_relay_deleted_hlc`,
because the floor is a statement about the tombstones the relay has purged and a delete the relay
has never been given is not one of them.

Every domain table is keyed `(scope_id, id)`. A row id is unique within its scope and nowhere
else, so one database holding two scopes has two rows legitimately sharing an id.

Local storage is the client's state rather than a cache of it, and a mutator's promise is
where that becomes something a caller can act on: it resolves once the write has committed
and rejects when the write was refused, naming which. A caller that keeps the promise knows
which of the two happened. A caller that discards it accepts the window between the client
applying the change in memory and the file taking it — a worker killed in that window loses
the change, and nothing outside the worker ever saw it, so the loss is indistinguishable
from the mutation never having been made. `no-floating-promises` is what makes discarding it
something a call site has to write down.

### 4.2 Server

```
fields(scope_id, table_name, row_id, field,
       value, hlc, server_seq, txn_id,
       PRIMARY KEY (scope_id, table_name, row_id, field))
       INDEX (scope_id, server_seq)

rows(scope_id, table_name, row_id, first_seen_at, class,
     deleted_hlc, register_hlc, server_seq,
     PRIMARY KEY (scope_id, table_name, row_id))
     INDEX (scope_id, server_seq)
     -- class: 'row' | 'append', stamped from the creating op's kind
     -- deleted_hlc NULL = live. Non-NULL = tombstoned; fields are RETAINED (§5.9).
     -- register_hlc: highest HLC ever written to the liveness register, by a delete or by
     --   a restore. Without it a restore leaves no trace, and a delete that arrives later
     --   but was stamped earlier would re-bury the row (§9.23b).
     -- server_seq: last row-level change — create, delete, or restore.

scope_state(scope_id PK, server_seq, tombstone_floor_seq, schema_hash, schema_version, epoch)
     -- epoch: which run of this scope's history a server_seq belongs to (§5.1)
devices(scope_id, device_id, last_seen, PRIMARY KEY (scope_id, device_id))
```

`server_seq` is a per-scope monotonic counter, shared by both tables: `fields.server_seq`
advances on value changes, `rows.server_seq` on row-level changes. The two together are the
complete change stream (§5.6). `tombstone_floor_seq` is the highest `server_seq` of any
tombstoned row that has been hard-purged — a client below it must resync (§1.5).

There is no `tombstones` table on either side. Deletion is a row-level register (§5.9), held here on
`rows` and on the client as the `_weft_deleted_hlc` column of the row itself (§4.1).

All primary keys carry `scope_id`, because server storage is multi-scope and row ids are
only unique within a scope. The client is partitioned per scope and does not strictly need
it, but uniformity beats two schemas.

### 4.3 Database partitioning (client)

One OPFS file per scope. Switching accounts switches files, leaving any pending outbox
intact. Cross-scope leakage becomes structurally impossible rather than a check that must
be remembered, and the outbox survives session expiry (§10) without risk of pushing one
scope's rows under another's token.

### 4.4 Clocks

HLC as `(wall_ms, counter, device_id)`, encoded as a fixed-width lexicographically
comparable string. Ties broken by `device_id`; the counter increments when `wall_ms` does
not advance. Vector clocks were rejected — bounded size matters more than causality
precision across a handful of personal devices.

**HLC totally orders and therefore cannot detect concurrency.** It cannot answer "did this
edit see that one?" That is why diff3 needs the separate base-hash mechanism in §5.4; do
not attempt to infer concurrency from HLC comparison.

Client-generated, with server-side rejection of any op stamped beyond `SKEW_THRESHOLD`
ahead of server time. Server receive-time as a tiebreak was rejected because it means
"whoever reconnected last wins," which after a six-month gap is backwards.

The encoding is exactly 15 base-36 digits of wall clock, 6 of counter, and the device id.
Both widths are load-bearing: they are what makes string comparison equivalent to tuple
comparison, and a segment of any other width orders against every other reading arbitrarily.
Two consequences follow. A stamp that is not in canonical form is refused at every boundary it
crosses — a reading that parses to `NaN` is folded into a clock with `Math.max`, which makes
every later stamp on that device `NaN` too, and no valid write afterwards recovers from it. And
a counter that runs out of digits carries into the wall clock rather than taking a seventh, so
the stamp stays strictly above the one it came from and still fits its columns.

---

## 5. Wire protocol

**No whole-row writes in the push path, ever.** Snapshots are full-state downloads and
travel server→client only; they never move upward, so the guarantee is directional.

The push stream carries **two op classes**, mirroring the server's two tables:

- **Row ops** — `create`, `delete`, `restore`, `append`. They carry no values, only
  `(table, row_id, hlc)` and, for `create`/`append`, the `class`. They mutate `rows` alone.
- **Field ops** — `set`. One field, one value, one HLC, optionally a `base_hash` (§5.4).
  They mutate `fields` alone.

Creating a row is therefore a `create` row op **bundled in the same `txn_id`** as the `set`
ops carrying its initial values — never a single whole-row payload. The atomicity rule in
§5.3 makes the bundle indivisible, so a row never exists without its creating fields, and
the per-field guarantee is preserved: a stale client still pushes only fields it knows,
and a `create` conveys existence rather than content.

This is what makes a stale client structurally incapable of clobbering fields it does not
know exist.

### 5.1 Handshake

```
client → { scope_id, device_id, schema_hash, schema_version, last_server_seq, epoch? }
server → { ok: true, epoch }                     -- incremental
       | { ok: false, schema_mismatch, epoch }   -- client must update
       | { ok: false, resync_required, epoch }   -- see below
```

Every response carries the scope's `epoch`, minted when the server first sees the scope and stored
on `scope_state` (§4.2). A device sends back the epoch its cursor was counted in; one that has
never synced sends none. A sequence number means nothing across a server that lost what it held.

`resync_required` answers three cursors an incremental pull cannot serve: below
`tombstone_floor_seq` (§1.5), counted in another epoch, or above the scope's own `server_seq`.

### 5.2 Snapshot contents

Specified exactly, because invariant 5 is otherwise untestable. Taken in a **single read
transaction** so it is a consistent point-in-time cut — a snapshot straddling a write
breaks equivalence in a way that never reproduces. NDJSON, streamable, content-addressed.

- every `fields` row for the scope: table, row_id, field, value, hlc
- every `rows` record: table, row_id, `first_seen_at`, `class`, `deleted_hlc`, `register_hlc`,
  `server_seq`
- tombstoned rows surviving the floor appear as ordinary `rows` records with `deleted_hlc`
  set, and their fields are included — restore must be able to return the row whole. A
  client distinguishes live from tombstoned by `deleted_hlc IS NULL`, never by absence.
- header: `server_seq` at snapshot instant, `epoch`, `tombstone_floor_seq`, `schema_hash`
- event-log collections in full
- **no** client-only columns (`_weft_relay_*`, `_weft_rev`, `_weft_dirty`)

### 5.3 Push

Ops batched by `txn_id` and applied atomically, so a parent row and its children never
appear half-created. Per op the server:

1. rejects if `op.scope_id != token.scope_id`
2. rejects `malformed_op` if `hlc` is not in canonical form (§4.4), then `clock_skew` if
   `hlc.wall_ms > server_now + SKEW_THRESHOLD`
3. rejects mutation of a base field on an existing row — `id`, `scope_id`, `created`,
   the three framework-mandated fields (§1.3). Within the transaction that creates the row
   they may only restate what the `create` said, so a `set` of `id` must carry the row id and
   a `set` of `scope_id` the token's scope.
4. rejects `delete`, `restore`, or a _later-transaction_ `set` against a row whose
   `rows.class` is `append`; stamps `class` from the op kind when the row is new. `set` ops
   sharing the creating `txn_id` are accepted (§5.9).
   4b. rejects `set` against an absent row (`row_absent`) and `create` against a present one
   (`row_exists`) — see §5.9
5. if `base_hash` is present, compares it to `hash(current value)`, where current is what an
   earlier op of the same transaction left in the field where there is one; mismatch →
   `merge_required`, carrying the server's value and the stamp on it
6. otherwise applies field-wise by HLC comparison, assigns `server_seq`, sets
   `rows.first_seen_at` if absent, and returns it in the ack

Steps 3–5 are all schema-blind: they compare opaque strings and hashes.

The whole transaction is validated before any of it is applied, which is what makes the
same-transaction comparison in step 5 necessary. A write whose ancestor is a value written two ops
earlier would otherwise be compared against the field as it stood before the transaction began, and
refused for merging with itself.

### 5.4 diff3 and the rebase protocol

HLC cannot detect concurrency (§4.4), so server-side LWW on a `diff3` field would silently
discard one of two concurrent prose edits. Instead, `diff3` fields carry a **base hash**:
push sends `{value, hlc, base_hash}` where `base_hash = hash(ancestor)`.

**The ancestor is per op, not per row.** Each queued `diff3` write holds the version it was authored
against in `outbox.base_value` (§4.1), which the outbox entry carries and `toWireOp` strips before
the push, so the relay is given the hash alone. The ancestor is the value the last write already
queued for that field leaves in it where there is one, and `_weft_relay_<field>` otherwise. Two
edits queued before a sync are pushed together, so basing the second on the relay's copy would earn
a `merge_required` for an edit nobody else touched. On a row the scope has never named, the opening
write's value is the ancestor whether that write is queued or set aside, because the relay takes a
new row's opening writes only in the transaction that opens it (§9.24).

- **match** → fast-forward; accept and store the new value, whatever its stamp says. The write has
  already been compared against the value it claims to follow, so it is a certified successor and a
  stamp comparison could only discard a write the server has told the client succeeded.
- **mismatch** → reject `merge_required`, returning the current server value and its stamp. The
  client merges `diff3(ancestor, local, server)`, folds the server's stamp into its clock so the
  re-stamped merge lands above the write it merged with, records the server's value as both the new
  ancestor and the relay's copy of the field, and re-pushes.

An absent ancestor and an empty one are different claims, so `base_value` holds SQL `NULL` for the
first and an encoded JSON `null` for the second. `diff3("", local, remote)` finds no common line
between two versions that may share every one, and marks up prose that was never contended.

This is `push --ff-only` with client-side rebase. The server never stores an ancestor,
compares only two opaque hashes, and no edit can be discarded. Rebase retries are bounded
at 3; beyond that the op is quarantined (§5.5) rather than looping.

A keystroke landing while the push is in flight supersedes the write the relay is refusing, which
leaves the merge nothing to rewrite. That write has diverged and is quarantined as
`rebase_exhausted` rather than merged.

### 5.5 Rejection taxonomy

**Rejection granularity is the transaction, never the individual op.** The server applies
a `txn_id` batch atomically (§5.3); if any op in it is rejected, the entire batch is
rejected and none of it is applied. Partial application, and therefore partial quarantine
within a transaction, cannot occur. This is what makes the dirty-tracking rule in §5.8
decidable.

Local writes are already committed, so rejection needs defined handling per class.

| Class          | Cause                                                                                                                       | Handling                                                                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Rebase**     | `merge_required`                                                                                                            | Automatic local diff3 merge, update the op's ancestor, retry. Bounded at 3, then quarantine as `rebase_exhausted`.                                      |
| **Retryable**  | clock skew                                                                                                                  | Re-stamp the whole transaction with the corrected clock and retry. The op was never accepted anywhere, so no divergence. Bounded at 3, then quarantine. |
| **Blocked**    | schema mismatch                                                                                                             | Whole session halts. Ops stay pending, untouched. Resolved by client update.                                                                            |
| **Quarantine** | scope mismatch, base-field violation, append-class violation, `row_absent`, `row_exists`, rebase exhaustion, `malformed_op` | Move to `outbox_quarantine`, surface in UI, never auto-retry.                                                                                           |

Quarantine means local state has permanently diverged from the server. The UI must offer
repair — discard the local change and re-pull, or export it — and must never fail silently.

Quarantine is a **move**, keyed on the transaction. A transaction that also touched another row
moves whole, or the next flush pushes the fragment §9.14 forbids.

A quarantined write keeps showing on screen, because §4.1's replay lays what is set aside under what
is still queued. Each quarantined op carries `row_identity`, the `first_seen_at` of the row it was
written to (§5.8), null until the scope names that row and filled in when it does. A write whose
`row_identity` disagrees with what the row now carries belongs to an earlier life of the id and is
left out of the replay, as is one this same device has since written over and had accepted.

`discard` drops the transaction, drops any row that transaction opened, and marks the scope for
re-pull. `retry` re-queues it, keeps a new row's opening writes with it (§9.24), and answers with
the writes it could not send, which are the ones addressed to a life of the id the scope has since
replaced.

### 5.6 Pull — incremental

Two ranges over the same counter, both required:

```
fields  WHERE scope_id = ? AND server_seq > last_server_seq   -- value changes
rows    WHERE scope_id = ? AND server_seq > last_server_seq   -- create / delete / restore
```

Field changes apply by HLC comparison; higher wins. Row records carry `first_seen_at`, `class`,
`deleted_hlc`, `register_hlc` and their own `server_seq`, and are the **only** way row-level state
reaches a device that did not originate it — a row created on another device would otherwise arrive
as fields with no `_weft_first_synced_at`, breaking retention (§7). A record lands in the row's
`_weft_relay_*` columns (§4.1), and reaches what the person sees through the replay.

Local unsent outbox entries are **not** overwritten — they replay on top.

Applying a batch also folds its stamps into the local clock, by the two routes §4.1 separates. A
field record is `observe`d, because a device that pulled a value and then edited it must stamp the
edit above what it just saw, or the edit loses the field-wise comparison while the push still
reports success — silent, permanent divergence. A row record's `register_hlc` is `acknowledge`d,
which floors the clock without emitting, so a `delete` or `restore` authored afterwards outranks the
register it was authored against (§5.9).

A batch also carries the scope's `epoch`. One counted in an epoch the device does not hold describes
a history it has never had, and the sequence numbers name records that have nothing to do with the
ones behind its cursor. The socket delivers batches with no handshake in front of them, so the check
sits on the pull path as well as at §5.1.

Every batch carries the scope's `tombstone_floor_seq`, and a client below it **must not
apply the batch**: what it missed has been hard-purged, so the incremental stream cannot
describe those absences and advancing the cursor would strand purged rows locally forever.
The floor can advance between the handshake and the read, so this check belongs on the pull
path as well as the handshake (§5.1), and the session falls back to a snapshot (§5.7).

The entire pull batch applies in one client transaction and emits **one** notification
(§8.4), regardless of how many server transactions it spans.

### 5.7 Pull — snapshot resync

Tombstoned rows are **present** in the snapshot with `deleted_hlc` set (§5.2), so liveness is
read from that register, never inferred from absence. Three cases, split on liveness and
dirtiness:

| Snapshot row          | Clean local row                                                            | Dirty local row                                              |
| --------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `deleted_hlc IS NULL` | Relay record and fields adopted; the row is shown live.                    | Adopt, then replay outbox on top (step 4).                   |
| `deleted_hlc` set     | The relay's register moves; the row keeps its place and its fields (§4.1). | **Quarantine** — deleted remotely, edited locally.           |
| absent entirely       | The row leaves the device altogether.                                      | **Quarantine** — same reason, purged rather than tombstoned. |

1. Apply the table above, row by row.
2. Absence still means deletion, but now only for rows purged below the floor — a live/deleted
   distinction is never drawn from presence.
3. Every quarantined case surfaces in the UI with restore-or-discard (§7); nothing is
   silently dropped.
4. Replay the local outbox on top as per-field ops, HLC-compared normally.
5. Event-log rows the scope has named are **exempt from all delete branches** — never removed by
   absence or by a tombstone. One this device appended and never had acknowledged goes with the
   transaction that made it (§9.18).
6. Emit a single notification on completion, never one per row.

Step 4 is what prevents months-old unsynced edits from being discarded as stale. The
outbox, not the clock, is the authority on unsent intent.

A queued `delete` for a row the snapshot also reports tombstoned is agreement rather than
divergence, so it is dropped instead of set aside. It has to be: a subscribed socket is told about
the delete by the same relay that is still answering the push that carried it, so a device routinely
hears about its own delete before that push has drained. Anything else queued for the row disagrees
with the delete and goes to quarantine. The same rule runs on the incremental path, which reaches
row records through §5.6.

### 5.8 Acknowledgment, `first_seen_at`, and dirty tracking

**An ack carries the `rows` record of every row its transaction touched**, as the server holds it
once the transaction has been applied. It is the same record a pull carries (§5.6), so a device
takes the relay's state through one path whether it read it or wrote it.

**An ack also carries the records that beat a `set` in its transaction.** A write that loses the
field-wise comparison is still acknowledged, because it was valid and it arrived; the device drains
it from the outbox and would otherwise keep the value it wrote. The record that beat it kept the
`server_seq` it already had, below that device's cursor, where no incremental pull reaches it again.
Carrying the winner back on the ack closes that gap, and it survives redelivery, because a second
push of the same op loses to the same record and is answered with the same value.

`first_seen_at` is **row-level and server-authoritative**. On the first op touching
`(scope_id, table, row_id)`, the server stamps it from its own clock. Every op in the same
`txn_id` that touches that row receives the _same_ value in the ack — it is a property of
the row, not of any field.

**`first_seen_at` is also the row's identity.** A purged id brought back by a later `create` is a
new row with a new one (§5.9), so comparing the two is how a device tells one life of an id from
the next, which is what §5.5 sets aside a stale quarantined write on. Two lives stamped in the same
millisecond would be indistinguishable, so the server holds each stamp strictly above the last one
it issued. A burst of creations inside one millisecond therefore runs ahead of the wall clock by a
millisecond per row; retention reads the higher of this and the anchor (§7), so the drift can only
postpone an expiry.

The client takes `_weft_first_synced_at` from whatever the row's record last carried and never
generates it locally: if each device stamped its own, devices would compute different expiry dates
for the same row (§7).

Dirty tracking is a derived predicate, recomputed after every ack and every quarantine
move:

```
_weft_dirty = EXISTS(outbox entry for row) OR EXISTS(quarantine entry for row)
```

Quarantined ops keep a row dirty deliberately. A row with quarantined ops has diverged from
the server, and must not be overwritten wholesale by a later snapshot (§5.7 step 1) —
leaving it dirty routes it into step 3 instead, where the divergence is surfaced rather than
erased.

Because rejection is per-transaction (§5.5), a row is never left half-acknowledged: either
the whole batch applied and its outbox entries drained, or none of it did.

A push carrying several transactions can still half succeed, so a rejection comes back with the acks
of the transactions applied before it. The client drains those too. Reporting the rejection alone
would leave it re-sending work the server already has, which returns as `row_exists` for a create
and `merge_required` for a prose edit competing with itself — a device manufacturing its own
conflicts.

### 5.9 Delete, restore, and row lifecycle

Delete-wins and per-field HLC merge would contradict each other if both operated on the
same data. They do not: **deletion is a row-level LWW register on a separate axis.**

```
rows.deleted_hlc   NULL = live;  non-NULL = tombstoned at that HLC
```

**A delete does not remove fields.** It stamps `deleted_hlc` and leaves every field value in
place. This is what makes restore complete: if delete purged fields, a returning device
pushing one changed field would resurrect a row containing only that field. Fields are hard-
purged only at prune (below).

Op kinds are `create | set | delete | restore | append`.

| Op        | Server behaviour                                                                                                                                                                                                                                                                              |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`  | Row must be absent. Inserts `rows`, stamps `first_seen_at` and `class`. `row_exists` if present, live or tombstoned.                                                                                                                                                                          |
| `set`     | Row must be present. Applies field-wise by HLC, except that a write carrying a `base_hash` fast-forwards whatever its stamp says (§5.4). **Never clears `deleted_hlc`** — writing to a tombstoned row does not restore it. `row_absent` if the row is gone.                                   |
| `delete`  | LWW on the register: applies only if `op.hlc > register_hlc`. Sets `deleted_hlc` and `register_hlc`, advances `rows.server_seq`. Fields untouched.                                                                                                                                            |
| `restore` | LWW on the register: applies only if `op.hlc > register_hlc`. Clears `deleted_hlc`, stamps `register_hlc`, advances `rows.server_seq`, and re-stamps the retained fields' `server_seq`, which puts them above the cursor of a client that was offline across both the delete and the restore. |
| `append`  | Creates a row with `class = 'append'`. Never deletable, never restorable (§6).                                                                                                                                                                                                                |

**Append rows still need values**, which the `set` rejection in §5.3 would otherwise forbid.
The rule is scoped by transaction: `set` ops are accepted against an `append`-class row
**only within the same `txn_id` as its `append` op**. Afterwards every `set` is rejected. An
event-log row is therefore written once, atomically, and is immutable from the next
transaction onward — which is exactly the semantics `S.eventLog()` promises.

The two registers are independent, and that independence is the whole point:

- **A late field write does not resurrect.** A device offline across a delete pushes `set`
  ops; they apply to fields, `deleted_hlc` stays, the row stays gone. No HLC comparison
  between a field and a tombstone is ever needed, which is what removes the divergence.
- **A late write is not silently lost either.** The client detects on pull that a row it
  holds dirty edits for is tombstoned, and routes it to quarantine (§7). The user chooses:
  discard, or restore — which emits an explicit `restore` op stamped now, therefore
  necessarily greater than `deleted_hlc`, therefore winning.
- **Concurrent delete and restore** converge by HLC on the single register, like any LWW
  field. There is no ordering ambiguity because there is only one register.

**The register's stamp travels with the row, and a client folds it into its clock.** Every
`rows` record carries `register_hlc`, so a `delete` or `restore` a device authors afterwards
outranks the register it was authored against. `deleted_hlc` alone cannot stand in for this,
because a restore leaves it null while putting its own stamp on the register. The skew
correction in §5.5 re-stamps against the highest stamp the device has been told was accepted,
and this is what keeps a corrected op above a register the device has already seen, which is
§9.12.

The relay carries out a losing register op by doing nothing at all, advancing no `server_seq` and
acknowledging the push, so no later record reaches the device that sent it. **The ack is what tells
an author what the register holds**, by carrying the row's record (§5.8), and until it lands the
author's own op is unsent work like any other and moves only what that device shows. Without both
halves a device that stamped a delete below the register holds a row gone that the scope holds live,
with an empty outbox and nothing coming to correct it.

**Prune.** At 30 days a tombstoned row is hard-purged: the `rows` entry and every field row
for it are deleted, and `tombstone_floor_seq` advances to that row's `server_seq`. After
this the server has no memory of the row id at all.

The sweep then takes **every** tombstone at or below the new floor, not only the ones the age
cutoff named. `server_seq` is assigned when a delete reaches the relay and `deleted_hlc` is stamped
by the device that authored it, so a device whose clock runs behind can stamp a delete that arrives
after an aged one and is younger than the cutoff. Sweeping to the floor makes one statement true of
the server, and the client's purge rule below is what needs it:

```
row is tombstoned AND row.server_seq <= tombstone_floor_seq  ⟹  the row is gone
```

**The client purges its own tombstones on the floor.** A device records the `server_seq` its
row record last carried, and on every pull drops each tombstoned row whose recorded sequence the
floor has reached. Nothing else can tell it: the relay has no record left to send, so absence
reaches a device above the floor through the floor alone, and a device below it through the
snapshot it is already forced to take (§1.5). Without this the two paths disagree for ever — a
device that resynced has dropped the row and one that pulled incrementally still holds it — and the
local `rows` entry goes on refusing a `create` on that id that the relay would now accept (§9.23d).

A row the device holds unsent or set-aside work for stays, and that work goes to quarantine
instead, the way §5.7 step 3 treats a row a snapshot does not mention. Absence is the one thing a
device's own work speaks to.

That amnesia is exactly why `set` on an absent row must be rejected. Two clients could
otherwise resurrect:

- A client **below the floor** is forced to resync (§1.5) and discovers the absence through
  snapshot diffing, so it never pushes blind.
- A client **above the floor** that has not pulled since the delete would push `set` into a
  void and recreate the row. `row_absent` stops it: the client pulls, finds the row gone, and
  quarantines its dirty edits like any other case.

`row_absent` and `row_exists` are quarantine-class rejections (§5.5), not retryable — both
indicate the client's view of row existence has diverged from the server's.

### 5.10 Schema hash lifecycle

`scope_state.schema_hash` is **client-established, not server-configured** — otherwise
schema changes would require a server deploy, defeating §1.3. It is paired with a monotonic
`schema_version` taken from client build metadata, because a bare hash deadlocks on
rollback: roll the client back, and the server holds a hash no client can produce.

At handshake, comparing the client's `(hash, version)` against the scope's:

| Condition                       | Outcome                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Scope has no hash yet           | Adopt the client's. First client to sync establishes it.                                                            |
| `version` equal, `hash` equal   | `ok` — normal path.                                                                                                 |
| `version` greater               | Adopt hash and version. The upgraded client rolls the scope forward.                                                |
| `version` lower                 | `schema_mismatch`. Client must update; its outbox is untouched (§5.5).                                              |
| `version` equal, `hash` differs | `schema_mismatch`, hard. Indicates divergent builds at the same version — a build-pipeline bug, not a stale client. |

Rolling updates therefore work in one direction only, which is the intent: the first
upgraded device rolls the scope forward, and every other device is locked out until it
updates. For a rarely-opened device this is the normal experience, which is why the
service-worker update must precede handshake (§1.5).

**Rollback requires an explicit operator action** — `weft set-schema-hash` — rather
than being reachable by deploying old client code. This is deliberate: silent backward
movement would let an old client push data missing fields that newer clients require.

---

## 6. Merge rules

Merge strategy is a **schema annotation, never a value type**. Runtime values stay plain
`string`, `number`, `Date`. This is the deliberate escape from the failure mode where
CRDT-typed values propagate into every call site. diff3 works by diffing
previous-against-new on write, so even the merging field keeps a plain string API.

| Strategy    | Applies to                                    | Behaviour                                                |
| ----------- | --------------------------------------------- | -------------------------------------------------------- |
| `lww`       | default; `user_notes`, numerics, enums, dates | Higher HLC wins.                                         |
| `diff3`     | `tasks.notes`                                 | Base-hash rebase (§5.4). Markers on overlapping hunks.   |
| `fracIndex` | `tasks.rank`, `custom_views.rank`             | Lexicographic sort; device suffix embedded in the value. |
| `immutable` | `id`, `scope_id`, `created`                   | Write-once; later writes rejected.                       |

Insert-only is a **collection** property, not a merge strategy: `S.eventLog()` sets the row
class, and §5.9 covers what the relay enforces from it. Only the three base fields above are
`immutable` on the relay; `_weft_first_synced_at` is internal row metadata rather than a
schema field, so it is never compared against `BASE_FIELDS`.

**diff3 over LWW for prose.** Two devices editing the same note under LWW silently discard
one entire version. diff3 merges cleanly when edits touch different paragraphs —
overwhelmingly the common case for a single author on two devices — and degrades to visible
markers rather than silent loss. A real text CRDT is the right answer only if simultaneous
typing becomes a requirement; because the field type does not change, that is a contained
upgrade.

**Conflicts are surfaced by scanning for marker syntax at app open**, not by a stored
conflict table. The text is already the source of truth; a second record of it can only
disagree, and a per-device table would leave non-merging devices with marker-laden notes
and nothing surfacing them.

**Fractional index ordering.** The device tiebreak is **encoded into the rank value at
generation** — `"aU:d7f2"` — rather than carried in a separate column. Ordering is then a
pure lexicographic sort on one column, the tiebreak is immutable under later rank rewrites,
and midpoint generation ignores suffixes. The rank alphabet is therefore restricted to
characters that sort **above** the `:` separator, or a rank whose core is a prefix of
another's would compare in the wrong direction once the suffix is appended; and no core ends
in the first alphabet character, which is what guarantees there is always room to insert
between two neighbours. Sorting by `(rank, _weft_hlc_rank)` was rejected:
rewriting a rank changes its HLC and can reshuffle ties.

**Append-only collections** get a first-class `S.eventLog()` type rather than being an
ordinary collection the app merely refrains from updating. Insert-only enforcement is
checked server-side (§5.3 step 4) and makes convergence free.

---

## 7. Deletion and retention

**Deletion is delete-wins with read-time orphan filtering** — for clean rows. A tombstoned
parent's children are dropped from reads and reaped lazily. Server-side, deletion is a
row-level register independent of field merge (§5.9), which is what keeps delete-wins from
contradicting per-field HLC resolution.

**Dirty rows under a remote delete go to quarantine, not the bin.** Strict delete-wins would
destroy months of unsynced work on a rarely-opened device, contradicting the reason §5.7
step 4 exists. The UI asks: _this entry was deleted on another device and you have unsynced
edits to it — restore or discard?_ Delete-wins still holds for the common clean case.

**Retention is client-driven.** The server cannot know which field means "timestamp"
without schema knowledge, and teaching it would breach §1.3. Instead a client computes
expired rows and pushes ordinary `delete` ops; the server just stamps `deleted_hlc`. The
`retentionAnchor:` annotation tells the _client_ which field to measure from.

Retention is anchored on `max(retentionAnchor, _weft_first_synced_at)`, and **no row is
purged while `_weft_first_synced_at IS NULL`**. Anchoring on the timestamp alone would purge
a months-old unsynced entry within one cycle of arriving — preserving it just long enough to
watch it vanish. `max()` collapses to the intended behaviour for normally-synced rows with
no special case. Because `first_synced_at` is server-authoritative, every device computes
the same expiry date.

`auto_delete_days` is itself LWW-synced; purge uses the converged value.

**Tombstones prune at a fixed 30-day floor**, advancing `tombstone_floor_seq`. There is no
op log to prune (§1.2).

---

## 8. React integration

The expensive things are not query execution — re-running a query over a few thousand rows
is microseconds. They are the postMessage boundary and React re-rendering rows that did not
change.

**Full query re-execution in the worker, delta over the wire.** The worker re-runs the
query, diffs against the previous result, and ships `{added, removed, changed}` ids plus
changed row payloads. Main-thread work is proportional to the change, not the result size —
most of IVM's benefit at a fraction of the complexity.

### 8.1 Invalidation

A change bumps **one counter** on the subscription engine, and every registered statement is run
again against it. Two reads in one render pass share that run, which is what keeps
`useSyncExternalStore` tearing-free; a read in the next pass with no change between them costs
nothing at all.

### 8.2 Row identity

Main-thread cache keyed `(table, id) → {rev, frozenObject}`. Unchanged `_weft_rev` returns
the identical object reference, so `React.memo` is effective and the delta protocol has
something to be a delta against. The row mapper strips all `_weft_*` columns before
anything reaches a component.

### 8.3 Subscriptions

`useSyncExternalStore` with a **cache-backed synchronous snapshot**: `getSnapshot` returns
the cached result or a sentinel; `subscribe` registers the query, triggers the async fetch,
notifies on arrival. Tearing-free under concurrent rendering. **Suspense is opt-in** for
call sites that prefer it. After first sync, cache hits dominate; the loading state mostly
appears on cold open, which is also when a resync is running.

### 8.4 Notification coalescing

**One notify per local transaction**, so a parent row and its children appear together, plus
**microtask batching** across transactions. Remote pulls emit one notification per batch
(§5.6); snapshot resync emits exactly one (§5.7).

### 8.5 Editing a diff3 field

**The local editor buffer wins while focused.** Remote updates are held and applied on blur,
where they go through the rebase path in §5.4. Applying remote updates live would move text
under the cursor.

`Diff3EditorBuffer` holds the focus and blur half. The rest is on the editor integration and
weftdb supplies none of it: the write is debounced (~500ms) **and** flushed on blur, unmount
and `visibilitychange`, or a device backgrounded mid-sentence loses the sentence, and the
subscription recognises self-originated cache updates so the editor does not re-render from
its own writes.

### 8.7 Multi-tab — required for MVP

A second tab is Ctrl-click, not an edge case, and it is not deferrable.

**One `SharedWorker` per origin.** It is identified by its script URL, so every tab that
names the same one is served by the same instance, and the browser is what makes that
exclusive. The worker holds a `WeftClient` per `(namespace, scope)`, and each tab reaches
the client it asked for over a `MessagePort` of its own — hydrating, mutating and watching
all in one hop, with no tab on another tab's path.

A port arrives carrying no statement of which database it wants. The first request on it is
a `hydrate` carrying the scope, the device and the namespace, and that is what routes it.

A worker outlives every tab of its origin, so both directions of the lifetime have to be
handled: a tab that leaves releases its registrations with a `disconnect`, and the worker
drops a database once its last tab has gone. A browser that stops the worker under memory
pressure closes every port at once; the page reconnects, rejects what was in flight, and
re-hydrates.

---

## 9. Invariants for property tests

Generator: random op sequences across N simulated devices, random partition schedules,
random duplication and reordering, random offline durations spanning the tombstone floor,
random interleaving of snapshot resync and incremental pull, random rejection injection.

### Convergence

1. **Commutativity** — any delivery order of the same op set yields byte-identical state.
2. **Idempotence** — duplicate delivery of any op is a no-op.
3. **Partition tolerance** — any partition/merge schedule converges.
4. **HLC monotonicity** — per device, the stamps the clock has been told were accepted strictly
   increase. A skew rejection re-stamps against server time from that value alone
   (`restampAfterSkew`), so a stamp the device emitted and had rejected can be issued again lower.
5. **Snapshot equivalence** — `snapshot(t) + outbox_replay ≡ incremental_pull(0..t) + outbox_replay`,
   over the union of the `fields` and `rows` streams.
6. **Floor independence** — pruning tombstones never changes a live row on any device, and every
   device drops the pruned tombstone itself, whether it learned of the purge from a snapshot or
   from the floor (§5.9). A rule that reached only the resyncing device would leave the two
   holding different rows for ever, which is convergence (§9.1) failing rather than floor
   independence holding.
7. **Stale-client safety** — a client on schema version _n_ cannot alter any field
   introduced in version _n+1_.
8. **Push is never whole-row** — no push payload contains a field the client did not
   explicitly write; row ops carry no values at all.
   8a. Every `create` or `append` op shares a `txn_id` with at least one `set`; no row is ever
   committed without its creating fields.
   8b. An `append`-class row accepts `set` only in its creating transaction, never after.

### Rebase and rejection

9. A `merge_required` rebase loses no edit from either side.
10. Rebase terminates: at most 3 retries, then quarantine.
11. A quarantined op is never applied to the server and never silently discarded.
12. A skew rejection leaves no server-side trace — retry after correction converges
    identically to having been accepted first time.
13. A `schema_mismatch` session leaves the outbox byte-identical.
14. Rejection is all-or-nothing per `txn_id`: no batch is ever partially applied.
15. A row is never simultaneously acknowledged and holding undrained outbox entries.

### Application

14. A child row's `scope_id` equals its parent row's `scope_id`, always.
15. No child row is ever _visible_ whose parent is tombstoned.
16. A `task_status_history` row the scope has named is removed by no path. One a device appended
    and never had acknowledged is in no log, and is dropped with the transaction that made it when
    that transaction is discarded; exempting it would strand a row nothing else holds (§9.3).
17. Rank ordering is a **total** order under lexicographic `rank`; no two visible rows in a
    scope compare equal.
18. `_weft_relay_notes` never appears in a push payload. A queued write to a diff3 field carries
    the ancestor it was authored against in `outbox.base_value`, and `toWireOp` strips it.
19. No query answers with a row whose liveness register is set. A deleted row keeps its place in
    its typed table, so nothing about a query's subject says it is gone and only the filter does.
    Server-side, liveness is exactly `deleted_hlc IS NULL`.
20. A dirty row deleted remotely appears in quarantine, never dropped.
21. A row created by an `append` op never accepts a `set` or `delete`, from any client.
    23a. A `set` op never clears `deleted_hlc`: no sequence of field writes resurrects a row.
    23b. Delete and restore converge by HLC on a single register, for any interleaving.
    23c. A restored row returns with every field it had at deletion, not a subset.
    23g. Liveness is never inferred from presence: a tombstoned row present in a snapshot is
    applied as a delete, and a dirty row so marked is quarantined, not overwritten.
    23d. `set` against an absent row is always rejected; no op sequence recreates a purged
    row id without an explicit `create`. An explicit `create` does bring it back, on every device
    and not only the one that resynced, which is what the client's floor purge (§5.9) is for.
    23e. Fields of a tombstoned row survive until prune, and are purged with it atomically.
    23f. Every row reaching a client carries `first_seen_at`: no device ever holds a synced row
    with `_weft_first_synced_at IS NULL`.
22. Base fields (`id`, `scope_id`, `created`) are immutable after insert, server-enforced.
23. `_weft_dirty` equals `EXISTS(outbox) OR EXISTS(quarantine)` for that row, always.

### Retention

23. No row is purged while `_weft_first_synced_at IS NULL`.
24. Purge is anchored on `max(retentionAnchor, _weft_first_synced_at)`.
    25b. `first_synced_at` is server-authoritative: all devices compute the same expiry instant,
    and every op in a `txn_id` touching one row receives an identical value.
25. Purge uses the converged `auto_delete_days`.
26. A purged row does not resurrect via any device returning from below the floor.

### Authorization and scope

28. Any op whose `scope_id` differs from the token's is rejected server-side.
29. `scope_id` is immutable after insert.
30. No local DB file ever contains rows from two scopes.
31. Two scopes with identical row ids never collide in `fields` or `rows`.
32. An op with `hlc.wall_ms > server_now + SKEW_THRESHOLD` is rejected.
33. Outbox contents survive session expiry and re-login into the same scope.

### Conflict handling

34. diff3 on non-overlapping hunks produces no markers and loses no edit.
35. diff3 on overlapping hunks produces markers preserving both sides verbatim.
36. Marker scan at open detects every note containing markers, on every device.
37. Removing markers by hand clears the conflict with no residual state.

### Reactivity

38. A change re-runs every registered statement, and a read with no change between costs no run.
39. A row whose `_weft_rev` is unchanged yields an identical object reference.
40. Worker-computed deltas applied to the previous result equal a full re-fetch.
41. No notification is emitted mid-transaction.
42. A statement issued while a transaction is open on the connection runs after it, and
    survives that transaction rolling back.

### Schema lifecycle

43. `schema_version` is monotonic non-decreasing per scope across any client sequence.
44. A client at a lower `schema_version` cannot write, and its outbox is unmodified.
45. Equal version with differing hash always fails; it never silently adopts either side.

---

## 10. Sessions

Session expiry and logout are distinct. After a long gap both tokens are expired, and
re-authentication must be non-destructive: the local database is keyed by `scope_id`
(§4.3), not by session, so unsent ops sit on disk with no session present and push once
sign-in completes. The UI state is "session expired, unsynced changes preserved, sign in to
sync" — not a logout. Long-lived refresh tokens were rejected as merely moving the cliff.

---

## 11. Deferred

- **Schema evolution.** Additive only; new fields always optional; never reuse a name with a
  different type. Enforced by a codegen lint. Because the server is schema-blind, evolution
  is a client-only concern — an unknown field in the store is simply a field no current
  client reads.
- **Real collaboration.** Would reopen §6 (text CRDT), §7 (delete semantics), and scope
  membership. The `scope_id` naming keeps that door open; nothing else here does.
- **Dependency-tracked invalidation.** `sqlite3_set_authorizer` fires per table/column access at
  prepare time, so the accessed set could be captured and attached to the query handle — exact,
  automatic, no parsing — and invalidation narrowed to table granularity. What runs is §8.1.
