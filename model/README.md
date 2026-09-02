# Weft Sync Protocol - Quint model of SPEC.md §2-§6 and §7.1-§7.7

A formal model of the Weft synchronization protocol: protocol identities and
clocks (§2), relay linearization and transaction recovery (§3), mutation
semantics (§4), synchronization carriers and client reconciliation (§5),
clock recovery and tombstones (§6), and the schema lifecycle (§7.1-§7.7).

The spec gaps found while building this, and the decision taken at each one,
have been folded into `SPEC.md` itself.

The `§8 Formal invariants` section of `weft.qnt` is a complete index of
`SPEC.md` §8: one `thm_8_N` per theorem the model verifies, and a comment for
each one it cannot, saying why and what would verify it instead.

## Files

| File | Contents |
|---|---|
| `weft_types.qnt` | Types, canonical encodings, and the *pure* protocol semantics: HLC comparison, op simulation, the serialized relay push path, pull/snapshot reads, client carrier application, tombstone GC. No state variables. |
| `weft.qnt` | State, network, actions, invariants, coverage witnesses, and the `weftSmall` instance. |
| `weft_tests.qnt` | Deterministic scenario runs, one per spec behaviour. |
| `basicSpells.qnt` | Community standard library, vendored from `informalsystems/quint` (`examples/spells`). Quint has no package registry, so spells are copied in. |
| `check.sh` | The whole suite in one command. Exits non-zero on failure. |

## Running

Quint has no built-in suite runner - `quint test` covers the scripted runs,
but invariants are checked by `quint run` one configuration at a time. The
whole suite is therefore a script:

```sh
./check.sh              # typecheck + scenario runs + invariants + mutation
./check.sh quick        # typecheck + scenario runs only
./check.sh vacuity      # which §8 theorem antecedents are reached
./check.sh mutation     # inject the §8.1 defect; require detection
./check.sh soak         # long unattended run over the deep relations
./check.sh all          # everything

SAMPLES=800 STEPS=150 SEEDS="5 13 29 47" ./check.sh   # turn it up
CHECK_LOG=run1.log ./check.sh                          # keep the transcript
```

It exits non-zero on any failure, so it works as a CI gate. Every run writes
its full output to `check.log` (override with `CHECK_LOG`), because the
failures worth having are the rare ones - a seed that violates an invariant
once in a long soak is worth keeping, and scrollback is not a record.

Run `./check.sh all` before trusting a result. Two of its modes are there to
catch the failure that a green invariant run cannot: **vacuity** distinguishes
"the invariants hold" from "the invariants were never tested", and **mutation**
injects a real defect and requires the theorems to catch it - a clean result
in that mode is a failure, not a pass.

The individual commands, if you need one in isolation:

```sh
quint typecheck weft.qnt
quint test weft_tests.qnt
quint run weft.qnt --main=weftSmall --invariant=allTheorems \
  --step=stepConflict --max-steps=100 --max-samples=800
```

**Theorems vs witnesses.** The `thm_8_N` definitions are world properties -
universally quantified over every reachable state of every simulated trace.
The `run`s in `weft_tests.qnt` are reachability witnesses: they show the
interesting situations are reachable and that the model behaves correctly in
them, which is what keeps an invariant from passing vacuously. Neither
substitutes for the other.

**Check for vacuity before trusting a green run.** Every `thm_8_N` has a
`w_ante_8_N` witness for the situation it constrains; a theorem whose
antecedent is never reached passes for free.

```sh
quint run weft.qnt --main=weftSmall --invariant=allTheorems \
  --witnesses w_ante_8_2 w_ante_8_5 w_ante_8_25 ... --max-samples=800
```

Run it under **both** step relations: the data-plane theorems are reached
only under `stepBenign`, the recovery theorems only under the full `step`.
Some antecedents are not reached by random search at all - those theorems
rest entirely on their scripted witnesses. Measure rather than assume; the
numbers move whenever a guard, parameter or encoding changes.

### Focused step relations

Some theorems need a long, specific causal chain that random search almost
never assembles when thirty actions compete at every step. Each such family
gets a step relation containing only the actions on its path:

| Relation | Reaches |
|---|---|
| `stepLinearize` | authority re-read across the pre-lock/commit boundary - §8.1 (see mutation mode) |
| `stepConflict` | the exact-base race - §8.13, §8.25, §8.35, §8.36 |
| `stepRecovery` | fenced status scan, writer rotation, inbox recovery - §8.5, §8.18, §2.12 |
| `stepTombstone` | delete and GC - §8.20, §8.26, §8.27 |
| `stepQuarantine` | terminal rejection finalized into quarantine - §8.24 |
| `stepClientTxn` | G26 client transactions: authoring-gate races, held intent, intra-attempt rebase |

These add no behaviour. Every action in them is also in `step`, so every
reachable state is reachable under `step`; they only change which states get
sampled. The full relation is still what the invariants must hold under, and
`check.sh` runs both.

Each family needs its own relation - combining them undoes the gain. Adding
deletes to `stepConflict` dropped §8.35 from roughly two-thirds of traces
back to one percent.

One of them also needs help beyond the relation: the tombstone chain is
several times longer than the others, so it runs at a depth multiple.

`stepQuarantine` is the one relation that uses test scaffolding. §8.24 needs
a *terminal rejection* that then finalizes into quarantine. A concurrent
delete no longer terminalizes a pending `set` (field writes are independent
of liveness). The remaining race is a `set` whose target is hard-purged
before evaluation, which is the existing missing-row rejection. Assembling
that from modelled GC is a long chain, so the relation supplies
`tsRacePurgeContendedRow`.

That is a shortcut, not a short circuit. The scaffolding removes a row some
client already has a pending set for, as §4.12/§6.8 specify after TTL; the
relay state it produces is one a conforming concurrent writer plus GC could
have produced. Everything after it runs through the real code - the relay
evaluates the stale set and returns terminal `missing_row`, the client
admits it, and §5.5's finalization quarantines the whole transaction.
Nothing sets a transaction's state directly, which is what would make §8.24
circular.

Random search does not reach it at all. `w_ante_8_24` read 0 of 6000 traces
across twelve seeds, and 0 again at three times the depth, while its sibling
`w_missing_row` held 5 to 8 percent in the same runs. A receipt carrying that
outcome takes one relay push; carrying it into `TxQuarantined` takes a second
full round trip after the scaffolded purge, on top of the create, send, admit
and pull that make the row known locally. That chain is longer than anything
else on the relation assembles by chance.

Its scripted runs (`setAfterHardPurgeIsMissingRowTest`, `atomicMultiOpTest`,
`doomedTransactionAbortedBeforeSendTest`) are therefore the only coverage,
not merely the primary coverage. `check.sh` lists it among the antecedents
expected to read 0%.

Simulation samples traces rather than exhausting them, so a clean run is
evidence, not proof.

## How the model is set up

**The relay write path is one atomic action** in the default relations, which
is §3.1's single write-linearization boundary.

`stepLinearize` splits it, because fusing the two phases makes §8.1
unverifiable rather than verified: with no interleaving point, a stale
authorization is unrepresentable and the theorem holds by construction. The
authorizing reads §8.1 enumerates - fence, status, epoch, schema generation,
writer sequence, slot identity, predecessor relation, retry budget, receipt
window - are gathered into an `Auth` value that the commit takes as a
parameter. `relayPreparePush` captures it before the lock; `relayCommitPush`
re-reads it; `tsRelayCommitStale` deliberately uses the captured snapshot and
the theorems go false, which is what shows the re-read is load-bearing rather
than assumed. `staleAuthorityIsDetectedTest` asserts exactly that.

Worth being precise about what carries §8.1, because it is easy to overstate.
Both *correct* commit paths re-read current state, so on either of them
`thm_8_1` is true by construction and splitting the phases does not by itself
make it falsifiable. The force of the theorem comes entirely from the
deliberately stale path: `./check.sh mutation` drives `stepStale` and requires
the theorems to CATCH it. A clean result there is a failure, not a pass.

What stays out of model is whether the implementation's SQL really re-reads.
`authorityRereadOnCommitTest` is the shape the concurrency test needs.

**The network is a set of messages that is never pruned.** Delivering a
message models arrival; delivering it twice models duplication (§3.3);
never delivering it models loss; delivering it late models arbitrary delay.
That covers the transport half of §1.4 without extra machinery.

**`attempt_hash` is a content-addressed integer.** Two structurally equal
canonical bodies intern to the same id and different ones never do, which is
the collision-free canonical hash §2.4 assumes - and it sidesteps that
section's recursive definition (§2.4 records why the canonical encoding is flat).

**Client-only state cannot leak onto the wire.** §2.13's `base_source` lives
beside the transaction, not in `Body`, which is what gets hashed and
transmitted. The type system enforces "these references never go on the
wire".

**Ghost state is bookkeeping, not protocol.** `ghost` supplies fresh ids and
carries invariant witnesses (purged UIDs, fence high-water marks,
`PROVEN_UNPROCESSED` proofs).

**Test scaffolding is marked `ts*` and unreachable from `step`.** These stand
in for a concurrent conforming writer, so a scenario can set up relay state
in one move instead of driving a second client through a full session. Each
maintains the relay's own invariants.

## Outcome classification

An outcome is retryable exactly when another attempt *in the same logical
writer slot* could repair it:

| Retryable | Repaired by |
|---|---|
| `merge_required` (§4.9) | rebasing onto the current exact version |
| `clock_skew` (§6.1-6.5) | repairing the clock and re-stamping |
| `stamp_too_low` (§4.7) | re-emitting above the current version |

Everything else is terminal. In particular `hlc_reuse`, `missing_row`, and
`protocol_retry_cap_exceeded` are deterministic adjudications against
authoritative state: the relay stores a terminal rejection, advances
`processed_txn_seq`, and no abort is needed to close the slot. §3.10 lists
both sets exhaustively.

Only these three count toward a slot's `open_retryable_count`, and they count
together, so alternating between them cannot evade the ceiling below.

## Schema identity: registry vs selection

`schema_version` is an identity, not an ordering hint, so the relay keeps two
separate things (§2.14, §7.5, §7.7):

| | Contents |
|---|---|
| **registry** | append-only, immutable `version -> hash` bindings. Never rewritten, never GC'd while the scope exists. |
| **selection** | the current version/hash/generation, plus a pin. |

Presenting a hash that disagrees with a version's registered binding is
always a hard mismatch, whatever is currently selected. A §7.7 rollback
changes only the selection, must reference an already registered pair, and
**pins** it - so no reconnecting client can silently undo it. Explicit
operator unpin restores automatic advancement, after which the registry
still applies.

Blindness is preserved: these are opaque identities, retained the way writer
watermarks are, and the relay still has no idea what either schema contains.

## Two separate retry limits

| | Owner | Purpose |
|---|---|---|
| `CLIENT_RETRY_LIMIT` | client, durable | application-configured policy; governs normal behaviour. The relay is never told it. |
| `R` = `MAX_RETRYABLE_RECEIPTS_PER_SLOT` | relay, protocol constant | bounded protocol metadata against a buggy or malicious authenticated client. Set far above any sane client policy. |

A conforming client stops on its own counters and sends an explicit abort
chained from the relay-bound attempt, and never approaches `R`.

The ceiling does not *refuse* the attempt that reaches it - that would
discard an attempt that might finally resolve the merge. Once a slot holds
`R` retryable receipts, the next correctly chained attempt is the final
permitted evaluation: it runs normally, and only a would-be-retryable result
is converted into a terminal `protocol_retry_cap_exceeded`. A slot therefore
holds at most `R` retryable receipts plus one terminal, restoring §3.11's
`W*(R+1) + R` per-writer bound. See §3.20 for the client policy and §3.11 for the ceiling.

## Parameters

Two instances. `weftSmall` is the general one; `weftTiny` is a
deliberately smaller instance intended for exhaustive checking.

A caution on that last one: **exhaustive checking does not currently
terminate**, at any size. The state has monotone counters (`nextTxn`,
`nextRequest`, …), append-only ghost sets, whole relay and client backups
embedded in ghost state, and a network that is never pruned - so two
otherwise-identical states differ because a counter ticked, and the space is
infinite. A TLC run sits around depth 11 with the queue growing rather than
shrinking. Making it exhaustible needs a different model: bounded in-flight
messages, bounded ghost state, content-derived rather than monotone ids. That
model would verify strictly less than this one, since pruning messages costs
the "arbitrarily delayed" property of §1.4.

`weftSmall` instantiates `CLIENT_RETRY_LIMIT` = 2 and R = 3, deliberately
distinct so both paths are reachable: a conforming client aborts after two
repairs, and only a client ignoring its policy reaches the ceiling. A real
deployment would set R far higher; here it sits just above the client limit
so the ceiling is reachable in a short trace.

Also W = 2 unacknowledged terminal slots, `SKEW_THRESHOLD` = 5, tombstone
TTL = 10, one table, three LWW fields, one diff3 field, and three clients
(`c3` starts with no writer so it can receive a clone or a fresh writer).

`VALUES` contains `"NULL"` and `"EMPTY"` as distinct literals so §2.10's
ABSENT / PRESENT(NULL) / PRESENT("") distinction is genuinely exercised;
absence is modelled as non-membership of the field map.

Relay safe time starts at 1000, so an authored wall clock above 1005 is
rejected by §6.1 unless `relayTick` has advanced time first. Within one wall
value the client's emitter still produces strictly increasing HLCs via the
logical counter, so most scenarios author everything at wall 1000.

## Scenario coverage

| Run | Spec |
|---|---|
| `createCommitsAndPullsBackTest` | §4.3 create, §4.1 one `server_seq`, §5.7 pull, §5.5 finalization, convergence |
| `duplicateRequestIsIdempotentTest` | §3.3 duplicate-request linearization |
| `staleFenceCannotExecuteTest` | §2.2, §3.4 fence linearization; §5.1 superseded-session discard |
| `missingPredecessorTest` | §2.3 writer sequencing, §3.10 slot not consumed |
| `lowerHlcLosesButCommitsTest` | §4.6 losing LWW candidate still commits; §4.1 no allocation |
| `hlcReuseIsRejectedTest` | §2.8 / §4.6 `hlc_reuse` as permanent rejection |
| `eventLogSetIsOrdinaryLwwTest` | a `set` on an ordinary created row is LWW; no stored append class |
| `staleSetCannotCrossDeleteTest` | §8.23 field/liveness independence: `set` while deleted commits; restore shows the LWW field winner |
| `setAfterHardPurgeIsMissingRowTest` | `set` after hard purge is terminal `missing_row`; §5.19 quarantine |
| `exactBaseMergeAndRebaseTest` | §4.7, §4.8, §4.9 exact base, `merge_required`, rebase, §3.8 predecessor chain |
| `clientRetryBudgetThenAbortTest` | §3.20 client-side retry policy, §3.19 abort chained from the bound attempt |
| `relayRetryCapConvertsToTerminalTest` | §3.11 structural ceiling converts a would-be-retryable result to terminal `protocol_retry_cap_exceeded` |
| `finalPermittedAttemptMayStillCommitTest` | §3.11 the attempt that reaches the ceiling is still evaluated, and may commit |
| `stampTooLowIsRetryableTest` | §4.7 `stamp_too_low` repaired in-slot by re-stamping |
| `doomedTransactionAbortedBeforeSendTest` | §5.19 client predicts a doomed transaction (target hard-purged) and aborts the open slot instead of sending |
| `cloneSlotIdentityConflictTest` | §1.4 clone collision → §3.8 `attempt_identity_conflict` |
| `cloneSlotIdentityForgedTest` | §3.8 `slot_identity_conflict` (divergent client) |
| `clockSkewRepairTest` | §6.1 future-clock rejection, §6.2-§6.5 fenced suffix repair |
| `tombstoneGcAndFloorTest` | §4.12, §6.7, §6.8, §6.9, §6.10, §5.18 |
| `laterRestoreWinsTest` | §4.6 later restore wins; delete and restore are LWW |
| `atomicMultiOpTest` | §4.16 atomicity, §5.19 transaction-granular reconciliation |
| `clientTxnSeveralMutatorsOneSlotTest` | G26: several mutators, one SQLite commit, one slot |
| `twoSetsOutsideClientTxnAreTwoSlotsTest` | G26: two `set`s outside a client transaction are two slots |
| `clientTxnRollbackLeavesNoIdentityTest` | G26: rollback leaves no durable identity |
| `clientTxnEmptyCommitIsNoOpTest` | G26: empty commit is zero mutator ops |
| `clientTxnPullWaitsForCommitTest` | G26: pull apply waits for the client write lock |
| `sequentialExactBasePrefixTest` | G26: §4.7 prefix comparison for sequential exact-base sets |
| `intraAttemptMergeNamesOpIndexTest` | G26: retryable op-specific outcome names `op_index`; rebase cascade |
| `abortSelfDependentSlotTest` | G26: abort of a self-dependent slot is permitted |
| `commitBeforePauseIsRecoverableTest` | G26: commit before authoring pause is in the recoverable set |
| `pauseThenCommitIsHeldIntentTest` | G26: pause then commit persists `CREATED(op_index)` held intent; status scan does not classify it |
| `retireThenCommitIsHeldIntentTest` | G26: retire-writer then commit of an open ct is held intent |
| `provenUnprocessedRecoveryTest` | §3.13, §3.17 leftover PU goes to inbox; recover mints a fresh logical id |
| `inboxRecoverableSetDoesNotRewriteDependentsTest` | rewind does not rewrite the recoverable set; recover of a set naming an abandoned UID is refused |
| `epochReplacementQuarantinesTest` | §3.15, §3.18, §5.14, §5.16 |
| `epochReplacementRevertsOverlayTest` | G26: HA quarantine on a new-epoch snapshot reverts overlay before a replacement writer is granted |
| `receiptWindowFullTest` | §3.11 terminal receipt window |
| `receiptGcTest` | §3.11 receipt GC without permitting re-execution |
| `schemaHandshakeTableTest` | §7.5 all five handshake cases |
| `schemaAdoptedOnFreshScopeTest` | §7.5 a scope with no established schema |
| `schemaGenerationFencesInFlightTest` | §7.6 an attempt authored at generation N cannot execute once N+1 is current |
| `schemaOldGenerationReceiptStillRetrievableTest` | §7.6 a generation-N receipt stays retrievable after N+1 |
| `schemaRollbackTest` | §7.7 version goes back, generation does not |
| `schemaVersionBindingSurvivesRollbackTest` | §7.5 a released version binds one hash forever (§7.5) |
| `schemaPinBlocksUpgradeTest` | §7.7 a rollback is sticky - no client can silently undo it |
| `schemaUnpinRestoresAdvancementTest` | §7.7 explicit unpin, after which the registry still applies |
| `schemaRollbackRejectsWrongHashTest` | §7.7 rollback must reference an already registered pair |
| `relayIsBlindToMergeDeclarationTest` | §7.1/§7.2 the relay applies the primitive, not the declaration |
