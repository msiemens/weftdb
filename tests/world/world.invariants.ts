/**
 * §8 encoded as single-state `WorldInvariant`s, checked after every world
 * step.
 *
 * Cross-participant comparisons use the ADDRESS inside the record, never a
 * map-key convention. Where a single `WorldState` cannot express the §8
 * claim, the comment says so and the rest lives in `world.history.ts`.
 */

import type {
  AttemptReceipt,
  FieldRecord,
  MutationOp,
  RowAddress,
  RowRecord,
} from "../../packages/weftdb/src/core/protocol/index.ts";
import {
  ackSeqOf,
  anyCarrierOpen,
  heldIntentBytes,
  heldIntentCostBytes,
  heldIntentKeys,
  migrationWarranted,
} from "../../packages/weftdb/src/core/client/index.ts";
import type {
  ClientDurableState,
  ClientState,
  HeldRowIdentity,
  OverlayFieldValue,
  OverlayRowValue,
  PendingTransaction,
} from "../../packages/weftdb/src/core/client/index.ts";
import type { RelayState, ScopeState, WriterState } from "../../packages/weftdb/src/core/relay/index.ts";
import {
  requiredColumns,
  type FieldDescriptor,
  type SchemaDescriptor,
  type TableDescriptor,
} from "../../packages/weftdb/src/client/schema.ts";
import {
  compareHlc,
  fieldKey,
  findWriter,
  hlcEqual,
  rowKey,
  type WorldInvariant,
  type WorldInvariantFailure,
  type WorldState,
} from "./world.ts";
import {
  bytesEqual,
  decodeCanonical,
  latestBody,
  NARROW_SCHEMA_DEFINITION,
  parseRowUid,
  schemaDescriptorFor,
  SCOPE_ID,
  TABLE,
  valueDigest,
  type WorldConfig,
} from "./world.fixtures.ts";

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function values<T>(map: Readonly<Record<string, T>>): readonly T[] {
  return Object.keys(map)
    .sort()
    .map((k) => map[k]);
}

function entries<T>(map: Readonly<Record<string, T>>): readonly (readonly [string, T])[] {
  return Object.keys(map)
    .sort()
    .map((k) => [k, map[k]] as const);
}

function has<T>(map: Readonly<Record<string, T>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key);
}

function ok(): null {
  return null;
}

function fail(name: string, detail: string): WorldInvariantFailure {
  return { name, detail };
}

/**
 * `check` receives its own registered `name` back, so a check body never
 * redeclares the literal: one spelling of each invariant's name.
 */
function inv(name: string, check: (world: WorldState, name: string) => WorldInvariantFailure | null): WorldInvariant {
  return { name, check: (w) => check(w, name) };
}

/** Scope a relay row/field belongs to. */
function theScope(relay: RelayState): ScopeState | null {
  // The fixtures instantiate exactly one scope. That is a fixture choice;
  // records include their own `scopeId`, so more scopes would still be
  // representable.
  return has(relay.scopes, String(SCOPE_ID)) ? relay.scopes[String(SCOPE_ID)] : null;
}

function relayFields(relay: RelayState): Readonly<Record<string, FieldRecord>> {
  return theScope(relay)?.fields ?? {};
}

function relayRows(relay: RelayState): Readonly<Record<string, RowRecord>> {
  return theScope(relay)?.rows ?? {};
}

function receiptSlot(r: AttemptReceipt): string {
  return `${String(r.scopeId)}/${String(r.writerId)}/${String(r.deviceTxnSeq)}`;
}

function fieldAddr(r: FieldRecord): string {
  return fieldKey(r);
}

function rowAddr(r: RowRecord): string {
  return rowKey(r);
}

/** The tombstone generation a row's liveness register holds, or null when live. */
function tombstoneSeqOf(r: RowRecord) {
  return r.liveness.state === "deleted" ? r.liveness.tombstoneSeq : null;
}

function relayRowsByAddress(relay: RelayState): Map<string, RowRecord> {
  const out = new Map<string, RowRecord>();
  for (const r of values(relayRows(relay))) out.set(rowAddr(r), r);
  return out;
}

function relayFieldsByAddress(relay: RelayState): Map<string, FieldRecord> {
  const out = new Map<string, FieldRecord>();
  for (const r of values(relayFields(relay))) out.set(fieldAddr(r), r);
  return out;
}

/**
 * §3.11 / §5.16. Whether the relay's record for this writer is one it has
 * never used, while the client has settled work under that writer.
 *
 * §3.11 retains `processed_txn_seq` permanently and receipt GC never drops it,
 * so a record at zero with no stored receipt has evaluated nothing. A client
 * whose own watermark is above zero therefore settled its work against a
 * different record. §5.16 took that one with the rolled-back database and the
 * next handshake created this one, which §3.13's scan and §3.17's migration
 * then recover from, so no §2.3 claim about consumed numbers survives the swap.
 *
 * This is read wide enough to cost something. A writer whose FIRST slot is the
 * dropped one leaves the relay's record at zero too, and is skipped here. One
 * state cannot tell the two apart, because a quarantined intent does not
 * retain the receipt that reconciled it. `world.history.ts` can, through
 * `processedSeqHigh`.
 */
function relayWriterUnused(durable: ClientDurableState, relay: RelayState, writer: WriterState): boolean {
  if (Number(writer.processedTxnSeq) !== 0) return false;
  if (Number(ackSeqOf(durable, writer.writerId)) === 0) return false;
  return receiptsOfWriter(relay, writer).length === 0;
}

/**
 * §5.19 / §5.5. A transaction whose reconciliation is still outstanding:
 * its overlay may still differ from the shadow, and its ops are still
 * legitimate PENDING dependency targets.
 */
function isOpen(txn: PendingTransaction): boolean {
  return txn.slotState.kind !== "terminal_finalized";
}

// ===========================================================================
// Relay-side structural invariants
// ===========================================================================

/** §4.1, §8.31. No record may claim a sequence the scope never issued. */
const inv_server_seq_bound = inv("inv_server_seq_bound [§4.1, §8.31]", (w, name) => {
  const scope = theScope(w.relay);
  if (scope === null) return ok();
  for (const r of values(relayFields(w.relay))) {
    if (Number(r.relaySeq) > Number(scope.relaySeq)) {
      return fail(
        name,
        `field ${fieldAddr(r)} has relaySeq ${String(r.relaySeq)} > scope relaySeq ${String(scope.relaySeq)}`,
      );
    }
  }
  for (const r of values(relayRows(w.relay))) {
    if (Number(r.relaySeq) > Number(scope.relaySeq)) {
      return fail(
        name,
        `row ${rowAddr(r)} has relaySeq ${String(r.relaySeq)} > scope relaySeq ${String(scope.relaySeq)}`,
      );
    }
  }
  return ok();
});

/** §2.14. A field register only exists inside a row that exists. */
const inv_no_orphan_fields = inv("inv_no_orphan_fields [§2.14]", (w, name) => {
  const rows = relayRowsByAddress(w.relay);
  for (const f of values(relayFields(w.relay))) {
    if (!rows.has(rowKey(f))) {
      return fail(name, `field ${fieldAddr(f)} has no row record at ${rowKey(f)}`);
    }
  }
  return ok();
});

/**
 * §6.9, §8.27. GC purges a prefix of tombstone generations, so every
 * surviving tombstone sits strictly above the floor. The prefix-sweep claim
 * of §6.8 is about what GC did; it lives in `world.history.ts`.
 */
const inv_tombstone_floor = inv("inv_tombstone_floor [§6.9, §8.27]", (w, name) => {
  const scope = theScope(w.relay);
  if (scope === null) return ok();
  for (const r of values(relayRows(w.relay))) {
    // A deleted row always has `tombstoneSeq` (`LivenessRegister`'s
    // "deleted" variant), so there is nothing left to check for that case.
    if (r.liveness.state !== "deleted") continue;
    if (Number(r.liveness.tombstoneSeq) <= Number(scope.tombstoneFloorSeq)) {
      return fail(
        name,
        `row ${rowAddr(r)} survives with tombstoneSeq ${String(r.liveness.tombstoneSeq)} <= floor ${String(scope.tombstoneFloorSeq)}`,
      );
    }
  }
  return ok();
});

/**
 * §4.12 stores `tombstone_seq = S` and `row.server_seq = S` at the winning
 * live -> deleted transition. §4.13 then lets a later delete move
 * `row.server_seq` and does not list `tombstone_seq`, so the anchor is pinned
 * at the first delete while the row's own sequence runs on past it. The
 * live-row case is a type invariant (`LivenessRegister`'s "live" variant has
 * no `tombstoneSeq`). Stability across deleted -> deleted updates is
 * `hist_tombstone_generation_stable`.
 */
const inv_tombstone_generation_shape = inv("inv_tombstone_generation_shape [§4.12, §4.13, §8.26]", (w, name) => {
  for (const r of values(relayRows(w.relay))) {
    if (r.liveness.state === "live") continue;
    if (Number(r.liveness.tombstoneSeq) <= 0) {
      return fail(name, `deleted row ${rowAddr(r)} has tombstoneSeq=${String(r.liveness.tombstoneSeq)}`);
    }
    if (r.liveness.tombstonedAtRelayMs <= 0) {
      return fail(name, `deleted row ${rowAddr(r)} has tombstonedAtRelayMs=${String(r.liveness.tombstonedAtRelayMs)}`);
    }
    if (Number(r.liveness.tombstoneSeq) > Number(r.relaySeq)) {
      return fail(
        name,
        `deleted row ${rowAddr(r)} anchors tombstoneSeq=${String(r.liveness.tombstoneSeq)} above its own relaySeq=${String(r.relaySeq)}`,
      );
    }
  }
  return ok();
});

/**
 * §6.6, §8.28. The age anchor is relay-sourced. A client HLC cannot shorten
 * the promised lifetime, so the anchor never exceeds the relay's own
 * monotone safe time. Provenance (anchor equals safe time at the transition
 * and never moves) is `hist_tombstone_age_provenance`.
 */
const inv_tombstone_age_relay_sourced = inv("inv_tombstone_age_relay_sourced [§6.6, §8.28]", (w, name) => {
  const scope = theScope(w.relay);
  if (scope === null) return ok();
  for (const r of values(relayRows(w.relay))) {
    if (r.liveness.state === "live") continue;
    if (r.liveness.tombstonedAtRelayMs > scope.safeRelayTimeMs) {
      return fail(
        name,
        `row ${rowAddr(r)} anchored at ${r.liveness.tombstonedAtRelayMs} > relay safe time ${scope.safeRelayTimeMs}`,
      );
    }
  }
  return ok();
});

/**
 * §2.6, §8.8: the watermark rule. Every live physical UID is at or below
 * its creator's permanent `maxCreatedRowSeq`, which is what makes a purged
 * UID unrecreatable.
 *
 * A row whose UID does not parse is skipped rather than failed, because a
 * parse failure is an artefact of the world's codec. If the cores adopt a
 * different encoding this check silently weakens to vacuity, which the
 * report flags.
 */
const inv_row_uid_below_watermark = inv("inv_row_uid_below_watermark [§2.6, §8.8]", (w, name) => {
  for (const r of values(relayRows(w.relay))) {
    const parts = parseRowUid(r.rowUid);
    if (parts === null) continue;
    const writer = findWriter(w.relay, r.scopeId, parts.creatorWriterId);
    if (writer === null) continue;
    if (Number(parts.creatorRowSeq) > Number(writer.maxCreatedRowSeq)) {
      return fail(
        name,
        `row ${rowAddr(r)} has creatorRowSeq ${String(parts.creatorRowSeq)} > writer ${String(writer.writerId)} maxCreatedRowSeq ${String(writer.maxCreatedRowSeq)}`,
      );
    }
  }
  return ok();
});

// ===========================================================================
// Writer slots and receipts (§3.8-§3.11, §8.2, §8.3, §8.12, §8.35, §8.36)
// ===========================================================================

function receiptsOfWriter(relay: RelayState, writer: WriterState): readonly AttemptReceipt[] {
  return values(relay.receipts).filter((r) => r.scopeId === writer.scopeId && r.writerId === writer.writerId);
}

function makeReceiptBound(config: WorldConfig): WorldInvariant {
  const R = config.maxRetryableReceiptsPerSlot;
  const W = config.maxUnackedTerminalSlotsPerWriter;
  const name = "inv_receipt_bound [§3.11, §8.36]";
  return inv(name, (w) => {
    // The bound is relay-enforced, so it must hold against a divergent or
    // malicious authenticated client. No "well-behaved client" guard here.
    for (const [key, writer] of entries(w.relay.writers)) {
      const count = receiptsOfWriter(w.relay, writer).length;
      if (count > W * (R + 1) + R) {
        return fail(name, `writer ${key} retains ${count} receipts > W*(R+1)+R = ${W * (R + 1) + R}`);
      }
    }
    return ok();
  });
}

function makeRetryBudget(config: WorldConfig): WorldInvariant {
  const R = config.maxRetryableReceiptsPerSlot;
  const name = "inv_retry_budget [§3.11, §8.36]";
  return inv(name, (w) => {
    for (const [key, writer] of entries(w.relay.writers)) {
      if (writer.openSlot === null) continue;
      if (writer.openSlot.retryableCount > R) {
        return fail(name, `writer ${key} open slot retryableCount ${writer.openSlot.retryableCount} > R = ${R}`);
      }
    }
    return ok();
  });
}

function makeRetryableReceiptsPerSlot(config: WorldConfig): WorldInvariant {
  const R = config.maxRetryableReceiptsPerSlot;
  const name = "inv_retryable_receipts_per_slot [§3.11, §8.36]";
  return inv(name, (w) => {
    // Counted across all retryable causes together: a per-cause ceiling could
    // be evaded by alternating merge_required / clock_skew / stamp_too_low
    // (§3.11).
    const perSlot = new Map<string, number>();
    for (const r of values(w.relay.receipts)) {
      if (r.terminal) continue;
      const slot = receiptSlot(r);
      perSlot.set(slot, (perSlot.get(slot) ?? 0) + 1);
    }
    for (const [slot, count] of [...perSlot].sort()) {
      if (count > R) {
        return fail(name, `slot ${slot} holds ${count} retryable receipts > R = ${R}`);
      }
    }
    return ok();
  });
}

function makeAckWindow(config: WorldConfig): WorldInvariant {
  const W = config.maxUnackedTerminalSlotsPerWriter;
  const name = "inv_ack_window [§3.11, §8.36]";
  return inv(name, (w) => {
    for (const [key, writer] of entries(w.relay.writers)) {
      const ack = Number(writer.acknowledgedReceiptSeq);
      const processed = Number(writer.processedTxnSeq);
      if (ack > processed) {
        return fail(name, `writer ${key} acknowledgedReceiptSeq ${ack} > processedTxnSeq ${processed}`);
      }
      if (processed - ack > W) {
        return fail(name, `writer ${key} has ${processed - ack} unacknowledged terminal slots > W = ${W}`);
      }
    }
    return ok();
  });
}

/**
 * §3.11. Acknowledgement GC drops a writer's detailed receipts through
 * `acknowledged_receipt_seq` uniformly: terminal and retryable alike: so
 * no stored receipt may sit at or below it.
 */
const inv_receipts_above_ack_watermark = inv("inv_receipts_above_ack_watermark [§3.11]", (w, name) => {
  for (const r of values(w.relay.receipts)) {
    const writer = findWriter(w.relay, r.scopeId, r.writerId);
    if (writer === null) continue;
    if (Number(r.deviceTxnSeq) <= Number(writer.acknowledgedReceiptSeq)) {
      return fail(
        name,
        `receipt ${receiptSlot(r)} sits at/below acknowledgedReceiptSeq ${String(writer.acknowledgedReceiptSeq)}: ack GC should have dropped it`,
      );
    }
  }
  return ok();
});

/**
 * §2.12. Held intent is bounded.
 *
 * The bound is on accumulation, so one intent may stand alone above it. A
 * write large enough to exceed the whole bound is one the application could
 * have made with authoring live, and refusing it would make the pause the
 * user-visible failure §2.12 exists to avoid. Every held queue of two or
 * more is therefore inside the bound.
 *
 * Stated over the client's own accounting so a change to what an op costs
 * cannot move the bound and the check apart.
 */
function makeHeldIntentBound(config: WorldConfig): WorldInvariant {
  const name = "inv_held_intent_bounded [§2.12]";
  return inv(name, (w) => {
    for (const [clientKey, client] of entries(w.clients)) {
      const durable = client.durable;
      const queue = entries(durable.heldIntents);
      if (queue.length === 0) continue;
      const bytes = heldIntentBytes(durable);
      if (bytes <= config.heldIntentLimitBytes) continue;
      if (queue.length === 1) continue;
      const largest = Math.max(...queue.map(([, held]) => heldIntentCostBytes(held.intent.ops)));
      return fail(
        name,
        `client ${clientKey} holds ${queue.length} unauthored intents totalling ${bytes} bytes, above the declared bound ${config.heldIntentLimitBytes}; the largest single intent is ${largest} bytes, so this is accumulation and not one oversized write`,
      );
    }
    return ok();
  });
}

/**
 * §3.9, §8.12, §8.3: TERMINAL is absorbing. A stored terminal receipt sits
 * at or below `processed_txn_seq`; once a slot holds one, no other stored
 * receipt for that slot names an attempt at or after it.
 *
 * That second claim is not "no retryable receipt at/below `processed_txn_seq`":
 * §3.11 retains earlier retryable receipts alongside the terminal one until
 * the client acknowledges past them.
 */
const inv_terminal_absorbing = inv("inv_terminal_absorbing [§3.9, §8.3, §8.12]", (w, name) => {
  const bySlot = new Map<string, AttemptReceipt[]>();
  for (const r of values(w.relay.receipts)) {
    const writer = findWriter(w.relay, r.scopeId, r.writerId);
    if (writer === null) continue;
    const processed = Number(writer.processedTxnSeq);
    if (r.terminal && Number(r.deviceTxnSeq) > processed) {
      return fail(name, `terminal receipt at ${receiptSlot(r)} sits above processedTxnSeq ${processed}`);
    }
    const slot = receiptSlot(r);
    bySlot.set(slot, [...(bySlot.get(slot) ?? []), r]);
  }
  for (const [slot, receipts] of [...bySlot].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const terminal = receipts.find((r) => r.terminal);
    if (terminal === undefined) continue;
    for (const r of receipts) {
      if (r === terminal) continue;
      if (Number(r.attemptNo) >= Number(terminal.attemptNo)) {
        return fail(
          name,
          `slot ${slot} holds attempt ${String(r.attemptNo)} (terminal=${r.terminal}) at/after its terminal attempt ${String(terminal.attemptNo)}: the slot is absorbed`,
        );
      }
    }
  }
  return ok();
});

/** §3.10, §8.2. A terminal slot has exactly one terminal receipt. */
const inv_one_terminal_per_slot = inv("inv_one_terminal_per_slot [§3.10, §8.2]", (w, name) => {
  const seen = new Map<string, AttemptReceipt>();
  for (const r of values(w.relay.receipts)) {
    if (!r.terminal) continue;
    const slot = receiptSlot(r);
    const prior = seen.get(slot);
    if (prior !== undefined) {
      return fail(
        name,
        `slot ${slot} holds two terminal receipts: attemptNo ${String(prior.attemptNo)} and ${String(r.attemptNo)}`,
      );
    }
    seen.set(slot, r);
  }
  return ok();
});

/**
 * §3.10. The retryable set is exactly `{merge_required, clock_skew,
 * stamp_too_low}`; everything else is terminal. Both directions: a
 * "terminal" flag disagreeing with the outcome shape either way is a
 * violation.
 */
const inv_retryable_set_is_narrow = inv("inv_retryable_set_is_narrow [§3.10]", (w, name) => {
  const retryable = new Set(["merge_required", "clock_skew", "stamp_too_low"]);
  const terminal = new Set(["committed", "rejected", "aborted"]);
  for (const r of values(w.relay.receipts)) {
    const kind = r.outcome.kind;
    if (r.terminal && !terminal.has(kind)) {
      return fail(
        name,
        `receipt ${receiptSlot(r)}#${String(r.attemptNo)} is terminal but carries retryable outcome '${kind}'`,
      );
    }
    if (!r.terminal && !retryable.has(kind)) {
      return fail(
        name,
        `receipt ${receiptSlot(r)}#${String(r.attemptNo)} is retryable but carries terminal outcome '${kind}'`,
      );
    }
  }
  return ok();
});

/**
 * §3.10. A deterministic adjudication against authoritative state: a
 * liveness conflict never leaves the slot open: it is
 * terminal and it advanced `processed_txn_seq`. Re-sending cannot help.
 */
const inv_conflicts_are_terminal = inv("inv_conflicts_are_terminal [§3.10]", (w, name) => {
  for (const r of values(w.relay.receipts)) {
    if (r.outcome.kind !== "rejected") continue;
    if (!r.terminal) {
      return fail(name, `rejected receipt ${receiptSlot(r)} (${r.outcome.disposition}) is not terminal`);
    }
    const writer = findWriter(w.relay, r.scopeId, r.writerId);
    if (writer === null) continue;
    if (Number(r.deviceTxnSeq) > Number(writer.processedTxnSeq)) {
      return fail(
        name,
        `rejected receipt ${receiptSlot(r)} (${r.outcome.disposition}) did not advance processedTxnSeq (${String(writer.processedTxnSeq)})`,
      );
    }
  }
  return ok();
});

/**
 * §3.8, §8.35. The open binding describes slot `processed_txn_seq + 1`:
 * one `txn_id`, one attempt number, one hash, and the receipt stored under
 * that key must agree with all three and be non-terminal.
 *
 * A different `txn_id` or a non-successor attempt number are request-side
 * refusals, checked as `hist_slot_identity` and `hist_attempt_progression`.
 */
const inv_open_slot_binding = inv("inv_open_slot_binding [§3.8, §8.35]", (w, name) => {
  for (const [key, writer] of entries(w.relay.writers)) {
    const slot = writer.openSlot;
    if (slot === null) continue;
    if (slot.retryableCount <= 0) {
      return fail(
        name,
        `writer ${key} has an open binding with retryableCount ${slot.retryableCount}: a binding is created by a retryable outcome`,
      );
    }
    const expectedSeq = Number(writer.processedTxnSeq) + 1;
    const bound = values(w.relay.receipts).find(
      (r) =>
        r.scopeId === writer.scopeId &&
        r.writerId === writer.writerId &&
        Number(r.deviceTxnSeq) === expectedSeq &&
        Number(r.attemptNo) === Number(slot.attemptNo),
    );
    if (bound === undefined) continue; // receipt may have been GC'd (§3.11)
    if (bound.terminal) {
      return fail(name, `writer ${key} binding names a TERMINAL receipt at slot ${expectedSeq}`);
    }
    if (String(bound.attemptHash) !== String(slot.attemptHash)) {
      return fail(
        name,
        `writer ${key} binding hash ${String(slot.attemptHash)} != stored receipt hash ${String(bound.attemptHash)}`,
      );
    }
    if (String(bound.txnId) !== String(slot.txnId)) {
      return fail(
        name,
        `writer ${key} binding txnId ${String(slot.txnId)} != stored receipt txnId ${String(bound.txnId)}`,
      );
    }
  }
  return ok();
});

// ===========================================================================
// HLC order and tie agreement (§2.8, §5.11, §5.12, §8.9)
// ===========================================================================

/**
 * §8.9 second clause, §5.11, §5.12. No register is adjudicated between equal
 * HLCs, so arrival order cannot produce equal contradictory versions.
 *
 * Across the relay and every client shadow in the relay's current epoch, two
 * records at the same address with the same HLC (or the same `relaySeq`)
 * must be the same record.
 */
const inv_equal_version_agrees = inv("inv_equal_version_agrees [§5.11, §5.12, §8.9]", (w, name) => {
  const scope = theScope(w.relay);
  if (scope === null) return ok();

  interface Seen {
    readonly owner: string;
    readonly record: FieldRecord;
  }
  const byHlc = new Map<string, Seen>();
  const bySeq = new Map<string, Seen>();

  const consider = (owner: string, record: FieldRecord): WorldInvariantFailure | null => {
    const addr = fieldAddr(record);
    const hlcTag = `${addr}@${record.hlc.wallMs}.${record.hlc.logicalCounter}.${String(record.hlc.writerId)}`;
    const prior = byHlc.get(hlcTag);
    if (prior !== undefined && !bytesEqual(prior.record.value, record.value)) {
      return fail(
        name,
        `${addr} at one HLC holds two values: ${prior.owner}=${String(valueDigest(prior.record.value))} vs ${owner}=${String(valueDigest(record.value))}`,
      );
    }
    byHlc.set(hlcTag, { owner, record });

    const seqTag = `${addr}#${String(record.relaySeq)}`;
    const priorSeq = bySeq.get(seqTag);
    if (priorSeq !== undefined && !hlcEqual(priorSeq.record.hlc, record.hlc)) {
      return fail(
        name,
        `${addr} at relaySeq ${String(record.relaySeq)} holds two versions: ${priorSeq.owner} vs ${owner}`,
      );
    }
    bySeq.set(seqTag, { owner, record });
    return null;
  };

  for (const record of values(relayFields(w.relay))) {
    const f = consider("relay", record);
    if (f !== null) return f;
  }
  for (const [key, client] of entries(w.clients)) {
    if (String(client.durable.shadowEpoch) !== String(scope.epoch)) continue;
    for (const record of values(client.durable.shadow.fields)) {
      const f = consider(`client:${key}`, record);
      if (f !== null) return f;
    }
  }

  // Liveness registers: same address, same register HLC => same state and
  // same tombstone generation.
  const rowsByHlc = new Map<string, { owner: string; record: RowRecord }>();
  const considerRow = (owner: string, record: RowRecord): WorldInvariantFailure | null => {
    const tag = `${rowAddr(record)}@${record.liveness.hlc.wallMs}.${record.liveness.hlc.logicalCounter}.${String(record.liveness.hlc.writerId)}`;
    const prior = rowsByHlc.get(tag);
    if (
      prior !== undefined &&
      (prior.record.liveness.state !== record.liveness.state ||
        String(tombstoneSeqOf(prior.record)) !== String(tombstoneSeqOf(record)))
    ) {
      return fail(
        name,
        `row ${rowAddr(record)} at one liveness HLC disagrees: ${prior.owner}=${prior.record.liveness.state}/${String(tombstoneSeqOf(prior.record))} vs ${owner}=${record.liveness.state}/${String(tombstoneSeqOf(record))}`,
      );
    }
    rowsByHlc.set(tag, { owner, record });
    return null;
  };
  for (const record of values(relayRows(w.relay))) {
    const f = considerRow("relay", record);
    if (f !== null) return f;
  }
  for (const [key, client] of entries(w.clients)) {
    if (String(client.durable.shadowEpoch) !== String(scope.epoch)) continue;
    for (const record of values(client.durable.shadow.rows)) {
      const f = considerRow(`client:${key}`, record);
      if (f !== null) return f;
    }
  }
  return ok();
});

// ===========================================================================
// Client storage coherence (§2.12, §2.13, §3.9, §5.5)
// ===========================================================================

/** §2.12. Shadow epoch is one fact, recorded in one place consistently. */
const inv_shadow_epoch_coherent = inv("inv_shadow_epoch_coherent [§2.12]", (w, name) => {
  for (const [key, client] of entries(w.clients)) {
    if (String(client.durable.shadow.epoch) !== String(client.durable.shadowEpoch)) {
      return fail(
        name,
        `client ${key} shadow.epoch=${String(client.durable.shadow.epoch)} but shadowEpoch=${String(client.durable.shadowEpoch)}`,
      );
    }
  }
  return ok();
});

/**
 * §3.18 / §5.16. An unsettled transaction whose stamped epoch differs from the
 * client's shadow epoch is owed a §3.18 recovery, and the client records that
 * it owes one.
 *
 * §2.4 fixes `authored_epoch` into an attempt, `relayPush` refuses every
 * attempt whose epoch is not the scope's, and §3.10 makes that refusal a
 * non-outcome, so the slot binding stays where it is and §2.3 keeps every
 * later slot of that writer waiting behind it. The one exit is §3.18's
 * epoch-replacement recovery, which runs off an admitted snapshot, and
 * `resyncRequired` is what makes the client ask for one.
 *
 * Both directions of the difference are covered by that one clause. A record
 * ahead of the shadow is the ordinary in-flight case, because `admitHandshake`
 * adopts `writerEpoch` on the writer verdict and `shadowEpoch` on the cursor,
 * so between `epoch_changed` and the snapshot a client authors in the new
 * epoch while the shadow sits in the old one. `resyncRequired` is set for
 * exactly that window.
 *
 * Settled records are exempt, because §5.5 has already reconciled them.
 * `openEpochWriter` keeps them across the replacement and `reclassifyForEpoch`
 * skips them, so their stamped epoch stays behind the shadow for good.
 */
const inv_epoch_stamp_recoverable = inv("inv_epoch_stamp_recoverable [§2.4, §3.18, §5.16]", (w, name) => {
  for (const [clientKey, client] of entries(w.clients)) {
    const d = client.durable;
    if (d.resyncRequired) continue;
    for (const [key, txn] of entries(d.pendingTransactions)) {
      if (!isOpen(txn)) continue;
      const body = latestBody(txn);
      if (body === null) continue;
      if (String(body.authoredEpoch) === String(d.shadowEpoch)) continue;
      return fail(
        name,
        `client ${clientKey} holds unsettled transaction ${key} stamped authoredEpoch=${String(body.authoredEpoch)} while its shadow is at ${String(d.shadowEpoch)}, and owes no snapshot; §2.4 cannot re-stamp it, relayPush refuses it forever, §2.3 blocks every later slot of writer ${String(txn.writerId)}, and only §3.18's replacement recovery disposes of it`,
      );
    }
  }
  return ok();
});

/**
 * §2.12. The durable local record id is the storage key and is independent
 * of writer-sequence allocation, so `W1/seq1` and `W2/seq1` coexist locally
 * while §3.17/§3.18 recovery is in progress. The record's own id agrees with
 * where it is stored, and one protocol slot is never two local records.
 */
const inv_local_identity_independent = inv("inv_local_identity_independent [§2.12]", (w, name) => {
  for (const [clientKey, client] of entries(w.clients)) {
    const slots = new Map<string, string>();
    for (const [key, txn] of entries(client.durable.pendingTransactions)) {
      if (String(txn.localTxnRecordId) !== key) {
        return fail(
          name,
          `client ${clientKey}: record stored at '${key}' calls itself '${String(txn.localTxnRecordId)}'`,
        );
      }
      const slot = `${String(txn.writerId)}/${String(txn.deviceTxnSeq)}`;
      const prior = slots.get(slot);
      if (prior !== undefined) {
        return fail(
          name,
          `client ${clientKey}: slot ${slot} is represented by two local records, '${prior}' and '${key}'`,
        );
      }
      slots.set(slot, key);
    }
    // §2.12 held intent is local transaction storage too, keyed the same
    // way. It holds no protocol slot yet, so the slot-uniqueness check does
    // not apply; the storage-key check does.
    for (const [key, held] of entries(client.durable.heldIntents)) {
      if (String(held.localTxnRecordId) !== key) {
        return fail(
          name,
          `client ${clientKey}: held intent stored at '${key}' calls itself '${String(held.localTxnRecordId)}'`,
        );
      }
      if (has(client.durable.pendingTransactions, key)) {
        return fail(name, `client ${clientKey}: '${key}' is both held unauthored and an authored transaction`);
      }
    }
  }
  return ok();
});

/**
 * §3.9, §3.8, §5.5. One local slot's reconciliation state must agree with
 * the receipt it claims: `retryable` holds a non-terminal receipt for this
 * slot and the binding is `latestEvaluatedAttemptNo` from an admitted
 * receipt (§3.8); both terminal states hold a terminal receipt for this
 * slot; `terminal_awaiting_cursor` means exactly `lastRelaySeq <
 * receipt.outcomeRelaySeq`, and `terminal_finalized` the opposite. One-way
 * implication would let a client finalize early unnoticed.
 */
const inv_slot_state_coherent = inv("inv_slot_state_coherent [§3.8, §3.9, §5.5, §8.12]", (w, name) => {
  for (const [clientKey, client] of entries(w.clients)) {
    const cursor = Number(client.durable.lastRelaySeq);
    for (const [key, txn] of entries(client.durable.pendingTransactions)) {
      const where = `client ${clientKey} txn ${key}`;
      const slot = txn.slotState;

      const matches = (r: AttemptReceipt): boolean =>
        String(r.writerId) === String(txn.writerId) && Number(r.deviceTxnSeq) === Number(txn.deviceTxnSeq);

      switch (slot.kind) {
        case "unprocessed":
        case "diverged":
          break;
        case "retryable": {
          if (slot.receipt.terminal) {
            return fail(name, `${where}: RETRYABLE slot holds a terminal receipt`);
          }
          if (!matches(slot.receipt)) {
            return fail(
              name,
              `${where}: receipt names ${receiptSlot(slot.receipt)} but the record is ${String(txn.writerId)}/${String(txn.deviceTxnSeq)}`,
            );
          }
          if (Number(slot.latestEvaluatedAttemptNo) !== Number(slot.receipt.attemptNo)) {
            return fail(
              name,
              `${where}: latestEvaluatedAttemptNo ${String(slot.latestEvaluatedAttemptNo)} is not the admitted receipt's attemptNo ${String(slot.receipt.attemptNo)} (§3.8)`,
            );
          }
          if (Number(slot.currentAttemptNo) < Number(slot.latestEvaluatedAttemptNo)) {
            return fail(
              name,
              `${where}: currentAttemptNo ${String(slot.currentAttemptNo)} is below the evaluated binding ${String(slot.latestEvaluatedAttemptNo)}`,
            );
          }
          break;
        }
        case "terminal_awaiting_cursor":
        case "terminal_finalized": {
          if (!slot.receipt.terminal) {
            return fail(name, `${where}: ${slot.kind} holds a non-terminal receipt`);
          }
          if (!matches(slot.receipt)) {
            return fail(
              name,
              `${where}: receipt names ${receiptSlot(slot.receipt)} but the record is ${String(txn.writerId)}/${String(txn.deviceTxnSeq)}`,
            );
          }
          if (Number(slot.terminalAttemptNo) !== Number(slot.receipt.attemptNo)) {
            return fail(
              name,
              `${where}: terminalAttemptNo ${String(slot.terminalAttemptNo)} != receipt attemptNo ${String(slot.receipt.attemptNo)}`,
            );
          }
          const outcomeSeq = Number(slot.receipt.outcomeRelaySeq);
          // §2.9 / §5.16 a relay sequence numbers one epoch's history, so
          // cursor and outcome sequence are only comparable in the same
          // epoch. After a §1.4 restoration the replacement shadow
          // renumbers; comparing across epochs is meaningless. §3.18
          // governs that intent instead.
          const comparable = String(slot.receipt.outcomeEpoch) === String(client.durable.shadowEpoch);
          if (comparable && slot.kind === "terminal_awaiting_cursor" && cursor >= outcomeSeq) {
            return fail(
              name,
              `${where}: cursor ${cursor} has reached outcomeRelaySeq ${outcomeSeq}; §5.4 makes the shadow complete for it, so the overlay must be finalized (§5.5)`,
            );
          }
          if (comparable && slot.kind === "terminal_finalized" && cursor < outcomeSeq) {
            return fail(
              name,
              `${where}: finalized at cursor ${cursor} below outcomeRelaySeq ${outcomeSeq}; the shadow does not yet reflect the outcome (§5.5)`,
            );
          }
          break;
        }
      }

      // §3.8. Attempt numbers within one slot are strictly increasing.
      for (let i = 1; i < txn.attempts.length; i += 1) {
        if (Number(txn.attempts[i].attemptNo) <= Number(txn.attempts[i - 1].attemptNo)) {
          return fail(
            name,
            `${where}: persisted attempts are not strictly increasing (${String(txn.attempts[i - 1].attemptNo)} then ${String(txn.attempts[i].attemptNo)})`,
          );
        }
      }
    }
  }
  return ok();
});

/**
 * §2.3 read as the client-side property.
 *
 * The writer sequence is allocated when the local mutation commits, and the
 * relay refuses any slot above `processed_txn_seq + 1`. A number that was
 * consumed and then dropped is therefore a hole nothing can fill: every later
 * slot is refused `missing_predecessor` for as long as that writer lives, and
 * §3.19's abort is the only thing that closes a slot without mutating a
 * domain register.
 *
 * So every slot between the relay's terminal prefix and a slot this client
 * still has to push must still be held as a record.
 *
 * Scoped to a live writer in the current epoch, the way §3.13's guarantee is
 * fence-scoped: §3.17 and §3.18 abandon a writer's sequence rather than
 * closing it, and a replacement starts at 1.
 *
 * Both ends of that scoping are read. The relay's record must be in the
 * current epoch, and so must the client's own confirmed epoch: §2.4 stamps
 * `authored_epoch` at authoring and `relayPush` refuses every attempt of an
 * earlier one, so a client whose incarnation is behind is a §3.18 replacement
 * waiting to happen and its numbers need no filling. A §5.16 restore that
 * mints a fresh epoch reaches exactly that state, with a writer record the
 * next handshake creates in the new epoch while the client is still in the
 * old one.
 */
const inv_no_writer_sequence_hole = inv("inv_no_writer_sequence_hole [§2.3, §3.19]", (w, name) => {
  const scope = theScope(w.relay);
  if (scope === null) return ok();

  for (const [clientKey, client] of entries(w.clients)) {
    const d = client.durable;
    if (migrationWarranted(d)) continue;
    if (d.writerEpoch === null || String(d.writerEpoch) !== String(scope.epoch)) continue;
    // §5.7. A client told to resync has been told its view of the relay's
    // history is unusable, and §5.16 restores exactly that way. The writer
    // record goes with the rolled-back database and the next handshake makes
    // a fresh one at zero, below slots this client watched terminalize.
    // §3.15 and §3.18 own that intent, so comparing numbers says nothing.
    if (d.resyncRequired) continue;
    const writer = findWriter(w.relay, scope.scopeId, d.writerId);
    if (writer === null || String(writer.epoch) !== String(scope.epoch)) continue;
    if (relayWriterUnused(d, w.relay, writer)) continue;

    const held = new Set<number>();
    for (const txn of values(d.pendingTransactions)) {
      if (txn.writerId === d.writerId) held.add(Number(txn.deviceTxnSeq));
    }
    const processed = Number(writer.processedTxnSeq);

    for (const [key, txn] of entries(d.pendingTransactions)) {
      const kind = txn.slotState.kind;
      if (txn.writerId !== d.writerId) continue;
      if (kind !== "unprocessed" && kind !== "retryable") continue;
      const seq = Number(txn.deviceTxnSeq);
      for (let n = processed + 1; n < seq; n += 1) {
        if (held.has(n)) continue;
        return fail(
          name,
          `client ${clientKey} txn ${key} holds slot ${seq} of ${String(d.writerId)} above slot ${n}, which is consumed and unterminalized (relay processed_txn_seq ${processed}) `,
        );
      }
    }
  }
  return ok();
});

/**
 * §2.13, §3.19, §8.22 clause 5, §8.25 clause 4. A `PENDING(record, op_index)`
 * reference must still name an operation that exists and still has the
 * exact version the reference was authored against.
 *
 * §6.4 suffix repair re-stamps both ops together; rewriting one without the
 * other leaves a base naming a vanished version.
 * Checking only that the target index is in range would miss that. §3.19
 * abort empties the body, which has the same effect on a dependent.
 */
const inv_pending_refs_consistent = inv("inv_pending_refs_consistent [§2.13, §3.19, §8.22, §8.25]", (w, name) => {
  for (const [clientKey, client] of entries(w.clients)) {
    const records = client.durable.pendingTransactions;
    for (const [key, txn] of entries(records)) {
      if (!isOpen(txn)) continue;
      const body = latestBody(txn);
      if (body === null || body.kind !== "mutation") continue;
      const where = `client ${clientKey} txn ${key}`;

      for (const meta of txn.opMetadata) {
        const op = body.ops[meta.opIndex];
        if (op === undefined) {
          return fail(
            name,
            `${where}: opMetadata names op index ${meta.opIndex}, which the current body does not have`,
          );
        }
        const source = meta.baseSource;
        if (source === null || source.kind !== "pending") continue;
        const targetKey = String(source.localTxnRecordId);
        if (!has(records, targetKey)) {
          return fail(
            name,
            `${where}: baseSource names retained record '${targetKey}', which is gone (§2.13 forbids dropping it)`,
          );
        }
        const targetBody = latestBody(records[targetKey]);
        if (targetBody === null || targetBody.kind !== "mutation") {
          return fail(
            name,
            `${where}: baseSource names '${targetKey}', whose body is an abort: the referenced op no longer exists (§2.13, §3.19)`,
          );
        }
        const targetOp = targetBody.ops[source.opIndex];
        if (targetOp === undefined) {
          return fail(
            name,
            `${where}: baseSource names op ${source.opIndex} of '${targetKey}', which has ${targetBody.ops.length} ops`,
          );
        }
        if (op.kind === "set" && op.mode === "exact_base" && op.base.kind === "present") {
          if (!hlcEqual(op.base.hlc, targetOp.hlc)) {
            return fail(
              name,
              `${where} op ${meta.opIndex}: exact base HLC no longer equals the HLC of the PENDING op it names (${JSON.stringify(op.base.hlc)} vs ${JSON.stringify(targetOp.hlc)})`,
            );
          }
          // §4.10. The declared hash is the version this edit was authored
          // from, and `baseValue` is the client's retained copy of it. §2.13
          // moves the HLC when the named op is repaired; the bytes stay. A
          // hash rebuilt from the predecessor's post-repair value declares
          // that version as the ancestor, so §4.9 raises no conflict and
          // whatever the repair folded in from another device is overwritten
          // with nothing reported.
          //
          // Only under PENDING. `baseFromCurrent` sets the base to the relay's
          // version and `retryMerge` moves `baseSource` to RELAY in the same
          // step, so a RELAY base and a stale `baseValue` disagree by design.
          if (meta.baseValue !== null && String(op.base.hash) !== String(valueDigest(meta.baseValue))) {
            return fail(
              name,
              `${where} op ${meta.opIndex}: exact base declares hash ${String(op.base.hash)} while the retained ancestor bytes digest to ${String(valueDigest(meta.baseValue))}; §4.10 keeps a queued edit authored against the version it was written from`,
            );
          }
        }
      }
    }
  }
  return ok();
});

/**
 * §2.8 writer stamp order. One writer's HLC-bearing ops, taken in causal order
 * (`device_txn_seq`, then op index), carry strictly increasing HLCs across
 * every unfinalized local transaction that is pending or committed. Repairs
 * (§4.7, §4.9, §6.2) may not break it, and a transaction the relay rejected
 * never entered it.
 */
const inv_writer_stamp_order = inv("inv_writer_stamp_order [§2.8, §6.4]", (w, name) => {
  for (const [clientKey, client] of entries(w.clients)) {
    const byWriter = new Map<string, { seq: number; key: string; ops: readonly MutationOp[] }[]>();
    for (const [key, txn] of entries(client.durable.pendingTransactions)) {
      if (!isOpen(txn)) continue;
      const slot = txn.slotState;
      if (slot.kind === "terminal_awaiting_cursor" && slot.receipt.outcome.kind !== "committed") continue;
      const body = latestBody(txn);
      if (body === null || body.kind !== "mutation") continue;
      const list = byWriter.get(String(txn.writerId)) ?? [];
      list.push({ seq: txn.deviceTxnSeq, key, ops: body.ops });
      byWriter.set(String(txn.writerId), list);
    }
    for (const list of byWriter.values()) {
      list.sort((a, b) => a.seq - b.seq);
      let previous: { hlc: MutationOp["hlc"]; where: string } | null = null;
      for (const txn of list) {
        for (let i = 0; i < txn.ops.length; i += 1) {
          const hlc = txn.ops[i].hlc;
          const where = `txn ${txn.key} (seq ${txn.seq}) op ${i}`;
          if (previous !== null && compareHlc(hlc, previous.hlc) <= 0) {
            return fail(
              name,
              `client ${clientKey}: ${where} has HLC ${JSON.stringify(hlc)}, not strictly above ${previous.where} at ${JSON.stringify(previous.hlc)}`,
            );
          }
          previous = { hlc, where };
        }
      }
    }
  }
  return ok();
});

/**
 * §2.13. `base_source = RELAY` declares the field's newest live version as of
 * this op's own HLC. A still-unresolved local `set` of the same field,
 * authored earlier than this op yet naming a later version than the one
 * RELAY declares, is a live version that already existed when this op was
 * authored and that RELAY missed: §2.13 requires the reference to be
 * PENDING, naming that op, not RELAY.
 *
 * "Authored earlier" is read off the candidate's own HLC against this op's:
 * one writer's emitted HLCs strictly increase across its own local ops
 * (§2.8, §2.11), so a smaller HLC on a still-unresolved set stamped by the
 * same writer is exactly a set that writer authored first. Comparison is
 * scoped to ops stamped by the op's own writer: §2.1 restarts a new
 * writer's sequence, so an HLC stamped under a different writer orders
 * against this one only by wall time, not by which was authored first.
 *
 * Scoped to a transaction §4.9 has never rebased. A rebase's own RELAY tag
 * names the version the receipt just reported, which §4.9 (not this
 * ordering) governs, and which is current knowledge no still-unresolved
 * local set can predate.
 */
const inv_relay_base_is_newest = inv("inv_relay_base_is_newest [§2.13]", (w, name) => {
  for (const [clientKey, client] of entries(w.clients)) {
    const records = client.durable.pendingTransactions;
    const open = entries(records).filter(([, txn]) => isOpen(txn));

    for (const [key, txn] of open) {
      if (txn.rebaseAttempts > 0) continue;
      const body = latestBody(txn);
      if (body === null || body.kind !== "mutation") continue;
      const where = `client ${clientKey} txn ${key}`;

      for (const meta of txn.opMetadata) {
        if (meta.baseSource === null || meta.baseSource.kind !== "relay") continue;
        const op = body.ops[meta.opIndex];
        if (op === undefined || op.kind !== "set" || op.mode !== "exact_base" || op.base.kind !== "present") {
          continue;
        }
        const wanted = fieldKey({ table: op.table, rowUid: op.rowUid, field: op.field });

        for (const [otherKey, other] of open) {
          const otherBody = latestBody(other);
          if (otherBody === null || otherBody.kind !== "mutation") continue;

          for (let i = 0; i < otherBody.ops.length; i += 1) {
            const candidate = otherBody.ops[i];
            if (otherKey === key && i === meta.opIndex) continue;
            if (candidate.kind !== "set") continue;
            if (fieldKey({ table: candidate.table, rowUid: candidate.rowUid, field: candidate.field }) !== wanted) {
              continue;
            }
            if (candidate.hlc.writerId !== op.hlc.writerId) continue;
            if (compareHlc(candidate.hlc, op.hlc) >= 0) continue;
            if (compareHlc(candidate.hlc, op.base.hlc) > 0) {
              return fail(
                name,
                `${where} op ${meta.opIndex}: baseSource is RELAY at ${JSON.stringify(op.base.hlc)}, but client ${clientKey} txn ${otherKey} op ${i} is an earlier-authored still-unresolved local set of the same field at the later HLC ${JSON.stringify(candidate.hlc)}`,
              );
            }
          }
        }
      }
    }
  }
  return ok();
});

/**
 * §8.24. A local transaction is never automatically split into some ops
 * pending, some quarantined, some discarded.
 *
 * The split itself is unrepresentable (`slotState` and quarantine are
 * whole-intent). What remains is that the one decision is coherent: a slot
 * is never simultaneously quarantined and holding a committed outcome.
 * Scoped to one epoch: §3.18 requires an old-epoch transaction to be
 * quarantined regardless of the abandoned history.
 */
const inv_no_split_transaction = inv("inv_no_split_transaction [§8.24]", (w, name) => {
  for (const [clientKey, client] of entries(w.clients)) {
    const epoch = String(client.durable.shadowEpoch);
    // A §2.12 held intent quarantined before it was authored occupies no
    // slot. Keying it as "null/null" would make every such entry look like
    // the same slot.
    const quarantined = new Set(
      values(client.durable.quarantine)
        .filter((q) => q.originalWriterId !== null && q.originalDeviceTxnSeq !== null)
        .map((q) => `${String(q.originalWriterId)}/${String(q.originalDeviceTxnSeq)}`),
    );
    for (const [key, txn] of entries(client.durable.pendingTransactions)) {
      const slot = `${String(txn.writerId)}/${String(txn.deviceTxnSeq)}`;
      if (!quarantined.has(slot)) continue;
      const state = txn.slotState;
      if (state.kind !== "terminal_awaiting_cursor" && state.kind !== "terminal_finalized") {
        continue;
      }
      if (state.receipt.outcome.kind !== "committed") continue;
      if (String(state.receipt.outcomeEpoch) !== epoch) continue;
      return fail(
        name,
        `client ${clientKey} txn ${key}: slot ${slot} is quarantined AND holds a committed outcome in the current epoch`,
      );
    }
  }
  return ok();
});

/**
 * §5.7. Once the client's cursor has fallen below the tombstone floor it
 * has processed, it has missed a hard purge and only a snapshot discharges
 * the obligation. Equivalently, a client that does not hold the obligation
 * has never let its cursor fall below its own floor. Using the relay's
 * floor would fail an offline client that has not been told the new floor.
 */
const inv_below_floor_needs_snapshot = inv("inv_below_floor_needs_snapshot [§5.7]", (w, name) => {
  for (const [key, client] of entries(w.clients)) {
    const d = client.durable;
    if (d.resyncRequired) continue;
    if (Number(d.lastRelaySeq) < Number(d.tombstoneFloorSeq)) {
      return fail(
        name,
        `client ${key} cursor ${String(d.lastRelaySeq)} is below its own tombstone floor ${String(d.tombstoneFloorSeq)} yet resyncRequired is false`,
      );
    }
  }
  return ok();
});

/** §5.7, §8.19. A client cursor never runs past the relay's own sequence. */
const inv_cursor_bound = inv("inv_cursor_bound [§5.7, §8.19]", (w, name) => {
  const scope = theScope(w.relay);
  if (scope === null) return ok();
  for (const [key, client] of entries(w.clients)) {
    const d = client.durable;
    if (String(d.shadowEpoch) !== String(scope.epoch)) continue;
    if (Number(d.lastRelaySeq) > Number(scope.relaySeq)) {
      return fail(
        name,
        `client ${key} cursor ${String(d.lastRelaySeq)} exceeds relay relaySeq ${String(scope.relaySeq)} in epoch ${String(scope.epoch)}`,
      );
    }
  }
  return ok();
});

/**
 * §1.5, §5.3, §8.10, §8.19. A receipt is never a current-state carrier, so
 * a client's relay shadow only ever holds field versions the relay has
 * actually held. Addresses the relay no longer has are ignored (a purge the
 * client has not processed is legitimate).
 */
const inv_shadow_sound = inv("inv_shadow_sound [§1.5, §5.3, §8.10, §8.19]", (w, name) => {
  const scope = theScope(w.relay);
  if (scope === null) return ok();
  const relayFields = relayFieldsByAddress(w.relay);
  for (const [key, client] of entries(w.clients)) {
    const d = client.durable;
    if (String(d.shadowEpoch) !== String(scope.epoch)) continue;
    for (const record of values(d.shadow.fields)) {
      const authoritative = relayFields.get(fieldAddr(record));
      if (authoritative === undefined) continue;
      if (compareHlc(record.hlc, authoritative.hlc) > 0) {
        return fail(
          name,
          `client ${key} holds ${fieldAddr(record)} at a version the relay never had (${JSON.stringify(record.hlc)} > ${JSON.stringify(authoritative.hlc)})`,
        );
      }
      if (Number(record.relaySeq) > Number(scope.relaySeq)) {
        return fail(
          name,
          `client ${key} holds ${fieldAddr(record)} at relaySeq ${String(record.relaySeq)} above the relay's ${String(scope.relaySeq)}`,
        );
      }
    }
  }
  return ok();
});

/**
 * §5.4, §8.21. If a client has installed authoritative state through
 * sequence C, then for every current record whose latest `relaySeq <= C` its
 * shadow holds that record's authoritative state. This is why ordinary
 * incremental pull is sufficient and no current-state point read exists.
 *
 * The check does not apply across a different epoch (§2.9), while
 * `resyncRequired` is set (§5.7), or for rows at or below the floor the
 * client has processed (§6.10).
 * Mid-snapshot is not exempted: `EphemeralState` cannot distinguish
 * "snapshot in flight" from "snapshot admitted".
 */
const inv_shadow_complete = inv("inv_shadow_complete [§5.4, §8.21]", (w, name) => {
  const scope = theScope(w.relay);
  if (scope === null) return ok();
  const relayRows = relayRowsByAddress(w.relay);

  for (const [key, client] of entries(w.clients)) {
    const d = client.durable;
    if (String(d.shadowEpoch) !== String(scope.epoch)) continue;
    if (d.resyncRequired) continue;
    const cursor = Number(d.lastRelaySeq);
    const clientFloor = Number(d.tombstoneFloorSeq);

    const shadowFields = new Map<string, FieldRecord>();
    for (const r of values(d.shadow.fields)) shadowFields.set(fieldAddr(r), r);
    const shadowRows = new Map<string, RowRecord>();
    for (const r of values(d.shadow.rows)) shadowRows.set(rowAddr(r), r);

    for (const record of values(scope.rows)) {
      if (Number(record.relaySeq) > cursor) continue;
      if (record.liveness.state === "deleted" && Number(record.liveness.tombstoneSeq) <= clientFloor) {
        continue; // §6.10 removed it locally
      }
      const held = shadowRows.get(rowAddr(record));
      if (held === undefined) {
        return fail(
          name,
          `client ${key} (cursor ${cursor}) is missing row ${rowAddr(record)}, whose relaySeq is ${String(record.relaySeq)}`,
        );
      }
      if (
        held.liveness.state !== record.liveness.state ||
        !hlcEqual(held.liveness.hlc, record.liveness.hlc) ||
        String(tombstoneSeqOf(held)) !== String(tombstoneSeqOf(record))
      ) {
        return fail(
          name,
          `client ${key} holds a stale row at ${rowAddr(record)}: ${held.liveness.state}/${String(tombstoneSeqOf(held))} vs authoritative ${record.liveness.state}/${String(tombstoneSeqOf(record))}`,
        );
      }
    }

    for (const record of values(scope.fields)) {
      if (Number(record.relaySeq) > cursor) continue;
      const owner = relayRows.get(rowKey(record));
      if (
        owner !== undefined &&
        owner.liveness.state === "deleted" &&
        Number(owner.liveness.tombstoneSeq) <= clientFloor
      ) {
        continue;
      }
      const held = shadowFields.get(fieldAddr(record));
      if (held === undefined) {
        return fail(
          name,
          `client ${key} (cursor ${cursor}) is missing field ${fieldAddr(record)}, whose relaySeq is ${String(record.relaySeq)}`,
        );
      }
      if (!hlcEqual(held.hlc, record.hlc) || !bytesEqual(held.value, record.value)) {
        return fail(
          name,
          `client ${key} holds a stale value at ${fieldAddr(record)}: ${JSON.stringify(held.hlc)} vs authoritative ${JSON.stringify(record.hlc)}`,
        );
      }
    }
  }
  return ok();
});

/**
 * §2.12, §5.5, §8.21: the overlay, per key.
 *
 * The overlay may differ from the shadow only where unsettled local intent
 * owns the key. Both directions, because "differ" includes absence: an
 * overlay entry at an unowned address must equal the shadow, and a shadow
 * field at an unowned address must be shown. Checking only the first would
 * let a client hide authoritative state with no local intent to justify it.
 *
 * Ownership is the union of: a key an open local transaction writes
 * (§5.19); a key named by a quarantined intent's ops (§8.33); a key named
 * by held intent (§2.12). Field overlay and row overlay use the
 * same rule.
 */
interface OverlayOwnership {
  readonly fields: ReadonlySet<string>;
  readonly rows: ReadonlySet<string>;
}

/** Ops that write a field register, and ops that write a liveness register. */
function addOwnedKeys(ops: readonly MutationOp[], fields: Set<string>, rows: Set<string>): void {
  for (const op of ops) {
    if (op.kind === "set") {
      fields.add(fieldKey({ table: op.table, rowUid: op.rowUid, field: op.field }));
    } else {
      // §4.3 create installs the liveness register live; §4.11 delete
      // and restore write it. All three make the row's visible liveness
      // (§7.11) the client's own until the intent settles.
      rows.add(rowKey({ table: op.table, rowUid: op.rowUid }));
    }
  }
}

function overlayOwnedAddresses(durable: ClientDurableState): OverlayOwnership {
  const fields = new Set<string>();
  const rows = new Set<string>();
  for (const txn of values(durable.pendingTransactions)) {
    if (!isOpen(txn)) continue;
    const body = latestBody(txn);
    if (body === null || body.kind !== "mutation") continue;
    addOwnedKeys(body.ops, fields, rows);
  }
  for (const intent of values(durable.quarantine)) {
    addOwnedKeys(intent.ops, fields, rows);
  }
  // §2.12 held intent names no ops yet, so its keys are derived from the same
  // application intent the core will author from.
  const held = heldIntentKeys(durable);
  for (const k of held.fields) fields.add(k);
  for (const k of held.rows) rows.add(k);
  return { fields, rows };
}

const inv_overlay_matches_shadow_per_key = inv(
  "inv_overlay_matches_shadow_per_key [§2.12, §5.5, §7.11, §8.21]",
  (w, name) => {
    for (const [key, client] of entries(w.clients)) {
      const d = client.durable;
      const owned = overlayOwnedAddresses(d);

      const shadowByAddress = new Map<string, FieldRecord>();
      for (const record of values(d.shadow.fields)) {
        shadowByAddress.set(fieldAddr(record), record);
      }
      const overlayByAddress = new Map<string, { readonly value: Uint8Array }>();
      for (const entry of values(d.overlay.fields)) {
        overlayByAddress.set(fieldKey(entry), entry);
      }

      for (const [addr, entry] of [...overlayByAddress].sort()) {
        if (owned.fields.has(addr)) continue;
        const held = shadowByAddress.get(addr);
        if (held === undefined) {
          return fail(
            name,
            `client ${key} shows the application a value at ${addr} that its shadow does not hold, and no unsettled intent owns it`,
          );
        }
        if (!bytesEqual(entry.value, held.value)) {
          return fail(
            name,
            `client ${key} shows a value at ${addr} that differs from authoritative state, and no unsettled intent owns it`,
          );
        }
      }

      for (const addr of [...shadowByAddress.keys()].sort()) {
        if (owned.fields.has(addr)) continue;
        if (!overlayByAddress.has(addr)) {
          return fail(
            name,
            `client ${key} holds authoritative state at ${addr} but shows the application nothing there, and no unsettled intent owns it`,
          );
        }
      }

      // ---- rows, by exactly the same rule (§7.11's visible liveness) ----
      const shadowRows = new Map<string, RowRecord>();
      for (const record of values(d.shadow.rows)) {
        shadowRows.set(rowAddr(record), record);
      }
      const overlayRows = new Map<string, { readonly liveness: string }>();
      for (const entry of values(d.overlay.rows)) {
        overlayRows.set(rowKey(entry), entry);
      }

      for (const [addr, entry] of [...overlayRows].sort()) {
        if (owned.rows.has(addr)) continue;
        const held = shadowRows.get(addr);
        if (held === undefined) {
          return fail(
            name,
            `client ${key} shows the application a row at ${addr} that its shadow does not hold, and no unsettled intent owns it`,
          );
        }
        if (entry.liveness !== held.liveness.state) {
          return fail(
            name,
            `client ${key} shows ${addr} as ${entry.liveness} while authoritative state says ${held.liveness.state}, and no unsettled intent owns it`,
          );
        }
      }

      for (const addr of [...shadowRows.keys()].sort()) {
        if (owned.rows.has(addr)) continue;
        if (!overlayRows.has(addr)) {
          return fail(
            name,
            `client ${key} holds authoritative row state at ${addr} but shows the application nothing there, and no unsettled intent owns it`,
          );
        }
      }
    }
    return ok();
  },
);

/**
 * Quiescence, in the state form the harness already affords. Within one
 * epoch, a client that shares the relay's epoch and floor, has pulled to the
 * relay's own sequence, needs no resync, and holds no open carrier.
 *
 * §5.1 keys carriers by phase, so no carrier of any kind may be outstanding.
 */
function quiescent(client: ClientState, scope: ScopeState): boolean {
  const d = client.durable;
  if (String(d.shadowEpoch) !== String(scope.epoch)) return false;
  if (Number(d.lastRelaySeq) !== Number(scope.relaySeq)) return false;
  if (Number(d.tombstoneFloorSeq) !== Number(scope.tombstoneFloorSeq)) return false;
  if (d.resyncRequired) return false;
  return !anyCarrierOpen(client.ephemeral);
}

/**
 * §2.3's wedge under quiescence. A sequence number this client consumed, that
 * the relay never terminalized, and that no record holds any more.
 *
 * The bound on outstanding work is the client's own consumption watermark.
 * Every number between the relay's terminal prefix and `nextDeviceTxnSeq`
 * must still be held as a record. §3.19's abort is the only thing that closes
 * a slot without mutating a domain register, and it needs the record, so a
 * number that was consumed and dropped is a hole nothing can fill. The relay
 * then refuses every later slot `missing_predecessor` for as long as that
 * writer lives.
 *
 * Exported so `inv_converged` and `world.search.ts`'s
 * `w_writer_sequence_wedge` cannot ask different questions about one state.
 */
export function quiescentSequenceHole(w: WorldState): string | null {
  const scope = theScope(w.relay);
  if (scope === null) return null;
  for (const [key, client] of entries(w.clients)) {
    const d = client.durable;
    if (!quiescent(client, scope)) continue;
    // §3.17 and §3.18 abandon a whole sequence instead of closing it, and a
    // replacement starts at 1, so neither is this case. §2.4 stamps
    // `authored_epoch` at authoring and `relayPush` refuses every attempt of
    // an earlier one, so a client whose confirmed epoch is behind the scope's
    // owes no number either.
    if (migrationWarranted(d)) continue;
    if (d.writerEpoch === null || String(d.writerEpoch) !== String(scope.epoch)) continue;
    const writer = findWriter(w.relay, scope.scopeId, d.writerId);
    if (writer === null || String(writer.epoch) !== String(scope.epoch)) continue;
    if (relayWriterUnused(d, w.relay, writer)) continue;

    const held = new Set<number>();
    for (const txn of values(d.pendingTransactions)) {
      if (txn.writerId === d.writerId) held.add(Number(txn.deviceTxnSeq));
    }
    const processed = Number(writer.processedTxnSeq);
    for (let n = processed + 1; n < Number(d.nextDeviceTxnSeq); n += 1) {
      if (held.has(n)) continue;
      return `quiescent client ${key} consumed slot ${n} of ${String(d.writerId)} and holds no record for it (relay processed_txn_seq ${processed}, client nextDeviceTxnSeq ${String(d.nextDeviceTxnSeq)}); nothing can fill that number and every later slot is refused missing_predecessor`;
    }
  }
  return null;
}

/**
 * §8.33 quiescent convergence, in two clauses.
 *
 * Quiescence is `quiescent` above.
 *
 * §5.14 shadow equality. Such a client's shadow equals the relay's
 * authoritative set, compared by address, both directions. Outstanding local
 * work does not qualify the claim. §5.5 writes the shadow from an admitted
 * pull or snapshot alone, so an unsettled intent lives in the overlay and a
 * §5.19 reconciled one lives in quarantine; neither is in the set compared
 * here.
 *
 * §2.3 bounded outstanding work, in `quiescentSequenceHole` above. Quiescence
 * with work outstanding is a client that has not converged YET only while the
 * work can still be pushed. A number that was consumed and dropped is a hole
 * nothing can fill, the relay refuses every later slot `missing_predecessor`
 * for as long as the writer lives, and this client never converges again.
 *
 * `inv_no_writer_sequence_hole` reads the same §2.3 rule from the slots a
 * client still has to push, so it is silent about a writer whose last record
 * left. This clause reads it from the numbers the client consumed, and is not.
 */
const inv_converged = inv("inv_converged [§1.3, §2.3, §5.14, §8.33]", (w, name) => {
  const scope = theScope(w.relay);
  if (scope === null) return ok();

  for (const [key, client] of entries(w.clients)) {
    const d = client.durable;
    if (!quiescent(client, scope)) continue;

    const expectedRows = new Set(
      values(relayRows(w.relay))
        .filter((r) => r.liveness.state === "live" || Number(r.liveness.tombstoneSeq) > Number(scope.tombstoneFloorSeq))
        .map(rowAddr),
    );
    const heldRows = new Set(values(d.shadow.rows).map(rowAddr));
    for (const addr of [...expectedRows].sort()) {
      if (!heldRows.has(addr)) {
        return fail(name, `converged client ${key} is missing row ${addr}`);
      }
    }
    for (const addr of [...heldRows].sort()) {
      if (!expectedRows.has(addr)) {
        return fail(name, `converged client ${key} holds row ${addr}, which the relay does not`);
      }
    }

    const expectedFields = relayFieldsByAddress(w.relay);
    const heldFields = new Map<string, FieldRecord>();
    for (const r of values(d.shadow.fields)) heldFields.set(fieldAddr(r), r);
    for (const [addr, record] of [...expectedFields].sort()) {
      const held = heldFields.get(addr);
      if (held === undefined) {
        return fail(name, `converged client ${key} is missing field ${addr}`);
      }
      if (!hlcEqual(held.hlc, record.hlc) || !bytesEqual(held.value, record.value)) {
        return fail(name, `converged client ${key} disagrees on field ${addr}`);
      }
    }
    for (const addr of [...heldFields.keys()].sort()) {
      if (!expectedFields.has(addr)) {
        return fail(name, `converged client ${key} holds field ${addr}, which the relay does not`);
      }
    }
  }

  const wedge = quiescentSequenceHole(w);
  return wedge === null ? ok() : fail(name, wedge);
});

// ===========================================================================
// §7.2 and §7.11 per-client schema projection over one shared schema-blind shadow.
// ===========================================================================

const DEFAULT_CLIENT_SCHEMA: SchemaDescriptor = schemaDescriptorFor(NARROW_SCHEMA_DEFINITION);

function schemaForClient(config: WorldConfig, clientKey: string): SchemaDescriptor {
  return config.clientSchemas?.get(clientKey) ?? DEFAULT_CLIENT_SCHEMA;
}

function tableFor(descriptor: SchemaDescriptor): TableDescriptor | undefined {
  return descriptor.tables.find((t) => String(t.table) === String(TABLE));
}

/**
 * §7.3 Column lookup against a descriptor's table.
 * The world's own field names are its identity space directly (see `LWW_FIELDS`
 * in `world.fixtures.ts`), bypassing identity translation.
 */
function fieldByColumn(table: TableDescriptor, column: string): FieldDescriptor | undefined {
  return table.fields.find((f) => f.column === column);
}

export interface VisibleRow {
  readonly address: string;
  /** Bare column name to its decoded value per §7.11. */
  readonly fields: ReadonlyMap<string, string>;
}

/**
 * §7.11 row-hiding predicate and declared-field projection, evaluated
 * against `client`'s raw shadow under `descriptor`. `requiredColumns` is the
 * only hiding rule. `fieldByColumn` is a plain column lookup against the same
 * descriptor, skipping identity resolution.
 */
export function visibleRows(client: ClientState, descriptor: SchemaDescriptor): ReadonlyMap<string, VisibleRow> {
  const out = new Map<string, VisibleRow>();
  const table = tableFor(descriptor);
  if (table === undefined) return out;

  const required = requiredColumns(table);
  const fieldsByRow = new Map<string, FieldRecord[]>();
  for (const record of values(client.durable.shadow.fields)) {
    const key = rowKey(record);
    const list = fieldsByRow.get(key);
    if (list === undefined) fieldsByRow.set(key, [record]);
    else list.push(record);
  }

  for (const row of values(client.durable.shadow.rows)) {
    if (row.liveness.state !== "live") continue;
    const addr = rowAddr(row);
    const rowFields = fieldsByRow.get(addr) ?? [];
    const byColumn = new Map(rowFields.map((r) => [String(r.field), r] as const));

    let hidden = false;
    for (const column of required) {
      const record = byColumn.get(column.column);
      if (record === undefined) {
        if (!column.hasDefault) {
          hidden = true;
          break;
        }
        continue;
      }
      if (decodeCanonical(record.value) === "NULL") {
        hidden = true;
        break;
      }
    }
    if (hidden) continue;

    const fields = new Map<string, string>();
    for (const record of rowFields) {
      const column = String(record.field);
      if (fieldByColumn(table, column) === undefined) continue;
      fields.set(column, decodeCanonical(record.value));
    }
    out.set(addr, { address: addr, fields });
  }
  return out;
}

/**
 * §7.11 quiescent convergence, narrowed to what a client's own schema shows
 * it. Two quiescent clients sharing a schema must show the same rows with the
 * same values. Two quiescent clients on different schemas make no claim here,
 * as `inv_converged` already asserts they agree on the raw shadow underneath.
 */
function makeVisibleConverged(config: WorldConfig): WorldInvariant {
  return inv("inv_visible_converged [§7.11, cites inv_converged for raw shadow agreement]", (w, name) => {
    const scope = theScope(w.relay);
    if (scope === null) return ok();

    const keys = Object.keys(w.clients).sort();
    for (let i = 0; i < keys.length; i += 1) {
      for (let j = i + 1; j < keys.length; j += 1) {
        const keyA = keys[i];
        const keyB = keys[j];
        const clientA = w.clients[keyA];
        const clientB = w.clients[keyB];
        if (!quiescent(clientA, scope) || !quiescent(clientB, scope)) continue;

        const descA = schemaForClient(config, keyA);
        const descB = schemaForClient(config, keyB);
        if (String(descA.artifactHash) !== String(descB.artifactHash)) continue;

        const rowsA = visibleRows(clientA, descA);
        const rowsB = visibleRows(clientB, descB);
        for (const [addr, rowA] of rowsA) {
          const rowB = rowsB.get(addr);
          if (rowB === undefined) {
            return fail(
              name,
              `quiescent clients ${keyA}/${keyB} share a schema: ${keyA} shows row ${addr}, ${keyB} does not`,
            );
          }
          for (const [column, value] of rowA.fields) {
            if (rowB.fields.get(column) !== value) {
              return fail(name, `quiescent clients ${keyA}/${keyB} disagree on visible field ${column} at row ${addr}`);
            }
          }
          for (const column of rowB.fields.keys()) {
            if (!rowA.fields.has(column)) {
              return fail(
                name,
                `quiescent clients ${keyA}/${keyB} disagree: ${keyB} shows extra field ${column} at row ${addr}`,
              );
            }
          }
        }
        for (const addr of rowsB.keys()) {
          if (!rowsA.has(addr)) {
            return fail(
              name,
              `quiescent clients ${keyA}/${keyB} share a schema: ${keyB} shows row ${addr}, ${keyA} does not`,
            );
          }
        }
      }
    }
    return ok();
  });
}

// ===========================================================================
// Genesis authoring before anything has been negotiated (§2.1)
// ===========================================================================

/**
 * §2.1 genesis condition.
 *
 * §2.4 and §3.8 fix an attempt's identity with `authoredEpoch` at authoring time.
 * `relayPush` refuses forever any attempt whose `authoredEpoch != auth.epoch`.
 * An attempt authored before this client had an epoch confirmed would be permanently
 * unpushable. §2.12 holds the mutation until a fenced handshake supplies one.
 *
 * Never-confirmed is `null`. A client with no confirmed epoch holds no
 * authored incarnation at all, only held intent and inbox leftovers of
 * those holds after clone/rollback (no `txn_id`). `0` would be a
 * structurally valid epoch and would reach the wire. Non-vacuous because
 * the world seeds a genesis client (`c3`).
 */
const inv_no_ungrounded_epoch_stamp = inv(
  "inv_no_ungrounded_epoch_stamp [§2.1, §2.12, §3.5, §3.8, §8.38]",
  (w, name) => {
    for (const [key, client] of entries(w.clients)) {
      const d = client.durable;
      if (d.writerEpoch !== null) continue;
      for (const [txnKey, txn] of entries(d.pendingTransactions)) {
        return fail(
          name,
          `client ${key} has never had an epoch confirmed yet holds authored transaction ${txnKey} (${txn.attempts.length} attempt(s), first authoredEpoch=${
            txn.attempts.length === 0 ? "none" : String(txn.attempts[0].semanticBody.authoredEpoch)
          }); §2.12 requires the intent to be HELD until a handshake grounds it`,
        );
      }
      for (const [qKey, q] of entries(d.quarantine)) {
        // Inbox of a never-authored hold after clone/rollback. Not a
        // protocol incarnation; recover of empty ops is refused.
        if (q.txnId === null) continue;
        return fail(
          name,
          `client ${key} has never had an epoch confirmed yet holds quarantined incarnation ${qKey}; nothing could have been authored to quarantine`,
        );
      }
    }
    return ok();
  },
);

/**
 * §2.12 accepted-but-unauthored intent and the visibility obligation per §1.4,
 * where a client that never reaches a relay still works.
 *
 * The overlay-matches-shadow check is a permission. The overlay may
 * differ where unsettled intent owns the key. It cannot catch a key the
 * intent owns but the overlay does not show, because ownership is derived
 * from `heldIntentKeys`. This check is the obligation, stated over
 * `heldIntents` and the overlay directly.
 *
 *   - Every held `create` has a reservation unless a §3.17 migration is
 *     under way, or was under way when this create was accepted and not yet
 *     authored under the replacement writer. Genesis pause is not re-enterable per §2.12,
 *     so a blocked clock (§6.3) may outlive migration.
 *   - The reserved row is in the overlay, live, with the opening fields the
 *     intent gave it.
 *   - §2.7 converse: a reservation the writer has moved on from must not be
 *     shown.
 *
 * Presence is asserted unconditionally; `live`/`value` only where this held
 * intent is the sole writer of the key (another unsettled record is that
 * record's to decide, §4.11). Row-target ops are not resolved here.
 */
const inv_held_intent_is_visible = inv("inv_held_intent_is_visible [§1.4, §2.6, §2.12, §7.13]", (w, name) => {
  for (const [clientKey, client] of entries(w.clients)) {
    const d = client.durable;
    // §2.12 reserves a create's row when writer is stable (!migrationWarranted).
    // Unreserved create proves a §3.17 migration was warranted at accept time.
    // Per §2.12 and §6.3, blocked clock may outlive migration; genesis cannot.
    const paused = migrationWarranted(d) || d.blockedClock;

    const overlayRows = new Map<string, OverlayRowValue>();
    for (const entry of values(d.overlay.rows)) overlayRows.set(rowKey(entry), entry);
    const overlayFields = new Map<string, OverlayFieldValue>();
    for (const entry of values(d.overlay.fields)) overlayFields.set(fieldKey(entry), entry);

    for (const [key, held] of entries(d.heldIntents)) {
      const where = `client ${clientKey} held intent ${key}`;
      const ops = held.intent.ops;
      // Op index -> the address that op's created row is visible at, for the
      // later ops of the same intent that name it (§4.16).
      const createdHere = new Map<number, RowAddress>();

      for (let i = 0; i < ops.length; i += 1) {
        const op = ops[i];
        if (op.kind !== "create") continue;
        const reserved: HeldRowIdentity | undefined = held.reservedRows.find((r) => r.opIndex === i);
        if (reserved === undefined) {
          if (paused) continue;
          return fail(
            name,
            `${where} op ${i} creates a row in ${String(op.table)} but reserved no uid, and no §3.17 migration is under way (nor a blocked clock that could still be delaying one): §2.12 allocates row identity at hold time wherever the writer is stable`,
          );
        }
        const address: RowAddress = { table: op.table, rowUid: reserved.rowUid };
        if (String(reserved.writerId) !== String(d.writerId)) {
          // §2.7 the old namespace is never reused, so this uid names a row
          // that will never exist; authoring re-keys it under the new writer.
          if (overlayRows.has(rowKey(address))) {
            return fail(
              name,
              `${where} op ${i} still shows the application a row at ${rowKey(address)}, reserved under retired writer ${String(reserved.writerId)}; §2.7/§4.3 mean that uid can never be created`,
            );
          }
          continue;
        }

        createdHere.set(i, address);
        if (!overlayRows.has(rowKey(address))) {
          return fail(
            name,
            `${where} op ${i} created row ${rowKey(address)} and reserved its uid, but the application is shown nothing there: §2.12 makes a held create optimistically visible like any other mutation`,
          );
        }
      }
      if (createdHere.size === 0) continue;

      // This intent's own ops: §4.3 installs created rows live; a later
      // op of the same intent may overwrite them (§4.16 one transaction).
      const expectedRows = new Map<string, string>();
      const expectedFields = new Map<string, Uint8Array>();
      for (const [, address] of createdHere) expectedRows.set(rowKey(address), "live");
      for (const op of ops) {
        if (op.kind === "create" || op.target.kind !== "created") continue;
        const address = createdHere.get(op.target.opIndex);
        if (address === undefined) continue;
        if (op.kind === "set") {
          expectedFields.set(fieldKey({ ...address, field: op.field }), op.value);
        } else {
          expectedRows.set(rowKey(address), op.kind === "delete" ? "deleted" : "live");
        }
      }

      // Anything ANOTHER unsettled record writes on those keys is that
      // record's decision, not this one's (§4.11 orders them by HLC).
      const elsewhere = writersOtherThan(d, key);
      for (const [address, expected] of [...expectedRows].sort()) {
        if (elsewhere.rows.has(address)) continue;
        const shown = overlayRows.get(address);
        if (shown === undefined || shown.liveness !== expected) {
          return fail(
            name,
            `${where} is the only intent writing row ${address} and makes it ${expected}, but the application is shown ${shown === undefined ? "nothing" : shown.liveness}`,
          );
        }
      }
      for (const [address, expected] of [...expectedFields].sort()) {
        if (elsewhere.fields.has(address)) continue;
        const shown = overlayFields.get(address);
        if (shown === undefined) {
          return fail(
            name,
            `${where} is the only intent writing ${address}: an opening field of the row it creates: but the application is shown nothing there`,
          );
        }
        if (!bytesEqual(shown.value, expected)) {
          return fail(
            name,
            `${where} is the only intent writing ${address}, but the application is shown a different value`,
          );
        }
      }
    }
  }
  return ok();
});

/**
 * Every overlay key some record other than `exceptHeldKey` writes.
 *
 * Held intents contribute the addresses their ops name rather than the ones
 * the core resolves them to. Over-approximating here only ever removes a
 * key from the exact-state check, so it cannot manufacture a failure.
 */
function writersOtherThan(durable: ClientDurableState, exceptHeldKey: string): OverlayOwnership {
  const fields = new Set<string>();
  const rows = new Set<string>();
  for (const txn of values(durable.pendingTransactions)) {
    if (!isOpen(txn)) continue;
    const body = latestBody(txn);
    if (body === null || body.kind !== "mutation") continue;
    addOwnedKeys(body.ops, fields, rows);
  }
  for (const intent of values(durable.quarantine)) addOwnedKeys(intent.ops, fields, rows);
  for (const [key, held] of entries(durable.heldIntents)) {
    if (key === exceptHeldKey) continue;
    const createdHere = new Map<number, RowAddress>();
    for (const reserved of held.reservedRows) {
      const op = held.intent.ops[reserved.opIndex];
      if (op === undefined || op.kind !== "create") continue;
      const address: RowAddress = { table: op.table, rowUid: reserved.rowUid };
      createdHere.set(reserved.opIndex, address);
      rows.add(rowKey(address));
    }
    for (const op of held.intent.ops) {
      if (op.kind === "create") continue;
      const address = op.target.kind === "created" ? createdHere.get(op.target.opIndex) : op.target.row;
      if (address === undefined) continue;
      if (op.kind === "set") fields.add(fieldKey({ ...address, field: op.field }));
      else rows.add(rowKey(address));
    }
  }
  return { fields, rows };
}

// ===========================================================================
// Harness hygiene: not §8, but a violation here means the model itself lied
// ===========================================================================

const world_relay_scope_partition_consistent = inv("world_relay_scope_partition_consistent", (w, name) => {
  for (const [scopeId, scope] of entries(w.relay.scopes)) {
    for (const [key, field] of entries(scope.fields)) {
      if (String(field.scopeId) !== scopeId) {
        return fail(name, `scope ${scopeId} holds field ${key} whose own scopeId is ${String(field.scopeId)}`);
      }
    }
    for (const [key, row] of entries(scope.rows)) {
      if (String(row.scopeId) !== scopeId) {
        return fail(name, `scope ${scopeId} holds row ${key} whose own scopeId is ${String(row.scopeId)}`);
      }
    }
  }
  return ok();
});

const world_network_wellformed = inv("world_network_wellformed", (w, name) => {
  const seen = new Set<string>();
  for (const m of w.network) {
    const id = String(m.id);
    if (seen.has(id)) {
      return fail(name, `two in-flight messages share id ${id}`);
    }
    seen.add(id);
  }
  return ok();
});

const world_timers_wellformed = inv("world_timers_wellformed", (w, name) => {
  const seen = new Set<string>();
  for (const t of w.timers) {
    const id = `${String(t.clientId)}/${String(t.timerId)}`;
    if (seen.has(id)) {
      return fail(name, `timer ${id} is scheduled twice`);
    }
    seen.add(id);
    if (!has(w.clients, String(t.clientId))) {
      return fail(name, `timer ${id} belongs to no client`);
    }
  }
  return ok();
});

// ===========================================================================
// Partition: relay-side (holds against ANY input) vs client-side (assumes
// every client in the trace is a well-formed `ClientProtocol`).
//
// `relayInvariants` reads `w.relay` (plus `w.network`/`w.timers` wire
// bookkeeping) only, never a client's own durable state, so none of them can
// be made to fire by a client that never went through `ClientProtocol.step`:
// an adversarial envelope placed directly on the wire is exactly such an
// input, and this is the list a check against one must run.
//
// `clientInvariants` reads `w.clients[...].durable`, sometimes cross-checked
// against `w.relay` (`inv_converged`, `inv_equal_version_agrees`). Checking
// these against a trace that used
// an adversary channel toward the relay risks a state a well-formed client
// would never produce failing a check that assumes one did.
// ===========================================================================

export function relayInvariants(config: WorldConfig): readonly WorldInvariant[] {
  return [
    inv_server_seq_bound,
    inv_no_orphan_fields,
    inv_tombstone_floor,
    inv_tombstone_generation_shape,
    inv_tombstone_age_relay_sourced,
    inv_row_uid_below_watermark,
    makeReceiptBound(config),
    makeRetryBudget(config),
    makeRetryableReceiptsPerSlot(config),
    makeAckWindow(config),
    inv_receipts_above_ack_watermark,
    inv_terminal_absorbing,
    inv_one_terminal_per_slot,
    inv_retryable_set_is_narrow,
    inv_conflicts_are_terminal,
    inv_open_slot_binding,
    world_relay_scope_partition_consistent,
    world_network_wellformed,
    world_timers_wellformed,
  ];
}

export function clientInvariants(config: WorldConfig): readonly WorldInvariant[] {
  return [
    inv_equal_version_agrees,
    inv_shadow_epoch_coherent,
    inv_epoch_stamp_recoverable,
    inv_local_identity_independent,
    inv_slot_state_coherent,
    inv_no_writer_sequence_hole,
    inv_pending_refs_consistent,
    inv_writer_stamp_order,
    inv_relay_base_is_newest,
    inv_no_split_transaction,
    inv_below_floor_needs_snapshot,
    inv_cursor_bound,
    inv_shadow_sound,
    inv_shadow_complete,
    inv_overlay_matches_shadow_per_key,
    inv_converged,
    makeVisibleConverged(config),
    inv_no_ungrounded_epoch_stamp,
    inv_held_intent_is_visible,
    makeHeldIntentBound(config),
  ];
}

// ===========================================================================

export function createWorldInvariants(config: WorldConfig): readonly WorldInvariant[] {
  return [
    // relay structure
    inv_server_seq_bound,
    inv_no_orphan_fields,
    inv_tombstone_floor,
    inv_tombstone_generation_shape,
    inv_tombstone_age_relay_sourced,
    inv_row_uid_below_watermark,
    world_relay_scope_partition_consistent,
    // writer slots and receipts
    makeReceiptBound(config),
    makeRetryBudget(config),
    makeRetryableReceiptsPerSlot(config),
    makeAckWindow(config),
    inv_receipts_above_ack_watermark,
    inv_terminal_absorbing,
    inv_one_terminal_per_slot,
    inv_retryable_set_is_narrow,
    inv_conflicts_are_terminal,
    inv_open_slot_binding,
    // clocks
    inv_equal_version_agrees,
    // client storage
    inv_shadow_epoch_coherent,
    inv_epoch_stamp_recoverable,
    inv_local_identity_independent,
    inv_slot_state_coherent,
    inv_no_writer_sequence_hole,
    inv_pending_refs_consistent,
    inv_writer_stamp_order,
    inv_relay_base_is_newest,
    inv_no_split_transaction,
    inv_below_floor_needs_snapshot,
    inv_cursor_bound,
    inv_shadow_sound,
    inv_shadow_complete,
    inv_overlay_matches_shadow_per_key,
    inv_converged,
    makeVisibleConverged(config),
    // genesis (§2.1)
    inv_no_ungrounded_epoch_stamp,
    inv_held_intent_is_visible,
    makeHeldIntentBound(config),
    // harness hygiene
    world_network_wellformed,
    world_timers_wellformed,
  ];
}

export const INVARIANTS_FOR_TESTING = {
  inv_server_seq_bound,
  inv_no_orphan_fields,
  inv_tombstone_floor,
  inv_tombstone_generation_shape,
  inv_tombstone_age_relay_sourced,
  inv_row_uid_below_watermark,
  inv_receipts_above_ack_watermark,
  inv_terminal_absorbing,
  inv_one_terminal_per_slot,
  inv_retryable_set_is_narrow,
  inv_conflicts_are_terminal,
  inv_open_slot_binding,
  inv_equal_version_agrees,
  inv_epoch_stamp_recoverable,
  inv_local_identity_independent,
  inv_slot_state_coherent,
  inv_no_writer_sequence_hole,
  inv_pending_refs_consistent,
  inv_writer_stamp_order,
  inv_relay_base_is_newest,
  inv_no_split_transaction,
  inv_below_floor_needs_snapshot,
  inv_cursor_bound,
  inv_shadow_sound,
  inv_shadow_complete,
  inv_overlay_matches_shadow_per_key,
  inv_converged,
  inv_no_ungrounded_epoch_stamp,
  inv_held_intent_is_visible,
} as const;

/** Config-parameterized invariants, for the same direct negative testing. */
export const FACTORIES_FOR_TESTING = {
  makeReceiptBound,
  makeRetryBudget,
  makeRetryableReceiptsPerSlot,
  makeAckWindow,
  makeHeldIntentBound,
  makeVisibleConverged,
} as const;
