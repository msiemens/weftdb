/**
 * §8 theorems that a single `WorldState` cannot express.
 *
 * `WorldInvariant.check(world)` is a one-state predicate; much of §8 is
 * about a transition. These fold as a pure function of
 * `(history, prevWorld, command, nextWorld)` after every step. Ghost state
 * is derived by diffing consecutive relay states: the cores are observed,
 * never asked what they did.
 *
 * Per-epoch tables reset when the epoch changes: §2.9 makes versions from
 * different epochs incomparable, and a backup restore installs a whole
 * earlier database.
 */

import type {
  AttemptReceipt,
  FieldRecord,
  Hlc,
  MutationOp,
  RowRecord,
  SemanticAttemptBody,
  TxnStatusResponse,
  WriterId,
} from "../../packages/weftdb/src/core/protocol/index.ts";
import type { ClientEnvelope, RelayEnvelope, SnapshotResponse } from "../../packages/weftdb/src/core/protocol/index.ts";
import { carrierOf, currentAttempt, emissionFloor } from "../../packages/weftdb/src/core/client/index.ts";
import type {
  ClientDurableState,
  ClientEffect,
  PendingTransaction,
  RecoveryClassification,
} from "../../packages/weftdb/src/core/client/index.ts";
import type { RelayState, ScopeState } from "../../packages/weftdb/src/core/relay/index.ts";
import { compareHlc, fieldKey, findWriter, hlcEqual, rowKey, type WorldCommand, type WorldState } from "./world.ts";
import { DEFAULT_WORLD_CONFIG, SCOPE_ID, valueDigest } from "./world.fixtures.ts";

export interface WorldHistoryFailure {
  readonly name: string;
  readonly detail: string;
}

interface ReceiptSummary {
  readonly terminal: boolean;
  readonly outcomeKind: string;
  readonly outcomeDetail: string;
  readonly outcomeRelaySeq: string;
  readonly txnId: string;
}

interface TombstoneAnchor {
  readonly tombstoneSeq: string;
  readonly tombstonedAtRelayMs: number;
}

export interface WorldHistory {
  /** The epoch every per-epoch table below is keyed to. */
  readonly epoch: string;
  /** §2.6 addresses hard-purged by GC in this epoch. */
  readonly purgedRows: ReadonlySet<string>;
  /** §2.2 per-writer fence high-water. */
  readonly fenceHigh: ReadonlyMap<string, number>;
  /** §4.7 per-field-address version high-water. */
  readonly fieldHigh: ReadonlyMap<string, Hlc>;
  /** §2.11 greatest HLC the relay has ever held authoritative in this epoch. */
  readonly relayHlcHigh: Hlc | null;
  /** §3.3 stored attempt outcomes, keyed by full attempt identity + hash. */
  readonly receipts: ReadonlyMap<string, ReceiptSummary>;
  /** §3.9 slots that have ever held a terminal receipt. */
  readonly terminalSlots: ReadonlySet<string>;
  /** §8.26/§8.28 tombstone generation and age anchor at the transition. */
  readonly tombstones: ReadonlyMap<string, TombstoneAnchor>;
  /** §3.7 writers observed retired. */
  readonly retiredWriters: ReadonlySet<string>;
  /** §7.5 version -> hash bindings ever observed in this epoch. */
  readonly schemaBindings: ReadonlyMap<string, string>;
  readonly schemaGenerationHigh: number;
  readonly relaySeqHigh: number;
  readonly tombstoneFloorHigh: number;
  readonly safeRelayTimeHigh: number;
  readonly processedSeqHigh: ReadonlyMap<string, number>;
  /**
   * §3.11 acknowledgements a writer has offered that the relay could apply
   * and did not, since its watermark last moved. Keyed `scopeId/writerId`.
   */
  readonly staleAckOffers: ReadonlyMap<string, number>;
  /**
   * §5.14, §8.17. Per client, the cut of the last admitted snapshot. After a
   * clean snapshot the shadow holds exactly that set, so absence is
   * authoritative. No single `WorldState` records the cut at admission.
   */
  readonly snapshotCuts: ReadonlyMap<string, SnapshotCut>;
}

interface SnapshotCut {
  readonly epoch: string;
  readonly throughSeq: number;
  readonly tombstoneFloorSeq: number;
  readonly rows: ReadonlySet<string>;
  readonly fields: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------

function scopeOf(relay: RelayState): ScopeState | null {
  const key = String(SCOPE_ID);
  return Object.prototype.hasOwnProperty.call(relay.scopes, key) ? relay.scopes[key] : null;
}

function values<T>(map: Readonly<Record<string, T>>): readonly T[] {
  return Object.keys(map)
    .sort()
    .map((k) => map[k]);
}

function attemptKey(r: AttemptReceipt): string {
  return `${String(r.scopeId)}/${String(r.writerId)}/${String(r.deviceTxnSeq)}#${String(r.attemptNo)}:${String(r.attemptHash)}`;
}

function slotKey(r: AttemptReceipt): string {
  return `${String(r.scopeId)}/${String(r.writerId)}/${String(r.deviceTxnSeq)}`;
}

function summarize(r: AttemptReceipt): ReceiptSummary {
  const o = r.outcome;
  const detail =
    o.kind === "rejected"
      ? `${o.disposition}/${String(o.failedOpIndex)}`
      : o.kind === "aborted"
        ? o.reason
        : o.kind === "committed"
          ? `changed=${o.changedCurrentState}`
          : o.kind;
  return {
    terminal: r.terminal,
    outcomeKind: o.kind,
    outcomeDetail: detail,
    outcomeRelaySeq: String(r.outcomeRelaySeq),
    txnId: String(r.txnId),
  };
}

function fieldsByAddress(relay: RelayState): Map<string, FieldRecord> {
  const out = new Map<string, FieldRecord>();
  for (const r of values(scopeOf(relay)?.fields ?? {})) out.set(fieldKey(r), r);
  return out;
}

function rowsByAddress(relay: RelayState): Map<string, RowRecord> {
  const out = new Map<string, RowRecord>();
  for (const r of values(scopeOf(relay)?.rows ?? {})) out.set(rowKey(r), r);
  return out;
}

/** The tombstone generation a row's liveness register holds, or null when live. */
function tombstoneSeqOf(r: RowRecord) {
  return r.liveness.state === "deleted" ? r.liveness.tombstoneSeq : null;
}

function receiptsByAttempt(relay: RelayState): Map<string, AttemptReceipt> {
  const out = new Map<string, AttemptReceipt>();
  for (const r of values(relay.receipts)) out.set(attemptKey(r), r);
  return out;
}

function greatestHlc(relay: RelayState, current: Hlc | null): Hlc | null {
  let best = current;
  const scope = scopeOf(relay);
  for (const r of values(scope?.fields ?? {})) {
    if (best === null || compareHlc(r.hlc, best) > 0) best = r.hlc;
  }
  for (const r of values(scope?.rows ?? {})) {
    if (best === null || compareHlc(r.liveness.hlc, best) > 0) best = r.liveness.hlc;
  }
  return best;
}

/** The push, if this envelope is one. Used for the request-side theorems. */
interface PushView {
  readonly scopeId: string;
  readonly writerId: string;
  readonly writerFence: number;
  readonly deviceTxnSeq: number;
  readonly attemptNo: number;
  readonly attemptHash: string;
  readonly txnId: string;
  readonly authoredEpoch: string;
  readonly authoredSchemaGeneration: number;
  readonly attempt: SemanticAttemptBody;
}

function pushOf(envelope: ClientEnvelope): PushView | null {
  if (envelope.kind !== "session_envelope") return null;
  if (envelope.body.kind !== "push") return null;
  const body = envelope.body;
  return {
    scopeId: String(envelope.scopeId),
    writerId: String(body.writerId),
    writerFence: Number(body.writerFence),
    deviceTxnSeq: Number(body.attempt.deviceTxnSeq),
    attemptNo: Number(body.attempt.attemptNo),
    attemptHash: String(body.attemptHash),
    txnId: String(body.attempt.txnId),
    authoredEpoch: String(body.attempt.authoredEpoch),
    authoredSchemaGeneration: Number(body.attempt.authoredSchemaGeneration),
    attempt: body.attempt,
  };
}

/** A push the network put in flight during a step. Client-emitted pushes are counted separately. */
interface NetworkCopiedPush {
  /** The id `duplicate` minted for the copy. */
  readonly id: string;
  readonly clientId: string;
  /** The writer id the copied request already had while in flight. */
  readonly writerId: string;
}

/**
 * The one `client_to_relay` push id §1.4 network duplication may introduce
 * this step, or `null` when this command duplicates nothing.
 *
 * `duplicate` is the only ORDINARY world command that can add a
 * `client_to_relay` message no client core emitted; §7.1's `inject_envelope`
 * is the adversarial one. Every `inject_envelope` this codebase currently
 * builds (`world.arbitraries.ts`'s generator, `world.test.ts`'s adversary
 * fixtures) stamps the pushed writer id off the attributed client's own
 * current writer, so none of them trip the check below; that is a property
 * of today's callers, not something `inject_envelope`'s shape enforces.
 * `duplicate` requires the original to still be in flight, so it cannot
 * resurrect a consumed or dropped request, and the copy has the same bytes.
 * The writer id is read off the original, so a `duplicate` that fabricated a
 * different envelope would stop being exempt.
 */
function networkCopiedPush<LocalMutation>(
  prev: WorldState,
  command: WorldCommand<LocalMutation>,
): NetworkCopiedPush | null {
  if (command.kind !== "duplicate") return null;
  const original = prev.network.find((m) => String(m.id) === String(command.messageId));
  if (original === undefined) return null;
  if (original.direction !== "client_to_relay") return null;
  const push = pushOf(original.envelope);
  if (push === null) return null;
  return {
    id: String(command.duplicateId),
    clientId: String(original.clientId),
    writerId: push.writerId,
  };
}

/**
 * §3.11's acknowledgement watermark, offered by a request this step delivers
 * under conditions the relay is required to apply it in.
 *
 * §3.11 names no carrier and states one condition,
 * `acknowledged <= receipt_ack_seq <= processed_txn_seq` for the writer the
 * request names. §3.2 fuses one form onto a push, and §3.6's handshake is
 * the other, for a client that has stopped mutating and for §3.11's rotation
 * case, where §2.12 leaves the old writer no push at all.
 *
 * The remaining conditions are the authority each carrier stands on. A push
 * holds the writer's current fence, so a stale-fence copy of it acknowledges
 * nothing (§2.2). A handshake has no fence in it, so acquisition stands in for
 * one, and a retired writer is admitted without either because §3.7 refuses
 * it another fence and §2.12 closes the push path to it. §5.17 keeps an
 * old-epoch writer's receipts as retained history.
 */
interface AckOffer {
  readonly writerKey: string;
  readonly carrier: "handshake" | "push";
  readonly ackSeq: number;
  readonly acknowledged: number;
  readonly processed: number;
}

interface AckClaim {
  readonly carrier: AckOffer["carrier"];
  readonly writerId: WriterId;
  readonly ackSeq: number;
  readonly acquiring: boolean;
  readonly fence: number | null;
  /** §3.11 rotation. Admitted only for a writer the relay has already retired. */
  readonly requiresRetired: boolean;
}

/**
 * Every acknowledgement this delivery offers. A handshake carries two, one for
 * the writer the client is on and one for a writer it has moved off (§3.11
 * rotation); a push carries the one §3.2 fuses onto it.
 */
function ackOffersOf<LocalMutation>(
  prev: WorldState,
  command: WorldCommand<LocalMutation>,
  scope: ScopeState,
): readonly AckOffer[] {
  if (command.kind !== "deliver") return [];
  const message = prev.network.find((m) => String(m.id) === String(command.messageId));
  if (message === undefined || message.direction !== "client_to_relay") return [];
  // The world consumes a request from a client it holds no `AuthContext` for
  // without the relay ever reading it, and the relay refuses a scope the
  // subject does not hold before any protocol read.
  const authKey = String(message.clientId);
  if (!Object.prototype.hasOwnProperty.call(prev.authByClient, authKey)) return [];
  if (!prev.authByClient[authKey].authorizedScopes.has(scope.scopeId)) return [];

  const envelope = message.envelope;
  const claims: AckClaim[] = [];
  if (envelope.kind === "handshake_envelope") {
    const body = envelope.body;
    if (String(body.scopeId) !== String(scope.scopeId)) return [];
    if (body.writer !== null) {
      claims.push({
        carrier: "handshake",
        writerId: body.writer.writerId,
        ackSeq: Number(body.writer.receiptAckSeq),
        acquiring: body.acquireWriterFence,
        fence: null,
        requiresRetired: false,
      });
    }
    if (body.retiredWriter !== null) {
      claims.push({
        carrier: "handshake",
        writerId: body.retiredWriter.writerId,
        ackSeq: Number(body.retiredWriter.receiptAckSeq),
        acquiring: body.acquireWriterFence,
        fence: null,
        requiresRetired: true,
      });
    }
  } else if (envelope.body.kind === "push" && String(envelope.scopeId) === String(scope.scopeId)) {
    claims.push({
      carrier: "push",
      writerId: envelope.body.writerId,
      ackSeq: Number(envelope.body.receiptAckSeq),
      acquiring: false,
      fence: Number(envelope.body.writerFence),
      requiresRetired: false,
    });
  }

  const offers: AckOffer[] = [];
  for (const claim of claims) {
    const writer = findWriter(prev.relay, scope.scopeId, claim.writerId);
    if (writer === null) continue;
    if (String(writer.epoch) !== String(scope.epoch)) continue;
    if (claim.requiresRetired) {
      if (writer.status !== "retired") continue;
    } else if (claim.carrier === "handshake") {
      if (!claim.acquiring && writer.status !== "retired") continue;
    } else {
      if (writer.status === "retired") continue;
      if (claim.fence !== Number(writer.fence)) continue;
    }

    const acknowledged = Number(writer.acknowledgedReceiptSeq);
    const processed = Number(writer.processedTxnSeq);
    if (claim.ackSeq <= 0 || claim.ackSeq <= acknowledged || claim.ackSeq > processed) continue;
    offers.push({
      writerKey: `${String(scope.scopeId)}/${String(claim.writerId)}`,
      carrier: claim.carrier,
      ackSeq: claim.ackSeq,
      acknowledged,
      processed,
    });
  }
  return offers;
}

/** The snapshot response, if this envelope is one. */
function snapshotOf(envelope: RelayEnvelope): SnapshotResponse | null {
  if (envelope.kind !== "session_envelope") return null;
  if (envelope.body.kind !== "snapshot") return null;
  return envelope.body;
}

type TxnStatusResp = Extract<TxnStatusResponse, { kind: "txn_status" }>;

/** The `txn_status` request, if this envelope carries one. */
interface TxnStatusRequestView {
  readonly scopeId: string;
  readonly writerId: string;
  readonly writerFence: number;
  readonly deviceTxnSeq: number;
}

function txnStatusRequestOf(envelope: ClientEnvelope): TxnStatusRequestView | null {
  if (envelope.kind !== "session_envelope") return null;
  if (envelope.body.kind !== "txn_status") return null;
  const body = envelope.body;
  return {
    scopeId: String(envelope.scopeId),
    writerId: String(body.writerId),
    writerFence: Number(body.writerFence),
    deviceTxnSeq: Number(body.deviceTxnSeq),
  };
}

/** The `txn_status` response, if this envelope carries one. */
function txnStatusResponseOf(envelope: RelayEnvelope): TxnStatusResp | null {
  if (envelope.kind !== "session_envelope") return null;
  if (envelope.body.kind !== "txn_status") return null;
  return envelope.body;
}

/**
 * §3.12-§3.15's classification table, restated independently of
 * `classifyFromTxnStatus` against the response's own declared fields and the
 * local transaction's identity.
 */
function expectedClassification(response: TxnStatusResp, txn: PendingTransaction): RecoveryClassification | null {
  switch (response.disposition) {
    case "not_processed":
      return "proven_unprocessed";
    case "terminal_receipt":
    case "retryable_receipt": {
      const r = response.receipt;
      if (String(r.txnId) !== String(txn.txnId)) return "proven_foreign";
      const prepared = txn.attempts.some(
        (a) => Number(a.attemptNo) === Number(r.attemptNo) && String(a.attemptHash) === String(r.attemptHash),
      );
      const sameNumber = txn.attempts.some((a) => Number(a.attemptNo) === Number(r.attemptNo));
      if (!prepared && sameNumber) return "proven_foreign";
      return null;
    }
    case "terminal_receipt_gone":
    case "unknown_after_epoch_reset":
      return "historically_ambiguous";
    case "writer_state_diverged":
      return "proven_foreign";
    case "writer_retired":
    case "stale_writer_fence":
      return null;
  }
}

/** §2.3 restated: is this record's slot still the current writer's open sequence. */
function slotStillOpenOf(currentWriterId: string, txn: PendingTransaction): boolean {
  const kind = txn.slotState.kind;
  return String(txn.writerId) === currentWriterId && (kind === "unprocessed" || kind === "retryable");
}

type ExpectedDisposition =
  | { readonly kind: "unchanged" }
  | { readonly kind: "reclassified"; readonly classification: RecoveryClassification }
  | { readonly kind: "quarantined"; readonly classification: RecoveryClassification }
  | { readonly kind: "reconciled"; readonly receipt: AttemptReceipt }
  | { readonly kind: "writer_diverged" };

/**
 * §3.15's `applyClassification` exemption and §3.18's epoch-reset carve-out,
 * restated independently against raw transaction fields.
 */
function expectedDisposition(
  response: TxnStatusResp,
  txn: PendingTransaction,
  currentWriterId: string,
  currentEpoch: string,
): ExpectedDisposition {
  if (response.disposition === "stale_writer_fence") return { kind: "unchanged" };
  // §3.18 owns epoch replacement for a slot still open under the old writer;
  // this procedure defers to it rather than classifying here.
  if (response.disposition === "unknown_after_epoch_reset" && slotStillOpenOf(currentWriterId, txn)) {
    return { kind: "unchanged" };
  }
  // §3.9 / §3.17 step 3, restated independently of `admitTxnStatus`: a
  // receipt naming this transaction's `txnId` at an attempt never locally
  // prepared names another incarnation of this writer continuing the retry
  // chain, not an ordinary matching receipt `expectedClassification` can
  // compare content against.
  if (
    (response.disposition === "terminal_receipt" || response.disposition === "retryable_receipt") &&
    String(response.receipt.txnId) === String(txn.txnId) &&
    !txn.attempts.some((a) => Number(a.attemptNo) === Number(response.receipt.attemptNo))
  ) {
    return response.receipt.terminal ? { kind: "reconciled", receipt: response.receipt } : { kind: "writer_diverged" };
  }
  const classification = expectedClassification(response, txn);
  if (classification === null) return { kind: "unchanged" };

  const slot = txn.slotState;
  const holdsCommitted =
    (slot.kind === "terminal_awaiting_cursor" || slot.kind === "terminal_finalized") &&
    slot.receipt.outcome.kind === "committed";
  const attempt = currentAttempt(txn);
  const authoredEpoch = attempt === null ? null : String(attempt.semanticBody.authoredEpoch);
  if (holdsCommitted && authoredEpoch === currentEpoch) return { kind: "unchanged" };

  if (classification === "historically_ambiguous") return { kind: "quarantined", classification };
  return { kind: "reclassified", classification };
}

/**
 * A reclassified record is still the same logical record. `§5.19` may abort
 * it further in the same wake, so identity is checked rather than the whole
 * record.
 */
function pendingTransactionIdentityStable(before: PendingTransaction, after: PendingTransaction): boolean {
  return (
    String(before.localTxnRecordId) === String(after.localTxnRecordId) &&
    String(before.logicalIntentId) === String(after.logicalIntentId) &&
    String(before.writerId) === String(after.writerId) &&
    Number(before.deviceTxnSeq) === Number(after.deviceTxnSeq) &&
    String(before.txnId) === String(after.txnId)
  );
}

/**
 * §4.6, §4.7. The row/field state a mutation op is adjudicated against is
 * not simply the pre-transaction relay state: §4.16 makes a transaction
 * atomic, so an earlier op of the same body can create, delete, or restore
 * the row, and a later op sees the result.
 *
 * Replaying the body's own prefix makes §8.23 and §8.22 checkable without
 * asking the relay what it saw. Deriving the expected pre-state from the
 * relay's post-state would make both theorems circular.
 */
interface EffectiveRow {
  readonly live: boolean;
  readonly registerHlc: Hlc;
}

function effectivePreState(
  relay: RelayState,
  ops: readonly MutationOp[],
  upTo: number,
): {
  readonly row: (address: string) => EffectiveRow | null;
  readonly field: (address: string) => FieldRecord | { readonly absent: true };
} {
  const rows = rowsByAddress(relay);
  const fields = fieldsByAddress(relay);
  const rowOverride = new Map<string, EffectiveRow>();
  const fieldOverride = new Map<string, FieldRecord | { readonly absent: true }>();

  for (let i = 0; i < upTo; i += 1) {
    const op = ops[i];
    const rowAddr = rowKey({ table: op.table, rowUid: op.rowUid });
    switch (op.kind) {
      case "create":
      case "restore":
        rowOverride.set(rowAddr, { live: true, registerHlc: op.hlc });
        break;
      case "delete":
        rowOverride.set(rowAddr, { live: false, registerHlc: op.hlc });
        break;
      case "set":
        // A set does not move the liveness register; it does move the field.
        fieldOverride.set(fieldKey({ table: op.table, rowUid: op.rowUid, field: op.field }), {
          scopeId: SCOPE_ID,
          table: op.table,
          rowUid: op.rowUid,
          field: op.field,
          value: op.value,
          hlc: op.hlc,
          relaySeq: 0 as FieldRecord["relaySeq"],
        });
        break;
    }
  }

  return {
    row: (address) => {
      const override = rowOverride.get(address);
      if (override !== undefined) return override;
      const held = rows.get(address);
      if (held === undefined) return null;
      return {
        live: held.liveness.state === "live",
        registerHlc: held.liveness.hlc,
      };
    },
    field: (address) => {
      const override = fieldOverride.get(address);
      if (override !== undefined) return override;
      const held = fields.get(address);
      return held === undefined ? { absent: true } : held;
    },
  };
}

function authoritativeStateEqual(a: RelayState, b: RelayState): boolean {
  const af = fieldsByAddress(a);
  const bf = fieldsByAddress(b);
  if (af.size !== bf.size) return false;
  for (const [k, v] of af) {
    const o = bf.get(k);
    if (o === undefined) return false;
    if (!hlcEqual(v.hlc, o.hlc)) return false;
    if (String(v.relaySeq) !== String(o.relaySeq)) return false;
    if (v.value.length !== o.value.length) return false;
    for (let i = 0; i < v.value.length; i += 1) {
      if (v.value[i] !== o.value[i]) return false;
    }
  }
  const ar = rowsByAddress(a);
  const br = rowsByAddress(b);
  if (ar.size !== br.size) return false;
  for (const [k, v] of ar) {
    const o = br.get(k);
    if (o === undefined) return false;
    if (v.liveness.state !== o.liveness.state) return false;
    if (!hlcEqual(v.liveness.hlc, o.liveness.hlc)) return false;
    if (String(tombstoneSeqOf(v)) !== String(tombstoneSeqOf(o))) return false;
    if (String(v.relaySeq) !== String(o.relaySeq)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------

export function initialHistory(world: WorldState): WorldHistory {
  const scope = scopeOf(world.relay);
  return {
    epoch: scope === null ? "" : String(scope.epoch),
    purgedRows: new Set(),
    fenceHigh: new Map(Object.keys(world.relay.writers).map((k) => [k, Number(world.relay.writers[k].fence)])),
    fieldHigh: fieldsByAddressHlc(world.relay),
    relayHlcHigh: greatestHlc(world.relay, null),
    receipts: new Map([...receiptsByAttempt(world.relay)].map(([k, r]) => [k, summarize(r)])),
    terminalSlots: new Set(
      values(world.relay.receipts)
        .filter((r) => r.terminal)
        .map(slotKey),
    ),
    tombstones: tombstoneAnchors(world.relay),
    retiredWriters: new Set(
      Object.keys(world.relay.writers).filter((k) => world.relay.writers[k].status === "retired"),
    ),
    schemaBindings: schemaBindingsOf(world.relay),
    schemaGenerationHigh: scope === null ? 0 : Number(scope.schemaGeneration),
    relaySeqHigh: scope === null ? 0 : Number(scope.relaySeq),
    tombstoneFloorHigh: scope === null ? 0 : Number(scope.tombstoneFloorSeq),
    safeRelayTimeHigh: scope === null ? 0 : scope.safeRelayTimeMs,
    processedSeqHigh: new Map(
      Object.keys(world.relay.writers).map((k) => [k, Number(world.relay.writers[k].processedTxnSeq)]),
    ),
    staleAckOffers: new Map(),
    // No snapshot has been admitted in this epoch. §2.9 makes an earlier
    // epoch's cut incomparable, so this is not copied across.
    snapshotCuts: new Map(),
  };
}

function fieldsByAddressHlc(relay: RelayState): Map<string, Hlc> {
  const out = new Map<string, Hlc>();
  for (const [k, r] of fieldsByAddress(relay)) out.set(k, r.hlc);
  return out;
}

function tombstoneAnchors(relay: RelayState): Map<string, TombstoneAnchor> {
  const out = new Map<string, TombstoneAnchor>();
  for (const [k, r] of rowsByAddress(relay)) {
    if (r.liveness.state === "deleted") {
      out.set(k, {
        tombstoneSeq: String(r.liveness.tombstoneSeq),
        tombstonedAtRelayMs: r.liveness.tombstonedAtRelayMs,
      });
    }
  }
  return out;
}

function schemaBindingsOf(relay: RelayState): Map<string, string> {
  const out = new Map<string, string>();
  const scope = scopeOf(relay);
  if (scope === null) return out;
  for (const versionKey of Object.keys(scope.schemaRegistry).sort()) {
    out.set(versionKey, String(scope.schemaRegistry[versionKey].hash));
  }
  out.set(String(scope.schemaVersion), String(scope.schemaHash));
  return out;
}

// ---------------------------------------------------------------------------

export interface HistoryStep {
  readonly history: WorldHistory;
  readonly failures: readonly WorldHistoryFailure[];
}

/**
 * §5.9 / §5.22. The one client `ClientProtocol.step` ran for this command, or
 * null when the command touches no client core (relay-only commands, and
 * every wire-level command that only shuffles `network`/`timers`).
 *
 * `world.ts`'s own dispatch calls `stepClient` from exactly one branch per
 * command, so at most one client is ever stepped in a single world step.
 */
function steppedClientKey<LocalMutation>(
  prev: WorldState,
  command: WorldCommand<LocalMutation>,
  options: { readonly includeRollback?: boolean } = {},
): string | null {
  switch (command.kind) {
    case "local_mutation":
    case "client_event":
    case "fire_timer":
    case "restart_client":
      return String(command.clientId);
    // §1.4/§2.5: `rollback_client` runs `inboxHeldIntents` on the restored
    // durable state before `ClientProtocol.step` ever sees it. That change is
    // the harness modelling a database reopen, not a commit the core made, so
    // it owes no `notify_local_observers` and this theorem does not check it.
    // `checkEmissionAboveFloor` opts in: the `restart` event `rollback_client`
    // then feeds `ClientProtocol.step` can still drain held intent (§2.12).
    case "rollback_client":
      return options.includeRollback === true ? String(command.clientId) : null;
    case "deliver": {
      const message = prev.network.find((m) => String(m.id) === String(command.messageId));
      if (message === undefined || message.direction !== "relay_to_client") return null;
      return String(message.clientId);
    }
    default:
      return null;
  }
}

/**
 * §5.9's observer-visible durable projection: what a `ChangeSet` consumer (a
 * query, or the conflict inbox) reads. Excludes `revision` (the monotone
 * counter every durable write bumps, incidentally, alongside the real
 * change), the client's own fixed identity, and every field `SyncStatus`
 * alone surfaces (writer/epoch/fence, schema identity, cursors,
 * `resyncRequired`, `blockedClock`): `client/runtime.ts`'s `notifyStatus`
 * pushes those on every event unconditionally, so `notify_local_observers`
 * makes no promise about them and a handshake response that moves only these
 * owes it nothing.
 */
function observableProjection(d: ClientDurableState): string {
  return JSON.stringify({
    overlay: d.overlay,
    // `shadow.epoch` is the bookkeeping tag §5.16 stamps on an empty shadow
    // at bootstrap; a query reads `shadow.fields`/`shadow.rows`, never it.
    shadowFields: d.shadow.fields,
    shadowRows: d.shadow.rows,
    pendingTransactions: d.pendingTransactions,
    quarantine: d.quarantine,
    heldIntents: d.heldIntents,
  });
}

/**
 * `admitPull`/`admitSnapshot` route every admitted (non-refused) response
 * through `admitted()`, and `admitRetireWriter`'s success path calls
 * `notifying()` directly: all three notify unconditionally on that outcome.
 * §5.9's "materialize, commit, then emit" treats the admission itself as a
 * commit worth announcing, whether or not this particular one carried any
 * row, field, or pending-transaction change (an empty catch-up pull; a
 * retirement with nothing left to inbox). That is a real, harmless
 * over-notification (a redundant re-render, never a stale one), not the
 * under-notification bug this theorem exists to catch, so it is exempted
 * from the "unchanged implies zero notifies" direction below.
 */
function admissionAlwaysNotifies<LocalMutation>(prev: WorldState, command: WorldCommand<LocalMutation>): boolean {
  if (command.kind !== "deliver") return false;
  const message = prev.network.find((m) => String(m.id) === String(command.messageId));
  if (message === undefined || message.direction !== "relay_to_client") return false;
  if (message.envelope.kind !== "session_envelope") return false;
  const kind = message.envelope.body.kind;
  return kind === "pull" || kind === "snapshot" || kind === "retire_writer";
}

/**
 * §5.9 / §5.22: a commit notifies exactly once, and a step that changed
 * nothing an observer can read notifies zero times. `traceNotes` is the only
 * place a `notify_local_observers` effect leaves a mark once `world.ts` has
 * folded it; `revision` moves on every durable write regardless; comparing
 * that alone would make this theorem trivially true whenever anything at all
 * changed, so the projection above is what "changed" means here.
 *
 * `traceNotes` is `undefined` for a caller that built its own transition
 * without going through `runDraws`/`foldDraw` (`world.test.ts`'s hand-scripted
 * drives, `world.mutation.ts`'s synthetic relay-only fixtures): "zero notify
 * effects" and "this caller supplied nothing" are then indistinguishable, and
 * treating the latter as the former would report every one of their durable
 * changes as a violation. The check is skipped rather than guessed.
 */
function checkNotifyMatchesObservableChange<LocalMutation>(
  prev: WorldState,
  command: WorldCommand<LocalMutation>,
  next: WorldState,
  traceNotes: readonly string[] | undefined,
  add: (name: string, detail: string) => void,
): void {
  if (traceNotes === undefined) return;
  const key = steppedClientKey(prev, command);
  if (key === null) return;
  const before = prev.clients[key];
  const after = next.clients[key];
  if (before === undefined || after === undefined) return;

  const notifyCount = traceNotes.filter((line) => line === "  effect notify_local_observers").length;
  const changed = observableProjection(before.durable) !== observableProjection(after.durable);

  if (changed && notifyCount !== 1) {
    add(
      "hist_notify_matches_observable_change [§5.9, §5.22]",
      `client ${key}'s observable durable state changed but the step emitted ${notifyCount} notify_local_observers effects, not 1`,
    );
  }
  if (!changed && notifyCount !== 0 && !admissionAlwaysNotifies(prev, command)) {
    add(
      "hist_notify_matches_observable_change [§5.9, §5.22]",
      `client ${key}'s observable durable state did not change, yet the step emitted ${notifyCount} notify_local_observers effects`,
    );
  }
}

/**
 * §2.8 / §2.11. Every `emitted_hlc` this step's client core reported is at or
 * above `emissionFloor` of that client's durable state just before the step.
 *
 * Reads `clientEffects` rather than diffing `prev`/`next`: a diff cannot tell
 * a fresh emission from an op that reappears unchanged (`rollback_client`
 * restores an earlier durable revision; §8.34, no transmission record is
 * historical proof across it) or one authored later from a held intent
 * (§2.12, first visible in `pendingTransactions` only once drained).
 * `clientEffects` carries exactly the stamps `authorLocalMutation` minted
 * this step, so neither case reports one.
 *
 * `clientEffects` is `undefined` for the same reason `traceNotes` is: a
 * caller with no `WorldTransition` to report from supplies nothing, and the
 * check is skipped rather than guessed.
 */
function checkEmissionAboveFloor<LocalMutation>(
  prev: WorldState,
  command: WorldCommand<LocalMutation>,
  clientEffects: readonly ClientEffect[] | undefined,
  add: (name: string, detail: string) => void,
): void {
  if (clientEffects === undefined) return;
  const key = steppedClientKey(prev, command, { includeRollback: true });
  if (key === null) return;
  const before = prev.clients[key];
  if (before === undefined) return;
  const floor = emissionFloor(before.durable);
  if (floor === null) return;

  for (const effect of clientEffects) {
    if (effect.kind !== "emitted_hlc") continue;
    if (compareHlc(effect.hlc, floor) < 0) {
      add(
        "hist_client_emission_above_floor [§2.8, §2.11]",
        `client ${key} emitted ${JSON.stringify(effect.hlc)} for ${String(effect.localTxnRecordId)}#${effect.opIndex}, below emission floor ${JSON.stringify(floor)}`,
      );
    }
  }
}

/**
 * Fold one world step into the history and report every trace theorem it
 * violated. Pure: no state is mutated, and the returned history is fresh.
 *
 * `traceNotes` and `clientEffects` are optional: only `runDraws`/`foldDraw`
 * supply the driving `WorldTransition`'s own trace and effects, which is what
 * `checkNotifyMatchesObservableChange` and `checkEmissionAboveFloor` need. A
 * caller with no transition to report from (`world.test.ts`'s hand-scripted
 * drives, `world.mutation.ts`'s relay-only fixtures) omits them, and those
 * theorems are silently skipped rather than run on absent data.
 */
export function stepHistory<LocalMutation>(
  history: WorldHistory,
  prev: WorldState,
  command: WorldCommand<LocalMutation>,
  next: WorldState,
  traceNotes?: readonly string[],
  clientEffects?: readonly ClientEffect[],
): HistoryStep {
  const failures: WorldHistoryFailure[] = [];
  const add = (name: string, detail: string): void => {
    failures.push({ name, detail });
  };

  checkNotifyMatchesObservableChange(prev, command, next, traceNotes, add);
  checkEmissionAboveFloor(prev, command, clientEffects, add);

  const prevScope = scopeOf(prev.relay);
  const nextScope = scopeOf(next.relay);
  if (nextScope === null) {
    return { history, failures };
  }

  const nextEpoch = String(nextScope.epoch);
  // §2.9: an epoch change makes everything before it incomparable. Every
  // per-epoch table restarts; the reset is announced by the caller's trace.
  if (nextEpoch !== history.epoch) {
    return { history: initialHistory(next), failures };
  }

  const prevReceipts = receiptsByAttempt(prev.relay);
  const nextReceipts = receiptsByAttempt(next.relay);
  const prevRows = rowsByAddress(prev.relay);
  const nextRows = rowsByAddress(next.relay);
  const nextFields = fieldsByAddress(next.relay);
  const relayChanged = !authoritativeStateEqual(prev.relay, next.relay);

  // ------------------------------------------------------------------
  // §2.2 / §8.4 writer fences are monotone within an epoch. Once F+1 has
  // committed, no request whose fence is <= F can create an outcome.
  // ------------------------------------------------------------------
  const fenceHigh = new Map(history.fenceHigh);
  for (const key of Object.keys(next.relay.writers).sort()) {
    const fence = Number(next.relay.writers[key].fence);
    const high = fenceHigh.get(key);
    if (high !== undefined && fence < high) {
      add(
        "hist_fence_monotone [§2.2, §8.4]",
        `writer ${key} fence fell from ${high} to ${fence} inside epoch ${nextEpoch}`,
      );
    }
    fenceHigh.set(key, high === undefined ? fence : Math.max(high, fence));
  }

  // ------------------------------------------------------------------
  // §2.6 / §8.8 a purged physical UID never comes back. The creator-row
  // watermark survives GC, so a row address that GC removed may not reappear.
  // Within one epoch the relay's authoritative set only loses a row through
  // a purge, so any vanishing row is recorded.
  // ------------------------------------------------------------------
  const purgedRows = new Set(history.purgedRows);
  for (const addr of [...purgedRows].sort()) {
    if (nextRows.has(addr)) {
      add(
        "hist_purged_uid_never_recreated [§2.6, §8.8]",
        `hard-purged row ${addr} is back in the relay's authoritative set (epoch ${nextEpoch})`,
      );
    }
  }
  for (const addr of [...prevRows.keys()].sort()) {
    if (!nextRows.has(addr)) purgedRows.add(addr);
  }

  // ------------------------------------------------------------------
  // §5.18 / §8.20 purge anti-resurrection, client side. Once a client has
  // caught up to the relay's own cut in this epoch, no purged row remains in
  // its shadow. A client still behind may legitimately hold a purged row;
  // it cannot stay there quietly (next property).
  // ------------------------------------------------------------------
  for (const key of Object.keys(next.clients).sort()) {
    const d = next.clients[key].durable;
    if (String(d.shadowEpoch) !== nextEpoch) continue;
    const shadow = rowsByAddress({
      scopes: { [String(SCOPE_ID)]: { ...nextScope, rows: d.shadow.rows, fields: {} } },
      writers: {},
      receipts: {},
    });
    if (Number(d.lastRelaySeq) >= Number(nextScope.relaySeq)) {
      for (const addr of [...purgedRows].sort()) {
        if (shadow.has(addr)) {
          add(
            "hist_no_client_resurrection [§5.18, §8.20]",
            `client ${key} is caught up to relaySeq ${String(nextScope.relaySeq)} yet still holds purged row ${addr}`,
          );
        }
      }
    }
    // §5.7 / §8.20: believing a purged row is live means the delete was never
    // seen, so the cursor is strictly below the floor: the condition an
    // incremental pull is refused on. The client must resync by snapshot.
    for (const addr of [...purgedRows].sort()) {
      const held = shadow.get(addr);
      if (held === undefined || held.liveness.state !== "live") continue;
      if (Number(d.lastRelaySeq) >= Number(nextScope.tombstoneFloorSeq)) {
        add(
          "hist_live_purged_row_forces_snapshot [§5.7, §8.20]",
          `client ${key} holds purged row ${addr} as LIVE with cursor ${String(d.lastRelaySeq)} at/above the tombstone floor ${String(nextScope.tombstoneFloorSeq)}, so no pull will refuse it`,
        );
      }
    }
  }

  // ------------------------------------------------------------------
  // §4.7 / §8.22 clause 4. An accepted exact-base successor never moves a
  // field version backward within an epoch.
  // ------------------------------------------------------------------
  const fieldHigh = new Map(history.fieldHigh);
  for (const [addr, record] of [...nextFields].sort()) {
    const high = fieldHigh.get(addr);
    if (high !== undefined && compareHlc(record.hlc, high) < 0) {
      add(
        "hist_field_version_monotone [§4.7, §8.22]",
        `field ${addr} moved backward from ${JSON.stringify(high)} to ${JSON.stringify(record.hlc)}`,
      );
    }
    if (high === undefined || compareHlc(record.hlc, high) > 0) {
      fieldHigh.set(addr, record.hlc);
    }
  }

  // ------------------------------------------------------------------
  // §4.1 / §8.31 `server_seq`. One relay step may allocate at most one
  // sequence, and every surviving record it changed has exactly that
  // sequence. Rejected and aborted transactions do not advance it.
  // ------------------------------------------------------------------
  const prevRelaySeq = prevScope === null ? 0 : Number(prevScope.relaySeq);
  const nextRelaySeq = Number(nextScope.relaySeq);
  if (nextRelaySeq < prevRelaySeq) {
    add(
      "hist_server_seq_monotone [§4.1, §8.31]",
      `scope relaySeq fell from ${prevRelaySeq} to ${nextRelaySeq} inside epoch ${nextEpoch}`,
    );
  } else if (nextRelaySeq - prevRelaySeq > 1) {
    add(
      "hist_server_seq_one_per_transaction [§4.1, §8.31]",
      `one relay operation allocated ${nextRelaySeq - prevRelaySeq} sequences (${prevRelaySeq} -> ${nextRelaySeq})`,
    );
  } else if (nextRelaySeq > prevRelaySeq) {
    // Every record this step changed must have the newly allocated sequence.
    const prevFields = fieldsByAddress(prev.relay);
    for (const [addr, record] of [...nextFields].sort()) {
      const before = prevFields.get(addr);
      const changed =
        before === undefined ||
        !hlcEqual(before.hlc, record.hlc) ||
        String(before.relaySeq) !== String(record.relaySeq);
      if (changed && Number(record.relaySeq) !== nextRelaySeq) {
        add(
          "hist_server_seq_one_per_transaction [§4.1, §8.31]",
          `field ${addr} changed in the transaction that allocated ${nextRelaySeq} but carries relaySeq ${String(record.relaySeq)}`,
        );
      }
    }
    for (const [addr, record] of [...nextRows].sort()) {
      const before = prevRows.get(addr);
      const changed =
        before === undefined ||
        before.liveness.state !== record.liveness.state ||
        !hlcEqual(before.liveness.hlc, record.liveness.hlc) ||
        String(before.relaySeq) !== String(record.relaySeq);
      if (changed && Number(record.relaySeq) !== nextRelaySeq) {
        add(
          "hist_server_seq_one_per_transaction [§4.1, §8.31]",
          `row ${addr} changed in the transaction that allocated ${nextRelaySeq} but carries relaySeq ${String(record.relaySeq)}`,
        );
      }
    }
  }

  // ------------------------------------------------------------------
  // §3.10 / §8.3 writer causal order: `processed_txn_seq` advances one
  // contiguous terminal slot at a time, and never falls back inside an epoch.
  // A later writer transaction cannot execute first.
  // ------------------------------------------------------------------
  const processedSeqHigh = new Map(history.processedSeqHigh);
  for (const key of Object.keys(next.relay.writers).sort()) {
    const now = Number(next.relay.writers[key].processedTxnSeq);
    const before = Object.prototype.hasOwnProperty.call(prev.relay.writers, key)
      ? Number(prev.relay.writers[key].processedTxnSeq)
      : null;
    if (before !== null) {
      if (now < before) {
        add("hist_processed_seq_monotone [§3.10, §8.3]", `writer ${key} processedTxnSeq fell from ${before} to ${now}`);
      } else if (now - before > 1) {
        add(
          "hist_processed_seq_contiguous [§3.10, §8.3]",
          `writer ${key} processedTxnSeq jumped ${before} -> ${now}: a later slot executed before an earlier one`,
        );
      }
    }
    const high = processedSeqHigh.get(key);
    processedSeqHigh.set(key, high === undefined ? now : Math.max(high, now));
  }

  // ------------------------------------------------------------------
  // §3.3 / §8.2 duplicate-attempt. A stored outcome is produced once and is
  // never rewritten. Receipt GC may remove a receipt (§3.11); that is not a
  // rewrite.
  // ------------------------------------------------------------------
  const receipts = new Map(history.receipts);
  for (const [key, receipt] of [...nextReceipts].sort()) {
    const summary = summarize(receipt);
    const prior = receipts.get(key);
    if (prior !== undefined) {
      if (
        prior.terminal !== summary.terminal ||
        prior.outcomeKind !== summary.outcomeKind ||
        prior.outcomeDetail !== summary.outcomeDetail ||
        prior.outcomeRelaySeq !== summary.outcomeRelaySeq ||
        prior.txnId !== summary.txnId
      ) {
        add(
          "hist_receipt_never_mutated [§3.3, §8.2]",
          `attempt ${key} was re-evaluated: stored ${JSON.stringify(prior)} then ${JSON.stringify(summary)}`,
        );
      }
    }
    receipts.set(key, summary);
  }

  // ------------------------------------------------------------------
  // §3.9 / §8.12 TERMINAL is absorbing: once a slot has held a terminal
  // receipt, no later attempt on that slot may be evaluated into a retryable
  // one. Only keys new in this step are examined: §3.11 retains retryable
  // receipts alongside the terminal one, so re-scanning every retained
  // receipt would report the ordinary repaired-slot shape as a violation.
  // ------------------------------------------------------------------
  const terminalSlots = new Set(history.terminalSlots);
  for (const [key, receipt] of [...nextReceipts].sort()) {
    const slot = slotKey(receipt);
    const isNew = !history.receipts.has(key);
    if (isNew && !receipt.terminal && terminalSlots.has(slot)) {
      add(
        "hist_terminal_slot_absorbing [§3.9, §8.12]",
        `slot ${slot} was terminal and a NEW retryable receipt was then stored for it (attempt ${String(receipt.attemptNo)})`,
      );
    }
    if (receipt.terminal) terminalSlots.add(slot);
  }

  // ------------------------------------------------------------------
  // §4.12/§4.13 / §8.26 the tombstone generation a row was given at
  // live -> deleted is the generation it still has, and §6.6/§8.28 the
  // age anchor never moves afterwards.
  // ------------------------------------------------------------------
  const tombstones = new Map(history.tombstones);
  for (const [addr, record] of [...nextRows].sort()) {
    if (record.liveness.state === "live") {
      // A restore clears the generation; the next delete mints a fresh one.
      tombstones.delete(addr);
      continue;
    }
    const anchor: TombstoneAnchor = {
      tombstoneSeq: String(record.liveness.tombstoneSeq),
      tombstonedAtRelayMs: record.liveness.tombstonedAtRelayMs,
    };
    const prior = tombstones.get(addr);
    if (prior === undefined) {
      // Fresh live -> deleted: §8.28 requires the anchor to be the relay's
      // own safe time at this moment. A client-supplied value cannot
      // stand in.
      if (anchor.tombstonedAtRelayMs !== nextScope.safeRelayTimeMs) {
        add(
          "hist_tombstone_age_provenance [§6.6, §8.28]",
          `row ${addr} was tombstoned with anchor ${anchor.tombstonedAtRelayMs}, but the relay's safe time at the transition was ${nextScope.safeRelayTimeMs}`,
        );
      }
      tombstones.set(addr, anchor);
      continue;
    }
    if (prior.tombstoneSeq !== anchor.tombstoneSeq) {
      add(
        "hist_tombstone_generation_stable [§4.13, §8.26]",
        `row ${addr} tombstoneSeq changed ${prior.tombstoneSeq} -> ${anchor.tombstoneSeq} while it stayed deleted`,
      );
    }
    if (prior.tombstonedAtRelayMs !== anchor.tombstonedAtRelayMs) {
      add(
        "hist_tombstone_age_provenance [§6.6, §8.28]",
        `row ${addr} age anchor moved ${prior.tombstonedAtRelayMs} -> ${anchor.tombstonedAtRelayMs}: a later liveness write reset the clock`,
      );
    }
    tombstones.set(addr, prior);
  }

  // ------------------------------------------------------------------
  // §6.8 / §6.6 the floor and the safe time are monotone within an epoch: GC
  // sweeps a prefix, and uncertain relay time may postpone GC but can never
  // accelerate eligibility.
  // ------------------------------------------------------------------
  const tombstoneFloorHigh = Math.max(history.tombstoneFloorHigh, Number(nextScope.tombstoneFloorSeq));
  if (Number(nextScope.tombstoneFloorSeq) < history.tombstoneFloorHigh) {
    add(
      "hist_tombstone_floor_monotone [§6.8, §8.27]",
      `tombstone floor fell from ${history.tombstoneFloorHigh} to ${String(nextScope.tombstoneFloorSeq)}`,
    );
  }
  const safeRelayTimeHigh = Math.max(history.safeRelayTimeHigh, nextScope.safeRelayTimeMs);
  if (nextScope.safeRelayTimeMs < history.safeRelayTimeHigh) {
    add(
      "hist_safe_time_monotone [§6.6, §8.28]",
      `relay safe time fell from ${history.safeRelayTimeHigh} to ${nextScope.safeRelayTimeMs}: a client HLC cannot shorten a promised lifetime`,
    );
  }

  // ------------------------------------------------------------------
  // §7.5 / §7.7 schema registry and generation.
  // ------------------------------------------------------------------
  const schemaBindings = new Map(history.schemaBindings);
  for (const [versionKey, hash] of [...schemaBindingsOf(next.relay)].sort()) {
    const prior = schemaBindings.get(versionKey);
    if (prior !== undefined && prior !== hash) {
      add(
        "hist_schema_version_binds_one_hash [§7.5]",
        `schema v${versionKey} was bound to ${prior} and is now ${hash}: a version number is a stable identity, not an ordering hint`,
      );
    }
    schemaBindings.set(versionKey, hash);
  }
  for (const [versionKey, hash] of [...schemaBindings].sort()) {
    if (!Object.prototype.hasOwnProperty.call(nextScope.schemaRegistry, versionKey)) {
      add("hist_schema_registry_append_only [§7.5]", `binding v${versionKey} -> ${hash} was dropped from the registry`);
    } else if (String(nextScope.schemaRegistry[versionKey].hash) !== hash) {
      add(
        "hist_schema_registry_append_only [§7.5]",
        `binding v${versionKey} was rewritten from ${hash} to ${String(nextScope.schemaRegistry[versionKey].hash)}`,
      );
    }
  }
  const schemaGenerationHigh = Math.max(history.schemaGenerationHigh, Number(nextScope.schemaGeneration));
  if (Number(nextScope.schemaGeneration) < history.schemaGenerationHigh) {
    add(
      "hist_schema_generation_monotone [§7.7]",
      `schema generation fell from ${history.schemaGenerationHigh} to ${String(nextScope.schemaGeneration)} inside epoch ${nextEpoch}`,
    );
  }

  // ------------------------------------------------------------------
  // §2.11 / §8.25 clause 6. A client's observed HLC floor may never exceed
  // the greatest HLC the relay has held authoritative in this epoch. Queued
  // or rejected provisional stamps do not enter the floor merely because they
  // were emitted or the process restarted.
  // ------------------------------------------------------------------
  const relayHlcHigh = greatestHlc(next.relay, history.relayHlcHigh);
  if (relayHlcHigh !== null) {
    for (const key of Object.keys(next.clients).sort()) {
      const d = next.clients[key].durable;
      if (String(d.shadowEpoch) !== nextEpoch) continue;
      if (d.observedHlcFloor === null) continue;
      if (compareHlc(d.observedHlcFloor, relayHlcHigh) > 0) {
        add(
          "hist_observed_floor_authoritative [§2.11, §8.25]",
          `client ${key} observedHlcFloor ${JSON.stringify(d.observedHlcFloor)} exceeds the greatest authoritative relay HLC ${JSON.stringify(relayHlcHigh)}`,
        );
      }
    }
  }

  // ------------------------------------------------------------------
  // §3.7 / §8.6 writer retirement. Once retired under its current fence, no
  // future transaction under that writer creates synchronized state.
  // Historical receipt reads remain allowed; only new outcomes are forbidden.
  // ------------------------------------------------------------------
  const retiredWriters = new Set(history.retiredWriters);
  for (const key of [...retiredWriters].sort()) {
    if (!Object.prototype.hasOwnProperty.call(next.relay.writers, key)) continue;
    const before = Object.prototype.hasOwnProperty.call(prev.relay.writers, key)
      ? Number(prev.relay.writers[key].processedTxnSeq)
      : null;
    const now = Number(next.relay.writers[key].processedTxnSeq);
    if (before !== null && now > before) {
      add(
        "hist_retired_writer_never_executes [§3.7, §8.6]",
        `retired writer ${key} advanced processedTxnSeq ${before} -> ${now}`,
      );
    }
    for (const [attempt, receipt] of [...nextReceipts].sort()) {
      if (String(receipt.writerId) !== key) continue;
      if (!prevReceipts.has(attempt)) {
        add(
          "hist_retired_writer_never_executes [§3.7, §8.6]",
          `retired writer ${key} produced a new receipt ${attempt}`,
        );
      }
    }
  }
  for (const key of Object.keys(next.relay.writers).sort()) {
    if (next.relay.writers[key].status === "retired") retiredWriters.add(key);
  }

  const prevMessageIds = new Set(prev.network.map((m) => String(m.id)));

  // ------------------------------------------------------------------
  // Request-side theorems. These only apply to `deliver` of a push, where the
  // command names exactly which request the relay evaluated.
  // ------------------------------------------------------------------
  if (command.kind === "deliver" && prevScope !== null) {
    const message = prev.network.find((m) => String(m.id) === String(command.messageId));
    if (message !== undefined && message.direction === "client_to_relay") {
      const push = pushOf(message.envelope);
      if (push !== null) {
        // Found by the `(scopeId, writerId)` fields, not by map key.
        // Looking up by writer id alone was silently null and the fence
        // theorem never fired. Scoping the match also prevents a same-named
        // writer in another scope from being mismatched onto this one.
        const writerBefore =
          values(prev.relay.writers).find(
            (writer) => String(writer.scopeId) === push.scopeId && String(writer.writerId) === push.writerId,
          ) ?? null;
        const producedReceipt = [...nextReceipts.keys()].some((k) => !prevReceipts.has(k));
        const newReceipts = [...nextReceipts].filter(([k]) => !prevReceipts.has(k));

        // §3.4 / §8.1 / §8.4: a request with a stale fence cannot create a
        // new relay transaction outcome. The fence is re-read inside the
        // serialized transaction, so it cannot go stale between validation and
        // commit.
        if (
          writerBefore !== null &&
          push.writerFence < Number(writerBefore.fence) &&
          (producedReceipt || relayChanged)
        ) {
          add(
            "hist_stale_fence_never_executes [§3.4, §8.1, §8.4]",
            `push at fence ${push.writerFence} executed while writer ${push.writerId} was at fence ${String(writerBefore.fence)} (receipt=${producedReceipt}, stateChanged=${relayChanged})`,
          );
        }

        // §3.5 / §8.19: a transaction authored in a dead epoch cannot modify
        // the current epoch's authoritative state.
        if (push.authoredEpoch !== String(prevScope.epoch) && (producedReceipt || relayChanged)) {
          add(
            "hist_stale_epoch_never_executes [§3.5, §8.19]",
            `push authored in epoch ${push.authoredEpoch} executed against epoch ${String(prevScope.epoch)} (receipt=${producedReceipt}, stateChanged=${relayChanged})`,
          );
        }

        // §7.6 / §8.30: generation is re-read inside the committing
        // transaction, so an attempt authored under N cannot execute at N+1.
        // The relay does not need to know either schema.
        if (push.authoredSchemaGeneration !== Number(prevScope.schemaGeneration) && (producedReceipt || relayChanged)) {
          add(
            "hist_schema_generation_fencing [§7.6, §8.30]",
            `push authored under schema generation ${push.authoredSchemaGeneration} executed at generation ${String(prevScope.schemaGeneration)}`,
          );
        }

        // §3.3 / §8.2: an exact duplicate returns the stored outcome and
        // performs no second state transition. Must match `attemptKey`'s
        // format exactly, scope prefix included.
        const key = `${push.scopeId}/${push.writerId}/${push.deviceTxnSeq}#${push.attemptNo}:${push.attemptHash}`;
        if (prevReceipts.has(key) && relayChanged) {
          add(
            "hist_duplicate_never_reexecutes [§3.3, §8.2]",
            `an exact duplicate of stored attempt ${key} changed authoritative relay state`,
          );
        }

        // §4.16 / §8.24: a non-committing attempt leaves the authoritative
        // set untouched. Checked here because a push is applied as one step.
        for (const [attempt, receipt] of [...nextReceipts].sort()) {
          if (prevReceipts.has(attempt)) continue;
          if (receipt.outcome.kind === "committed") continue;
          if (relayChanged) {
            add(
              "hist_relay_atomic_application [§4.16, §8.24]",
              `attempt ${attempt} produced a '${receipt.outcome.kind}' receipt yet authoritative relay state changed`,
            );
          }
        }

        // ----------------------------------------------------------------
        // §3.8 / §8.35 writer-slot identity and retry chain.
        //
        // §2.4: there is no `predecessor_attempt` and no hash-linked chain.
        // A bound slot accepts only its own `txn_id` and exactly
        // `open_latest_attempt_no + 1`. A stale attempt at an already-evaluated
        // number never reaches these checks: §3.8's exact attempt lookup runs
        // first. Both refusals must create no receipt, not move the writer
        // sequence, not mutate current state, and not change the existing
        // binding: the last is checked explicitly.
        const boundBefore = writerBefore?.openSlot ?? null;
        const exactAttemptOccupied = values(prev.relay.receipts).some(
          (r) =>
            String(r.scopeId) === push.scopeId &&
            String(r.writerId) === push.writerId &&
            Number(r.deviceTxnSeq) === push.deviceTxnSeq &&
            Number(r.attemptNo) === push.attemptNo,
        );
        if (boundBefore !== null && !exactAttemptOccupied) {
          const writerAfter =
            values(next.relay.writers).find(
              (writer) => String(writer.scopeId) === push.scopeId && String(writer.writerId) === push.writerId,
            ) ?? null;
          const boundAfter = writerAfter?.openSlot ?? null;
          const processedMoved =
            writerBefore !== null &&
            writerAfter !== null &&
            Number(writerAfter.processedTxnSeq) !== Number(writerBefore.processedTxnSeq);
          const bindingChanged =
            boundAfter === null ||
            String(boundAfter.txnId) !== String(boundBefore.txnId) ||
            Number(boundAfter.attemptNo) !== Number(boundBefore.attemptNo) ||
            String(boundAfter.attemptHash) !== String(boundBefore.attemptHash) ||
            boundAfter.retryableCount !== boundBefore.retryableCount;

          const refusalMustHold = (name: string, why: string): void => {
            if (producedReceipt) {
              add(name, `${why}: a receipt was created`);
            }
            if (relayChanged) {
              add(name, `${why}: authoritative relay state changed`);
            }
            if (processedMoved) {
              add(name, `${why}: processedTxnSeq moved`);
            }
            if (bindingChanged) {
              add(name, `${why}: the open-slot binding changed`);
            }
          };

          if (push.txnId !== String(boundBefore.txnId)) {
            refusalMustHold(
              "hist_slot_identity_conflict [§3.8, §8.35]",
              `push carries txnId ${push.txnId} at an unoccupied attempt while slot ${push.writerId}/${push.deviceTxnSeq} is bound to ${String(boundBefore.txnId)}, so it must be refused slot_identity_conflict`,
            );
          } else if (push.attemptNo !== Number(boundBefore.attemptNo) + 1) {
            refusalMustHold(
              "hist_attempt_progression [§3.8, §8.35]",
              `push presents attempt ${push.attemptNo}, which is not the successor of the slot's evaluated ${String(boundBefore.attemptNo)}, so it must be refused invalid_attempt_progression`,
            );
          }
        }

        // ----------------------------------------------------------------
        // §4.6 / §8.23 field/liveness independence, and §4.7 / §8.22 clauses
        // 1-3 exact-base ancestry. Both are claims about what the relay may
        // accept, checked against the ops of a committed attempt. Pre-state
        // is the relay state before this step with the body's earlier ops
        // replayed over it (§4.16); comparing to the post-state would be
        // circular.
        // ----------------------------------------------------------------
        if (push.attempt.kind === "mutation") {
          const livenessTouched = new Set<string>();
          const fieldTouched = new Set<string>();
          for (const [attemptId, receipt] of newReceipts) {
            if (receipt.outcome.kind !== "committed") continue;
            const applied = new Set(
              receipt.outcome.opDispositions
                .filter((disposition) => disposition.kind === "applied")
                .map((disposition) => disposition.opIndex),
            );
            const ops = push.attempt.ops;
            ops.forEach((op, index) => {
              if (!applied.has(index)) return;
              const pre = effectivePreState(prev.relay, ops, index);
              const rowAddress = rowKey({ table: op.table, rowUid: op.rowUid });

              if (op.kind === "set") {
                fieldTouched.add(rowAddress);
                const row = pre.row(rowAddress);
                if (row === null) {
                  add(
                    "hist_field_liveness_independence [§4.6, §8.23]",
                    `${attemptId} op ${index} set ${rowAddress} but no row existed at execution`,
                  );
                }
              } else if (op.kind === "create" || op.kind === "delete" || op.kind === "restore") {
                livenessTouched.add(rowAddress);
              }

              if (op.kind === "set" && op.mode === "exact_base") {
                const fieldAddress = fieldKey({
                  table: op.table,
                  rowUid: op.rowUid,
                  field: op.field,
                });
                const held = pre.field(fieldAddress);
                const absentHeld = "absent" in held;
                if (op.base.kind === "absent") {
                  // §8.22 clause 1: ABSENT is distinct from every present
                  // value (§2.10: PRESENT(NULL) and PRESENT("") are values,
                  // not absence).
                  if (!absentHeld) {
                    add(
                      "hist_exact_base_ancestry [§4.7, §8.22]",
                      `${attemptId} op ${index} was applied with base ABSENT over ${fieldAddress}, which held a PRESENT value at execution`,
                    );
                  }
                } else if (absentHeld) {
                  add(
                    "hist_exact_base_ancestry [§4.7, §8.22]",
                    `${attemptId} op ${index} was applied with a PRESENT base over ${fieldAddress}, which was absent at execution`,
                  );
                } else {
                  // §8.22 clauses 2 and 3: present ancestry requires HLC and
                  // hash equality. The HLC stops value ABA: a field that
                  // returned to an old byte string at a new version has a
                  // matching hash and a different HLC.
                  const record = held;
                  const hlcMatches = hlcEqual(op.base.hlc, record.hlc);
                  const hashMatches = String(op.base.hash) === String(valueDigest(record.value));
                  if (!hlcMatches || !hashMatches) {
                    add(
                      "hist_exact_base_ancestry [§4.7, §8.22]",
                      `${attemptId} op ${index} was applied over ${fieldAddress} with base hlc=${hlcMatches ? "match" : "MISMATCH"} hash=${hashMatches ? "match" : "MISMATCH"}${hashMatches && !hlcMatches ? ": value ABA impersonating an older version" : ""}`,
                    );
                  }
                }
              }
            });
          }
          const beforeRows = rowsByAddress(prev.relay);
          const afterRows = rowsByAddress(next.relay);
          for (const addr of fieldTouched) {
            if (livenessTouched.has(addr)) continue;
            const before = beforeRows.get(addr);
            const after = afterRows.get(addr);
            if (before === undefined) continue;
            const tombAt = (row: RowRecord) =>
              row.liveness.state === "deleted" ? row.liveness.tombstonedAtRelayMs : null;
            if (
              after === undefined ||
              before.liveness.state !== after.liveness.state ||
              !hlcEqual(before.liveness.hlc, after.liveness.hlc) ||
              String(tombstoneSeqOf(before)) !== String(tombstoneSeqOf(after)) ||
              tombAt(before) !== tombAt(after)
            ) {
              add(
                "hist_field_liveness_independence [§4.6, §8.23]",
                `committed set on ${addr} changed liveness, tombstone generation, or tombstone age`,
              );
            }
          }
        }

        // ----------------------------------------------------------------
        // §3.13 / §8.5 the status procedure's fence gate. A status read is
        // conclusive only under a fence the relay still agrees is current
        // for that writer; §3.13 step 2 requires the acquisition itself, so a
        // fence that has fallen behind must answer `stale_writer_fence` and
        // nothing else, and a current fence must never be told it is stale.
        // ----------------------------------------------------------------
      }

      const statusReq = txnStatusRequestOf(message.envelope);
      if (statusReq !== null) {
        const writerBefore =
          values(prev.relay.writers).find(
            (writer) => String(writer.scopeId) === statusReq.scopeId && String(writer.writerId) === statusReq.writerId,
          ) ?? null;
        const epochCurrent = writerBefore !== null && String(writerBefore.epoch) === String(prevScope.epoch);
        const fenceStale = epochCurrent && Number(writerBefore.fence) !== statusReq.writerFence;

        const reply = next.network.find(
          (m) =>
            !prevMessageIds.has(String(m.id)) &&
            m.direction === "relay_to_client" &&
            String(m.clientId) === String(message.clientId) &&
            m.envelope.kind === "session_envelope" &&
            String(m.envelope.requestId) === String(message.envelope.requestId) &&
            m.envelope.body.kind === "txn_status",
        );
        const response =
          reply === undefined || reply.direction !== "relay_to_client" ? null : txnStatusResponseOf(reply.envelope);
        if (response !== null) {
          if (fenceStale && response.disposition !== "stale_writer_fence") {
            add(
              "hist_status_scan_needs_fresh_fence [§3.13, §8.5]",
              `writer ${statusReq.writerId} was read at fence ${statusReq.writerFence} while the relay held ${String(writerBefore?.fence)}, but the response was '${response.disposition}' instead of stale_writer_fence`,
            );
          }
          if (epochCurrent && !fenceStale && response.disposition === "stale_writer_fence") {
            add(
              "hist_status_scan_needs_fresh_fence [§3.13, §8.5]",
              `writer ${statusReq.writerId} was read under its current fence ${statusReq.writerFence}, but the response was stale_writer_fence`,
            );
          }
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // §3.12-§3.15 / §3.18 / §8.5 / §8.34 status-scan classification. A response
  // read under a fence the relay still agreed was current maps the (relay
  // facts, local transaction) pair to exactly one classification and one
  // disposition; `hist_status_scan_needs_fresh_fence` above is what keeps a
  // stale-fenced read from reaching a status this theorem would classify.
  // ------------------------------------------------------------------
  if (command.kind === "deliver") {
    const message = prev.network.find((m) => String(m.id) === String(command.messageId));
    if (
      message !== undefined &&
      message.direction === "relay_to_client" &&
      message.envelope.kind === "session_envelope"
    ) {
      const response = txnStatusResponseOf(message.envelope);
      const clientKey = String(message.clientId);
      const clientBefore = prev.clients[clientKey];
      if (response !== null && clientBefore !== undefined) {
        const admitted =
          clientBefore.ephemeral.sessionId !== null &&
          String(clientBefore.ephemeral.sessionId) === String(message.envelope.sessionId);
        const carrier = admitted ? carrierOf(clientBefore.ephemeral, "txn_status") : null;
        if (
          carrier !== null &&
          carrier.kind === "txn_status" &&
          String(carrier.requestId) === String(message.envelope.requestId)
        ) {
          const found = Object.entries(clientBefore.durable.pendingTransactions).find(
            ([, t]) =>
              String(t.writerId) === String(carrier.writerId) &&
              Number(t.deviceTxnSeq) === Number(carrier.deviceTxnSeq),
          );
          const clientAfter = next.clients[clientKey];
          if (found !== undefined && clientAfter !== undefined) {
            const [id, txn] = found;
            const disposition = expectedDisposition(
              response,
              txn,
              String(clientBefore.durable.writerId),
              String(clientBefore.durable.shadowEpoch),
            );
            const pendingAfter = clientAfter.durable.pendingTransactions[id];
            const quarantineAfter = clientAfter.durable.quarantine[id];

            if (disposition.kind === "unchanged") {
              // §5.19: a record this same wake proves `proven_unprocessed` and
              // then finds doomed against the shadow is aborted in the same
              // step (`sweepDoomedSlots`), so only the classification value
              // itself is checked here, not the whole record.
              if (pendingAfter === undefined || pendingAfter.recoveryClassification !== txn.recoveryClassification) {
                add(
                  "hist_status_scan_classification_exact [§3.12, §3.13, §3.14, §3.15, §3.18, §8.5, §8.34]",
                  `txn ${id} should not have been classified under status '${response.disposition}', but is ${pendingAfter === undefined ? "removed" : `classified ${JSON.stringify(pendingAfter.recoveryClassification)}`}`,
                );
              }
            } else if (disposition.kind === "reclassified") {
              const same =
                pendingAfter !== undefined &&
                pendingAfter.recoveryClassification === disposition.classification &&
                pendingTransactionIdentityStable(txn, pendingAfter);
              if (!same) {
                add(
                  "hist_status_scan_classification_exact [§3.12, §3.13, §3.14, §3.15, §3.18, §8.5, §8.34]",
                  `txn ${id} under status '${response.disposition}' should be classified '${disposition.classification}', but is ${pendingAfter === undefined ? "removed" : `classified ${JSON.stringify(pendingAfter.recoveryClassification)}`}`,
                );
              }
            } else if (disposition.kind === "reconciled") {
              // §3.17 step 3: reconciled through the same §5.5 path as an
              // ordinary matching receipt, awaiting the cursor until visible,
              // then finalized if committed or quarantined by its own
              // outcome otherwise.
              const receipt = disposition.receipt;
              const visible = Number(clientBefore.durable.lastRelaySeq) >= Number(receipt.outcomeRelaySeq);
              const correctlyReconciled = !visible
                ? pendingAfter !== undefined && pendingAfter.slotState.kind === "terminal_awaiting_cursor"
                : receipt.outcome.kind === "committed"
                  ? pendingAfter !== undefined && pendingAfter.slotState.kind === "terminal_finalized"
                  : pendingAfter === undefined && quarantineAfter !== undefined;
              if (!correctlyReconciled) {
                add(
                  "hist_status_scan_classification_exact [§3.12, §3.13, §3.14, §3.15, §3.18, §8.5, §8.34]",
                  `txn ${id} under status '${response.disposition}' names its own txnId at attempt ${String(receipt.attemptNo)}, never prepared locally, so its outcome should be reconciled directly, but ${
                    pendingAfter !== undefined
                      ? `slot is ${pendingAfter.slotState.kind}`
                      : quarantineAfter === undefined
                        ? "was removed with no quarantine"
                        : `is quarantined ${quarantineAfter.reason}`
                  }`,
                );
              }
            } else if (disposition.kind === "writer_diverged") {
              const correctlyQuarantined =
                pendingAfter === undefined &&
                quarantineAfter !== undefined &&
                quarantineAfter.reason === "writer_diverged";
              if (!correctlyQuarantined) {
                add(
                  "hist_status_scan_classification_exact [§3.12, §3.13, §3.14, §3.15, §3.18, §8.5, §8.34]",
                  `txn ${id} under status '${response.disposition}' names its own txnId at an attempt never prepared locally, so it should be quarantined writer_diverged, but ${
                    pendingAfter !== undefined
                      ? "is still pending"
                      : quarantineAfter === undefined
                        ? "was not quarantined"
                        : `is quarantined ${quarantineAfter.reason}`
                  }`,
                );
              }
            } else {
              const correctlyQuarantined =
                pendingAfter === undefined &&
                quarantineAfter !== undefined &&
                quarantineAfter.reason === "lineage_uncertain" &&
                quarantineAfter.recoveryClassification === disposition.classification;
              if (!correctlyQuarantined) {
                add(
                  "hist_status_scan_classification_exact [§3.12, §3.13, §3.14, §3.15, §3.18, §8.5, §8.34]",
                  `txn ${id} under status '${response.disposition}' should be quarantined lineage_uncertain/${disposition.classification}, but ${
                    pendingAfter !== undefined
                      ? "is still pending"
                      : quarantineAfter === undefined
                        ? "was not quarantined"
                        : `is quarantined ${quarantineAfter.reason}/${String(quarantineAfter.recoveryClassification)}`
                  }`,
                );
              }
            }
          }
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // §5.14 / §8.17 snapshot replacement. An admitted snapshot installs exactly
  // the authoritative set of its cut, so absence is authoritative.
  //
  // Admission is observed: the client's cursor, floor, and epoch all move to
  // the response's. The claim is checked while the client is still at that
  // cut (no snapshot carrier outstanding), and it holds however much
  // unresolved local intent the client has. Compared by address on both
  // sides, over fields as well as rows.
  // ------------------------------------------------------------------
  const snapshotCuts = new Map(history.snapshotCuts);
  if (command.kind === "deliver") {
    const message = prev.network.find((m) => String(m.id) === String(command.messageId));
    if (message !== undefined && message.direction === "relay_to_client") {
      const snapshot = snapshotOf(message.envelope);
      const clientKey = String(message.clientId);
      if (snapshot !== null && Object.prototype.hasOwnProperty.call(next.clients, clientKey)) {
        const after = next.clients[clientKey].durable;
        const admitted =
          String(after.shadowEpoch) === String(snapshot.epoch) &&
          Number(after.lastRelaySeq) === Number(snapshot.throughSeq) &&
          Number(after.tombstoneFloorSeq) === Number(snapshot.tombstoneFloorSeq);
        if (admitted) {
          snapshotCuts.set(clientKey, {
            epoch: String(snapshot.epoch),
            throughSeq: Number(snapshot.throughSeq),
            tombstoneFloorSeq: Number(snapshot.tombstoneFloorSeq),
            rows: new Set(snapshot.rows.map(rowKey)),
            fields: new Set(snapshot.fields.map(fieldKey)),
          });
        }
      }
    }
  }

  for (const [clientKey, cut] of [...snapshotCuts].sort()) {
    if (!Object.prototype.hasOwnProperty.call(next.clients, clientKey)) continue;
    const client = next.clients[clientKey];
    const d = client.durable;
    if (cut.epoch !== nextEpoch) continue;
    if (String(d.shadowEpoch) !== cut.epoch) continue;
    if (Number(d.lastRelaySeq) !== cut.throughSeq) continue; // pulled past the cut
    if (Number(d.tombstoneFloorSeq) !== cut.tombstoneFloorSeq) continue;
    // §5.13: a superseding snapshot closes the old carrier, so a client with a
    // snapshot outstanding is mid-replacement and not at the recorded cut.
    if (carrierOf(client.ephemeral, "snapshot") !== null) continue;

    const heldRows = new Set(values(d.shadow.rows).map(rowKey));
    const heldFields = new Set(values(d.shadow.fields).map(fieldKey));
    for (const address of [...cut.rows].sort()) {
      if (!heldRows.has(address)) {
        add(
          "hist_snapshot_installs_exact_set [§5.14, §8.17]",
          `client ${clientKey} is at the admitted snapshot cut ${cut.throughSeq} but is missing row ${address} the snapshot carried`,
        );
      }
    }
    for (const address of [...heldRows].sort()) {
      if (!cut.rows.has(address)) {
        add(
          "hist_snapshot_installs_exact_set [§5.14, §8.17]",
          `client ${clientKey} retained row ${address}, which the snapshot at cut ${cut.throughSeq} omitted: snapshot absence is authoritative`,
        );
      }
    }
    for (const address of [...cut.fields].sort()) {
      if (!heldFields.has(address)) {
        add(
          "hist_snapshot_installs_exact_set [§5.14, §8.17]",
          `client ${clientKey} is at the admitted snapshot cut but is missing field ${address}`,
        );
      }
    }
    for (const address of [...heldFields].sort()) {
      if (!cut.fields.has(address)) {
        add(
          "hist_snapshot_installs_exact_set [§5.14, §8.17]",
          `client ${clientKey} retained field ${address}, which the snapshot at cut ${cut.throughSeq} omitted`,
        );
      }
    }
  }

  // ------------------------------------------------------------------
  // §2.12 / §3.17 / §3.18. Only the current writer's transactions are
  // transmittable. Checked on emission: every push a client put in flight
  // during this step must use that client's current writer id.
  //
  // Checked on the client's own emission. §1.4's `duplicate` copies a
  // request still in flight; attributing that copy to the client asserts
  // that retiring a writer can un-send a packet, which §3.17 never promises.
  // The copy's harmlessness is checked at delivery by
  // `hist_retired_writer_never_executes` and `hist_stale_fence_never_executes`.
  //
  // The exemption covers exactly one message per step: the id `duplicate`
  // minted, for the client and writer of a push already in flight in `prev`.
  // Every other ORDINARY `client_to_relay` message came from a client core
  // `send`; §7.1's `inject_envelope` is the adversarial exception, and every
  // one this codebase builds today stamps the client's own current writer id
  // (see `networkCopiedPush` above), so it passes this check rather than needing an exemption from it.
  // ------------------------------------------------------------------
  const before = new Set(prev.network.map((m) => String(m.id)));
  const networkCopy = networkCopiedPush(prev, command);
  for (const message of next.network) {
    if (before.has(String(message.id))) continue;
    if (message.direction !== "client_to_relay") continue;
    const push = pushOf(message.envelope);
    if (push === null) continue;
    const clientKey = String(message.clientId);
    if (
      networkCopy !== null &&
      String(message.id) === networkCopy.id &&
      clientKey === networkCopy.clientId &&
      push.writerId === networkCopy.writerId
    ) {
      continue; // §1.4 network duplication; this copy was not a client send
    }
    if (!Object.prototype.hasOwnProperty.call(next.clients, clientKey)) continue;
    const currentWriter = String(next.clients[clientKey].durable.writerId);
    if (push.writerId !== currentWriter) {
      add(
        "hist_only_current_writer_transmits [§3.17, §3.18]",
        `client ${clientKey} transmitted a push for writer ${push.writerId} while its current writer is ${currentWriter}`,
      );
    }
  }

  // ------------------------------------------------------------------
  // §3.11 / §8.36 acknowledgement progress.
  //
  // `inv_ack_window` holds `processed_txn_seq - acknowledged_receipt_seq`
  // at or under W in every single state, and the relay clamps its own record
  // to keep it there, so a watermark that never moves is legal in every state
  // it passes through. What the two constants bound is a writer whose
  // acknowledgements land: §3.11 lets a writer hold W terminal slots
  // unacknowledged before its next fresh slot is refused, and §8.36's
  // W*(R+1)+R retention is finite only because that prefix drains.
  //
  // W is therefore the bound here too. A writer may have W acknowledgements
  // outstanding and still be draining; one that has offered more than that,
  // each under conditions §3.11 requires the relay to apply, and whose
  // watermark has not moved once, has stopped draining. Its window closes and
  // never reopens.
  // ------------------------------------------------------------------
  const advancedAck = new Set<string>();
  for (const key of Object.keys(next.relay.writers).sort()) {
    const was = prev.relay.writers[key];
    const now = next.relay.writers[key];
    if (was === undefined) continue;
    if (Number(now.acknowledgedReceiptSeq) > Number(was.acknowledgedReceiptSeq)) {
      advancedAck.add(`${String(now.scopeId)}/${String(now.writerId)}`);
    }
  }
  const staleAckOffers = new Map(history.staleAckOffers);
  for (const key of [...advancedAck].sort()) staleAckOffers.set(key, 0);
  for (const offer of ackOffersOf(prev, command, nextScope)) {
    if (advancedAck.has(offer.writerKey)) continue;
    const stale = (staleAckOffers.get(offer.writerKey) ?? 0) + 1;
    staleAckOffers.set(offer.writerKey, stale);
    if (stale > DEFAULT_WORLD_CONFIG.maxUnackedTerminalSlotsPerWriter) {
      add(
        "hist_ack_watermark_progress [§3.11, §8.36]",
        `writer ${offer.writerKey} has been offered ${stale} acknowledgements the relay was required to apply without its watermark moving once (this one ${offer.ackSeq} by ${offer.carrier}, stored watermark ${offer.acknowledged}, processed_txn_seq ${offer.processed}), which is past W = ${DEFAULT_WORLD_CONFIG.maxUnackedTerminalSlotsPerWriter}`,
      );
    }
  }

  return {
    history: {
      epoch: nextEpoch,
      purgedRows,
      fenceHigh,
      fieldHigh,
      relayHlcHigh,
      receipts,
      terminalSlots,
      tombstones,
      retiredWriters,
      schemaBindings,
      schemaGenerationHigh,
      relaySeqHigh: Math.max(history.relaySeqHigh, nextRelaySeq),
      tombstoneFloorHigh,
      safeRelayTimeHigh,
      processedSeqHigh,
      staleAckOffers,
      snapshotCuts,
    },
    failures,
  };
}
