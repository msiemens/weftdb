/**
 * Projects a `ClientRuntime` into a `DatabaseHost`, and `SyncStatus` into
 * `SyncHealth`.
 */

import type { ClientState, QuarantinedIntent } from "../core/client/index.ts";
import { isRecoverable, recoverSafe } from "../core/client/migration.ts";
import { carrierOf, fieldKeyOf, heldIntentPressure, rowKeyOf } from "../core/client/index.ts";
import type { ClientRuntime } from "./runtime.ts";
import type { SchemaDescriptor } from "./schema.ts";
import type { IntentHandle, IntentStatus, QuarantineEntry, QuarantinedOpView, SyncHealth, SyncStatus } from "./api.ts";
import type { WeftDebug } from "./debug.ts";
import type { DatabaseHost } from "./host.ts";
import { diffChanges } from "./change-set.ts";

function projectStatus<T>(runtime: ClientRuntime<T>, schema: SchemaDescriptor): SyncStatus {
  const state = runtime.state;
  if (state === null) {
    throw new Error("this database is not started");
  }
  const { durable, ephemeral } = state;

  let pending = 0;
  let awaitingVisibility = 0;
  for (const txn of Object.values(durable.pendingTransactions)) {
    if (txn.slotState.kind === "terminal_awaiting_cursor") awaitingVisibility += 1;
    else if (txn.slotState.kind !== "terminal_finalized") pending += 1;
  }
  const held = heldIntentPressure(durable, schema);
  // §2.12 held intent is unsettled work too.
  pending += held.count;

  const phases = (["handshake", "push", "pull", "snapshot", "txn_status", "retire_writer"] as const).filter(
    (kind) => carrierOf(ephemeral, kind) !== null,
  );

  return {
    started: runtime.started,
    online: ephemeral.online,
    sessionEstablished: ephemeral.sessionId !== null,
    scopeForbidden: ephemeral.scopeRefusedAtMs !== null,
    outstandingPhases: phases,
    pendingIntentCount: pending,
    heldIntentCount: held.count,
    heldIntentBytes: held.bytes,
    heldIntentLimitBytes: held.limitBytes,
    heldIntentAtLimit: held.atLimit,
    awaitingVisibilityCount: awaitingVisibility,
    resyncRequired: durable.resyncRequired,
    blockedClock: durable.blockedClock,
    writerPaused: ephemeral.statusScan !== null,
    clientTransactionOpen: runtime.clientTransactionOpen,
    writesWaitingOnClientTransaction: runtime.writesWaitingOnClientTransaction,
    quarantinedCount: Object.keys(durable.quarantine).length,
    cursor: durable.lastRelaySeq,
    epoch: durable.writerEpoch,
    writerId: durable.writerId,
  };
}

/**
 * §7.11 / §5.7 / §6.3 / §2.12. Derived from `SyncStatus`.
 * `attention` comes first: its causes are durable and a user cannot
 * recover unaided.
 */
export function projectHealth(status: SyncStatus): SyncHealth {
  const reasons: ("resync_required" | "blocked_clock" | "quarantined" | "held_intent_limit" | "scope_forbidden")[] = [];
  if (status.scopeForbidden) reasons.push("scope_forbidden");
  if (status.resyncRequired) reasons.push("resync_required");
  if (status.blockedClock) reasons.push("blocked_clock");
  if (status.quarantinedCount > 0) reasons.push("quarantined");
  // §2.12: at the bound every further write is refused, which is the one
  // point where a paused client stops accepting the user's work.
  if (status.heldIntentAtLimit) reasons.push("held_intent_limit");
  if (reasons.length > 0) return { kind: "attention", reasons };

  if (!status.started) return { kind: "stopped" };
  if (!status.online) {
    return { kind: "offline", pendingIntentCount: status.pendingIntentCount };
  }
  if (status.outstandingPhases.length > 0) return { kind: "syncing" };
  return { kind: "idle" };
}

/**
 * A `ClientRuntime` in this process, as a `DatabaseHost`. Projections live
 * here so `Database` is the same whether state is local or a port away.
 */
export function localHost<DomainTx>(
  runtime: ClientRuntime<DomainTx>,
  schema: SchemaDescriptor,
  extras?: { readonly debug?: WeftDebug },
): DatabaseHost {
  return {
    start: () => runtime.start(),
    stop: () => runtime.stop(),
    setOnline: (online) => runtime.setOnline(online),
    wake: () => runtime.wake(),
    mutate: (intent) => runtime.mutate(intent),
    beginClientTransaction: () => runtime.beginClientTransaction(),
    applyClientTransaction: (op) => runtime.applyClientTransaction(op),
    queryClientTransaction: (table, rowUid) => runtime.queryClientTransaction(table, rowUid),
    queryClientTransactionMatches: (query) => runtime.queryClientTransactionMatches(query),
    commitClientTransaction: () => runtime.commitClientTransaction(),
    rollbackClientTransaction: () => runtime.rollbackClientTransaction(),
    resolveQuarantined: (id, decision) => runtime.resolveQuarantined(id, decision),

    status: () => projectStatus(runtime, schema),
    subscribeStatus: (listener) => {
      // Subscribe through `observeStatus`. `observe` fires only for a
      // committed change to visible state (§5.9), so a connectivity move
      // would leave a status line stuck on whatever it read at startup.
      const subscription = runtime.observeStatus(listener);
      return () => subscription.unsubscribe();
    },
    listQuarantine: async () => {
      const state = runtime.state;
      if (state === null) return [];
      return Object.values(state.durable.quarantine).map((intent) => quarantineEntry(intent, schema, state.durable));
    },
    intentStatus: async (handle) => projectIntent(runtime, handle, schema),
    observeChanges: (listener) => {
      const subscription = runtime.observe((notice) => {
        listener(diffChanges(notice, schema));
      });
      return () => subscription.unsubscribe();
    },
    get installationId() {
      return runtime.state?.durable.installationId;
    },
    ...(extras?.debug === undefined ? {} : { debug: extras.debug }),
  };
}

/**
 * §2.12. Located by `logicalIntentId`, never by local record id: §3.17 gives
 * one intent a new local record, and a lookup by the minted id stops
 * answering at writer migration.
 */
function projectIntent<T>(runtime: ClientRuntime<T>, handle: IntentHandle, schema: SchemaDescriptor): IntentStatus {
  const state = runtime.state;
  if (state === null) return { kind: "unknown", handle };
  const { durable } = state;

  for (const txn of Object.values(durable.pendingTransactions)) {
    if (txn.logicalIntentId !== handle.logicalIntentId) continue;
    const slot = txn.slotState;
    switch (slot.kind) {
      case "unprocessed":
        return {
          kind: "pending",
          handle,
          transmitting: carrierOf(state.ephemeral, "push") !== null,
        };
      case "retryable":
        return {
          kind: "repairing",
          handle,
          rebaseAttempts: txn.rebaseAttempts,
          skewAttempts: txn.skewAttempts,
          // §3.20 durable budget: the ceiling of retries, used as the
          // warning that an edit is about to be aborted into quarantine.
          retryLimit: schema.clientRetryLimit,
        };
      case "diverged":
        return { kind: "classifying", handle, classification: txn.recoveryClassification };
      case "terminal_awaiting_cursor":
        return { kind: "awaiting_visibility", handle, outcome: slot.receipt.outcome };
      case "terminal_finalized":
        return { kind: "settled", handle, outcome: slot.receipt.outcome };
    }
  }

  // §2.12. Located by `logicalIntentId`, which a hold keeps onto the authored
  // incarnation, so one handle answers across the transition.
  for (const held of Object.values(durable.heldIntents)) {
    if (held.logicalIntentId === handle.logicalIntentId) return { kind: "held", handle };
  }

  for (const entry of Object.values(durable.quarantine)) {
    if (entry.logicalIntentId !== handle.logicalIntentId) continue;
    return { kind: "quarantined", handle, entry: quarantineEntry(entry, schema, durable) };
  }

  // §1.6 receipts are bounded metadata and §3.11 GCs them, so an old handle
  // legitimately stops answering.
  return { kind: "unknown", handle };
}

function quarantineEntry(
  intent: QuarantinedIntent,
  schema: SchemaDescriptor,
  durable: ClientState["durable"],
): QuarantineEntry {
  // §3.15 historically_ambiguous: no evidence of execution, no automatic path out.
  const undecidable = intent.recoveryClassification === "historically_ambiguous";
  // Read from the core, never re-derived: a second copy could drift.
  const recoverable = isRecoverable(intent.reason) && recoverSafe(intent.ops, durable);

  return {
    id: intent.id,
    intent,
    handle: {
      logicalIntentId: intent.logicalIntentId,
      localTxnRecordId: intent.id as IntentHandle["localTxnRecordId"],
      txnId: intent.txnId,
      writerId: intent.originalWriterId,
      deviceTxnSeq: intent.originalDeviceTxnSeq,
    },
    recoverable,
    undecidable,
    risk: {
      recoverRisk: undecidable
        ? "this work may already have executed; recovering it may duplicate it"
        : "recovering re-submits this work as a new transaction",
      discardRisk: undecidable
        ? "this work may never have executed; discarding it may lose it"
        : "discarding abandons this work permanently",
    },
    ops: opViews(intent, schema, durable),
  };
}

/**
 * §7.11. What the user wrote, beside what is authoritative now. Values come
 * from protocol state, never domain columns. Authoritative values are
 * nullable: §2.10 absence, and §6.8 purge removing the row.
 */
function opViews(
  intent: QuarantinedIntent,
  schema: SchemaDescriptor,
  durable: ClientState["durable"],
): readonly QuarantinedOpView[] {
  return intent.ops.map((op) => {
    const row = { table: op.table, rowUid: op.rowUid };
    const authoritativeRow = durable.shadow.rows[rowKeyOf(row)] ?? null;
    if (op.kind !== "set") {
      return { op, localValue: null, authoritativeField: null, authoritativeRow };
    }
    const address = { ...row, field: op.field };
    const declared = schema.tables.find((t) => t.table === op.table)?.fields.find((f) => f.field === op.field);
    return {
      op,
      // A field dropped by a later schema version cannot decode; raw null is
      // honest, inventing a rendering would not be.
      localValue: declared === undefined ? null : declared.codec.decode(op.value),
      authoritativeField: durable.shadow.fields[fieldKeyOf(address)] ?? null,
      authoritativeRow,
    };
  });
}
