# RFC: Weft Sync Protocol

- **Status:** Informational. [SPEC.md](SPEC.md) is the normative specification.
- **Audience:** Implementers and reviewers.
- **Related artifacts:** Quint model in `quint/`; TypeScript prototype in `proto/`.

This document summarizes the protocol defined in SPEC.md. It does not amend that specification. Where the two disagree, SPEC.md is normative.

---

## Abstract

Weft is a local-first synchronization protocol. Each client owns a typed SQLite database. The relay is application-schema-blind (§1.1, §1.2).

Application reads and writes target the client database. A mutation is durable only when the same client SQLite transaction records the application change and its synchronization intent (§1.1, §7.13). The relay stores current field registers, current row/liveness records, and bounded protocol metadata. It does not interpret application types, merge strategies, or relations (§1.2, §2.14).

The protocol replicates current state. It does not store an application event log (§1.6). Transaction-attempt receipts establish historical outcome only and do not populate current authority (§1.5, §8.10). Clients install current authority only from incremental pull or snapshot (§5.3).

The convergence theorem applies to schema-conformant clients (§1.3, §8.33). The relay independently enforces universal protocol rules: writer fencing (§2.2, §8.4), writer sequencing (§2.3, §8.3), exact-attempt identity (§2.4, §8.2), row liveness (§4.5, §8.23), tombstone floors (§6.9, §8.27), and opaque schema generations (§7.5, §8.30).

---

## 1. Motivation

Existing designs for offline collaborative applications typically fail at least one of the following requirements.

1. **Durable local authority.** Optimistic in-memory writes that roll back when the server disagrees prevent the application from treating client SQLite as authoritative (§1.1, §7.13).
2. **Application-schema independence on the relay.** Requiring a matching server schema for each application field, merge strategy, or immutability declaration couples the relay to the application (§1.2, §7.1).
3. **Bounded history.** Event-sourced synchronization retains every field version, or reconstructs current state from a log the application does not otherwise require (§1.6, §3.11).
4. **Clone- and restore-safe identity.** Copying a client database or restoring a relay backup copies identifiers that the protocol treated as unique (§1.4, §2.1).
5. **Receipt absence is not proof of non-execution.** After lost responses, receipt garbage collection, or restore, the absence of an observed commit does not imply that the attempt never committed (§3.12, §3.15, §8.7).

The protocol addresses that failure model (§1.4) with current-state registers (§1.6), a disposable `writer_id` (§2.1), a `writer_fence` (§2.2), and a separation of historical outcome from current authority (§1.5). The relay stores no application-schema knowledge (§1.2).

---

## 2. Goals

- Client SQLite is the application database. Application reads are local (§7.11). A mutation is durable only when the same client transaction records the application change and its synchronization intent (§1.1, §7.13).
- The relay is application-schema-blind. It stores opaque `table_name`, `field_name`, and `value`, plus universal protocol concepts. Adding an application field does not require a relay schema declaration (§1.2).
- Current authoritative state is a set of registers, not a replay of historical values. Superseded field values may be discarded immediately (§1.6).
- Protocol metadata is bounded. Transaction-attempt receipts exist for retry identity and historical outcome recovery, then are garbage-collected. They are not an application event log (§1.6, §3.11, §8.36).
- The failure model includes lost and duplicated messages, arbitrary delay, process crashes, client-database rollback, client-database cloning, two clones using the same writer, relay restoration from backup, schema upgrades while older sessions remain connected, client physical-clock jumps, and tombstone garbage collection while clients are offline (§1.4).
- Schema-conformant clients converge when the system is quiescent (§8.33). Intent that cannot be proven safe is quarantined (§3.15, §5.19).

## 3. Non-goals

- Enforcing application-schema semantics against an authenticated client that violates them. That would require placing application merge and immutability rules on the relay (§1.3).
- Using `installation_id` as protocol identity. Cloning copies it (§2.1).
- Reconstructing application state from receipts (§1.5, §1.6).
- Treating carrier closure, the absence of a local transmission record, or any client-persisted transmission counter as historical proof of non-execution. Client storage is rollbackable (§2.5, §5.2, §8.34).
- Automatically partitioning one atomic local transaction into a mix of committed, pending, and quarantined operations (§5.19, §8.24).
- Enforcing application retry policy on the relay. Retry limits are client-side (§3.20). The relay enforces resource ceilings only (§3.11).

---

## 4. Architecture

```text
┌─────────────────────────────────────────┐
│  Application                             │
│  typed queries / generated mutators      │
└──────────────────┬──────────────────────┘
                   │ one SQLite txn
┌──────────────────▼──────────────────────┐
│  Client SQLite                           │
│  application tables                      │
│  + relay shadow (_weft_relay_*)          │
│  + pending / held intent                 │
│  + transaction records                   │
└──────────────────┬──────────────────────┘
                   │ handshake / push / pull / snapshot
┌──────────────────▼──────────────────────┐
│  Relay SQLite  (schema-blind)            │
│  fields, rows, scope_state               │
│  writers, bounded attempt receipts       │
│  opaque schema registry + selection      │
└─────────────────────────────────────────┘
```

The databases are not replicas and do not share an application schema (§1.1).

**Client.** Owns typed application tables. Visible state is materialized from relay shadow, still-pending intent, and quarantine presentation (§2.12, §5.9). All normal application reads are served from this database (§7.11).

**Relay.** Stores current field registers, current row/liveness records, scope sequencing, writer fencing, and bounded receipts (§2.14). It implements `create`, `append`, `set`, `delete`, `restore`, HLC comparison, exact-base versions, row liveness, writer ordering, `server_seq`, tombstones, epoch, and opaque schema identity (§1.2, §4). It does not interpret application merge declarations or application immutability (§7.1, §7.2).

**Correctness boundary.** The convergence theorem applies to clients that use the generated mutation layer and follow their local schema (§1.3, §8.33). The relay enforces every universal protocol safety rule against all authenticated clients, including non-conformant ones (§1.2, §1.3).

---

## 5. Identities and clocks

### 5.1 Installation identifier

`installation_id` is diagnostic metadata. No safety property depends on it. A clone copies it. No protocol decision may read it (§2.1).

### 5.2 Writer

Transactions belong to a disposable `writer_id`. A writer belongs to exactly one relay epoch. Its `device_txn_seq` starts at 1 and identifies a protocol writer slot. It is not a local storage key (§2.1, §2.3).

A new writer is created when the epoch changes, writer state is detected to have rolled back, a clone collision is detected, writer lineage becomes uncertain, or the old writer is retired during recovery (§2.1, §3.17, §3.18).

Local transaction storage is keyed by a never-reused `local_txn_record_id`. Re-authoring creates a new local record and a new protocol incarnation for the same retained `logical_intent_id`. Keying storage on `device_txn_seq` would overwrite the previous writer's slot 1 when the new writer allocates its own slot 1 (§2.12).

### 5.3 Fence

Each writer session carries a monotonically increasing `writer_fence`. Acquiring a writer session atomically advances that writer's fence on the relay and revokes mutation authority from every older connection (§2.2, §3.6). An older-fence request may retrieve an existing receipt. It may not create a new state transition (§2.2, §3.4, §8.4).

A handshake that does not request a writer session advances no fence and therefore revokes nothing (§2.2, §3.6).

### 5.4 Epoch

Epoch is learned from the relay. It is not assumed. A newly created writer has no epoch until a fence acquisition returns one (§2.1, §3.6). Local mutations authored before that point would name an epoch the relay never issued and would be permanently refused. They are therefore recorded as accepted-but-unauthored intent and authored once an epoch is known (§2.4, §2.12).

Relay restoration from backup is visible to the protocol. It creates a new authoritative-history epoch (§1.4, §3.5). Versions from different epochs are incomparable (§2.9, §8.19). Epoch replacement installs a new authoritative shadow. It does not merge versions across epochs (§5.16).

### 5.5 Attempt identity

A logical transaction has a `txn_id`. One writer slot may require several semantic attempts (`attempt_no`). The canonical semantic body — `writer_id`, `device_txn_seq`, `txn_id`, `attempt_no`, `authored_epoch`, `authored_schema_generation`, and ops — is hashed. `attempt_hash` is the attempt's identity (§2.4).

```text
(writer_id, device_txn_seq, attempt_no)  binds to at most one hash
```

A retransmission of identical semantic bytes reuses the attempt number. A changed semantic body requires a new attempt number. Transport metadata (access token, fence, `request_id`, timestamps, framing) is excluded from the hash (§2.4, §8.2).

The client persists no transmission history (§2.5). A client-database restore can recover a state in which an already-transmitted attempt appears never to have been sent. Stable historical non-execution is established only by the fenced status procedure of §3.13 (§8.5, §8.34).

### 5.6 Physical rows

```text
row_uid = (creator_writer_id, creator_row_seq)
```

The relay retains `max_created_row_seq` per writer permanently, including after tombstone garbage collection. A purged physical UID cannot be created again (§2.6, §8.8). A `create` or `append` re-authored under a new writer receives a new physical UID from that writer's namespace. Unresolved local references are re-keyed atomically with the recoverable set, or the material is quarantined (§2.7).

### 5.7 HLC

```text
(wall_ms, logical_counter, writer_id)
```

Comparison is tuple comparison in that order. `writer_id` is the deterministic final tiebreak (§2.8, §8.9). Equal HLC plus identical value or liveness state is a duplicate no-op. Equal HLC plus contradictory value or liveness state is `hlc_reuse`. Arrival order does not resolve contradictory equal versions (§2.8, §4.6, §4.11).

The client's `observed_hlc_floor` contains only current-epoch HLCs that the device knows were authoritative or accepted. Queued or rejected provisional stamps do not enter it (§2.11). Emitter uniqueness of `(wall_ms, logical_counter)` for a fixed `writer_id` is not a universal invariant: clock repair (§6.3), database cloning, and database rollback violate it (§1.4, §2.8). The protocol rejection for a reused contradictory pair is `hlc_reuse` (§2.8).

---

## 6. Relay storage

Relay relations are defined in §2.14.

| Relation | Contents |
|---|---|
| `fields` | Current field register: value, HLC, `server_seq` |
| `rows` | Current row record: class, liveness, tombstone, `server_seq` |
| `scope_state` | Epoch, `server_seq`, tombstone floor, current schema selection |
| `schema_versions` | Append-only registry: `schema_version` → `schema_hash`. Not rewritten. Not garbage-collected while the scope exists (§7.5). |
| `writers` | Fence, sequence, open-slot binding, creator-row watermark |
| `txn_attempt_receipts` | Bounded historical attempt outcomes |

Field absence is a distinct register state. `ABSENT`, `PRESENT(NULL)`, and `PRESENT("")` are not interchangeable (§2.10).

`server_seq` is the total order of authoritative current-state commits within one epoch. A transaction that changes no current-state register does not allocate a `server_seq` (§4.1, §8.31). A tombstone garbage-collection transaction that purges one or more rows does allocate one, because the authoritative set changed (§4.2).

Receipts are bounded by protocol constants, not by application retry policy (§2.14, §3.11, §8.36):

```text
at most W × (R + 1) + R  detailed receipts per writer
```

`R = MAX_RETRYABLE_RECEIPTS_PER_SLOT` is a relay resource ceiling on retryable receipts for one open slot. `W = MAX_UNACKED_TERMINAL_SLOTS_PER_WRITER` is the unacknowledged terminal-slot window (§3.11). A conforming client stops on its durable `CLIENT_RETRY_LIMIT` and sends an explicit abort before the relay ceiling is reached (§3.19, §3.20).

---

## 7. Linearization and transaction slots

Every relay operation that can change synchronized field or row state, receipt state, `processed_txn_seq`, fence or writer status, schema generation, epoch, or the tombstone floor serializes through one write-linearization boundary (§3.1, §8.1). The normative SQLite implementation is equivalent to `BEGIN IMMEDIATE`. Authorization checks are re-read after write serialization has been obtained (§3.1).

A state-changing push authenticates, re-reads scope and writer state, looks up the exact attempt receipt, checks fence, epoch, schema generation, writer sequence, slot identity, attempt progression, and the retryable-receipt ceiling, simulates every op transaction-locally, allocates `server_seq` only if an authoritative register changes, and commits (§3.2).

Exact duplicate requests have one linearization point. The request that obtains serialization second repeats the receipt lookup, finds the stored matching receipt, and returns it. It does not re-execute domain mutation (§3.3, §8.2).

### 7.1 Slot states

```text
UNPROCESSED → RETRYABLE → TERMINAL
                  ↘ DIVERGED
```

`TERMINAL` is absorbing (§3.9, §8.12). `processed_txn_seq` is the greatest contiguous terminal transaction slot. Slot N+1 is not eligible until N is terminal (§2.3, §3.10, §8.3). Transactions from different writers may commit in any order (§2.3).

The next nonterminal slot binds to one `txn_id` when its first relay-evaluated attempt produces a retryable outcome. Every later relay-evaluated attempt for that slot must present that `txn_id` and `open_latest_attempt_no + 1` (§3.8, §8.35). A different `txn_id` or a number that is not the slot's successor creates no receipt and no state transition. Two clones cannot occupy one slot with different semantic transactions. Two retry branches cannot both become valid successors of one evaluated attempt (§3.8, §8.13).

### 7.2 Outcomes and non-outcomes

An outcome is retryable only when another semantic attempt in the same writer slot could repair the condition (§3.10):

- `merge_required` — rebase onto the current exact version (§4.9)
- `clock_skew` — repair the clock and re-stamp (§6.1–§6.5)
- `stamp_too_low` — re-emit above the current version (§4.7)

Terminal outcomes: committed, permanently rejected (`liveness_conflict` (§4.5), `hlc_reuse` (§2.8), universal protocol-rule rejections, `protocol_retry_cap_exceeded` (§3.11)), or explicitly aborted (§3.19).

The following are not outcomes. They create no receipt, do not advance `processed_txn_seq`, and do not change the open-slot binding: stale fence, schema or epoch mismatch, `missing_predecessor`, `attempt_identity_conflict`, `slot_identity_conflict`, `invalid_attempt_progression`, `receipt_window_full`, and authentication failure (§3.10).

A liveness conflict is a deterministic adjudication against authoritative state. Re-sending the same attempt cannot satisfy `expected_register_hlc`. The relay stores a terminal rejection and advances `processed_txn_seq`. The client reconciles the complete logical transaction at transaction granularity (§3.10, §5.19).

### 7.3 Status classification

Absence of a currently stored receipt does not prove that an attempt will never execute (§3.12). Unresolved local intent is classified as:

| Class | Condition | Automatic re-authoring |
|---|---|---|
| `PROVEN_UNPROCESSED` | A new fence is acquired inside the paused status procedure of §3.13, and status under that fence shows no matching receipt, no foreign slot identity, and a non-terminal slot | Permitted after writer retirement (§3.7, §3.17) |
| `PROVEN_FOREIGN` | Retained receipt data proves the slot was occupied by a different semantic transaction identity (§3.14) | Permitted after writer retirement (§3.7, §3.17) |
| `HISTORICALLY_AMBIGUOUS` | Retained evidence is insufficient: receipt garbage collection, client restore behind `acknowledged_receipt_seq`, or epoch replacement without a matching receipt (§3.15, §8.7) | Not permitted (§3.16) |

`PROVEN_UNPROCESSED` is fence-scoped. The newly acquired fence is strictly greater than every fence previously issued for that writer, so every earlier transmitted copy is unable to create a state transition (§3.4, §3.13, §8.5). A client-local transmission record is not admissible evidence (§2.5, §8.34).

---

## 8. Mutation semantics

Operations are universal protocol primitives. A schema-conformant client selects the primitive required by its local schema (§1.3, §7.2).

| Operation | Relay semantics |
|---|---|
| `create` | Establishes a mutable row in the pushing writer's creation namespace (§4.3, §2.6) |
| `append` | Establishes a row of class `append`. Subsequent `set`, `delete`, and `restore` are rejected (§4.4) |
| `set` (ordinary LWW) | After liveness validation, the greater HLC replaces the field register (§4.6) |
| `set` (exact-base) | Conditional successor: current state must match the named `ABSENT` or `PRESENT(base_hlc, base_hash)` (§4.7) |
| `delete` / `restore` | Last-writer-wins writes to the row liveness register. They carry no expected register (§4.11–§4.14) |

Every `set` against an existing mutable row carries `expected_register_hlc`. The relay requires that the row exist, have class `row`, be currently live, and that `expected_register_hlc` equal the current `liveness_hlc` (§4.5, §8.23). A field write whose expected register is stale cannot execute across a delete, a restore, or a delete/restore cycle.

Exact-base is the primitive a schema-conformant client emits for fields declared `diff3` (§7.2). The relay treats it as a generic conditional successor (§4.7). Ancestry requires HLC and hash equality, so the sequence `A@10 → B@20 → A@30` cannot satisfy a base of `A@10` (§4.8, §8.22). Failed ancestry stores a retryable `merge_required` receipt containing the current exact field state (§4.9). The client performs an absence-aware three-way merge, records the current exact version as the new ancestor, emits a new HLC above that version, and creates another semantic attempt. Each pending exact-base edit retains its own ancestor: if T1 was authored as `A → B` and T2 as `B → C`, and T1 is later rebased to `M`, T2 merges `diff3(B, C, M)` (§4.10).

A semantic attempt is simulated as one atomic transaction. The relay does not partially apply an attempt (§4.16).

---

## 9. Synchronization and reconciliation

### 9.1 Carriers

Handshake establishes a `session_id`. Each request has a `request_id`. The client admits a response only when `response.session_id` equals the current session and `request_id` is still the outstanding request for that protocol phase. Responses for an old session, a superseded request, an old resync, or an already-reconciled attempt are discarded before payload interpretation (§5.1, §8.11).

Carrier closure is a client response-admission rule. It does not prove that a previously transmitted request cannot still execute (§5.2). That proof is provided by writer fencing (§3.13).

### 9.2 Outcome and authority

```text
receipts           establish historical outcome only
pull / snapshot    establish current authority only
```

This separation is absolute (§1.5, §5.3, §8.10).

If a realtime socket is used, it may carry hints (`latest_server_seq_hint`, epoch, schema generation). Those hints cause a pull. They do not install authoritative row or field state (§5.3).

A client's relay shadow is complete for its cursor: if it has installed authoritative current state through sequence `C`, then for every current record whose latest `server_seq ≤ C` the shadow holds that record's authoritative state, subject to tombstone-floor and snapshot-replacement rules (§5.4, §8.21). Incremental pull therefore names no keys, and the protocol defines no current-state point read. A storage model with partial subscriptions, lazy field materialization, or shadow eviction requires explicit point reads and a restated completeness invariant (§5.4).

A terminal receipt carries `outcome_server_seq`, the relay `server_seq` at evaluation time. The corresponding local overlay remains unresolved until an admitted pull or snapshot has advanced the cursor to at least that sequence (§5.5). Completeness is relative to the client's cursor, not to the relay head. A committed transaction whose candidate lost allocated no sequence (§4.1); the winning record may have `server_seq` greater than the client's cursor. Reaching `outcome_server_seq` is what installs that winner (§5.5, §8.21).

### 9.3 Session order

The normal session order is defined in §5.6:

```text
HANDSHAKE
  → acquire writer fence, if exercising or verifying writer authority
  → resolve outstanding transaction status
  → pull or snapshot current state
  → finalize resolved transactions
  → reconcile known-nonterminal transactions
  → push earliest current-writer slot
  → resolve outcome
  → pull current state when required
  → repeat
```

The trailing pull is not issued on every loop iteration. It is issued when at least one of the following holds: an unsettled transaction requires the cursor for finalization or retryable repair; the client has evidence its cursor is behind a reported relay head; or a bounded interval has elapsed since the last pull (§5.6).

The interval is required. Advance notification is best-effort. A transport need not provide a relay-initiated message. A session is not replaced periodically. A client that is current, holds no unsettled transaction, and never pulls again does not observe other writers' subsequent commits, and its cursor may fall below the tombstone floor (§5.6, §6.6).

Advance notification is level-triggered, carries no payload, and is best-effort. It is owed only when `server_seq` advances. It reduces the delay imposed by the interval. It does not replace the interval (§5.22).

### 9.4 Pull and snapshot

A pull request names `session_id`, `request_id`, epoch, schema generation, and `from_seq`. The relay opens one SQLite read transaction and captures `through_seq`, `tombstone_floor_seq`, epoch, and schema generation from that snapshot (§5.7, §8.14). If `from_seq < tombstone_floor_seq`, the relay returns `cursor_below_tombstone_floor` and no records; the client must resync by snapshot (§5.7, §5.13). Otherwise the response contains current field and row records with `from_seq < server_seq ≤ through_seq`.

The client admits a pull only when session, request, epoch, generation, and `from_seq == last_server_seq` all match (§5.8). An admitted pull is applied in one client SQLite transaction: incoming field records, then incoming row records, then tombstone-floor processing against the post-pull shadow, then transaction-granular reconciliation, then `last_server_seq = through_seq` (§5.9, §8.15). No observer sees an intermediate state. Floor processing occurs after row and field application so that a restore in the same cut is installed before the old tombstone generation is evaluated against the floor (§5.10, §6.10, §8.16). Same-epoch field records are applied by HLC (§5.11); same-epoch row records are applied as one metadata bundle versioned by `row.server_seq` (§5.12).

A snapshot is authoritative set replacement. The client constructs the next shadow as the exact authoritative set represented by the snapshot and reconciles local intent against that set (§5.13, §5.14, §8.17). Snapshot absence is authoritative, except that a never-processed pending local create remains visible over an absent relay shadow (§5.15, §8.18).

A snapshot in a new epoch does not compare HLC or `row.server_seq` values against the abandoned shadow. The previous shadow is discarded as authority (§5.16, §8.19). An old-epoch receipt may establish historical outcome if it survived restoration. It must not modify the new-epoch shadow (§5.17).

### 9.5 Transaction-granular reconciliation

Local reconciliation operates on complete writer transaction slots (§5.19, §8.24). If transaction T contains `set R.title` and `set S.status`, and after the next admitted pull R has a liveness conflict while S remains compatible, T is not partitioned into a quarantined R and a still-pending S. The complete logical transaction receives one reconciliation decision.

Two cases must not be conflated (§5.19):

1. **Pre-transmission prediction.** T is `PROVEN_UNPROCESSED` and admitted current state shows that T would conflict. The client does not transmit T. It sends an explicit abort for the still-open writer slot (§3.19) and quarantines T.
2. **Post-adjudication.** The relay has already stored a terminal `liveness_conflict` receipt (§3.10). The slot is already closed. No abort is sent. T is quarantined.

A later user or application repair may construct a new transaction containing a subset of the original intent. The original atomic transaction is not fragmented automatically (§5.19). A retryable condition such as exact-base rebase also applies to the complete transaction slot (§5.20).

---

## 10. Recovery, clocks, and tombstones

### 10.1 Accepted-but-unauthored intent

Four conditions pause authoring without refusing the local write: clock-skew suffix repair (§6.2), writer migration (§3.17), blocked clock (§6.3), and the genesis condition (the client has never been told the epoch or the schema generation) (§2.1, §7.5). The domain change and the intent commit in the same client transaction (§7.13). The semantic attempt is authored when authoring resumes (§2.12).

Being offline is not one of these conditions. Once a client knows an epoch, an offline client authors normally and retains attempts in the outbox (§2.12).

Row identity is allocated at hold time when the writer is already created. Writer migration is the exception: the replacement `writer_id` is not yet known, so a held `create` cannot pre-allocate `row_uid` and becomes visible when authored under the new writer (§2.12, §2.6).

### 10.2 Same-epoch writer divergence

For automatically recoverable `PROVEN_UNPROCESSED` or `PROVEN_FOREIGN` intent the client pauses transmission and authoring, acquires a new fence inside that paused procedure, classifies unresolved slots, retires the old writer under that fence (§3.7), obtains current authoritative state, creates a new writer, and re-authors only recoverable intent (§3.17). `HISTORICALLY_AMBIGUOUS` intent is excluded (§3.15, §3.16).

### 10.3 Epoch-replacement recovery

An old writer is invalid in a new epoch. Absence of a matching receipt after epoch replacement does not prove non-execution in the abandoned history (§3.18, §8.34). The client installs the replacement-epoch snapshot (§5.16), quarantines historically ambiguous intent, creates a new writer, and re-authors only intent whose retained historical outcome or other non-rollbackable evidence proves that the old semantic transaction did not commit. Re-authored creates receive new physical UIDs (§2.7, §3.18).

### 10.4 Clock repair

The relay rejects an HLC whose wall component is more than `SKEW_THRESHOLD` ahead of trusted relay time and stores a retryable `clock_skew` receipt (§6.1, §3.10). The client pauses transmission and authoring, acquires a new fence inside that paused procedure, resolves the earliest nonterminal slot (§6.2), and rewrites the unresolved suffix in causal transaction order inside one local SQLite transaction, including `PENDING` dependency HLC references (§6.4, §2.13, §8.25). Rejected provisional stamps do not advance `observed_hlc_floor` (§2.11, §6.3). Suffix transactions rewritten only because they depended on the provisional HLC sequence do not consume a skew-retry allowance of their own (§6.5).

If `observed_hlc_floor.wall` is already greater than `relay_time + SKEW_THRESHOLD`, any strictly greater correction would itself be rejected. Authoring pauses. Local writes are accepted and held unauthored. That condition has no bounded duration (§6.3, §2.12).

### 10.5 Tombstones

Client HLC orders delete versus restore. It does not measure tombstone lifetime (§6.6). A winning live-to-deleted transition records `tombstone_seq` equal to the transaction's `server_seq` and `tombstoned_at_server_ms` from relay-controlled safe time (§4.12, §6.7). A later winning delete while already deleted may update `liveness.hlc` and `row.server_seq`. It must not change `tombstone_seq` or `tombstoned_at_server_ms` (§4.13, §8.26). Restore clears the tombstone generation (§4.14). A later delete creates a new generation.

Garbage collection is a prefix sweep of current tombstone generations (§6.8, §8.27). Clock uncertainty may retain data longer than the configured age. It must not shorten the promised tombstone lifetime (§6.6, §8.28). After a purge that removes one or more rows, `scope.server_seq` advances once (§4.2) and `tombstone_floor_seq` is installed in the same transaction (§6.8). Within one epoch, every surviving current tombstone has `tombstone_seq > tombstone_floor_seq` (§6.9). Client floor processing uses tombstone generation, not mutable `row.server_seq` (§6.10).

A delayed pre-purge carrier cannot recreate a hard-purged row: old carriers are rejected before payload interpretation, receipts never populate current shadow, superseded pull and snapshot carriers are ignored, and snapshots replace the authoritative set (§5.18, §8.20).

---

## 11. Schema

The client schema determines tables, fields, value types, relations, merge declarations (`lww`, `diff3`, `immutable`), application immutability, indexes, and generated mutators. The relay stores no interpreted copy (§7.1, §7.2).

Once released, an existing synchronized field's wire contract is immutable. Rename, wire-codec change, merge-strategy change, or incompatible semantic reinterpretation requires a new field identity (§7.3).

The relay stores opaque schema fencing in two structures (§2.14, §7.5):

1. **Registry** (`schema_versions`): append-only `schema_version → schema_hash`. A released version is never rebound, including after operator rollback and after relay restoration from backup (§7.5, §7.7).
2. **Current selection** (`scope_state`): `schema_hash`, `schema_version`, `schema_generation`, `schema_selection_pinned`.

Handshake adopts a higher unpinned version, registers the pair if new, and increments `schema_generation`. A lower version is a schema mismatch. A presented `(version, hash)` that contradicts the registry is a hard mismatch regardless of the current selection (§7.5). Operator rollback changes only the current selection, increments `schema_generation`, and sets `schema_selection_pinned`. While pinned, a handshake presenting a higher version receives `schema_upgrade_blocked`. `schema_generation` never decreases (§7.7).

`authored_schema_generation` is fixed into the attempt at authoring time (§2.4). An attempt naming a generation the relay never issued is refused for the life of that attempt. A new attempt may execute only when that generation is still current inside the serialized relay mutation transaction (§7.6, §8.30). Local mutations by a client that has never been told a generation are held as accepted-but-unauthored intent (§2.12, §7.5).

Schema-identity acceptance and writer-fence acquisition are independent handshake outcomes. A client whose schema identity is refused may still acquire a fence for status classification (§3.13) and writer retirement (§3.7, §7.6).

---

## 12. Invariants

§8 is the theorem index. The Quint model in `quint/` checks the theorems that are expressible as state properties. `quint/README.md` records which theorems require a different proof shape.

Safety properties:

1. **Mutation linearization (§8.1).** Fence, generation, epoch, slot identity, attempt progression, and receipt-window admission are re-read after write serialization (§3.1, §3.2).
2. **Duplicate-attempt identity (§8.2).** The first evaluation of `(writer, seq, attempt_no)` with hash H stores one outcome. An exact duplicate returns that outcome. A different hash is an identity conflict and creates no state transition (§3.3, §3.8).
3. **Writer causal order (§8.3).** For a fixed `(scope, epoch, writer_id)`, `processed_txn_seq` advances one contiguous terminal slot at a time. A later writer transaction cannot execute first (§2.3, §3.10).
4. **Writer fence (§8.4).** After fence F+1 commits, a request carrying fence ≤ F cannot create a new relay transaction outcome. Existing receipts remain queryable (§2.2, §3.4).
5. **Stable unprocessed (§8.5).** A possibly transmitted attempt is `PROVEN_UNPROCESSED` only under a fence freshly acquired inside §3.13. No client-local transmission record can establish this property (§2.5, §8.34).
6. **Outcome/state separation (§8.10).** Receipts establish historical outcome only. Pull and snapshot establish current authority only. A receipt cannot populate current relay shadow (§1.5, §5.3).
7. **Carrier admission (§8.11).** A response from an old session, superseded request, old resync, older attempt, or closed transaction carrier cannot alter synchronized client state, because carrier validity is checked before payload interpretation (§5.1).
8. **Physical-row non-reuse (§8.8).** `max_created_row_seq` ensures a successfully created physical UID cannot be created again after deletion or hard purge (§2.6).
9. **Epoch isolation (§8.19).** After epoch E2 shadow is installed, E1 HLC, E1 `row.server_seq`, and E1 receipt payload cannot modify E2 relay shadow (§2.9, §5.16).
10. **Shadow completeness (§8.21).** Incremental pull is defined by cursor, not by an explicit key set (§5.4).
11. **Transaction-granular reconciliation (§8.24).** A local transaction is not automatically partitioned into a mix of pending, quarantined, and discarded operations (§5.19).
12. **Quiescent convergence (§8.33).** Within one current epoch and schema generation, once all retryable writer slots have terminalized, all explicitly recoverable conflicts have been resolved or remain intentionally quarantined, no new mutations occur, and every clean schema-conformant client has refreshed through the same relay sequence, all clean clients expose identical synchronized state. Historically ambiguous and quarantined material is outside that equality.

§8.40 is a liveness property. A fence is granted only to a connection that can, at the instant of the grant, exercise the authority it revokes, or that is performing the bounded status scan of §3.13. The number of times a client holding a writer's current fence can be revoked by a client that never transmits is bounded by that client's already-authored unresolved intent.

---

## 13. Alternatives considered

**Event log on the relay.** Preserves historical outcome at the cost of unbounded storage and a second application of every operation on every replica. This protocol stores current registers and retains historical outcome only while receipts remain (§1.6, §3.11). After receipt garbage collection, unprovable intent is `HISTORICALLY_AMBIGUOUS` and is quarantined (§3.15, §8.7). It is not reconstructed.

**Application schema on the relay.** Would permit the relay to reject a client that treats a `diff3` field as ordinary LWW or that mutates an application-immutable field. Rejected: every new application field would require a relay schema change, and the threat model already includes an authenticated malicious peer. Convergence is stated for schema-conformant clients (§1.2, §1.3).

**`installation_id` as writer identity.** A clone or restore copies `installation_id`, so it does not distinguish the failure it would be used to detect. Protocol identity is `writer_id`, fence, writer sequence, receipt identity, and epoch (§2.1).

**Optimistic in-memory overlay with rollback.** Conflicts with client SQLite as the durable application store. The protocol accepts the write locally, holds or authors intent in the same transaction, and reconciles by quarantine or re-authoring (§1.1, §2.12, §7.13). Application rows are not deleted in order to undo a rejected attempt.

**Client-persisted transmission history.** A restore can recover a state in which an already-transmitted attempt appears never to have been sent. The fenced status procedure of §3.13 is the only rollback-proof proof of non-execution (§2.5, §8.34).

**Installing authoritative rows from a socket hint channel.** Would couple current-state admission to a lossy, reorderable, best-effort channel. Hints cause a pull. Pull and snapshot remain the only current-state carriers (§5.3, §5.22).

**Automatic per-row or per-op partition on conflict.** Would violate the atomicity of the semantic attempt (§4.16, §5.19, §8.24). Reapplication is a new transaction constructed by the user or the application.

---

## 14. Implementation notes

- Generated mutators are the intended client mutation surface. They allocate physical row UID, HLC, and writer slot as required, persist intent, and commit the application change and synchronization metadata in one SQLite transaction (§7.1, §7.13).
- Visible rows are the live relay shadow plus still-pending overlay. Generated queries filter on current visible liveness (§7.11). Conflict-management APIs may inspect deleted and quarantined local material.
- `diff3` merge may produce conflict markers in application-visible text. That is a client merge result, not a relay type (§4.10, §7.2).
- Formal coverage is in `quint/` (`weft.qnt`, `weft_tests.qnt`). Prototype coverage is in `proto/`. Neither document supersedes SPEC.md. Required adversarial traces are listed in §8.37.

---

## 15. Document status

This RFC does not amend the protocol. If this document and SPEC.md disagree, SPEC.md is normative.

Section numbers in SPEC.md are stable. Retracted sections retain their numbers. Normative citations in this document use SPEC.md section numbers (`§3.13`, `§5.4`, `§8.33`).
