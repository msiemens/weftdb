/**
 * Read-only views over a `PendingTransaction` or `SemanticAttemptBody`, and
 * the fresh-incarnation constructors. Section markers refer to SPEC.md.
 */

import type {
  AttemptNo,
  FieldAddress,
  MutationOp,
  Revision,
  RowAddress,
  SemanticAttemptBody,
} from "../protocol/index.ts";

import { joinKey } from "../shared/index.ts";

import {
  type ApplicationOverlay,
  type ClientAuthoringConfig,
  type ClientDurableState,
  type ClientState,
  type ClientTransition,
  type EphemeralState,
  type LocalOpMetadata,
  type PendingTransaction,
  type PersistedAttempt,
  type SlotState,
} from "./types.ts";

// =====================================================================
// Storage keys
// =====================================================================
//
// Single-scope: keys have no scope component. §2.12 puts `_weft_relay_*`
// shadow columns and domain columns in the same row, so shadow and overlay
// must key alike. The join rule lives in `core/shared` so this and `world.ts`
// cannot drift.

export const rowKeyOf = (row: RowAddress): string => joinKey(row.table, row.rowUid);

export const fieldKeyOf = (field: FieldAddress): string => joinKey(field.table, field.rowUid, field.field);

/** Durable revision counter, advanced by one on every durable change. */
export const bumpRevision = (revision: Revision): Revision => ((revision as number) + 1) as Revision;

/** The transition that leaves `state` as given, with no effects and nothing durable to persist. */
export const noTransition = (state: ClientState): ClientTransition => ({ state, effects: [], durableChanged: false });

// =====================================================================
// Views over local transaction storage (§2.12)
// =====================================================================

/**
 * Latest authored attempt. §2.5 records no transmission history, so nothing
 * else distinguishes them.
 */
export function currentAttempt(txn: PendingTransaction): PersistedAttempt | null {
  return txn.attempts.length === 0 ? null : txn.attempts[txn.attempts.length - 1];
}

/**
 * §3.11/§4.9 process pending slots in `deviceTxnSeq` order. The first
 * non-null result of `fn`, tried smallest sequence first.
 */
export function firstPendingBySeq<T>(
  durable: ClientDurableState,
  fn: (id: string, txn: PendingTransaction) => T | null,
): T | null {
  const ordered = Object.entries(durable.pendingTransactions).sort(
    (a, b) => (a[1].deviceTxnSeq as number) - (b[1].deviceTxnSeq as number),
  );
  for (const [id, txn] of ordered) {
    const result = fn(id, txn);
    if (result !== null) return result;
  }
  return null;
}

/**
 * §2.13 dependency provenance for one op. Lookup is by `opIndex`, not array
 * position, because the two arrays are not assumed aligned.
 */
export function opMetaAt(txn: PendingTransaction, opIndex: number): LocalOpMetadata | null {
  return txn.opMetadata.find((m) => m.opIndex === opIndex) ?? null;
}

export function bodyOps(body: SemanticAttemptBody | null): readonly MutationOp[] {
  return body !== null && body.kind === "mutation" ? body.ops : [];
}

/**
 * Leftover application ops. §3.19 abort empties the current body; recover
 * and inbox still need the mutation that was withdrawn.
 */
export function lastMutationOps(txn: PendingTransaction): readonly MutationOp[] {
  for (let i = txn.attempts.length - 1; i >= 0; i -= 1) {
    const body = txn.attempts[i]?.semanticBody;
    if (body !== undefined && body.kind === "mutation") return body.ops;
  }
  return [];
}

/** Field keys a body's ops touch. §3.19's abort body touches none. */
export function bodyFieldKeys(body: SemanticAttemptBody | null): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const op of bodyOps(body)) {
    if (op.kind === "set") {
      keys.add(fieldKeyOf({ table: op.table, rowUid: op.rowUid, field: op.field }));
    }
  }
  return keys;
}

/**
 * Rows whose visible liveness (§7.11) this intent writes. `create` counts:
 * §4.3 installs the register live at the create's stamp, so the row is
 * visible before any relay outcome. `set` writes no register (§4.11).
 */
export function bodyRowKeys(body: SemanticAttemptBody | null): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const op of bodyOps(body)) {
    if (op.kind === "set") continue;
    keys.add(rowKeyOf({ table: op.table, rowUid: op.rowUid }));
  }
  return keys;
}

/**
 * §3.11: `receipt_ack_seq` advances only after every terminal transaction
 * through that sequence is durably finalized. Quarantined intent is settled
 * too, but lives in `durable.quarantine`, not `pendingTransactions`.
 */
export const isSettled = (txn: PendingTransaction): boolean => txn.slotState.kind === "terminal_finalized";

function keysAcrossAttempts(
  txn: PendingTransaction,
  keysOf: (body: SemanticAttemptBody | null) => ReadonlySet<string>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const attempt of txn.attempts) {
    for (const k of keysOf(attempt.semanticBody)) keys.add(k);
  }
  return keys;
}

/**
 * Field keys this intent owns across the whole attempt history. Overlay
 * ownership is of the intent: §3.19 abort empties the body, and reading
 * the current attempt alone would strand optimistic values with nothing
 * accounting for them (§8.21). Released only at settlement (§5.5).
 */
export function txnFieldKeys(txn: PendingTransaction): ReadonlySet<string> {
  return keysAcrossAttempts(txn, bodyFieldKeys);
}

/** Row keys this intent owns across the whole attempt history, for the same reason as `txnFieldKeys`. */
export function txnRowKeys(txn: PendingTransaction): ReadonlySet<string> {
  return keysAcrossAttempts(txn, bodyRowKeys);
}

// =====================================================================
// Fresh protocol incarnation (`mutation.ts` §7.13, `migration.ts` §3.16/§3.17)
// =====================================================================

export function emptyEphemeralState(incarnation = ""): EphemeralState {
  return {
    incarnation,
    sessionId: null,
    carriers: {},
    statusScan: null,
    online: true,
    knownRelayHead: null,
    advanceNotified: false,
    pullRequested: false,
    lastPullAtMs: null,
    scopeRefusedAtMs: null,
    nextRequestSeq: 0,
    lastRequestKind: null,
    serverEpoch: null,
  };
}

/** §3.8 a freshly authored slot has no relay binding at all. */
export function freshSlotState(): SlotState {
  return { kind: "unprocessed", currentAttemptNo: 0 as AttemptNo, latestEvaluatedAttemptNo: null };
}

export const nextAttemptNo = (latestEvaluated: AttemptNo): AttemptNo => ((latestEvaluated as number) + 1) as AttemptNo;

/**
 * §3.8. Number the slot's next attempt must include.
 *
 * Taken from the relay's binding when it has one, because the relay accepts
 * only that successor. Unbound, the relay accepts any number, so the client's
 * own next one is used and the persisted attempt list stays strictly increasing.
 */
export function nextAttemptForSlot(txn: PendingTransaction): AttemptNo | null {
  const slot = txn.slotState;
  if (slot.kind === "retryable") return nextAttemptNo(slot.latestEvaluatedAttemptNo);
  if (slot.kind !== "unprocessed") return null;
  const bound = slot.latestEvaluatedAttemptNo ?? null;
  return bound === null ? (((slot.currentAttemptNo as number) + 1) as AttemptNo) : nextAttemptNo(bound);
}

export function headerFrom(body: SemanticAttemptBody, attemptNo: AttemptNo) {
  return {
    protocolVersion: body.protocolVersion,
    writerId: body.writerId,
    deviceTxnSeq: body.deviceTxnSeq,
    txnId: body.txnId,
    attemptNo,
    authoredEpoch: body.authoredEpoch,
  };
}

export function withAttempt(
  txn: PendingTransaction,
  body: SemanticAttemptBody,
  config: Pick<ClientAuthoringConfig, "attemptHash">,
): PendingTransaction {
  const persisted: PersistedAttempt = {
    attemptNo: body.attemptNo,
    semanticBody: body,
    attemptHash: config.attemptHash(body),
  };
  // §2.13: dependents name an operation, so attempts are appended. Same number
  // overwrites in place: §3.8 can require authoring again at the number the
  // relay refused, and the list is keyed by number.
  const existing = txn.attempts.findIndex((a) => a.attemptNo === body.attemptNo);
  const attempts =
    existing < 0 ? [...txn.attempts, persisted] : txn.attempts.map((a, i) => (i === existing ? persisted : a));

  // §3.8: the binding is what the relay has evaluated. Authoring a new
  // attempt does not change it; it survives the return to unprocessed.
  const slot = txn.slotState;
  const latestEvaluatedAttemptNo =
    slot.kind === "retryable"
      ? slot.latestEvaluatedAttemptNo
      : slot.kind === "unprocessed"
        ? slot.latestEvaluatedAttemptNo
        : null;

  return {
    ...txn,
    attempts,
    slotState: {
      kind: "unprocessed",
      currentAttemptNo: body.attemptNo,
      latestEvaluatedAttemptNo,
    },
  };
}

export function freshAttempts(
  body: SemanticAttemptBody,
  config: Pick<ClientAuthoringConfig, "attemptHash">,
): readonly PersistedAttempt[] {
  return [{ attemptNo: 0 as AttemptNo, semanticBody: body, attemptHash: config.attemptHash(body) }];
}

/**
 * Overlay entries a batch of ops writes, merged onto `overlay`. §2.12: a
 * `create`/`delete`/`restore` owns the row's visible liveness; a `set` owns
 * one field's value.
 */
export function overlayFromOps(overlay: ApplicationOverlay, ops: readonly MutationOp[]): ApplicationOverlay {
  const fields = { ...overlay.fields };
  const rows = { ...overlay.rows };
  for (const op of ops) {
    const row = { table: op.table, rowUid: op.rowUid };
    switch (op.kind) {
      case "create":
        rows[rowKeyOf(row)] = { ...row, liveness: "live" };
        break;
      case "set":
        fields[fieldKeyOf({ ...row, field: op.field })] = {
          ...row,
          field: op.field,
          value: op.value,
        };
        break;
      case "delete":
        rows[rowKeyOf(row)] = { ...row, liveness: "deleted" };
        break;
      case "restore":
        rows[rowKeyOf(row)] = { ...row, liveness: "live" };
        break;
    }
  }
  return { fields, rows };
}
