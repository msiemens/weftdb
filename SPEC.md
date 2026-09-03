# Weft Sync Protocol

## 1. Architecture and correctness boundary

### 1.1 Two databases, two responsibilities

Weft is a local-first synchronization system built around **current state**, not event sourcing.

The client owns a typed SQLite database containing application tables. Every normal application read is served from this database, and every application mutation commits there first.

The relay owns generic protocol tables containing:

- current field registers;
- current row/liveness records;
- scope sequencing and lifecycle metadata;
- writer sequencing and fencing state;
- bounded transaction-attempt receipts.

The databases are not replicas and do not share an application schema.

A local mutation is considered durable only when the same client SQLite transaction records both:

1. the application change; and
2. its durable synchronization intent.

There is no separate optimistic in-memory truth that must later be rolled back.

### 1.2 The relay remains application-schema-blind

The relay stores opaque:

```text
table_name
field_name
value

```

and understands only universal Weft protocol concepts:

```text
create
set
delete
restore

HLC
exact-base versions

row existence
row liveness

writer ordering
writer fencing
transaction attempt receipts

server_seq
tombstone_seq
tombstone age

relay epoch
opaque schema hash/version/generation

```

It does not know:

```text
tasks.notes is diff3
invoice_number is application-immutable
category_id is a foreign key

```

Adding an application field must never require adding a corresponding relay schema declaration.

### 1.3 Schema-conformant-client assumption

Because the relay deliberately does not know application merge declarations, the convergence theorem applies to **schema-conformant Weft clients**.

A schema-conformant client:

- uses the generated Weft mutation layer;
- chooses the merge primitive required by its local schema;
- does not intentionally treat a `diff3` field as ordinary LWW;
- does not intentionally mutate an application field declared immutable;
- does not emit `set`, `delete`, or `restore` against a collection its schema treats as an event log;
- does not invent application fields outside its schema;
- follows the schema generation negotiated for the scope.

The relay independently enforces all universal protocol safety rules.

An authenticated malicious client deliberately violating application-schema semantics is outside the convergence theorem. Protecting against that threat would require duplicating application-schema knowledge onto the relay, which Weft explicitly rejects.

### 1.4 Failure model

The protocol must tolerate:

- lost requests;
- lost responses;
- duplicate requests;
- duplicate responses;
- arbitrarily delayed network traffic;
- arbitrary cross-writer interleaving;
- indefinitely offline clients;
- client process, browser, or worker crashes;
- client database rollback;
- client database cloning;
- two clones attempting to use the same writer;
- relay restoration from an older backup;
- schema upgrades while older sessions remain connected;
- client physical-clock jumps;
- tombstone GC while clients are offline.

Relay SQLite is assumed to provide normal ACID semantics.

A relay backup restoration is never hidden from the synchronization protocol. It creates a new authoritative-history `epoch`.

### 1.5 Current state and transaction history are different authorities

The protocol distinguishes:

```text
What is authoritative now?

```

from:

```text
What historically happened to transaction T?

```

Current authoritative state comes only from admitted current-state reads:

```text
incremental pull
snapshot

```

Transaction-attempt receipts answer only historical transaction outcome.

A receipt is never itself current-state replication data.

This distinction is absolute.

A transaction may have committed successfully and later have all of its visible effects overwritten or deleted. Its historical outcome remains committed.

Likewise, an old receipt may describe values that are no longer authoritative and must not overwrite current relay shadow.

### 1.6 No application event log

Neither side stores an unbounded sequence of historical field values.

A relay field row is the current field register.

A relay row record is the current row/liveness record.

Superseded field values may disappear immediately.

Transaction receipts are bounded protocol metadata used for retry identity and historical outcome recovery. They are not used to reconstruct application state.

---

## 2. Protocol identities, clocks, and storage

### 2.1 Installation and writer identity

Each client database has a durable random:

```text
installation_id

```

`installation_id` is **diagnostic metadata, not protocol identity**. No safety property depends on it: correctness rests on `writer_id`, the writer fence, the writer transaction sequence, receipt identity, and epoch. It is useful for logs, support, telemetry, and for grouping writer incarnations that came from one local database lineage.

It cannot serve as identity because a database can be cloned or restored, and cloning copies the `installation_id` along with everything else — so it does not distinguish the very failure it might appear to guard. No protocol decision may read it.

Instead, transactions belong to a disposable:

```text
writer_id = fresh()

```

A writer belongs to exactly one relay epoch.

That epoch is learned, never assumed. A freshly minted writer has no epoch until a §3.6 fence acquisition returns one, and §2.4 fixes `authored_epoch` into an attempt's identity at authoring time. A mutation authored before that point would therefore name an epoch no relay ever issued, and would be refused for the whole life of that attempt — durable, locally visible, and permanently unsendable. Local mutations by a client that has never been told an epoch are held as §2.12 accepted-but-unauthored intent, and authored once one arrives.

This is a genesis condition, and it is scoped to the **client**, not to a writer incarnation. Once any handshake has returned an epoch the client knows one, and it cannot re-enter this state: losing a fence does not unlearn it, a §3.17 migration mints a replacement writer inside the same epoch, and §3.18's epoch-replacement recovery supplies the new epoch as part of the recovery itself. "No current fence" is the routine state between sessions and is not this condition.

Its transaction sequence begins at 1.

Because a new writer restarts `device_txn_seq` at 1, the sequence number is a protocol writer-slot identity and never a local storage key. Restarting it does not license reusing a local transaction storage slot while unresolved old-writer intent still occupies it. Local transaction records are keyed as required by §2.12, so:

```text
W1/seq1
W1/seq2
W2/seq1
W2/seq2

```

all coexist locally while recovery is in progress.

A new writer is created when:

- the relay epoch changes;
- writer state is detected to have rolled back;
- a clone collision is detected;
- writer lineage becomes uncertain;
- the old writer is explicitly retired during recovery.

Existing authoritative rows keep their physical row UIDs when the writer changes.

### 2.2 Writer fence

Every active synchronization session for a writer has a monotonically increasing:

```text
writer_fence

```

Acquiring a new writer session atomically advances that writer's fence on the relay.

A state-changing request may execute only with the currently stored fence.

An older-fence request may retrieve an already-existing receipt but may not create any new state transition.

A handshake that does not acquire a writer session advances no fence and therefore revokes nothing. The revocation above is a property of acquisition, not of contact.

The fence therefore revokes mutation authority from every older connection.

### 2.3 Writer transaction sequence

Within one writer:

```text
device_txn_seq = 1, 2, 3, ...

```

is allocated durably in the same client SQLite transaction that records the local mutation.

The relay stores:

```text
processed_txn_seq

```

which is the greatest contiguous **terminal** transaction slot.

If:

```text
processed_txn_seq = 40

```

then:

```text
seq 41 → eligible
seq 42 → missing_predecessor

```

until 41 becomes terminal.

Transactions from different writers may commit in any order.

### 2.4 Logical transactions and semantic attempts

Each logical local transaction has a fresh:

```text
txn_id

```

used for:

- local grouping;
- tracing;
- quarantine;
- recovery bookkeeping.

One writer transaction slot may require several semantic attempts:

```text
attempt_no = 0, 1, 2, ...

```

A retransmission of identical semantic bytes uses the same attempt number.

A changed semantic body requires another attempt number.

The semantic body contains:

```text
protocol_version

writer_id
device_txn_seq
txn_id
attempt_no

authored_epoch
authored_schema_generation

ops

```

It is encoded canonically and hashed:

```text
attempt_hash =
    HASH(canonical(semantic_attempt))

```

The client persists the canonical semantic body and hash before first network transmission.

Everything in the body above is fixed at this moment, `authored_epoch` and `authored_schema_generation` included, and nothing re-stamps it: the hash *is* the attempt's identity, so rewriting a field of a stored body would change which transaction the relay has been asked about. An attempt consequently cannot be authored before both of those facts are known — the epoch per §2.1, the generation per §7.5 — and the intent waits as §2.12 held intent until they are. "Not yet transmitted, so safe to rewrite" is not an available escape: transmission history is not durable, rollback-proof evidence (§2.5).

The hash excludes ephemeral transport metadata:

```text
access token
writer_fence
receipt acknowledgement watermark
session_id
request_id
socket framing
compression
request timestamp

```

A particular:

```text
(writer_id, device_txn_seq, attempt_no)

```

may bind to only one semantic hash.

`attempt_no` is a monotonic client revision identity. It need not be contiguous at the relay because a client may prepare and supersede semantic bodies before transmitting them.

Once the relay has evaluated an attempt for a writer slot, however, every later relay-evaluated semantic attempt for that slot must be that slot's next attempt number under the same `txn_id` (§3.8). Serialized slot state defines the server-visible retry chain; no predecessor link is carried.

### 2.5 Transmission provenance

A persisted semantic attempt records no transmission history.

Any such record would be client-local and therefore rollbackable: a database
restore can recover a state in which an attempt appears never to have been
sent, after a later version of that same database sent it. A remembered
transmission fence has the same defect, since a restore can bring back a
smaller value after a larger one was durably written and the attempt
transmitted. Neither can serve as historical evidence.

Stable historical non-execution is therefore established only by the fenced
status procedure of §3.13, which needs no client-remembered transmission
history: a freshly acquired fence is necessarily above every fence previously
issued for that writer, so every earlier copy is already unable to execute.

Within one still-running synchronization session, before bytes have been
handed to the transport, the client may replace or discard its own unsent
prepared attempt locally. That is a current-runtime optimization, not a
historical proof, and it does not survive restart or rollback.

An implementation may keep transmission counters or fences as diagnostics.
They carry no protocol meaning and no recovery decision may consult them.

### 2.6 Physical row identity

Each row created by writer `W` receives a physical UID in that writer's creation namespace:

```text
row_uid =
    encode(
        creator_writer_id,
        creator_row_seq
    )

```

Each writer has a durable monotonically increasing:

```text
next_creator_row_seq

```

and the relay stores:

```text
max_created_row_seq

```

for that writer.

For a `create`, the relay universally requires:

```text
row_uid.creator_writer_id
    == semantic_attempt.writer_id

```

and:

```text
row_uid.creator_row_seq
    > writer.max_created_row_seq

```

for every newly committed physical row.

Multiple creates in one transaction use strictly increasing creation sequence numbers and atomically advance `max_created_row_seq` to the largest committed value.

This rule survives tombstone GC.

Even after the relay forgets a purged row itself, it still knows that creator sequence numbers at or below the writer watermark have already been used.

Therefore a purged physical UID cannot be recreated later.

### 2.7 Creates under a new writer

A `create` authored under a new writer — a held-intent flush in a known-current lineage, or a *new* recovered create (§3.16) — takes a physical row UID from that writer's namespace.

The old UID is never reused.

This is not a recovery-time rewrite of an unresolved local graph. Automatic re-key of a recoverable set is not a recovery path. Inbox `recover` constructs new application intent (§3.16); it does not restamp an old semantic body under a replacement writer.

### 2.8 HLC definition

HLC is the tuple:

```text
(
    wall_ms,
    logical_counter,
    writer_id
)

```

Comparison is tuple comparison in that order.

`writer_id` is the globally unique deterministic final tiebreak.

The wire encoding is canonical. Implementations may compare encoded bytes directly only if the encoding is proven to preserve tuple order; otherwise they compare parsed tuple components.

The client emitter guarantees that one non-cloned writer instance running forward never emits the same:

```text
(wall_ms, logical_counter)

```

twice.

That guarantee is deliberately **not** a universal safety invariant for a fixed `writer_id`. Three parts of the failure model break it:

```text
clock repair (§6.3)
    corrected stamps are generated above the accepted
    observed HLC floor, and explicitly not above rejected
    provisional future stamps merely because those were
    previously emitted

database cloning (§1.4)
    two clones share one writer_id and one clock lineage

database rollback (§1.4)
    a restore brings back an older last_emitted_hlc

```

The actual protocol defence against a reused pair is therefore the relay's `hlc_reuse` rejection below, not the emitter. The universally true clock property is §2.11's: a client's `observed_hlc_floor` never exceeds the greatest HLC that was ever authoritative on the relay in that epoch, so queued or rejected provisional stamps never enter it.

For any field or liveness register:

```text
equal HLC + identical value/state
    → duplicate no-op

equal HLC + contradictory value/state
    → hlc_reuse

```

Arrival order never resolves equal-HLC contradictory operations.

### 2.9 Epoch-scoped authority versions

Version comparison is meaningful only inside one authoritative relay epoch.

Define:

```text
FieldAuthorityVersion =
    (epoch, HLC)

RowAuthorityVersion =
    (epoch, server_seq)

TombstoneGeneration =
    (epoch, tombstone_seq)

```

Versions from different epochs are incomparable.

An epoch replacement installs a new authoritative shadow rather than merging old and new versions.

### 2.10 Field absence

A field has an explicit state:

```text
FieldState =
    ABSENT

    | PRESENT {
        hlc,
        canonical_value,
        server_seq
      }

```

These states are distinct:

```text
ABSENT
PRESENT(NULL)
PRESENT("")

```

Exact-base operations can explicitly name `ABSENT`.

Hashes use domain-separated canonical encodings so absent cannot be confused with a present null or empty value.

The client's domain-column projection (§2.12) must preserve the same distinction on read. A domain column holds one SQL NULL for both ABSENT and PRESENT(NULL); `_weft_present_<field>` is the bit that tells them apart, so a decoded row can report a field as never set rather than silently reading it back as null.

### 2.11 Persistent HLC state

The client persists separately:

```text
observed_hlc_floor
last_emitted_hlc

```

`observed_hlc_floor` contains only current-epoch HLCs that the device knows were authoritative or accepted.

Queued or rejected provisional HLCs do not enter it merely because the process restarts.

`last_emitted_hlc` may contain provisional local emissions.

On epoch replacement the old writer clock lineage is retired. The new writer initializes from:

- the replacement authoritative shadow;
- current bounded physical time.

It does not carry abandoned-epoch HLC magnitude forward as a merge floor.

### 2.12 Client storage

Conceptually, synchronized application rows contain:

```text
id                          -- row_uid
scope_id

domain fields...
_weft_present_<field>

_weft_hlc_<field>

_weft_relay_<field>
_weft_relay_hlc_<field>

_weft_relay_liveness_state
_weft_relay_liveness_hlc

_weft_tombstone_seq
_weft_row_server_seq

_weft_rev
_weft_dirty

```

The client has one:

```text
shadow_epoch

```

for all relay-shadow state.

Pending local intent is represented separately from relay shadow.

Transaction storage contains:

```text
local_txn_record_id         -- primary key
logical_intent_id

writer_id
device_txn_seq
txn_id

attempt_no
semantic_attempt_body
attempt_hash

latest_evaluated_attempt_no

rebase_attempts
skew_attempts

ops

client-only dependency references
transaction state

```

#### Accepted but unauthored intent

Held intent is recorded separately from the transaction table above, carrying
only:

```text
local_txn_record_id
logical_intent_id

the application's intent — target, canonical value
```

This is the state a local mutation takes while authoring is paused. Four
conditions pause it:

- §6.2's clock-skew repair;
- §3.17's writer migration;
- §6.3's blocked clock;
- the genesis condition — the client has never been told the protocol
  incarnation §2.4 requires an attempt to name. This is two independent facts,
  the epoch (§2.1) and the schema generation (§7.5), each learned from a
  handshake but on its own condition, and either one absent holds authoring.

The domain change commits and the intent is recorded durably in the same
transaction (§7.13); the semantic attempt is authored when authoring resumes.
Local writes are therefore accepted, never refused, for conditions the
application can neither observe nor influence.

The schema half of the genesis condition is the exception to that last clause,
and the accept-never-refuse rule still governs it: the write must not be lost.
But a refused schema identity is a property of the client's own build, its
remedy is an application upgrade or an operator unpinning §7.7's rollback, and
it can persist for as long as that takes. A client held for this reason
therefore exposes the §7.5 refusal it is held behind — `schema_mismatch`,
`schema_hash_mismatch`, `schema_upgrade_blocked` — and the fact that intent is
accumulating unsent, so the application can tell the user something actionable
rather than silently queueing writes for days.

The fourth is the only one that is not re-enterable. The first three are
recurring procedures; the genesis condition ends the first time each fact is
learned and never returns — per §2.1 for the epoch, and because §7.7 forbids a
generation moving backward, so a client that has been told one cannot unlearn
it either. It is also the only one whose pause condition is a property of the
client rather than of a procedure in progress, which is why it is read directly
from the absence of a known epoch or a known generation rather than tracked as
a flag. The two are read separately. Neither stands in for the other: a
handshake may fence a writer while refusing its schema identity (§7.5), and it
may accept a schema identity while refusing to fence, so each fact may be
learned while the other is still absent.

It is a separate record rather than a transaction record with an absent attempt,
because a transaction record requires `writer_id`, `device_txn_seq` and
`txn_id`, and those cannot be allocated while the writer slot is unsettled.

Only the two identities §2.12 declares independent of the protocol incarnation
are minted when the intent is held. The writer slot, the transaction id, the
HLCs and the exact bases are allocated at authoring time, and both held
identities carry onto the authored record so the lineage is continuous.

**Row identity is allocated at hold time wherever the writer is stable.** §2.6
derives `row_uid` from `(creator_writer_id, creator_row_seq)`, both local, so a
held `create` takes its uid immediately under §6.2's clock repair, §6.3's
blocked clock, and §2.1's genesis condition — in all three the writer is
already minted and only something else (the HLC, or the epoch) is missing. Such
a create is optimistically visible like any other mutation.

The exception is §3.17's writer migration, where the replacement writer has not
been minted and `creator_writer_id` is therefore unknown. §4.3 rejects
`row_uid_collision` for a uid naming any writer but the pushing one, so a create
held across a migration cannot pre-allocate its row, and becomes visible when it
is authored under the new writer.

The distinction matters because §6.3 has no bounded duration — a client may
enter it and remain there indefinitely, including while offline. Withholding
visibility for that whole period would reintroduce the refusal this design
exists to avoid. A migration, by contrast, is brief and bounded. §2.1's genesis
condition is likewise unbounded: a client whose very first handshake never
completes stays in it for as long as that lasts, which is exactly why the
mutation is accepted and the row is visible rather than the write being refused.

Note that being offline is not one of these conditions. Once a client knows an
epoch, an offline client authors normally: uids, HLCs and slots are all
allocated locally, and the attempts wait in the outbox. The first three
conditions all require relay contact to enter. The genesis condition is the one
case where being offline and being unauthorable coincide, and they coincide for
a reason that is not about connectivity: the client has never learned an epoch,
so there is nothing to stamp — not that it cannot currently send.

For §6.2 specifically this is also the simpler order: unauthored intent carries
no HLC, so it is outside the suffix being rewritten and is stamped afterwards
above the corrected floor, rather than being authored and then repaired.

Held intent accumulates while the condition lasts, so an implementation
declares a bound on it and exposes that pressure to the application. An
unbounded silent queue only converts a visible refusal into an invisible one.

Held intent remains outside ordinary §3.13 classification during an uninterrupted
known-current client lineage. Absence of writer/slot identity is not
`HISTORICALLY_AMBIGUOUS`. Such intent is genuinely unauthored relative to that
lineage and is authored when the blocking condition clears.

Held intent is not outside rewind distrust. A held record is only known to be
unauthored relative to the current client-database lineage. After restoring or
cloning that database, local `unauthored` is rollbackable evidence and cannot
prove that a later incarnation of that intent was never authored or executed
(§2.5). Pre-existing held records found in a database image whose lineage has
been rewound or cloned follow the rewind inbox rule (§3.17). Held intent
accepted after the recovery boundary is ordinary §2.12 held intent.

```text
held intent created during the known-current lineage
    → genuinely unauthored
    → flush normally

held intent found in a database image whose lineage
has been rewound/cloned and is undergoing this recovery
    → local "held" status is not historical proof
    → inbox, unless independent non-rollbackable evidence
      establishes its disposition

held intent accepted after the new recovery boundary
    → ordinary §2.12 held intent

t0  H accepted as held intent (authoring paused)
    backup taken
t1  authoring resumes; H authored; H commits on the relay
t2  database restored to the t0 backup
    restored image says H is held
    → inbox; do not author in place
```

#### Local identity versus protocol incarnation

Local transaction identity and protocol writer-slot identity are different namespaces and must never be conflated. Three separate identities exist:

```text
local_txn_record_id
    durable, never reused, allocated independently of
    writer sequence allocation

logical_intent_id
    the retained user/machine intent for this local record
    preserved from hold onto first authoring
    inbox recover mints a fresh one (§3.16)

writer_id / device_txn_seq / txn_id
    the protocol incarnation

```

The key of local transaction storage is `local_txn_record_id`. It is **not** `device_txn_seq`, and not `device_txn_seq` alone under any name: because §2.1 restarts a new writer's sequence at 1, a store keyed on the sequence number would overwrite the old writer's slot 1 at the moment the new writer allocates its own slot 1, silently destroying exactly the unresolved intent that §3.17 and §3.18 must classify and then reconcile or inbox. That loss produces no protocol error, because it is entirely client-side. Its observable symptom is a transaction whose `base_source` points at itself.

#### Old-writer records are non-transmittable

Every newly transmitted mutation must satisfy:

```text
txn.writer_id == current_writer_id

```

After the client moves off a writer, that writer's records may sit in classification, `proven_unprocessed`, `proven_foreign`, `lineage_uncertain`, pending-finalize, or quarantine, but none of them may be selected by the normal push path. An outbox selector shaped like:

```sql
WHERE state = 'pending' ORDER BY device_txn_seq
```

is therefore incorrect, because it picks up an old writer's record after a writer rotation. Historical status and receipt queries for a retired writer remain permitted.

#### Relay slot binding

`latest_evaluated_attempt_no` records the highest attempt number the relay has actually evaluated for this writer slot, or NONE when it has evaluated none. It is set when a retryable receipt is admitted and cleared when a terminal one is.

It is not derivable from the client's own latest authored attempt, because §3.10's non-outcome errors create no receipt and do not advance the relay's slot state:

```text
attempt 0 → retryable receipt   relay evaluated: 0
client rebases, authors attempt 1
attempt 1 → stale fence         relay evaluated: still 0

```

Retry, clock-skew re-stamp, and both abort paths number their next attempt from this field rather than from the client's latest locally authored attempt (§3.8, §3.19).

### 2.13 Client-only dependency references

When one unresolved local operation is authored against another unresolved local version, the client stores an explicit dependency reference rather than relying only on copied HLC bytes.

For exact-base fields:

```text
base_source =
    RELAY
    | ABSENT
    | PENDING(local_txn_record_id, op_index)

```

Same-record `PENDING` is `base_source` only. There is no expected-register provenance.

A dependency reference names the depended-on **local transaction record** (§2.12), never a writer sequence slot, so it stays valid across writer rotation.

These references never go on the wire.

They allow clock-skew suffix repair to rewrite dependent exact-base HLCs without guessing which provisional version another transaction was authored against.

When an exact-base `set` is authored, `base_source` names the current local version of that field:

```text
this body already wrote the field
    → PENDING(this record, that op)
    → present at that op's HLC

else the newest of:
    the relay shadow, if it holds the field
        → RELAY, present at the shadow version
    every still-unresolved local `set` of the field
        (including an LWW write of it)
        → PENDING(that record, that op), present at that op's HLC
        → several can coexist
        → local_txn_record_id order is not causal (§2.8)
    → compared by HLC; the greater wins regardless of which side it is

else a still-unresolved local `create` of the row exists
    → ABSENT
    → PENDING names the create
    → create is not a field version; retention keeps the create

else
    → ABSENT
```

The first arm is intra-attempt prefix. The comparison arm is §4.10: a shadow version and a queued transaction's version compete on HLC alone, so a stale shadow does not win merely for being the shadow, and a queued transaction's ancestor does not move just because the shadow later catches up past it.

#### No expected-register operand

`set`, `delete`, and `restore` carry no expected liveness register. Delete and restore are pure LWW liveness writes; §4.11–§4.14 resolve them by HLC comparison alone. A `set` applies field LWW or exact-base without CAS of the live register.

#### Retention of PENDING dependency targets

While any unresolved local transaction holds a `PENDING` dependency on one of its ops, that **operation** must be retained — not merely the record containing it. Removing it would leave the dependent naming a provisional version that no longer exists, and §6.4's suffix repair would have nothing to rewrite.

Two things therefore may not happen to such a record:

- it may not be dropped by local transaction-record GC;
- its slot may not be aborted, because §3.19 replaces the semantic body with an empty one. The record survives an abort, so record-level retention alone does not protect the dependent: the op it names is gone just the same. The remaining abort-blocking dependency is `base_source = PENDING(...)`.

The alternative to retention is to atomically rewrite every such reference beforehand:

```text
that op's version became authoritative
    → rewrite the reference to RELAY with the
      authoritative HLC

that op's version lost
    → rebase the dependent

```

### 2.14 Relay storage

Conceptually:

```text
fields(
    scope_id,
    table_name,
    row_uid,
    field,

    value,
    hlc,
    server_seq,

    PRIMARY KEY(
        scope_id,
        table_name,
        row_uid,
        field
    )
)

```

```text
rows(
    scope_id,
    table_name,
    row_uid,

    liveness_state,
    liveness_hlc,

    tombstone_seq,
    tombstoned_at_server_ms,

    server_seq,

    PRIMARY KEY(
        scope_id,
        table_name,
        row_uid
    )
)

```

```text
scope_state(
    scope_id PRIMARY KEY,

    epoch,

    server_seq,
    tombstone_floor_seq,

    schema_hash,
    schema_version,
    schema_generation,
    schema_selection_pinned,

    safe_server_time_ms,
    gc_clock_status
)

```

The `schema_*` columns of `scope_state` are the **current selection**. The accepted binding of a version number to a schema hash is kept separately and append-only:

```text
schema_versions(
    scope_id,
    schema_version,

    schema_hash,
    first_generation,

    PRIMARY KEY(
        scope_id,
        schema_version
    )
)

```

This is the **schema registry** of §7.5. It is never rewritten, and it must not be garbage-collected while the scope exists, because reusable version numbers would reopen the ABA problem that §7.5 closes. It does not violate schema blindness (§7.1): these are opaque identities, retained in exactly the way writer watermarks are retained without understanding rows, and it is naturally tiny — one entry per released version, not per mutation.

```text
writers(
    scope_id,
    writer_id,

    installation_id,   -- §2.1 diagnostic only
    epoch,

    processed_txn_seq,
    acknowledged_receipt_seq,

    open_txn_id,
    open_latest_attempt_no,
    open_latest_attempt_hash,
    open_retryable_count,

    max_created_row_seq,

    fence,
    status,
    last_seen,

    PRIMARY KEY(
        scope_id,
        writer_id
    )
)

```

```text
txn_attempt_receipts(
    scope_id,
    writer_id,
    device_txn_seq,
    attempt_no,

    txn_id,
    attempt_hash,

    outcome_class,
    terminal,
    outcome_epoch,
    outcome_blob,

    PRIMARY KEY(
        scope_id,
        writer_id,
        device_txn_seq,
        attempt_no
    )
)

```

The `open_*` fields are null whenever the writer has no relay-evaluated retryable slot, which includes the case where its first evaluated attempt was itself terminal (§3.8). When they are non-null they describe exactly one slot, the writer's next nonterminal one:

```text
processed_txn_seq + 1
```

They are cleared atomically when that slot becomes terminal. A null `open_*` therefore asserts nothing about `processed_txn_seq + 1`; it states only that no binding exists.

The protocol version defines universal finite receipt bounds:

```text
MAX_RETRYABLE_RECEIPTS_PER_SLOT = R
MAX_UNACKED_TERMINAL_SLOTS_PER_WRITER = W
```

`R` and `W` are protocol/resource constants, not application-schema facts. A deployment may choose stricter admission quotas, but it may not silently choose a larger value than the negotiated protocol permits.

`MAX_RETRYABLE_RECEIPTS_PER_SLOT` is a relay **resource ceiling**, not a retry policy. Its only job is to keep protocol metadata bounded against a buggy or malicious authenticated client, so it is set far above any sane client policy. It is a different mechanism, with a different owner, from the client's own retry limit:

```text
CLIENT_RETRY_LIMIT
    client-side, durable, application-configured.
    The relay is never told it.
    Governs normal client behaviour (§3.20).

MAX_RETRYABLE_RECEIPTS_PER_SLOT
    relay-side protocol constant.
    Bounds stored protocol metadata (§3.11).

```

A conforming client stops on its own counters and sends an explicit abort long before the relay ceiling is approached.

No application-schema manifest exists on the relay.

---

## 3. Relay linearization, transaction state, and recovery

### 3.1 Single write-linearization boundary

Every relay operation capable of changing any of the following:

```text
synchronized field state
row/liveness state
transaction receipt state
processed_txn_seq
acknowledged_receipt_seq
open-slot identity/progression state
writer fence/status
schema generation
epoch
tombstone floor

```

must serialize through the same relay write-linearization mechanism.

With SQLite, the normative implementation is conceptually:

```sql
BEGIN IMMEDIATE;
...
COMMIT;

```

The exact physical locking strategy may later be optimized, but the externally visible semantics must be equivalent to one serializable write order.

Checks that authorize a mutation are not valid merely because they were performed before the write transaction began.

They must be re-read and revalidated after write serialization has been obtained.

### 3.2 Mutation linearization

A state-changing push is processed conceptually as:

```text
authenticate token
verify token authorizes request.scope_id
validate coarse syntax

optional fast receipt lookup

BEGIN IMMEDIATE

re-read scope_state
re-read writer

re-check exact attempt receipt
re-check terminal slot state

check:
    writer status
    writer fence
    epoch
    schema generation
    writer transaction sequence

validate/apply any receipt acknowledgement watermark

check receipt window if this request would open
a fresh writer slot

check slot logical identity
check attempt progression
check relay retryable-receipt ceiling

validate universal protocol rules

simulate every op transaction-locally

allocate:
    safe relay time if required
    server_seq if authoritative current state changes

write:
    fields
    rows
    receipts
    processed_txn_seq
    acknowledged_receipt_seq / receipt GC
    open-slot identity/progression state
    creator-row watermark
    other affected protocol state

COMMIT

```

An optimistic receipt miss before `BEGIN IMMEDIATE` is only an optimization.

A receipt miss must always be repeated after obtaining serialization.

A fast matching-receipt hit may return immediately only when the request is not also asking to advance protocol-control state such as `receipt_ack_seq(writer_id)` (§3.11). If acknowledgement advancement is requested, that advancement must itself serialize, validate the current writer authority, and commit before the response is returned.

Slot binding, attempt-progression validation, retryable-receipt-ceiling validation, and receipt-window admission are authorization checks. They are valid only when performed against state re-read inside this same serialized write transaction.

### 3.3 Duplicate-request linearization

Suppose two exact duplicates concurrently observe no receipt outside the write lock.

Only one can obtain write serialization first.

That request evaluates and stores the attempt result.

The second later enters the serialized transaction, repeats the receipt lookup, finds the stored matching receipt, and returns it.

The second request does not re-execute application mutation logic.

Thus exact duplicates have one linearization point.

### 3.4 Fence linearization

Suppose old push P carries fence 7.

There are only two possible serialized histories.

If P obtains write serialization first:

```text
P rechecks fence 7
P commits

new handshake later advances fence to 8

status query observes P's receipt

```

If the handshake obtains serialization first:

```text
writer.fence becomes 8

P later obtains serialization

P rechecks:
    7 != 8

P cannot execute

```

There is no history in which:

```text
status says P was stably unprocessed
and P later commits under fence 7

```

### 3.5 Schema-generation and epoch linearization

Schema-generation advances use the same write serialization.

An old generation-N mutation either:

```text
commits before N+1 becomes current

```

or:

```text
obtains serialization after N+1
rechecks generation
fails

```

The same rule applies to a live epoch transition.

When epoch replacement occurs because the entire relay database was restored, the relay must mint the new epoch before accepting network requests against the restored database.

### 3.6 Writer-fence acquisition

A handshake that acquires mutation authority runs the authority-changing part inside the serialized relay write path.

It:

1. re-reads the scope;
2. validates epoch/schema state;
3. re-reads the writer;
4. increments `writer.fence`;
5. commits;
6. returns the new fence.

A competing mutation therefore serializes either before or after that authority change.

A handshake acquires mutation authority only when it asks to. The request states whether the client needs a writer fence; steps 3 and 4 above run only under that request, and a handshake that does not make it advances nothing. A client that did not acquire holds no mutation authority afterwards — not the writer's current fence, which would place two live connections at one fence and defeat §2.2's purpose, but none.

A client asks when it is about to exercise or verify writer authority: when it may transmit, when it is performing §3.13's status scan, when it is about to retire the writer under §3.7, or when it has never had an epoch confirmed at all (§2.1). It does not ask when it is re-establishing a session merely to learn the relay's current epoch, schema selection or head.

### 3.7 Writer retirement

A divergent writer can be explicitly retired.

`retire_writer`:

- requires current authentication;
- requires the current writer fence;
- runs inside the same serialized relay write path;
- sets `writer.status = retired`.

The fence it requires is obtained the same way §3.13's is, by a handshake that asks for one under §3.6, and §7.5's verdict on the client's build does not gate that request. A client whose schema the relay refuses can therefore still retire its writer, which is what keeps §3.17's migration reachable for exactly the client most likely to need it.

A retired writer:

- may have historical receipts queried;
- may not acquire another mutation fence;
- may not create another state transition.

This operation is required by same-epoch rewind recovery before minting a replacement writer (§3.17). `retire_writer` alone does not terminalize an open retryable slot; that recovery aborts the bound slot under the fresh fence after dependency disposition, then retires.

If retirement fails because another clone already acquired a newer fence, recovery must restart from the new authoritative writer state.

### 3.8 Attempt receipt lookup

For an authenticated, correctly scoped request, the relay first checks whether:

```text
(writer_id, device_txn_seq, attempt_no)

```

already has a receipt.

If the stored hash equals the request hash:

```text
return the stored attempt outcome

```

without re-executing domain mutation.

If the key exists but the semantic hash differs:

```text
attempt_identity_conflict

```

is returned.

`attempt_identity_conflict`:

- is not a transaction outcome;
- does not replace the receipt;
- does not move `processed_txn_seq`;
- does not mutate synchronized state;
- normally causes the client to classify the writer as divergent.

#### Writer-slot logical identity

Exact-attempt identity is not sufficient by itself. The relay also binds the next nonterminal writer slot to one logical `txn_id`.

For:

```text
N = processed_txn_seq + 1
```

if no retryable attempt has yet been evaluated for N, then:

```text
open_txn_id = NULL
```

A first relay-evaluated ordinary semantic attempt for N may use any nonnegative `attempt_no`; locally prepared but never transmitted revisions may have consumed smaller numbers.

If that attempt produces a retryable outcome, the same serialized relay transaction stores:

```text
open_txn_id = request.txn_id
open_latest_attempt_no = request.attempt_no
open_retryable_count = 1
```

If the first evaluated attempt is terminal, the slot terminalizes directly and no open binding remains.

Once `open_txn_id` is non-null, every newly evaluated ordinary attempt for that writer slot must satisfy:

```text
request.txn_id == open_txn_id

request.attempt_no == open_latest_attempt_no + 1
```

The client sources that number from its stored `latest_evaluated_attempt_no` (§2.12). It must **not** derive it from its own latest locally authored attempt. The two diverge whenever an attempt was refused by one of §3.10's non-outcome errors, since such a refusal creates no receipt and does not advance the relay's slot state.

If `txn_id` differs:

```text
slot_identity_conflict
```

is returned.

If the attempt is not the slot's successor:

```text
invalid_attempt_progression
```

is returned.

Both are protocol/divergence errors. They:

- create no receipt;
- do not move writer sequence;
- do not mutate current state;
- do not change the existing open-slot binding.

Serialized slot state carries the whole retry chain; no predecessor link is transmitted. This prevents two clones from using different semantic transactions as different attempt numbers of the same writer slot. It also prevents two retry branches from both becoming valid successors of one evaluated attempt: whichever serializes first advances the slot, and the other then either presents the number that was just consumed — caught by the exact-attempt lookup below — or a number that is no longer the successor.

The two identity conflicts partition by whether the presented `attempt_no` is already occupied, because the exact-attempt lookup above runs first:

```text
attempt_no already has a receipt,
hash differs
    → attempt_identity_conflict

attempt_no is unoccupied,
request.txn_id != open_txn_id
    → slot_identity_conflict

```

A conforming client always starts a newly authored transaction at attempt 0 under a fresh `txn_id`, so a real clone collision on an occupied slot reports `attempt_identity_conflict`. Reaching `slot_identity_conflict` requires a divergent client that arrives at an unused attempt number carrying a foreign `txn_id`. Both errors are retained: the second is the relay's defence against a client that forges an attempt number, and it is not reachable from conforming client code.

#### Open-slot progression update

When a valid successor attempt returns another retryable outcome, the relay atomically updates:

```text
open_latest_attempt_no = request.attempt_no
open_latest_attempt_hash = request.attempt_hash
open_retryable_count += 1
```

When the slot receives any terminal outcome, the relay atomically:

```text
processed_txn_seq += 1

open_txn_id = NULL
open_latest_attempt_no = NULL
open_latest_attempt_hash = NULL
open_retryable_count = 0
```

with the terminal receipt.

### 3.9 Transaction-slot states

One writer sequence slot is logically:

```text
UNPROCESSED(attempt n)

RETRYABLE(
    attempt n,
    retryable receipt
)

TERMINAL(
    terminal outcome,
    terminal attempt
)

DIVERGED(reason)

```

`TERMINAL` is absorbing.

An attempt response older than the client's current attempt number is historical information only.

It cannot:

- create another retry;
- restore `RETRYABLE`;
- change a terminal slot;
- alter current relay shadow.

An unexpected response for an attempt number greater than local state is a divergence condition unless that attempt was already durably prepared locally.

### 3.10 Terminal writer sequence

`processed_txn_seq` advances exactly when the next slot receives a terminal outcome:

```text
committed
permanently rejected
explicitly aborted

```

Retryable outcomes do not advance it.

#### Which outcomes are retryable

An outcome is retryable only when another semantic attempt **in the same logical writer slot** could repair the condition. That gives an exhaustive retryable set:

```text
merge_required   → rebase onto the current exact
                   version                       (§4.9)

clock_skew       → repair the clock and
                   re-stamp                (§6.1–§6.5)

stamp_too_low    → re-emit above the current
                   version                       (§4.7)

```

Every other stored attempt outcome is terminal. The permanent rejections are therefore exhaustively:

```text
hlc_reuse                    (§2.8, §4.6, §4.11)
protocol_retry_cap_exceeded  (§3.11)
malformed_op                 (§3.21)
protocol_version_mismatch    (§3.22)

universal protocol-rule rejections such as the
creator-UID rejections of §2.6 and a `set` against
a row that has been hard-purged

```

There is no `liveness_conflict` outcome. A field write does not CAS the row's live register.

#### Which errors do not consume the slot

`missing_predecessor`, stale fence, schema mismatch, epoch mismatch, authentication failure, `attempt_identity_conflict`, `slot_identity_conflict`, `invalid_attempt_progression`, `receipt_window_full`, and other writer-divergence errors do not consume the slot.

These are not outcomes. They create no receipt, do not advance `processed_txn_seq`, do not mutate synchronized state, and do not change the open-slot binding. Only a stored terminal receipt consumes a writer slot; every other relay error leaves the slot exactly as it was.

### 3.11 Receipt garbage collection and hard bounds

The client advances:

```text
receipt_ack_seq(writer_id)
```

only after every terminal transaction of that writer through that sequence has been durably finalized locally.

The client watermark is **per writer**, mirroring the relay's own `writers(scope_id, writer_id, acknowledged_receipt_seq, ...)`. Client state is a `writer_id → seq` map, and a retired writer's watermark can still advance. This matters during writer rotation: the old writer's terminal receipts are still being finalized and acknowledged — which is what lets the relay GC them — while the new writer is already executing.

Acknowledgement advancement is a serialized protocol-control write. For the writer named by the request, the relay requires:

```text
acknowledged_receipt_seq
    <= receipt_ack_seq(writer_id)
    <= processed_txn_seq
```

and then atomically sets:

```text
acknowledged_receipt_seq = receipt_ack_seq(writer_id)
```

and may delete detailed receipts through that watermark.

The relay permanently retains:

```text
processed_txn_seq
acknowledged_receipt_seq
```

for the writer. Receipt GC therefore never permits transaction re-execution.

#### Terminal receipt window

Before the relay evaluates the first attempt of a fresh writer slot, it requires:

```text
processed_txn_seq
    - acknowledged_receipt_seq
    < MAX_UNACKED_TERMINAL_SLOTS_PER_WRITER
```

after applying any valid acknowledgement carried by the current fenced session.

If the window is full:

```text
receipt_window_full
```

is returned. It is not a transaction outcome and creates no detailed receipt. The client must first durably finalize/acknowledge older terminal outcomes.

A writer slot already open in `RETRYABLE` state remains allowed to terminalize; otherwise a full window could deadlock the already-open slot. Because later writer slots cannot execute first, terminalizing that slot can increase the unacknowledged-terminal count by at most one to the configured window boundary.

#### Retryable-receipt ceiling

For one open writer slot, each stored retryable outcome increments:

```text
open_retryable_count
```

`open_retryable_count` counts every retryable cause together. It is not partitioned per cause, because otherwise a malformed client could evade the ceiling indefinitely by alternating `merge_required`, `clock_skew` and `stamp_too_low`.

This ceiling is a relay resource invariant, not an enforcement of client retry policy (§2.14). Ordinary clients stop far below it on their own durable counters (§3.20).

While:

```text
open_retryable_count
    < MAX_RETRYABLE_RECEIPTS_PER_SLOT
```

the slot behaves normally.

**The ceiling does not refuse to evaluate the attempt that reaches it.** Refusing would discard an attempt that might finally resolve the merge or the clock. Once:

```text
open_retryable_count
    == MAX_RETRYABLE_RECEIPTS_PER_SLOT
```

the next correctly chained attempt is the **final permitted evaluation** for that slot. The relay evaluates it normally and then converts the result so that the slot cannot remain retryable:

```text
would commit
    → terminal committed

would be an ordinary terminal rejection
    → that terminal rejection

is an explicit abort
    → terminal aborted

would be retryable again
    → terminal protocol_retry_cap_exceeded
```

`protocol_retry_cap_exceeded` is a terminal rejection (§3.10). It stores one terminal receipt, advances `processed_txn_seq`, clears the open-slot binding, and changes no domain field or row register. No abort is needed after it, because the final attempt itself carried the terminal receipt and no open binding remains to chain from.

A slot therefore can never remain retryable after that evaluation, and stores at most:

```text
MAX_RETRYABLE_RECEIPTS_PER_SLOT
+ 1 terminal receipt
```

and one writer stores at most:

```text
W * (R + 1) + R
```

detailed receipts, where `W = MAX_UNACKED_TERMINAL_SLOTS_PER_WRITER` and `R = MAX_RETRYABLE_RECEIPTS_PER_SLOT`. The `R + 1` applies to each of the `W` retained terminal slots, and the final `+ R` is the possible currently open retryable slot. Exact duplicate deliveries do not inflate the count, because they reuse an existing attempt key (§3.3).

Because the ceiling is relay-enforced, these bounds hold against divergent clients, which is the whole point of having a structural ceiling.

Only the three retryable outcomes of §3.10 contribute to `open_retryable_count`. A terminal protocol-rule rejection terminalizes immediately and never consumes ceiling budget.

This is the protocol mechanism behind the architecture's claim that transaction-attempt receipts are bounded.

### 3.12 Stable transaction-status classification

The raw fact:

```text
"no receipt currently exists"

```

is not sufficient to prove that an attempt will never execute.

The client classifies unresolved local intent into:

```text
PROVEN_UNPROCESSED

PROVEN_FOREIGN

HISTORICALLY_AMBIGUOUS

```

in addition to ordinary matching receipt outcomes.

Held intent in a known-current lineage is outside this classification: absence of writer/slot identity is not `HISTORICALLY_AMBIGUOUS` (§2.12). After rewind or clone detection, pre-existing held records follow the rewind inbox rule instead.

### 3.13 PROVEN\_UNPROCESSED

A persisted unresolved semantic attempt is `PROVEN_UNPROCESSED` only when all of the following hold:

1. the client pauses transmission for that writer (authoring may continue: this procedure classifies what was unresolved when it began, and a transaction authored afterwards is simply not in that set);
2. it **freshly acquires** a new writer fence `Fnew` from the relay, within this paused procedure;

   This acquisition is a request for authority, not a schema negotiation. §7.5's verdict on the client's build does not gate it. A build the relay has refused still needs to know the fate of the intent it authored before the refusal, and this procedure is the only thing that can tell it.

3. transaction status is read under the new fenced session;
4. the relay shows no matching receipt, no foreign/bound slot identity for that local transaction, and the slot is not already terminal.

Steps 1–4 are one procedure. In particular step 2 must perform the acquisition itself; a fence that is merely current-but-older, or a fence remembered from an earlier session, is not admissible.

The guarantee comes from steps 1 and 2 together. §2.2 makes acquisition atomically advance that writer's fence on the relay, so `Fnew` is strictly greater than every fence ever issued for that writer, and hence strictly greater than the fence of every copy transmitted before the acquisition — regardless of what the local database remembers. Step 1 then rules out anything being transmitted *at* `Fnew`. Because a push may execute only with the currently stored fence, every earlier copy is permanently unable to create a state transition. This is §3.4's "there is no history in which status says P was stably unprocessed and P later commits under fence 7".

Stated in fence-scoped form: for every attempt proven unprocessed under fence `F` in epoch `E`, while the relay is still in epoch `E` its fence for that writer has never fallen back below `F`.

No comparison against remembered client transmission state appears in the procedure, and none may be added: per §2.5 such state is rollbackable, so a comparison against it can pass against restored state while a copy transmitted at a higher fence is still in flight.

Only when the whole procedure holds is absence of an outcome a stable historical fact.

Closing an old response carrier is also not sufficient.

A semantic attempt that is still known, in the current live runtime, never to have been handed to transport may be replaced locally before transmission. That local optimization must not be reused as a cross-session or post-rollback `PROVEN_UNPROCESSED` classification.

Ordinary §3.13 is a transmission pause that may leave authoring open. That is correct for classifying the original unresolved set: a transaction authored afterwards is simply not in that set.

Same-epoch rewind or clone recovery is not this procedure. It enters the §3.17 transmission-and-authoring pause and uses this section's fresh-fence scan *inside* that pause, so no new old-writer incarnation can be authored between inbox classification and writer retirement.

This procedure does not answer historical questions after epoch replacement. Receipts are historical outcome; snapshots are current state (§1.5). A matching receipt is not "the row is in the snapshot," and it is not a license to replay.

### 3.14 PROVEN\_FOREIGN

A slot is `PROVEN_FOREIGN` when retained relay receipt data proves that the writer slot was occupied by a different semantic transaction identity.

For example:

```text
local:
    txn_id = XB
    attempt_hash = HB

relay:
    terminal receipt txn_id = XA
    attempt_hash = HA

```

with:

```text
XA != XB
or
HA != HB

```

proves the local semantic body did not execute.

This still indicates writer divergence.

`PROVEN_FOREIGN` and `PROVEN_UNPROCESSED` do not have different recovery dispositions. Both are diagnostics of why a receipt was absent or foreign. The normative rewind result is: matching usable historical outcome → reconcile that outcome; otherwise → inbox (§3.17, §3.18).

### 3.15 HISTORICALLY\_AMBIGUOUS

A local intent is `HISTORICALLY_AMBIGUOUS` when the protocol no longer retains enough historical evidence to prove whether that semantic intent executed.

Examples include:

```text
device_txn_seq <= processed_txn_seq
but matching detailed receipt has been GC'd

client database restored behind acknowledged_receipt_seq

local state appears never to have transmitted
but the local database lineage itself may have rolled back

possibly transmitted old-epoch intent
whose receipt disappeared in relay backup restoration

```

This state is deliberately conservative.

Current relay state cannot answer the missing historical question.

`HISTORICALLY_AMBIGUOUS` intent must never be automatically recovered.

It enters:

```text
lineage_uncertain

```

quarantine.

### 3.16 Recovering historically ambiguous intent

Inbox `recover` constructs **new** application intent against current local state. It is not mechanical replay of the stored protocol body.

Recover:

- mints a fresh `local_txn_record_id`;
- mints a fresh `logical_intent_id`;
- mints a fresh protocol incarnation;
- authors against current authoritative state, with new HLCs and bases as applicable.

It does not emit the stored protocol body with new HLCs, and it does not preserve `logical_intent_id`.

An optional diagnostic may record `recovered_from` as the old inbox item / old `logical_intent_id`.

`discard` drops the material. Unprovable material is `undecidable` as today.

If a quarantined op names a target or value that depended on an abandoned create or other abandoned local incarnation, automatic `recover` is unavailable until the application or user remaps those references.

For a recovered `create`, the new intent allocates a **new physical row UID** under the current writer. The old physical UID is never reopened.

### 3.17 Same-epoch writer divergence recovery

Same-epoch rewind or clone recovery — client-database rollback, cloning, or two clones using the same writer, while the relay epoch is unchanged — does not reconstruct local authored intent. Snapshot is current-state truth. The conflict inbox holds leftover user material so the application can construct **new** intent. That is not protocol reconstruction.

This recovery is not ordinary §3.13. Bare §3.13 pauses only transmission and expressly permits authoring while it classifies the original set. Rewind recovery retires the old writer, so authoring must pause as well: otherwise a new transaction can be authored under the old writer after the inbox set is defined and before retirement, leaving another old-writer record that cannot be transmitted.

The procedure:

1. pause the writer, both transmission and authoring (§2.12);
2. **freshly acquire** a new fence from the relay, within this paused procedure, and read status under it — this is §3.13's fresh-fence scan, used inside the pause; a current-but-older or remembered fence is not admissible;
3. classify all pre-boundary unresolved authored material against retained status:
   - matching committed receipt → the old intent is known to have executed; never replay it; remove old overlay; snapshot alone determines present state;
   - matching terminal rejection or abort → reconcile that outcome; never replay automatically;
   - matching retryable receipt → unresolved application intent → inbox;
   - no usable matching receipt → inbox; no automatic replay;
4. eliminate client-only `PENDING` edges from records that are now inbox-bound;
5. if an open retryable slot remains bound, abort it under the fresh fence (§3.19);
6. successfully retire the old writer under that fence;
7. obtain current authoritative state (snapshot) and install it as current-state truth;
8. create a fresh writer.

`PROVEN_UNPROCESSED` and `PROVEN_FOREIGN` may remain as diagnostics of why a receipt was absent or foreign. They do not have different recovery dispositions. There is no automatic reconstruction of `PROVEN_UNPROCESSED`. There is no §2.7 recoverable-set graph rewrite as a continuation of this procedure. `HISTORICALLY_AMBIGUOUS` intent is already inbox-bound by step 3.

Dependency disposition (steps 3–4) precedes abort because §3.19 forbids abort while an unresolved `PENDING` dependency remains. `retire_writer` alone does not terminalize the slot; without the abort, a retryable receipt never enters the acknowledged terminal prefix for receipt GC.

A new writer is minted because the restored one is invalid in the epoch or fenced out; it does not inherit a rewritten recoverable set.

Held intent found in a database image whose lineage has been rewound or cloned follows the rewind inbox rule (§2.12). It is not authored in place.

### 3.18 Epoch-replacement recovery

An old writer is automatically invalid in a new epoch.

For each unresolved old-epoch local transaction:

- matching retained receipt → historical outcome is known and outcome-specific recovery applies;
- no matching retained historical receipt → historically ambiguous.

No client-local transmission record can prove non-execution across epoch replacement, since the same failure model permits client-database rollback (§2.5). Nor can a fresh-fence status query answer the historical question here: the history it would read against disappeared with the restore.

A missing receipt after epoch replacement does **not** prove that the transaction never executed in the abandoned history.

The client then:

1. installs the replacement-epoch snapshot as current-state truth;
2. quarantines historically ambiguous intent (inbox);
3. creates a fresh writer.

It does not reconstruct intent proven not to have committed. It does not abort or retire into the abandoned history. Overlay of inbox-bound or historically-executed records reverts immediately.

### 3.19 Explicit abort

The next nonterminal writer slot may be terminalized without application-state mutation using an idempotent protocol `abort`.

Abort:

- requires current writer authority;
- requires that no unresolved local transaction hold a §2.13 `PENDING` dependency on one of this slot's ops, since the abort replaces the body with an empty one and would leave that dependent's exact base naming a version that no longer exists. Either the dependent's references are re-pointed first, per §2.13, or the abort waits. This applies to the predict-before-send abort of §5.19 as well;
- runs through the same serialized relay mutation path;
- carries `txn_id`, `attempt_no`, and `attempt_hash`;
- is simply the slot's next attempt: if the slot is already bound it must use the bound `txn_id` and `latest_evaluated_attempt_no + 1`, taken from the client's stored slot state (§2.12) and not from its own latest locally authored attempt; if the slot is unbound it is that slot's first evaluated attempt;
- needs no special identity to be safe against delayed delivery: a stale abort presenting a number another attempt already consumed collides on the exact attempt key (§3.8) rather than closing the slot;
- is admissible at the ceiling, per §3.11's conversion of a final permitted evaluation, so an exhausted retry chain can always be terminalized;
- stores one terminal receipt;
- advances `processed_txn_seq`;
- clears any open-slot binding;
- changes no domain field or row register.

Duplicate delivery of the same abort returns the same terminal receipt.

A later stale ordinary request for that slot cannot execute because the slot is terminal.

### 3.20 Durable retry limits

Retry counts are persisted in local transaction state.

Restart does not reset them.

**Retry policy belongs entirely to the client.** The number of repair attempts worth making is application-configured client policy, and the relay is deliberately not told application policy (§1.2). The relay enforces no retry policy and returns no retry-policy error; its `MAX_RETRYABLE_RECEIPTS_PER_SLOT` ceiling is a separate resource mechanism with a separate owner (§2.14, §3.11).

Client transaction state holds the durable counters:

```text
rebase_attempts
    merge_required and stamp_too_low repairs

skew_attempts
    clock-skew repairs, with §6.5's separate accounting
```

The chain therefore ends client-side rather than by being refused on a round trip:

```text
attempt 1
    → merge_required

client increments its durable count
count reaches CLIENT_RETRY_LIMIT

    → client sends an explicit abort, chained from
      the bound attempt (§2.12, §3.19)
```

When `CLIENT_RETRY_LIMIT` is exhausted:

1. the current slot is explicitly aborted;
2. unresolved user intent moves to quarantine;
3. later writer transactions may proceed.

`CLIENT_RETRY_LIMIT` should be configured well below `MAX_RETRYABLE_RECEIPTS_PER_SLOT`. That is guidance, not a protocol requirement: the relay never sees the client limit and cannot police it. A conforming client should never come near the relay ceiling. If it does, the ceiling's final permitted evaluation terminalizes the slot on its own (§3.11) and no client abort is required, because no open binding remains.

### 3.21 Malformed request and operation content

Every field of an incoming envelope is untrusted. Two distinct failures follow, at two distinct points.

**The envelope itself cannot be interpreted.** The wire `kind` must be one of this protocol's defined request kinds, and every field this protocol requires of that kind must be present with the type this protocol assigns it — the relay checks wire shape, never application meaning (§1.2). If it does not, there is no `writer_id`, `device_txn_seq`, `txn_id`, or `attempt_no` to attribute a receipt to, so the request is refused before authentication and before any writer slot is touched:

```text
no receipt
no processed_txn_seq advance
no writer-slot change
no synchronized-state mutation

```

This is not an outcome, for the same reason the non-outcome errors of §3.10 are not: nothing about relay state moved, so retrying the identical malformed request is always safe.

**A recognized push whose operation content is malformed.** Once the envelope decodes into a `push` naming a real `(writer_id, device_txn_seq, txn_id, attempt_no, attempt_hash)`, it is a genuine attempt at that slot even if an entry of `ops` is not a well-formed `create`, `set`, `delete`, or `restore` — an unrecognized op kind, or a required field of the wrong shape (a `table` that is not a string, an `hlc` that is not a valid clock triple, and so on). The relay checks every op's shape before reading any op's content, in array order. The first structurally invalid op ends evaluation exactly as the first semantically rejected op would (§4.16): no later op is read, and no domain field or row register changes.

The rejection this produces is evaluated at the same point in processing as `hlc_reuse` and the creator-UID rejections — under the writer's already-checked fence, epoch, and slot progression (§3.2–§3.8) — and it is the same kind of thing they are: a genuine terminal receipt.

```text
outcome.disposition     = malformed_op
outcome.failed_op_index = index of the first structurally invalid op

```

`malformed_op` is therefore a permanent rejection (§3.10): one terminal receipt is stored, `processed_txn_seq` advances, the open-slot binding clears, and no domain field or row register changes. An exact retransmission of the same attempt hash returns the stored receipt rather than re-validating (§3.8); a corrected attempt is a new semantic body under the slot's next `attempt_no`.

`malformed_op` is a wire-shape judgment only. A `table`/`field` name the application schema does not define, or a value the application schema would reject, is not malformed to a relay that does not know the schema (§1.2): a client that intentionally sends such content is the malicious-client case of §1.3, outside the convergence theorem, and is not what this rejection is for.

### 3.22 Unsupported protocol version

The semantic attempt header carries `protocol_version` (§2.4), fixed into the attempt's identity before transmission and hashed with the rest of the body. A `mutation` attempt naming a `protocol_version` other than the one this relay build implements is rejected before any op is read, at the same point as `malformed_op`:

```text
outcome.disposition     = protocol_version_mismatch
outcome.failed_op_index = null

```

`protocol_version_mismatch` is a permanent rejection (§3.10): one terminal receipt is stored, `processed_txn_seq` advances, the open-slot binding clears, and no domain field or row register changes. Unlike `epoch_changed` or `schema_generation_changed`, no later handshake on the same build can repair it: `protocol_version` is fixed by the client's compiled wire format, not by relay-side state the client can re-read. A corrected attempt requires the client to run a build that implements a `protocol_version` this relay accepts.

An `abort` attempt is not subject to this check. It carries no `ops` for the relay to misinterpret, so a mismatched `protocol_version` on an abort is harmless: it only closes the writer's own slot.

---

## 4. Mutation semantics

### 4.1 `server_seq` allocation

Within one epoch, `scope_state.server_seq` is the total order of authoritative current-state commits.

If a relay transaction changes one or more synchronized current-state registers:

```text
scope.server_seq += 1
S = scope.server_seq

```

Every surviving field or row record changed by that transaction receives:

```text
record.server_seq = S

```

All such records changed by the transaction receive the same `S`.

A successful transaction whose candidates all lose existing register comparisons does not need another `server_seq`.

A `server_seq` is allocated only when an authoritative register actually changes. The reason is semantic: `server_seq` is the order of authoritative current-state changes, not the order of historical transaction outcomes. Keeping a losing candidate out of it preserves that meaning and prevents the changefeed from carrying sequence numbers with no corresponding state change; receipts already supply transaction history order and identity where those are needed. The chain to preserve is: terminal committed receipt, register unchanged, `server_seq` unchanged.

A rejected or aborted transaction never advances `server_seq`.

### 4.2 GC and `server_seq`

Hard tombstone GC changes the authoritative current-state **set**, even though the removed records no longer exist afterward.

Therefore a GC transaction that actually purges one or more rows also advances:

```text
scope.server_seq

```

once.

The removed records do not retain that new sequence because they no longer exist.

This ensures that:

```text
snapshot at server_seq S before GC

```

and:

```text
snapshot at server_seq S+1 after GC

```

are distinct authoritative cuts.

Schema changes, writer fences, receipt-only transactions, and other protocol-control changes do not themselves advance `server_seq` unless they also change synchronized current state.

### 4.3 Create

A `create` establishes a row. It is the only row-establishment primitive. There is one row sort.

It must satisfy the creator-writer UID rules from §2.6.

A successful creation initializes:

```text
liveness = { state: LIVE, hlc: create.hlc }

tombstone_seq = NULL
tombstoned_at_server_ms = NULL

```

Opening fields are applied atomically in the same relay transaction.

If the create committed but its response was lost, an exact retransmission returns its durable transaction receipt rather than running row-existence validation again.

### 4.4 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 4.5 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 4.6 Ordinary LWW set

A `set` does not carry `expected_register_hlc`. It does not CAS the row's live register.

The row must exist. A `set` after hard purge is the existing missing-row / universal row-existence rejection (§3.10). There is no named `row_gone` outcome.

A `set` whose row still exists applies LWW (or exact-base, §4.7) to that field, including when the row is currently deleted. Restore then shows the LWW field winner. Fields already survive the tombstone.

A `set` that arrives while the tombstone still exists succeeds as a field write and must **not** refresh `tombstoned_at_server_ms` or `tombstone_seq`. Field activity does not postpone GC. This is the analogue of §4.13's "later delete does not refresh the generation" for field writes.

```text
set field ; later GC purge
    → set succeeds; purge then drops row and fields

GC purge ; later set field
    → missing-row rejection
```

For an ordinary field set:

```text
current == ABSENT
    → incoming becomes first PRESENT version

incoming HLC > current HLC
    → incoming wins

incoming HLC < current HLC
    → current wins

equal HLC + identical canonical value
    → duplicate

equal HLC + different canonical value
    → hlc_reuse

```

A lower-HLC candidate may still belong to an otherwise valid terminally committed transaction even though it does not replace the current register. The field write does not change liveness state.

### 4.7 Exact-base set

A schema-conformant client uses the exact-base primitive for fields declared `diff3`.

The relay treats it merely as a generic conditional successor operation.

The op carries:

```text
base_version = ABSENT

```

or:

```text
base_version =
    PRESENT(
        base_hlc,
        base_hash
    )

```

If the base claims `ABSENT`, current relay state must also be absent.

If the base is present, require:

```text
current.hlc == base_hlc

AND

hash(current.canonical_value)
    == base_hash

```

If a prior present version exists, the incoming HLC must additionally satisfy:

```text
incoming.hlc > current.hlc

```

If that condition fails the relay stores a retryable attempt receipt:

```text
stamp_too_low

```

which the client repairs by re-emitting above the current version (§3.10).

An accepted exact-base successor can never move a field version backward.

Exact-base `base_version` is ancestry for `diff3`, not a liveness precondition. A matching exact-base `set` against a deleted-but-unpurged row applies the field write under the same tombstone rule as §4.6.

### 4.8 Exact-base ABA safety

For:

```text
A@10
→ B@20
→ A@30

```

an edit authored against:

```text
A@10

```

cannot fast-forward over:

```text
A@30

```

because the base HLC differs even though the bytes match.

### 4.9 `merge_required`

When exact ancestry fails, the relay stores a retryable attempt receipt:

```text
merge_required

```

containing the current exact field state required for client rebase.

For a present current state this includes:

```text
current_value
current_hlc
current_hash

```

For an absent current field it explicitly returns:

```text
ABSENT

```

The client retains its actual old ancestor locally.

It performs an absence-aware three-way merge rather than treating absent as null or empty string.

After merge it:

1. records the current exact relay version as the new ancestor;
2. emits a new HLC above that current version;
3. increments durable retry state;
4. creates another semantic attempt.

### 4.10 Multiple queued prose edits

Each pending exact-base edit retains its own ancestor.

If:

```text
T1: A → B
T2: B → C

```

T2 is authored against B by §2.13. T2 remains authored against B even if T1 is later rebased to M.

When T2 eventually sees M it merges:

```text
diff3(B, C, M)

```

rather than pretending M was the version from which C was originally authored.

### 4.11 Delete and restore

Row liveness is one LWW register.

A liveness candidate consists of:

```text
(HLC, state)

```

where state is:

```text
live
deleted

```

Greater HLC wins.

Equal HLC plus equal state is a duplicate.

Equal HLC plus contradictory state is `hlc_reuse`.

Arrival order never resolves contradictory equal versions.

### 4.12 Live-to-deleted transition

A winning:

```text
live → deleted

```

transition in relay transaction sequence `S` stores:

```text
liveness = { state: DELETED, hlc: delete.hlc }

tombstone_seq = S
tombstoned_at_server_ms = safe_server_time

row.server_seq = S

```

Field values remain retained.

### 4.13 Deleted-to-deleted update

A later winning delete while already deleted may change:

```text
liveness.hlc
row.server_seq

```

but must not change:

```text
tombstone_seq
tombstoned_at_server_ms

```

It is another liveness write within the same tombstone generation.

A field `set` against the tombstoned row likewise must not change `tombstone_seq` or `tombstoned_at_server_ms` (§4.6).

### 4.14 Restore

A winning restore stores:

```text
liveness = { state: LIVE, hlc: restore.hlc }

tombstone_seq = NULL
tombstoned_at_server_ms = NULL

```

and updates:

```text
row.server_seq

```

to the transaction's current-state sequence.

Retained fields remain unchanged.

A later delete creates a new tombstone generation.

### 4.15 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 4.16 Transaction atomicity

A semantic attempt is simulated as one atomic transaction.

If it contains operations touching:

```text
R
S
T

```

then either the complete attempt receives one outcome or none of its domain effects become visible.

The relay never partially applies an attempt.

---

## 5. Synchronization carriers and client reconciliation

### 5.1 Carrier identity

Handshake establishes a fresh:

```text
session_id

```

Every request gets a fresh:

```text
request_id

```

The response echoes both.

The client admits a response only when:

```text
response.session_id == current session

AND

request_id is still the outstanding
request for that protocol phase

```

A response for:

- an old session;
- a superseded request;
- an old resync;
- an already-reconciled attempt

is discarded before payload interpretation.

### 5.2 Closing a carrier does not cancel a request

Carrier closure is purely a client response-admission rule.

It does not prove that a previously transmitted server request cannot still arrive.

That proof comes from writer fencing, not from `request_id`.

This distinction is what makes §3.13 necessary.

### 5.3 Current state enters through pull or snapshot only

Transaction receipts establish historical outcome.

They do not populate `_weft_relay_*` state.

Authoritative current-state rows and fields enter through:

```text
incremental pull
snapshot

```

only.

Realtime sockets, if used, carry hints such as:

```text
latest_server_seq_hint
epoch
schema_generation

```

and cause a pull.

They do not directly stream authoritative row/field state into the client.

### 5.4 Relay shadow completeness

A client's relay shadow is complete for its cursor. Stated as an invariant:

```text
if a client has installed authoritative current state through
sequence C, then for every current record whose latest
server_seq <= C, the client's relay shadow holds that record's
authoritative state

subject only to tombstone-floor (§6.10) and snapshot (§5.14) rules
```

The invariant rests on §5.14 installing the complete authoritative set, on
every subsequent change allocating a `server_seq` above the cursor it is
delivered to, and on §2.12 storing the authoritative *value* per field rather
than version metadata alone.

Ordinary incremental eligibility is therefore sufficient to obtain current
authoritative state:

```text
record.server_seq > from_seq
    → the pull response carries the current record

record.server_seq <= from_seq
    → the record is unchanged since the cursor, and the client's
      shadow already holds its current authoritative state
```

A pull request names no keys, and the protocol defines no explicit
current-state point read.

A storage model that breaks completeness — partial subscriptions, lazy field
materialization, or shadow eviction — requires explicit current-state point
reads and must restate this invariant.

### 5.5 Terminal outcome finalization

A terminal receipt carries:

```text
outcome_server_seq
```

the relay's `server_seq` at the moment the transaction was evaluated. This is
historical metadata, not current-state data: it locates the outcome in the
changefeed and never reports what any register holds.

When a terminal receipt is learned, the client records the historical outcome
and keeps the corresponding local overlay unresolved until an admitted pull or
snapshot has carried its cursor to at least `outcome_server_seq`. At that point
§5.4 guarantees its relay shadow reflects the outcome, and the overlay is
finalized against it. There is no separate current-state refresh phase; this is
the ordinary synchronization loop reaching the outcome.

The condition applies whether or not the transaction changed authoritative
state:

- a committed transaction that changed state allocated the sequence its effect
  carries, and reaching it installs that effect;
- a committed transaction whose candidate lost allocated no sequence, but the
  winning record it lost to may itself have been written after the client's
  last pull. Reaching `outcome_server_seq` is what puts the winner in the
  client's shadow;
- a terminal rejection changed no authoritative state, and the same condition
  establishes that the shadow is current as of the adjudication.

Finalizing on "this transaction changed nothing" alone would be wrong.
§5.4's completeness is relative to the client's cursor, not to the relay head,
so a client whose cursor predates the winner does not hold it, and removing the
overlay would expose whatever older value its shadow still carries.

On finalization:

- committed transaction overlay is removed;
- rejected intent moves to quarantine;
- receipt acknowledgement may advance.

A receipt does not tell the client that no *other* writer has changed anything
since `outcome_server_seq`. That is ordinary synchronization lag, not a
transaction finalization problem: a client is always potentially behind the
relay until its next pull.

### 5.6 Normal synchronization session

A normal session is:

```text
HANDSHAKE
    ↓
ACQUIRE WRITER FENCE
    ↓
RESOLVE OUTSTANDING TRANSACTION STATUS
    ↓
PULL OR SNAPSHOT CURRENT STATE
    ↓
FINALIZE RESOLVED TRANSACTIONS
    ↓
RECONCILE KNOWN-NONTERMINAL
TRANSACTIONS
    ↓
PUSH EARLIEST WRITER SLOT
    ↓
RESOLVE OUTCOME
    ↓
PULL CURRENT STATE
    ↓
repeat

```

Present state may reconcile a historical transaction's effects.

It may not determine whether that historical transaction executed.

#### When the closing pull fires

The cycle above states an ORDER. It does not state that the closing pull is
unconditional, and a client that reads it that way pulls continuously: the
relay answers, the loop repeats, and it issues the next pull immediately. The
closing `PULL CURRENT STATE` fires when at least one of the following holds.

1. **A pull is owed.** Some unsettled transaction is awaiting the cursor that
   finalizes its outcome (§5.5), or holds a retryable receipt whose repair
   needs current state (§4.9). This clause is correctness-critical: without it
   a terminal outcome never finalizes and the client shows its own work as
   unsaved forever.

2. **The client has evidence it is behind.** Its cursor is below a relay head
   the relay has reported — `relay_seq` in a handshake response (§5.1), or the
   `through_seq` of an admitted pull.

3. **A bounded interval has elapsed since the last pull**, whatever the
   evidence says.

A session replaced by a refusal the client cannot resolve locally — §7.5's
schema refusals are the case that matters — is re-established on a bounded,
backed-off interval, not immediately. The refusal is resolved by an application
upgrade or an operator action (§7.7), neither of which another handshake brings
closer, and the interval is bounded above by §6.6's tombstone retention for the
same reason clause 3 is.

Clause 3 is not an optimization and may not be omitted. Clauses 1 and 2 are
both *evidence*, and a client's evidence only refreshes by contacting the
relay — which those clauses would prevent. A client that is caught up, holds
no unsettled transaction, and is told nothing would never pull again, so
another client's committed writes would never reach it. Three properties of
this protocol close every other route to that evidence:

- §5.22's advance notification is best-effort. Its justification for
  coalesced, unacknowledged delivery is that a lost notification costs only
  latency because the client polls anyway — which is only true if clause 3
  exists.
- A transport need not have a notification channel at all. Request/response
  transports have no relay-initiated message.
- **A client does not handshake periodically.** A session is established once
  and replaced only by §3.13's fenced status scan, writer retirement, or a
  pull refused `epoch_mismatch` or `schema_generation_changed`. An ordinary
  transport drop and reconnect is none of these, so a client may hold one
  stale handshake indefinitely.

  The first two replace the session in order to acquire authority and ask for
  a fence. The third replaces it in order to learn what changed, and does not.
  This matters because the third can recur without limit: a client whose build
  §7.5 refuses has every pull refused `schema_generation_changed` for as long
  as the refusal lasts, and its cursor can never advance, so the "evidence it
  is behind" clause above stays satisfied and nothing paces the cycle. Were
  that cycle to acquire a fence each turn it would revoke the mutation
  authority of every other copy of that writer, without limit, on behalf of a
  client that cannot transmit at all.

The interval is an implementation choice, bounded above by §6.6's tombstone
retention: a client that does not pull within it may find its cursor below the
tombstone floor and be forced to snapshot (§5.7).

§5.22's notification SHORTENS the delay clause 3 would otherwise impose. It
does not replace it.

### 5.7 Incremental pull server cut

A pull contains:

```text
session_id
request_id

epoch
schema_generation
from_seq

```

The relay opens one SQLite read transaction and captures:

```text
through_seq
tombstone_floor_seq
epoch
schema_generation

```

from that one read snapshot.

It validates:

```text
request epoch == snapshot epoch

request schema generation
    == snapshot generation

from_seq <= through_seq

from_seq >= tombstone_floor_seq

```

If:

```text
from_seq < tombstone_floor_seq

```

the relay returns a pull error:

```text
cursor_below_tombstone_floor

```

and no records. The client's obligation is then to resync by snapshot (§5.13, §5.14), which replaces the authoritative set. Incremental pull cannot serve that cursor, because the deletes whose `server_seq` became the purged rows' `tombstone_seq` are no longer available to send.

The boundary is exactly where it needs to be:

```text
client still holds a purged row as live
    → it never saw that row's delete
    → its cursor is strictly below the floor
    → incremental pull is refused; snapshot required

client holds it as a tombstone
    → its cursor may sit exactly at the floor
    → incremental pull is admitted, and §6.10's floor
      processing drops the tombstone

client has caught up to the relay's cut
    → it holds no purged row at all

```

Then from the same read snapshot it returns:

```sql
SELECT ...
FROM fields
WHERE scope_id = ?
  AND server_seq > :from_seq
  AND server_seq <= :through_seq;

```

and:

```sql
SELECT ...
FROM rows
WHERE scope_id = ?
  AND server_seq > :from_seq
  AND server_seq <= :through_seq;

```

plus the requested point readbacks.

The response cursor is exactly:

```text
through_seq

```

### 5.8 Pull carrier admission

The client admits a pull only if:

```text
session_id is current

request_id is the active pull

response epoch is current

response schema_generation is current

response.from_seq
    == local last_server_seq

```

Only after these conditions succeed may response records reach the local application transaction.

### 5.9 Atomic local pull application

Every admitted pull is applied in one client SQLite transaction.

Conceptually:

```text
BEGIN LOCAL TRANSACTION

revalidate:
    session
    request
    epoch
    schema generation
    current last_server_seq

stage/apply all incoming
field current-state records

stage/apply all incoming
row current-state records

process tombstone floor
against the resulting post-pull
authoritative row state

reconcile complete local
transaction slots against
the resulting shadow

materialize visible state
from:
    relay shadow
    + still-pending transactions
    + quarantine presentation

set:
    last_server_seq = through_seq
    current floor = response floor

COMMIT

emit one notification

```

No observer sees an intermediate state.

### 5.10 Floor processing occurs after row/field application

This ordering is mandatory.

Suppose local row R is still tombstoned with:

```text
tombstone_seq = 50

```

while the admitted pull contains:

```text
R restored live
row.server_seq = 80

floor = 100

```

The restore is installed before floor processing.

The post-pull authoritative R is live, so the old tombstone generation is not purged from local state.

Retained fields survive.

The client may not physically delete the old tombstoned row before applying the restore record from the same pull cut.

### 5.11 Same-epoch field application

For an admitted current-epoch pull:

```text
incoming HLC > shadow HLC
    → adopt

incoming HLC < shadow HLC
    → ignore

equal HLC
    → canonical values must agree

```

An explicit point-read result of `ABSENT` replaces the current field shadow for that exact authoritative read cut.

### 5.12 Same-epoch row application

Within one epoch, row records are versioned by:

```text
row.server_seq

```

and applied as one atomic metadata bundle.

```text
incoming seq > shadow seq
    → adopt entire row bundle

incoming seq < shadow seq
    → ignore

equal seq
    → all authoritative row metadata
      must agree

```

The bundle contains:

```text
liveness_state
liveness_hlc
tombstone_seq
tombstoned_at_server_ms
row.server_seq

```

An explicit point-read result of row `ABSENT` is authoritative for that read cut.

### 5.13 Snapshot carrier

A snapshot request contains:

```text
session_id
request_id

```

and the expected epoch/schema-generation target.

A snapshot is one atomic request/response, at most one may be active at a
time, and superseding it closes the old carrier — so `session_id` and
`request_id` together with the expected phase identify it. No separate resync
identifier is carried. Should snapshots later become paginated, chunked,
resumable, or composed from several response carriers, they would need a
snapshot-generation identifier, and this admission rule must be restated.

The relay reads:

```text
through_seq
tombstone_floor_seq
epoch
schema_generation
schema_hash

all current rows
all current fields

```

from one SQLite read snapshot.

A snapshot response is applicable only when:

```text
session_id is current

request_id is the active request

epoch/generation match target

```

Superseded snapshot responses are discarded before contained data is interpreted.

### 5.14 Snapshot is authoritative set replacement

A snapshot is not merged record-by-record into whatever shadow happens to exist.

The client constructs:

```text
next_shadow =
    exact authoritative set
    represented by the snapshot

```

and reconciles local intent against that set.

Snapshot absence is therefore authoritative.

### 5.15 Same-epoch snapshot absence

If a snapshot omits a clean previously relay-known row:

```text
row absent authoritatively
→ remove relay shadow
→ remove clean active local row

```

Snapshot install is current-state truth. Overlay of records that rewind recovery has classified to the inbox, or whose matching committed or terminal historical receipt shows they already executed, reverts immediately.

Held intent accepted in a known-current lineage may remain pending over authoritative absence. After rewind or clone recovery, an old authored create is not kept as overlay merely because the snapshot omits it (§8.18).

The complete local transaction receives one reconciliation decision, per §5.19. Writer-slot disposition follows the receipt rules of §3.17 / §3.18:

1. matching committed receipt → never replay; overlay dropped; snapshot determines present state;
2. matching terminal rejection or abort → reconcile that outcome; never replay automatically;
3. matching retryable receipt, or no usable matching receipt → inbox;
4. there is no automatic reconstruction of a recoverable set.

A same-epoch matching retryable receipt does not abort immediately after status inspection. Classify pre-boundary unresolved authored material first, drop client-only `PENDING` edges from inbox-bound records, then abort the open bound slot under the fresh fence, then retire the writer (§3.17). A slot that the relay has already terminalized needs no abort; it is already closed (§3.10).

Where the slot is still open and admitted current state proves a universal protocol-rule rejection (the target row has been hard-purged), the client does not send the doomed mutation: it aborts the still-open slot (§3.19) and quarantines the complete logical transaction.

### 5.16 Epoch replacement

A snapshot in a new epoch does not compare its HLCs or row sequences against the abandoned shadow.

Instead:

```text
old authoritative shadow E1
    → discarded as authority

snapshot E2
    → constructs new authoritative shadow

```

Thus:

```text
E1: X = A @ HLC 900
E2: X = B @ HLC 300

```

correctly installs:

```text
B @ HLC 300

```

because the versions belong to different epochs.

Snapshot install is current-state truth. Overlay of records the recovery has bound to the inbox, or whose matching historical outcome shows they already executed, reverts immediately. A matching receipt is historical outcome only; it does not license replay into the new shadow (§1.5, §8.18).

### 5.17 Old-epoch receipts after replacement

An E1 receipt may still establish:

```text
transaction T committed in E1

```

if that receipt survived restoration.

It may never alter E2 relay shadow.

Historical outcome and current authority remain separate.

### 5.18 Purge anti-resurrection

An arbitrarily delayed pre-purge:

```text
push response
transaction receipt response
incremental pull
snapshot

```

cannot recreate a hard-purged row because:

1. old carriers are rejected before payload interpretation;
2. receipts never populate current shadow;
3. superseded pull/snapshot carriers are ignored;
4. current point reads can explicitly return row/field absence;
5. full snapshots replace the authoritative set.

No permanent local graveyard of every historical UID is required.

### 5.19 Transaction-granular reconciliation

Local reconciliation operates on complete writer transaction slots, not individual rows or ops.

Suppose transaction T contains:

```text
set R.title
set S.status

```

and after the next admitted pull:

```text
R has been hard-purged
S remains compatible

```

T may not become:

```text
R quarantined
S still pending

```

because T cannot execute partially on the relay.

Instead the whole old transaction receives one reconciliation decision.

For user-authored T:

```text
abort old unprocessed slot
move complete logical intent
to transaction-level quarantine

```

#### Which of the two situations this is

That abort describes a **prediction the client makes before transmitting**, not a verdict the relay has already returned. It applies when:

```text
T is PROVEN_UNPROCESSED
+ admitted current state proves a universal
  protocol-rule rejection (the target row
  has been hard-purged)

→ do not send the doomed mutation
→ explicitly abort the still-open writer slot (§3.19)
→ quarantine the complete logical transaction

```

The other situation must not be conflated with it. When the relay has already adjudicated the transaction — a terminal `hlc_reuse`, `protocol_retry_cap_exceeded`, or other protocol-rule rejection receipt (§3.10) — the slot is already closed and `processed_txn_seq` has already advanced. **No abort is sent.** The client only performs the reconciliation half: the complete logical transaction moves to transaction-level quarantine.

The UI may later construct a new transaction containing only the subset the user chooses to reapply.

The old atomic transaction itself is never fragmented automatically.

### 5.20 Retryable transaction reconciliation

A retryable condition such as exact-base rebase also applies to the complete transaction slot.

The client may rewrite the affected op and produce another semantic attempt containing the entire transaction.

Other ops in that attempt remain grouped atomically.

### 5.21 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 5.22 Advance notification

The relay MAY tell a connected client that a scope has advanced, so the
client pulls sooner than §5.6's clause 3 would have it. Notification is an
optimization over that bound and never a substitute for it.

**It is owed when, and only when, the scope's `server_seq` advances.** That is
the same condition that allocates a sequence number: a committed attempt that
changed authoritative state, or a tombstone sweep that purged. A handshake, a
terminal rejection, and an attempt whose every candidate lost all commit
without advancing it, and a client woken for one of those would pull and find
nothing.

**The obligation is level-triggered, not one per transition.** Two advances
before a notification is delivered owe one notification, not two. A per-advance
count would need unbounded per-connection queue state for tokens that all carry
the same content-free meaning.

**It carries no payload.** A notification says only that the scope advanced;
the client learns what changed by pulling, and its cursor remains its own. A
carried sequence number would be a second source of truth for the cursor, and
once two advances coalesce there is no single number that would be correct to
carry anyway.

**Delivery is best-effort.** A lost notification costs latency, never
correctness, because §5.6's clause 3 pulls regardless. Nothing acknowledges a
notification and nothing retransmits one.

**A client is not notified about a `server_seq` it is already known to have
reached.** Stated in terms of the cursor, not the origin: "do not notify the
client that caused this" is the right outcome but the wrong rule, because once
two writers' advances coalesce into one obligation, the client that caused part
of it is an ordinary recipient of the rest.

A transport with no relay-initiated message supports none of this, which is
permitted: §5.6's clause 3 is what makes such a client converge.

---

## 6. Clock recovery and tombstones

### 6.1 Future-clock rejection

The relay rejects an HLC whose wall component is more than:

```text
SKEW_THRESHOLD

```

ahead of the relay's trusted current time.

The relay stores a retryable attempt receipt:

```text
clock_skew

```

which the client repairs by correcting its clock and re-stamping the unresolved suffix (§3.10, §6.2–§6.5).

A rejected provisional HLC does not advance the client's:

```text
observed_hlc_floor

```

Writer sequencing guarantees that if the earliest nonterminal slot N is rejected for future clock skew, no later writer slot can already have terminally executed.

### 6.2 Clock-skew suffix stabilization

Before rewriting HLCs, the client:

1. pauses writer transmission AND authoring (§2.12): a transaction stamped from the un-repaired clock would not be in the suffix rewritten below, and would survive carrying exactly the HLC this procedure exists to eliminate);
2. determines the unresolved suffix beginning at earliest nonterminal slot N;
3. **freshly acquires** a new writer fence `Fnew` from the relay, within this paused procedure;
4. resolves the receipt/status of N under that fence.

All old in-flight copies from the suffix are now unable to create new outcomes. As in §3.13 the guarantee comes from steps 1 and 3 together: §2.2 makes acquisition atomically advance the writer's fence, so `Fnew` exceeds the fence of every copy transmitted before it, whatever the local database remembers. A fence that is merely current-but-older, or one remembered from an earlier session, is not admissible.

### 6.3 Corrected HLC base

The skew response provides relay time information sufficient to choose a bounded physical-time input.

The repaired clock is generated above:

```text
observed_hlc_floor

```

but not above rejected provisional future stamps merely because they were previously emitted.

Conceptually, corrected generation uses:

```text
accepted observed HLC floor
trusted relay time
bounded current physical time

```

If the accepted HLC floor itself is already too far ahead of current relay time to permit another valid strictly greater HLC, synchronization enters a blocked clock state instead of inventing an invalid correction.

A blocked clock pauses **authoring**, not local mutation. Local writes are accepted and held unauthored per §2.12: the domain change commits and the intent is recorded durably with no semantic attempt, and the attempt is authored once relay time permits a valid corrected HLC. Refusing the write instead would make an internal recovery condition the application can neither observe nor influence into a user-visible failure, and this state has no bounded duration.

The test is:

```text
observed_hlc_floor.wall
    > relay_time + SKEW_THRESHOLD

```

that is, the accepted floor is already outside the window §6.1 would accept, so any correction generated at or above it would itself be rejected and no progress is possible.

This can occur only through severe relay-clock regression or equivalent operational failure.

### 6.4 Atomic suffix repair

The client rewrites unresolved transaction suffix:

```text
N .. last pending transaction

```

in causal transaction order inside one local SQLite transaction.

For every HLC-bearing op in the suffix:

1. emit a corrected HLC in causal order;
2. update any later `base_source = PENDING(...)` exact-base references;
3. rebuild the affected semantic attempt body;
4. allocate a new `attempt_no` for every changed semantic attempt;
5. compute and persist a new `attempt_hash`.

The client then stores:

```text
last_emitted_hlc =
    final corrected HLC emitted

```

and commits all rewrites atomically.

`observed_hlc_floor` does not advance merely because these repaired attempts exist.

### 6.5 Suffix retry accounting

The transaction that actually received the clock-skew rejection increments its durable skew-retry count.

Later suffix transactions rewritten only because they depended on the provisional HLC sequence do not consume a skew-retry allowance of their own.

Their attempt numbers still change because their semantic bodies changed.

### 6.6 Tombstone age

Client HLC orders delete versus restore.

It does not measure tombstone lifetime.

On:

```text
live → deleted

```

the relay records:

```text
tombstoned_at_server_ms

```

from relay-controlled safe time.

The GC time source never moves backward.

An implausible forward clock discontinuity pauses hard deletion rather than making tombstones prematurely eligible.

Clock uncertainty may retain data too long.

It must not shorten the promised tombstone lifetime.

### 6.7 Tombstone generation

The same live-to-deleted transition stores:

```text
tombstone_seq =
    transaction server_seq

```

A later winning delete while already deleted does not change this generation.

Restore clears it.

A later new delete receives a new generation.

### 6.8 Tombstone GC is a prefix sweep

For current tombstone generations, safe server time is monotonic with the relay commit order that assigned their `tombstone_seq`.

Therefore an older current tombstone generation cannot have a later authoritative tombstone creation time than a newer generation.

GC finds the greatest eligible current:

```text
cutoff_tombstone_seq

```

and atomically purges every current tombstone with:

```text
tombstone_seq <= cutoff

```

along with all its field rows.

If anything is purged:

```text
scope.server_seq

```

advances once for that authoritative-set change.

Then:

```text
tombstone_floor_seq = cutoff

```

is installed in the same GC transaction.

### 6.9 Tombstone floor theorem

Within one epoch:

```text
current unpurged tombstone
    ⇒ tombstone_seq > tombstone_floor_seq

```

A client purge decision never compares the mutable:

```text
row.server_seq

```

with the tombstone floor.

### 6.10 Client floor processing

During an admitted pull, the client first applies all current-state row and field information from that pull cut.

Only then does it process the returned floor against the **post-pull** relay shadow.

A clean relay-shadow tombstone may be removed when:

```text
liveness_state = DELETED

AND

tombstone_seq <= floor

```

Pending or quarantined local user material is reconciled transaction-granularly rather than silently destroyed.

### 6.11 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 6.12 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 6.13 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

---

## 7. Schema lifecycle and application integration

### 7.1 Client schema remains authoritative for application semantics

The application schema determines:

- tables;
- fields;
- value types;
- relations;
- merge declarations;
- application immutability;
- indexes;
- generated mutators.

The relay stores no interpreted copy.

### 7.2 Merge declarations

Client schema merge annotations may include:

```text
lww
diff3
immutable

```

Their relay-visible effect is simply which universal operation primitive the schema-conformant client emits.

For example:

```text
client knows notes is diff3
→ emits exact-base set

relay knows only:
→ this operation has an exact-base condition

```

### 7.3 Additive wire evolution

Once released, an existing synchronized field's wire contract is immutable.

The following changes require a new field identity:

```text
rename
wire-codec/type change
merge-strategy change
incompatible semantic reinterpretation

```

Application fields may be deprecated but their old synchronized wire identities remain reserved.

### 7.4 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 7.5 Opaque relay schema fencing

The relay stores only opaque fencing metadata, in **two separate structures** (§2.14):

```text
schema registry
    schema_version → accepted schema_hash
                     + first_generation
    append-only; never rewritten; never GC'd

current selection
    schema_hash
    schema_version
    schema_generation
    schema_selection_pinned

```

`schema_version` is not merely an ordering hint. Once a `(version, hash)` pair has been accepted, that association is protocol history. The registry, not the current selection, is what a presented version is checked against:

```text
version never before registered
    → a permitted upgrade may bind it to the
      presented hash

version v registered as (v, h)
    → (v, h) is the only valid representation of v

presented (v, h2) with h2 != h
    → hard mismatch, always, whatever version is
      currently selected

```

Handshake semantics are:

```text
presented version is registered
with a different hash
    → hard mismatch

no established selection
    → register if new, then adopt hash/version

same version as current selection
+ same hash
    → compatible

higher version than current selection,
selection not pinned
    → register the pair if new
      adopt hash/version
      increment schema_generation

higher version than current selection,
selection pinned
    → schema_upgrade_blocked

lower version than current selection
    → schema mismatch

```

A client's `schema_generation` is learned, never assumed. It is established only by a handshake whose presented `(schema_version, schema_hash)` this table accepts; a handshake that the table refuses establishes none, and a client that has never had one accepted has no generation at all. §2.4 fixes `authored_schema_generation` into an attempt's identity at authoring time, so a mutation authored before that point names a generation the relay never issued and is refused by §7.6 for the whole life of that attempt. Because §2.3 forbids gaps in a writer's sequence, such an attempt also blocks every later transaction from the same writer. Local mutations by a client that has never been told a generation are held as §2.12 accepted-but-unauthored intent, and authored once one arrives.

Schema-identity acceptance and writer-fence acquisition are separate outcomes of one handshake. A handshake may fence a writer while refusing its schema identity: the relay refuses what the client may execute, not who the client is. A client that holds a current fence and a known epoch has therefore not necessarily been given a generation, and §2.1's genesis condition being discharged is not evidence that this one is.

The registry check runs first, so it applies to every branch below it, including "higher version" and "no established selection". A scope with no current selection may still hold registry entries, so its "register if new" step cannot rebind a released version either. This closes an ABA problem on version identity: because §7.7 permits an operator to roll the current selection backward, an already-released version would otherwise stop being the current one and so escape the same-version comparison, letting a different build re-bind that released version number to a different wire contract — and permanently locking out the build that legitimately owns it. Comparing against the registry instead of the selection makes a released version's meaning immutable, which is what §7.3 already requires of released wire identities.

The binding holds against the complete failure model, including relay restoration from backup: a restored database brings its registry with it, so a restoration cannot rebind a released version either.

The authority-changing update is serialized through the relay write-linearization boundary.

### 7.6 Active-session schema fencing

Each semantic attempt records:

```text
authored_schema_generation

```

A new attempt may execute only when that generation is still current inside the serialized relay mutation transaction.

A request that validated N before entering the write transaction must re-read and fail if N+1 committed first.

A previously executed N receipt remains retrievable after N+1 becomes active.

A generation that was never current is not a stale generation. The re-read rule above describes an attempt that was valid when authored and lost a race; an attempt naming a generation the relay never issued was never executable at any instant and never becomes so, since §7.7 forbids the generation moving backward. §7.5's genesis condition exists so that no such attempt is authored.

Refusing a client's schema identity refuses what that client may execute, not who it is. It neither grants nor withholds a writer fence: whether a handshake acquires one is decided by §3.6's request alone. In particular a client whose schema this section refuses may still acquire a fence for §3.13's status scan and §3.7's retirement, and must be able to — it is precisely the client most likely to need both.

### 7.7 Schema rollback

Rollback is explicit operator action.

It changes only the **current selection**. It never creates, rewrites, or reopens a registry binding (§7.5). It must therefore reference an already registered pair:

```text
rollback to (v, h)
where the registry holds (v, h)
    → permitted

rollback to (v, hX)
where the registry holds (v, h), hX != h
    → refused

rollback to an unregistered version
    → refused

```

Otherwise the privileged operator API would become a second route to changing what a released version means.

A permitted rollback installs the selected opaque hash/version and increments:

```text
schema_generation

```

Generation never moves backward.

Rollback is also **sticky**. It sets:

```text
schema_selection_pinned = true

```

While pinned, no handshake may advance the selection: a client presenting a legitimately higher version receives `schema_upgrade_blocked` rather than silently undoing the rollback.

Returning to automatic advancement is explicit operator action:

```text
unpin

```

after which §7.5's registry rules still apply, so a rolled-back version may become current again only under the hash it is registered with.

### 7.8 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 7.9 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 7.10 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 7.11 Local queries

All normal application reads remain local.

Generated query compilation ensures synchronized rows are filtered by current visible liveness, conceptually:

```sql
_weft_liveness_state = 'LIVE'

```

A client may materialize a generated `_weft_deleted_hlc` column — NULL when
live, the liveness HLC when deleted — if that suits query compilation. It is a
derived representation of the register above, not an independent protocol
value, and nothing may write it directly.

Conflict-management APIs may explicitly inspect deleted/quarantined local material.

### 7.12 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 7.13 Local mutation atomicity

Every generated mutation commits in one client SQLite transaction:

1. application data change;
2. physical row UID allocation if required;
3. HLC allocation;
4. writer sequence allocation;
5. synchronization transaction/ops;
6. dependency-reference metadata;
7. local revision increment.

No durable application mutation exists without durable synchronization intent.

---

## 8. Formal invariants and abstract-state tests

### 8.1 Mutation linearization theorem

Every state-changing relay request has exactly one serialized linearization position relative to:

```text
writer fence changes
schema-generation changes
epoch changes
duplicate copies
other writer mutations

```

Every mutable authority check is re-read after write serialization, including:

- writer fence/status;
- epoch and schema generation;
- writer sequence;
- slot logical identity;
- attempt progression;
- retryable-receipt ceiling;
- receipt-window admission.

Therefore an authorization/fence/generation/progression condition cannot become stale between validation and commit.

### 8.2 Duplicate-attempt theorem

For:

```text
(writer, seq, attempt_no)

```

and semantic hash H:

```text
first evaluation of H
    → produces one stored outcome

any exact duplicate H
    → returns that same outcome

different H'
    → identity conflict
       no state transition

```

Two concurrent receipt-cache misses cannot execute twice because the second request repeats lookup under write serialization.

### 8.3 Writer causal-order theorem

For a fixed:

```text
(scope, epoch, writer_id)

```

`processed_txn_seq` advances one contiguous terminal slot at a time.

A later writer transaction cannot execute first.

### 8.4 Writer-fence theorem

Once fence F+1 commits:

```text
request carrying fence <= F

```

cannot create a new relay transaction outcome.

Existing receipts remain queryable.

### 8.5 Stable-unprocessed theorem

A possibly transmitted attempt can be classified as `PROVEN_UNPROCESSED` only under a fence freshly acquired inside §3.13's paused status procedure:

```text
freshly acquired fence
    > every fence ever issued for that writer

    ⇒ > every fence under which
        that attempt may have been transmitted

```

and status under that fence shows no outcome.

The guarantee comes from the atomic acquisition, not from a comparison against remembered client state. No client-local transmission record can establish this theorem, because such a record lives in rollbackable client storage (§2.5).

Closing a client carrier alone cannot establish this theorem.

### 8.6 Writer-retirement theorem

Once a writer is retired under its current fence:

```text
no future transaction under that writer
can create synchronized state

```

regardless of old delayed requests or later clone activity.

Historical receipt reads remain allowed.

### 8.7 Receipt-GC recovery theorem

If detailed terminal identity has been GC'd and a restored client presents old unresolved local intent for that historical slot:

```text
current state alone
cannot prove whether the intent executed

```

Therefore the intent is `HISTORICALLY_AMBIGUOUS` and cannot be automatically recovered. It enters the inbox.

### 8.8 Physical-row non-reuse theorem

For creator writer W:

```text
row_uid = (W, creator_row_seq)

```

and the relay's permanent:

```text
W.max_created_row_seq

```

ensure that a successfully created physical UID cannot be created again after deletion or hard purge.

A create authored under another writer necessarily receives a new UID (§2.7).

### 8.9 HLC totality theorem

Two distinct valid cross-writer HLC candidates have deterministic strict tuple order.

Equal contradictory field or liveness states are protocol errors rather than arrival-order choices.

### 8.10 Outcome/state separation theorem

Transaction receipts establish historical outcome only.

Pull/snapshot carriers establish current authoritative state only.

No historical receipt can directly populate current relay shadow.

### 8.11 Carrier-admission theorem

A response from:

```text
old session
superseded request
old resync
older attempt
closed transaction carrier

```

cannot alter synchronized client state because carrier validity is checked before payload interpretation.

### 8.12 Terminal-slot absorption theorem

Once a transaction slot is terminal:

```text
no delayed retryable response
no older attempt
no duplicate response

```

can make it nonterminal again.

### 8.13 Clone receipt-identity theorem

A receipt for:

```text
txn_id/hash A

```

cannot cause local:

```text
txn_id/hash B

```

to be drained as successful merely because both used the same writer sequence.

Mismatch creates writer divergence.

### 8.14 Pull-cut theorem

A successful pull from:

```text
a → b

```

represents one SQLite authoritative-state read snapshot at `b`.

A concurrent relay commit is wholly before or wholly after that cut.

### 8.15 Atomic local-pull theorem

An admitted pull is locally applied in one SQLite transaction.

All authoritative row/field/readback records from cut `b` are applied before:

```text
floor(b)

```

is processed.

The cursor advances to `b` only after all of those steps commit.

### 8.16 Restore-before-floor theorem

If one admitted pull contains:

```text
R live

```

and a floor exceeding R's old tombstone generation, application of the live row state occurs before floor evaluation.

The old tombstone cannot cause the restored row or its retained fields to be prematurely removed.

### 8.17 Snapshot replacement theorem

After clean snapshot application, relay shadow contains exactly the authoritative current set represented by that snapshot cut.

Snapshot absence is authoritative.

### 8.18 Rewind non-replay theorem

After rewind recovery establishes the new snapshot, snapshot absence never causes an old authored create to be automatically recreated.

A matching committed historical receipt establishes only that the old create executed. Present state comes from the snapshot. The create may already be deleted or hard-purged.

Any old authored create without a usable terminal historical outcome enters the inbox. It is not kept as overlay over authoritative absence.

Only held intent accepted in a known-current lineage remains pending over authoritative absence.

### 8.19 Epoch-isolation theorem

Once epoch E2 shadow is installed:

```text
E1 HLC
E1 row.server_seq
E1 receipt payload

```

cannot modify E2 relay shadow.

Versions from different epochs are incomparable.

### 8.20 Purge anti-resurrection theorem

No arbitrarily delayed pre-purge:

```text
receipt response
push response
pull
snapshot

```

can recreate a hard-purged row after the authoritative client state has advanced beyond it.

### 8.21 Shadow completeness theorem

If a client has installed authoritative current state through sequence `C`, then for every current record whose latest `server_seq <= C` its relay shadow holds that record's authoritative state, subject only to the tombstone-floor rules of §6.10 and the snapshot rules of §5.14.

It follows that a terminal transaction whose candidate loses an existing register is finalized correctly with no readback: the winner's record is either delivered by the next ordinary incremental pull, when its `server_seq` exceeds the cursor, or already held, when it does not. No explicit point read is required, and none is defined (§5.4).

### 8.22 Exact-base ancestry theorem

For schema-conformant diff3 use:

- `ABSENT` is distinct from every present value;
- present ancestry requires HLC and hash equality;
- value ABA cannot impersonate an old version;
- accepted exact-base successors cannot move HLC backward;
- queued edits retain their own ancestors.

### 8.23 Field/liveness independence theorem

For an existing row, field-register mutation and row-liveness mutation are independent.

A `set` may update a field while the row is deleted. It does not change liveness state, tombstone generation, or tombstone age.

Hard purge removes the row and terminates subsequent field mutation against that physical UID.

```text
set R.title @ H30 while R is deleted @ H20
    → field register updates
    → liveness unchanged (still deleted @ H20)
    → tombstone_seq / tombstoned_at_server_ms unchanged
    → no liveness_conflict
restore R @ H40
    → live; title is the LWW field winner

GC purge of R ; later set R.title
    → missing-row rejection
```

### 8.24 Transaction-granular reconciliation theorem

A local transaction is never automatically split into:

```text
some ops pending
some ops quarantined
some ops discarded

```

because one row became incompatible.

Reconciliation decision is transaction-granular.

A later user repair may create a differently shaped new transaction.

### 8.25 Clock-repair theorem

If earliest nonterminal transaction N is skew-rejected:

1. later slots cannot already be terminal;
2. a new fence invalidates old suffix transmissions;
3. suffix HLCs can be rewritten in local causal order;
4. explicit pending-version dependency references are rewritten consistently;
5. every changed semantic body receives another attempt identity;
6. rejected provisional HLCs do not enter accepted observation floor;
7. restart does not break the repair bound.

### 8.26 Tombstone-generation theorem

`tombstone_seq` is created only on:

```text
live → deleted

```

and remains stable through later:

```text
deleted → deleted

```

liveness-register updates.

### 8.27 Tombstone-floor theorem

GC purges a prefix of current tombstone generations.

Every surviving current tombstone therefore has:

```text
tombstone_seq > floor

```

Client floor processing never uses mutable `row.server_seq`.

### 8.28 Tombstone-age theorem

Client HLC cannot shorten hard-delete age.

Uncertain relay time can postpone GC but cannot accelerate eligibility.

### 8.29 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 8.30 Schema-fencing theorem

A transaction authored under generation N cannot newly execute after N+1 becomes current because generation is re-read inside the same serialized transaction that would commit the mutation.

The relay need not know what either schema contains.

### 8.31 `server_seq` theorem

Within one epoch:

- every current-state-changing relay transaction receives one unique sequence;
- all surviving records changed by that transaction receive that sequence;
- authoritative-set-changing GC also advances the sequence;
- no-state-change transactions do not need to advance it;
- rejected and aborted transactions do not advance it.

This defines the changefeed cut used by both pull and snapshot.

### 8.32 Retracted

The content of this section has been retracted and is no longer part of
the protocol. The number is retained so that the surrounding section
numbering is unchanged.

### 8.33 Quiescent convergence theorem

Within one current epoch and schema generation:

> Once all retryable writer slots have terminalized, all explicitly recoverable conflicts have either been resolved or remain intentionally quarantined, no new mutations occur, and every clean schema-conformant client has refreshed through the same relay sequence, all clean clients expose identical synchronized state.

Historically ambiguous/quarantined user material is deliberately outside the clean-state equality theorem.

### 8.34 Rollback-relative transmission-provenance theorem

No transmission record stored in the client SQLite database is historical proof across a client-database rollback, which is why §2.5 persists none. Nothing replaces the fresh-fence/status proof required by §3.13.

After epoch replacement, an unresolved old-epoch transaction without retained historical evidence is `HISTORICALLY_AMBIGUOUS`, because the history a fenced status query would read against disappeared with the restore.

### 8.35 Writer-slot identity and retry-chain theorem

For one nonterminal writer slot N:

```text
first relay-evaluated retryable attempt
    → binds one txn_id

subsequent relay-evaluated attempt
    → same txn_id
    → open_latest_attempt_no + 1
```

A different `txn_id`, a number that is not the slot's successor, or a sibling retry branch cannot create a relay outcome.

Exact duplicate delivery remains governed by the attempt receipt key/hash rule.

### 8.36 Receipt-boundedness theorem

For protocol constants:

```text
R = MAX_RETRYABLE_RECEIPTS_PER_SLOT
W = MAX_UNACKED_TERMINAL_SLOTS_PER_WRITER
```

a writer retains no more than:

```text
W * (R + 1) + R
```

detailed attempt receipts.

### 8.37 Required adversarial model traces

The abstract protocol model must include at least:

```text
client backup taken while T is unsent
later real client transmits and commits T
client database is restored to the old backup
relay is also restored to before T
new epoch begins
→ the restored appearance of never having sent T
  does not prove non-execution
→ unresolved T becomes lineage_uncertain without retained evidence

writer W, slot N
clone A attempt 0 / txn XA
→ retryable receipt
clone B attempt 1 / txn XB
→ slot_identity_conflict
→ no domain mutation

writer W, slot N
attempt 0 / txn X
→ retryable
branch A and branch B are both authored
against the slot at attempt 0
A serializes first and advances the slot to 1
B serializes second presenting attempt 1
→ attempt_identity_conflict, its body differing
B instead presenting a later number
→ invalid_attempt_progression

retryable receipt count reaches R
next correctly chained ordinary attempt
is evaluated as the final permitted evaluation
→ would be retryable again
→ terminal protocol_retry_cap_exceeded
→ slot terminalized without an abort

client-configured CLIENT_RETRY_LIMIT reached
well below R
→ client sends explicit abort as the slot's
   next attempt, numbered from stored slot state
→ terminalizes slot

attempt 0 / txn X
→ retryable receipt, relay binds attempt 0
client rebases and authors attempt 1
attempt 1 → stale fence, no receipt
client numbers its next attempt from the
stored slot state, not from attempt 1
→ attempt progression check passes
→ slot can still be aborted

T1 op 0 writes field F
T2 is authored against that provisional version
    base_source = PENDING(T1, op 0)
T1's retry policy is exhausted
→ T1 may not be aborted while T2 depends on it,
  because the abort empties T1's body and T2's
  exact base would name a version that no longer
  exists — the record surviving is not enough
→ either T2's reference is re-pointed first
  or the abort waits

new writer W2 allocates device_txn_seq 1
while W1/seq 1 is still unresolved
→ both local records coexist
→ W1 material survives for classification
→ push selector never transmits a W1 record

relay registry holds (v1, h1)
client presents (v2, h2)
→ registered and adopted
operator rolls selection back to (v1, h1)
→ selection pinned
a different v2 build presents (v2, h1)
→ registry says v2 means h2
→ hard mismatch, not silent adoption
the legitimate (v2, h2) build presents again
while pinned
→ schema_upgrade_blocked
operator unpins
→ (v2, h2) may become current again

client cursor below tombstone_floor_seq
→ cursor_below_tombstone_floor
→ client resyncs by snapshot

client cursor exactly at tombstone_floor_seq
holding the purged row as a tombstone
→ incremental pull admitted
→ floor processing drops the tombstone

client leaves W terminal slots unacknowledged
tries to open next fresh writer slot
→ receipt_window_full
acknowledges finalized prefix
→ next slot may proceed

old push passes optimistic fence check
new handshake commits higher fence
old push reaches serialized mutation
→ old push fails

two exact duplicate pushes
both miss optimistic receipt lookup
first commits
second obtains serialization
→ second returns receipt only

old generation push begins
generation N+1 commits
old push reaches serialized mutation
→ old push fails generation recheck

same-fence request is delayed
status queried without new fence
→ demonstrate status is not stable

same trace with a freshly acquired fence
→ prove stable unprocessed result

client backup restored
old pending create U
relay processed historical slot
receipt GC'd
U later hard-purged
→ lineage_uncertain
→ U never auto-recreated

ambiguous old create deliberately recovered
→ new writer
→ new physical row UID

clone A and B
same writer sequence
different txn/hash
A commits
B requests status
→ B becomes writer-diverged

create UID successfully used
row later hard-purged
malformed/stale future create tries same UID
→ creator-row watermark rejects reuse

pull contains restore R
and floor above R's old tombstone_seq
→ restore applied before floor
→ retained fields survive

W1 authors delete R @ H10
W2 authors restore R @ H20
either relay arrival order
    → H20 restore wins
    → no read-set/CAS adjudication
    → same final liveness

terminal LWW transaction loses
winner server_seq lies behind cursor
→ complete shadow already holds winner
→ overlay finalizes with no readback

terminal LWW transaction loses
winner server_seq ahead of cursor
→ ordinary incremental pull delivers winner
→ overlay finalizes correctly

future-HLC transaction N
later pending N+1, N+2
some suffix requests were transmitted
process restarts
fresh fence
atomic suffix restamp
→ causal dependencies remain valid

diff3 pending edit depends on
another provisional local HLC
suffix restamp
→ base reference updated exactly

multi-row transaction
R has been hard-purged
S remains compatible
→ entire old transaction handled together

relay backup restore
E2 field HLC lower than E1
→ E2 snapshot replaces shadow

old E1 receipt after E2 snapshot
→ historical outcome only
→ no E2 state mutation

delayed create response
after hard purge
→ carrier rejected
→ no resurrection

new optional diff3 field
relay field is ABSENT
→ exact-base absent semantics work

equal-HLC contradictory
delete/restore
→ hlc_reuse
→ no arrival-order result

old tombstone
younger tombstone
later winning delete of old tombstone
→ old tombstone_seq unchanged

GC old eligible prefix
→ younger ineligible tombstone survives

GC removes authoritative rows
→ server_seq advances
→ later snapshot has distinct cut

set R.title @ H30 while R is deleted @ H20
    → field register updates
    → liveness unchanged (still deleted @ H20)
    → tombstone_seq / tombstoned_at_server_ms unchanged
    → no liveness_conflict
restore R @ H40
    → live; title is the LWW field winner

GC purge of R ; later set R.title
    → missing-row rejection

conformant client creates an event-log row
buggy client sets a field on that row
    → relay applies the set (ordinary LWW)
    → no append row-class rejection

create C commits; C later deleted and hard-purged
client SQLite restored from backup containing pending create C
same epoch, §3.13 under a fresh fence
    → matching COMMITTED receipt: never replay; overlay dropped;
      snapshot has no C; that is correct
    → matching retryable receipt: intent → inbox;
      drop client-only PENDING edges;
      abort the open slot under the fence; then retire writer
    → no usable receipt: inbox; no automatic second create

inbox: T1 create C(old-C); T2 set Existing.parent_id = old-C
recover(T1) → new logical_intent_id; create C2(new-C)
recover(T2) is unavailable until parent_id is remapped
    → must not write old-C

t0 held H; backup; t1 H authored and commits; t2 restore t0
    → H is held in the restored image
    → inbox; not authored in place

```

### 8.38 Grounded-epoch stamp theorem

No stored attempt names an epoch the relay never confirmed for its writer.

Equivalently: a client whose confirmed epoch is absent holds no authored transaction. Its local writes are accepted and held under §2.12's genesis condition until a fenced handshake supplies the epoch, and are authored only then.

§2.4 fixes an attempt's identity at authoring time, `authored_epoch` included, and nothing re-stamps it afterwards. A push whose `authored_epoch` disagrees with the fence's epoch is refused, so an attempt authored before its writer had an epoch could never be pushed, at any later time, by any repair. §2.3 then blocks every later transaction in that writer's sequence behind it.

The distinction is between a stale fact and an ungrounded one. A client holding an epoch that has since been replaced recovers through §3.18. A client that stamped an attempt with no epoch at all has produced a record with no remedy, which is why the condition is stated over the stamp rather than over the client's current field.

An absent epoch is distinct from a structurally valid one. A client that has never confirmed an epoch holds no authored incarnation of any kind, only held intent, and — after a clone or rollback — inbox material from those holds carrying no `txn_id`.

### 8.39 Grounded-generation stamp theorem

No stored attempt names a schema generation no relay ever issued, and a client held for want of one says so.

Equivalently: a client whose negotiated schema generation is absent holds no authored transaction, and exposes the §7.5 refusal it is held behind.

A push whose generation disagrees with the relay's is refused `schema_generation_changed`, and §3.8 fixes the stamp at authoring, so an attempt naming a generation no relay issued is unpushable for the life of the record and §2.3 blocks the writer's later sequence behind it.

This does not follow from §8.38 and does not imply it. The two stamps are granted by different verdicts of the same handshake — the writer fence supplies the epoch, the schema verdict supplies the generation — and §2.12 requires them read separately, so either may be absent while the other is known. A client may therefore satisfy §8.38 and violate this, or the reverse.

The obligations also differ in what they demand of the client while the hold lasts. An absent epoch is resolved by reaching any relay, so §2.12's rule that held writes are invisible to the application stands. An absent generation need not resolve at all: the remedy is an application upgrade, or an operator unpinning a §7.7 rollback, and the hold can persist for as long as that takes. A client held on schema grounds must therefore surface the refusal it is held behind — `schema_mismatch`, `schema_hash_mismatch`, `schema_upgrade_blocked` — together with the fact that intent is accumulating unsent. Accepting the writes is still required; concealing why they are not moving is not.

### 8.40 Fence-grant liveness theorem

Every §8 obligation above this one is a safety property — something that must never happen. This one is a liveness property, and is labelled so that it is not mistaken for one.

Every advance of a writer's fence is granted to a connection that could, at the instant of the grant, exercise the authority it revokes — or that is performing §3.13's bounded status scan.

Equivalently: the number of times a client holding a writer's current fence can be revoked by a client that never transmits is bounded by that client's already-authored unresolved intent, not by how often it reconnects.

The relay, not merely the conforming client, enforces both finite bounds. A client that stops acknowledging receipts eventually receives `receipt_window_full`; a client that keeps producing retryable revisions for one slot reaches the retryable-receipt ceiling, after which its next correctly chained attempt is the final permitted evaluation for that slot and necessarily terminalizes it — with `protocol_retry_cap_exceeded` if it would otherwise have been retryable again (§3.11).

The relay ceiling is a resource invariant only. Retry policy is client-side and the relay is never told it (§3.20).

The SQLite, worker, transport, and React implementations are treated as refinements of this abstract state machine rather than as the source of its semantics.
