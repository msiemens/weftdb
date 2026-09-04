/**
 * Scope isolation, structural (see `relay/keys.ts::entriesInScope`,
 * `applyAckWatermark`, `relayTxnStatus`, `shared/keys.ts::KEY_SEP`).
 *
 * A request naming scope A must never read or write scope B's state, and a
 * status or ack read for writer W must never return writer V's receipts. The
 * world model runs one scope, so nothing there can falsify this; this file
 * drives the relay's pure functions directly against two scopes.
 *
 * The scope ids and writer ids below are chosen so a dropped `KEY_SEP` would
 * make two distinct (scope, writer) pairs collide under plain concatenation:
 * `"s" + "1w" === "s1" + "w"`, and within one scope `"w1"` is a string
 * prefix of `"w12"`, which is what a missing separator in `receiptPrefix`
 * would confuse.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  applyAckWatermark,
  applySchemaVerdict,
  fieldKey,
  receiptKey,
  relayGc,
  relayHandshake,
  relayPull,
  relayPush,
  relaySnapshot,
  relayTxnStatus,
  rowKey,
  schemaHandshake,
  type RelayState,
  type ScopeState,
} from "../packages/weftdb/src/core/relay/index.ts";

import type {
  AttemptNo,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  HandshakeRequest,
  InstallationId,
  PushRequest,
  RelaySeq,
  RowAddress,
  ScopeId,
  SemanticAttemptBody,
  SessionId,
  TombstoneSeq,
  TxnId,
  WriterFence,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  attemptHashOf,
  canonical,
  DEFAULT_WORLD_CONFIG,
  INITIAL_SCHEMA_GENERATION,
  INITIAL_SCHEMA_HASH,
  INITIAL_SCHEMA_VERSION,
  LWW_FIELDS,
  UPGRADE_SCHEMA_HASH,
  UPGRADE_SCHEMA_VERSION,
  encodeRowUid,
  relayConfigFrom,
  TABLE,
} from "./world/world.fixtures.ts";

const CONFIG = relayConfigFrom(DEFAULT_WORLD_CONFIG);
const EPOCH = "E1" as Epoch;
const FIELD = LWW_FIELDS[0];
const NOW_MS = 1_000;
const TTL_MS = 5_000;

const SCOPE_A = "s" as ScopeId;
const SCOPE_B = "s1" as ScopeId;

/** Concatenating scope + writer with no separator collides with `partnerOf`'s pair. */
const MAIN = "w1" as WriterId;
/** A string-prefix of `MAIN`: what a missing separator confuses in a prefix scan. */
const PREFIX_COLLIDER = "w12" as WriterId;

function partnerOf(scopeId: ScopeId): WriterId {
  return (scopeId === SCOPE_A ? "1w" : "w") as WriterId;
}

function otherOf(scopeId: ScopeId): ScopeId {
  return scopeId === SCOPE_A ? SCOPE_B : SCOPE_A;
}

let clockMs = NOW_MS;
function tick(): number {
  clockMs += 1;
  return clockMs;
}

function freshScope(scopeId: ScopeId, nowMs: number): ScopeState {
  return {
    scopeId,
    epoch: EPOCH,
    relaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    schemaVersion: INITIAL_SCHEMA_VERSION,
    schemaHash: INITIAL_SCHEMA_HASH,
    schemaGeneration: INITIAL_SCHEMA_GENERATION,
    schemaRegistry: {
      [String(INITIAL_SCHEMA_VERSION)]: { hash: INITIAL_SCHEMA_HASH, firstGeneration: INITIAL_SCHEMA_GENERATION },
    },
    schemaPinned: false,
    pinnedVersion: null,
    safeRelayTimeMs: nowMs,
    gcClockStatus: "ok",
    fields: {},
    rows: {},
  };
}

function twoScopeState(nowMs: number): RelayState {
  return {
    scopes: { [String(SCOPE_A)]: freshScope(SCOPE_A, nowMs), [String(SCOPE_B)]: freshScope(SCOPE_B, nowMs) },
    writers: {},
    receipts: {},
  };
}

function scopeOf(state: RelayState, scopeId: ScopeId): ScopeState {
  const scope = state.scopes[String(scopeId)];
  assert.ok(scope !== undefined, `scope ${String(scopeId)} is missing from state`);
  return scope;
}

interface Handle {
  readonly state: RelayState;
  readonly scope: ScopeState;
}

function register(h: Handle, writerId: WriterId): Handle & { readonly fence: WriterFence } {
  const req: HandshakeRequest = {
    kind: "handshake",
    scopeId: h.scope.scopeId,
    installationId: `inst-${String(writerId)}` as InstallationId,
    schemaVersion: h.scope.schemaVersion,
    schemaHash: h.scope.schemaHash,
    cursorEpoch: null,
    lastRelaySeq: null,
    acquireWriterFence: true,
    writer: { writerId, writerEpoch: null, nextDeviceTxnSeq: 1 as DeviceTxnSeq, receiptAckSeq: 0 as DeviceTxnSeq },
    retiredWriter: null,
  };
  const { state, response } = relayHandshake(h.state, h.scope, req, `sess-${String(writerId)}` as SessionId, tick());
  assert.ok(response.writer !== null && response.writer.fenceAcquired, "setup handshake must acquire a fence");
  const scope = scopeOf(state, h.scope.scopeId);
  return { state, scope, fence: response.writer.writerFence };
}

function pushMutation(
  h: Handle,
  writerId: WriterId,
  fence: WriterFence,
  deviceTxnSeq: number,
  ops: SemanticAttemptBody & { readonly kind: "mutation" },
): Handle {
  const req: PushRequest = {
    kind: "push",
    writerId,
    writerFence: fence,
    receiptAckSeq: 0 as DeviceTxnSeq,
    attempt: ops,
    attemptHash: attemptHashOf(ops),
  };
  const outcome = relayPush(h.state, h.scope, req, CONFIG, tick());
  assert.strictEqual(
    outcome.response.kind,
    "push_receipt",
    `setup push for ${String(writerId)}:${deviceTxnSeq} must commit`,
  );
  return { state: outcome.state, scope: scopeOf(outcome.state, h.scope.scopeId) };
}

function createAndSet(h: Handle, writerId: WriterId, fence: WriterFence, deviceTxnSeq: number, value: string) {
  const rowSeq = deviceTxnSeq as CreatorRowSeq;
  const rowUid = encodeRowUid(writerId, rowSeq);
  const row: RowAddress = { table: TABLE, rowUid };
  const body: SemanticAttemptBody & { readonly kind: "mutation" } = {
    protocolVersion: 1,
    writerId,
    deviceTxnSeq: deviceTxnSeq as DeviceTxnSeq,
    txnId: `txn:${String(writerId)}:${deviceTxnSeq}` as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: EPOCH,
    authoredSchemaGeneration: INITIAL_SCHEMA_GENERATION,
    kind: "mutation",
    ops: [
      {
        kind: "create",
        table: TABLE,
        rowUid,
        creatorRowSeq: rowSeq,
        hlc: { wallMs: tick(), logicalCounter: 0, writerId },
      },
      {
        kind: "set",
        mode: "lww",
        table: TABLE,
        rowUid,
        field: FIELD,
        value: canonical(value),
        hlc: { wallMs: clockMs, logicalCounter: 1, writerId },
      },
    ],
  };
  return { next: pushMutation(h, writerId, fence, deviceTxnSeq, body), row };
}

function deleteRow(h: Handle, writerId: WriterId, fence: WriterFence, deviceTxnSeq: number, row: RowAddress): Handle {
  const body: SemanticAttemptBody & { readonly kind: "mutation" } = {
    protocolVersion: 1,
    writerId,
    deviceTxnSeq: deviceTxnSeq as DeviceTxnSeq,
    txnId: `txn:${String(writerId)}:${deviceTxnSeq}` as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: EPOCH,
    authoredSchemaGeneration: INITIAL_SCHEMA_GENERATION,
    kind: "mutation",
    ops: [
      { kind: "delete", table: row.table, rowUid: row.rowUid, hlc: { wallMs: tick(), logicalCounter: 0, writerId } },
    ],
  };
  return pushMutation(h, writerId, fence, deviceTxnSeq, body);
}

/** Every entry that belongs to `scopeId`, from every flat map in the state. */
function scopeSlice(state: RelayState, scopeId: ScopeId) {
  const sid = String(scopeId);
  const pick = <T extends { readonly scopeId: ScopeId }>(map: Readonly<Record<string, T>>): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const key of Object.keys(map).sort()) {
      if (String(map[key].scopeId) === sid) out[key] = map[key];
    }
    return out;
  };
  const scope = state.scopes[sid] ?? null;
  return {
    scope,
    writers: pick(state.writers),
    receipts: pick(state.receipts),
    fields: scope === null ? {} : scope.fields,
    rows: scope === null ? {} : scope.rows,
  };
}

interface Baseline {
  readonly state: RelayState;
  readonly fences: Readonly<Record<string, WriterFence>>;
  readonly rows: Readonly<Record<string, RowAddress>>;
}

/**
 * Populates both scopes identically: `MAIN` and `PREFIX_COLLIDER` each create
 * and set one row, `MAIN` additionally deletes its row (GC bait), and each
 * scope's own `partnerOf` writer creates a row at the same `deviceTxnSeq` as
 * the other scope's partner, so a dropped `KEY_SEP` would alias the two.
 */
function baseline(): Baseline {
  let state = twoScopeState(NOW_MS);
  const fences: Record<string, WriterFence> = {};
  const rows: Record<string, RowAddress> = {};

  for (const scopeId of [SCOPE_A, SCOPE_B]) {
    let h: Handle = { state, scope: scopeOf(state, scopeId) };

    const mainReg = register(h, MAIN);
    h = mainReg;
    fences[`${String(scopeId)}:${MAIN}`] = mainReg.fence;
    const mainCreate = createAndSet(h, MAIN, mainReg.fence, 1, `${String(scopeId)}-main`);
    h = mainCreate.next;
    rows[`${String(scopeId)}:${MAIN}`] = mainCreate.row;
    h = deleteRow(h, MAIN, mainReg.fence, 2, mainCreate.row);

    const collReg = register(h, PREFIX_COLLIDER);
    h = collReg;
    fences[`${String(scopeId)}:${PREFIX_COLLIDER}`] = collReg.fence;
    const collCreate = createAndSet(h, PREFIX_COLLIDER, collReg.fence, 1, `${String(scopeId)}-coll`);
    h = collCreate.next;
    rows[`${String(scopeId)}:${PREFIX_COLLIDER}`] = collCreate.row;

    const partner = partnerOf(scopeId);
    const partnerReg = register(h, partner);
    h = partnerReg;
    fences[`${String(scopeId)}:${partner}`] = partnerReg.fence;
    const partnerCreate = createAndSet(h, partner, partnerReg.fence, 1, `${String(scopeId)}-partner`);
    h = partnerCreate.next;
    rows[`${String(scopeId)}:${partner}`] = partnerCreate.row;

    state = h.state;
  }

  return { state, fences, rows };
}

/**
 * Runs a full relay workload against `active` only and asserts, after every
 * step, that `other`'s slice of the state has not moved by so much as one
 * byte. Reversing the two scopes across the two calls in the `describe`
 * block below is "reverse the roles".
 */
function assertScopeNeverLeaks(active: ScopeId): void {
  const other = otherOf(active);
  const base = baseline();
  const before = scopeSlice(base.state, other);

  let h: Handle = { state: base.state, scope: scopeOf(base.state, active) };
  const assertOtherUntouched = (step: string): void => {
    assert.deepStrictEqual(scopeSlice(h.state, other), before, `${step} must not move scope ${String(other)}`);
  };

  // 1. Writer registration.
  const extraWriter = "w-extra" as WriterId;
  const extra = register(h, extraWriter);
  h = extra;
  assertOtherUntouched("registering a new writer");

  // 2. A committed push.
  h = createAndSet(h, extraWriter, extra.fence, 1, "extra-row").next;
  assertOtherUntouched("a committed create+set push");

  // 3. Transaction-status reads. Each writer's own read must return its own
  // receipt, never the same-scope prefix-collider's or the other scope's
  // same-named partner's.
  const mainStatus = relayTxnStatus(h.state, h.scope, {
    kind: "txn_status",
    writerId: MAIN,
    writerFence: base.fences[`${String(active)}:${MAIN}`],
    deviceTxnSeq: 1 as DeviceTxnSeq,
  });
  assert.strictEqual(mainStatus.disposition, "terminal_receipt");
  assert.ok(mainStatus.disposition === "terminal_receipt");
  assert.strictEqual(String(mainStatus.receipt.writerId), String(MAIN));
  assert.strictEqual(String(mainStatus.receipt.scopeId), String(active));

  const colliderStatus = relayTxnStatus(h.state, h.scope, {
    kind: "txn_status",
    writerId: PREFIX_COLLIDER,
    writerFence: base.fences[`${String(active)}:${PREFIX_COLLIDER}`],
    deviceTxnSeq: 1 as DeviceTxnSeq,
  });
  assert.ok(colliderStatus.disposition === "terminal_receipt");
  assert.strictEqual(String(colliderStatus.receipt.writerId), String(PREFIX_COLLIDER));

  const partner = partnerOf(active);
  const partnerStatus = relayTxnStatus(h.state, h.scope, {
    kind: "txn_status",
    writerId: partner,
    writerFence: base.fences[`${String(active)}:${partner}`],
    deviceTxnSeq: 1 as DeviceTxnSeq,
  });
  assert.ok(partnerStatus.disposition === "terminal_receipt");
  assert.strictEqual(String(partnerStatus.receipt.writerId), String(partner));
  assert.strictEqual(
    String(partnerStatus.receipt.scopeId),
    String(active),
    "a status read for this scope's partner writer must not answer from the other scope's same-named partner",
  );
  assertOtherUntouched("transaction-status reads");

  // 4. Acknowledgement watermark. Acking MAIN's create receipt must drop only
  // MAIN's own receipt, never the same-scope prefix-collider's.
  const acked = applyAckWatermark(h.state, active, MAIN, 1 as DeviceTxnSeq);
  h = { state: acked, scope: scopeOf(acked, active) };
  assert.strictEqual(
    h.state.receipts[receiptKey(active, MAIN, 1 as DeviceTxnSeq, 0 as AttemptNo)],
    undefined,
    "the acknowledged receipt must be dropped",
  );
  assert.notStrictEqual(
    h.state.receipts[receiptKey(active, PREFIX_COLLIDER, 1 as DeviceTxnSeq, 0 as AttemptNo)],
    undefined,
    "acking MAIN must not drop the prefix-collider's receipt in the same scope",
  );
  assertOtherUntouched("an acknowledgement watermark");

  // 5. GC sweep: MAIN's row was deleted in the baseline at `NOW_MS`; advancing
  // only the active scope's relay time past the TTL must purge only this
  // scope's tombstoned row, never the other scope's identically-timed one.
  const advanced: ScopeState = { ...h.scope, safeRelayTimeMs: NOW_MS + TTL_MS + 1_000 };
  const gcState = relayGc(h.state, advanced, TTL_MS);
  h = { state: gcState, scope: scopeOf(gcState, active) };
  const purgedRow = base.rows[`${String(active)}:${MAIN}`];
  assert.strictEqual(
    h.scope.rows[rowKey(active, purgedRow)],
    undefined,
    "the active scope's tombstoned row must be purged",
  );
  assert.strictEqual(
    h.scope.fields[fieldKey(active, { ...purgedRow, field: FIELD })],
    undefined,
    "the purged row's field must go with it",
  );
  const otherPurgedRow = base.rows[`${String(other)}:${MAIN}`];
  assert.notStrictEqual(
    scopeOf(h.state, other).rows[rowKey(other, otherPurgedRow)],
    undefined,
    "the other scope's identically-timed tombstone must survive this scope's GC sweep",
  );
  assertOtherUntouched("a GC sweep");

  // 6. Schema rollout.
  const verdict = schemaHandshake(h.scope, UPGRADE_SCHEMA_VERSION, UPGRADE_SCHEMA_HASH);
  assert.ok(verdict.ok);
  const rolledScope = applySchemaVerdict(h.scope, verdict, UPGRADE_SCHEMA_VERSION, UPGRADE_SCHEMA_HASH);
  h = {
    state: { ...h.state, scopes: { ...h.state.scopes, [String(active)]: rolledScope } },
    scope: rolledScope,
  };
  assert.strictEqual(h.scope.schemaVersion, UPGRADE_SCHEMA_VERSION);
  assertOtherUntouched("a schema rollout");

  // 7. Incremental pull and full snapshot must report only this scope's
  // records, whatever the other scope holds.
  const pulled = relayPull(h.state, h.scope, {
    kind: "pull",
    epoch: h.scope.epoch,
    schemaGeneration: h.scope.schemaGeneration,
    fromSeq: Number(h.scope.tombstoneFloorSeq) as RelaySeq,
  });
  assert.strictEqual(pulled.disposition, null);
  assert.ok(
    pulled.fieldChanges.length > 0 && pulled.rowChanges.length > 0,
    "the workload must have produced changes to pull",
  );
  for (const f of pulled.fieldChanges) assert.strictEqual(String(f.scopeId), String(active));
  for (const r of pulled.rowChanges) assert.strictEqual(String(r.scopeId), String(active));

  const snap = relaySnapshot(h.state, h.scope);
  assert.ok(snap.fields.length > 0 && snap.rows.length > 0);
  for (const f of snap.fields) assert.strictEqual(String(f.scopeId), String(active));
  for (const r of snap.rows) assert.strictEqual(String(r.scopeId), String(active));
  assertOtherUntouched("a pull and a snapshot");
}

describe("scope isolation (relay/keys.ts, shared/keys.ts)", () => {
  test("a workload against scope A never reads or writes scope B", () => {
    assertScopeNeverLeaks(SCOPE_A);
  });

  test("reversed: a workload against scope B never reads or writes scope A", () => {
    assertScopeNeverLeaks(SCOPE_B);
  });
});
