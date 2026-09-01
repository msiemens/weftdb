/**
 * Concrete world instantiation: protocol constants, an initial `WorldState`,
 * and the application-side `WorldLocalMutationModel`.
 *
 * The model names row, field, canonical value, and declared merge mode.
 * Protocol-derived fields live in `core/client/mutation.ts` so §8 invariants
 * cover the real authoring path. Everything here is a pure function of its
 * inputs: no clocks, no randomness, no ids except from the transformed state.
 */

import {
  type AttemptHash,
  type CanonicalBytes,
  type ClientId,
  type CreatorRowSeq,
  type DeviceTxnSeq,
  type Epoch,
  type FieldName,
  type Digest,
  type Hlc,
  type InstallationId,
  type LocalTxnRecordId,
  type LogicalIntentId,
  type MutationOp,
  type RelaySeq,
  type Revision,
  type RowAddress,
  type RowUid,
  type SchemaGeneration,
  type SchemaHash,
  type SchemaVersion,
  type ScopeId,
  type SemanticAttemptBody,
  type TableName,
  type TombstoneSeq,
  type TxnId,
  type WriterId,
} from "../core/protocol/index.ts";
import type { ClientAuthoringConfig } from "../core/client/index.ts";
import type {
  ClientDurableState,
  ClientState,
  LocalFieldMergeMode,
  LocalMutationIntent,
  LocalMutationTarget,
  PendingTransaction,
} from "../core/client/index.ts";
import type { AuthContext, RelayConfig, RelayState, ScopeState } from "../core/relay/index.ts";
import { rowKey, type WorldLocalMutationModel, type WorldState } from "./world.ts";

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

/**
 * §3.11 / §3.20. The two limits are independent: `clientRetryLimit` is the
 * client's durable policy and `maxRetryableReceiptsPerSlot` (R) is the
 * relay's structural ceiling. Kept small so a short generated trace can
 * reach the ceiling.
 */
export interface WorldConfig {
  /** R = MAX_RETRYABLE_RECEIPTS_PER_SLOT (§3.11). */
  readonly maxRetryableReceiptsPerSlot: number;
  /** W = MAX_UNACKED_TERMINAL_SLOTS_PER_WRITER (§3.11). */
  readonly maxUnackedTerminalSlotsPerWriter: number;
  /** §3.20 client-side policy; must stay strictly below R. */
  readonly clientRetryLimit: number;
  /**
   * §2.12 bound on accepted-but-unauthored intent. Small enough that a short
   * generated trace can fill the held queue and reach the refusal, the way
   * `maxRetryableReceiptsPerSlot` is small enough to reach the ceiling.
   */
  readonly heldIntentLimitBytes: number;
  /** §6.1 the future-clock allowance an attempt's HLCs may not exceed. */
  readonly maxClockSkewMs: number;
  /** §6.6 tombstone retention before a generation becomes GC-eligible. */
  readonly tombstoneTtlMs: number;
}

export const DEFAULT_WORLD_CONFIG: WorldConfig = {
  maxRetryableReceiptsPerSlot: 3,
  maxUnackedTerminalSlotsPerWriter: 2,
  clientRetryLimit: 2,
  heldIntentLimitBytes: 1_600,
  maxClockSkewMs: 5_000,
  tombstoneTtlMs: 20_000,
};

/**
 * Relay limits come from the same constants the invariants check, so
 * `inv_receipt_bound` asserts the bound the relay actually enforces.
 *
 * §2.10 digest and §2.6 row-uid decoder are supplied here because the relay
 * is schema-blind (§7.1). Sharing one row-uid encoding is what makes
 * `inv_row_uid_below_watermark` non-vacuous.
 */
export function relayConfigFrom(config: WorldConfig): RelayConfig {
  return {
    limits: {
      maxRetryableReceiptsPerSlot: config.maxRetryableReceiptsPerSlot,
      maxUnackedTerminalSlotsPerWriter: config.maxUnackedTerminalSlotsPerWriter,
      maxClockSkewMs: config.maxClockSkewMs,
      tombstoneTtlMs: config.tombstoneTtlMs,
    },
    digest: valueDigest,
    parseRowUid,
    // Deterministic so a world run replays identically. Only reached if a run
    // handshakes a scope the fixture did not create.
    mintEpoch: (scopeId) => `${String(scopeId)}:E1` as Epoch,
  };
}

export const SCOPE_ID = "scope-1" as ScopeId;
export const TABLE = "notes" as TableName;
export const LWW_FIELDS: readonly FieldName[] = ["title" as FieldName, "tag" as FieldName];
/** Declared diff3 in the client schema. The relay must not be able to tell. */
export const EXACT_FIELDS: readonly FieldName[] = ["body" as FieldName];
export const ALL_FIELDS: readonly FieldName[] = [...LWW_FIELDS, ...EXACT_FIELDS];
export const INITIAL_EPOCH = "E1" as Epoch;
export const INITIAL_SCHEMA_VERSION = 1 as SchemaVersion;
export const INITIAL_SCHEMA_HASH = "sha-v1" as SchemaHash;
/**
 * The build one device may be upgraded to (`upgrade_client_schema`). A second
 * §7.3 wire identity is required. With only one, the handshake always accepts
 * the schema, so §7.5 refusals (and the §2.12 hold while generation is
 * unnegotiated) are unreachable.
 */
export const UPGRADE_SCHEMA_VERSION = 2 as SchemaVersion;
export const UPGRADE_SCHEMA_HASH = "sha-v2" as SchemaHash;
export const INITIAL_SCHEMA_GENERATION = 1 as SchemaGeneration;
export const INITIAL_NOW_MS = 1_000;

/**
 * Placeholders a fresh database holds until §7.5's handshake reports the
 * relay's answers. Copied from `client/bootstrap.ts` (they are not exported);
 * if those change, these must change or the world's genesis client stops
 * matching the implementation.
 *
 * `shadowEpoch` keeps a sentinel; `writerEpoch` does not (§2.1: the epoch is
 * learned, never assumed, so "never confirmed" is `Epoch | null`).
 */
export const UNNEGOTIATED_EPOCH = "epoch:unnegotiated" as Epoch;

/**
 * Clients that start already negotiated: a real `writerId` and a confirmed
 * epoch from a session this trace does not show, with no current fence
 * (the routine between-sessions state).
 */
export const GROUNDED_CLIENT_IDS: readonly ClientId[] = ["c1" as ClientId, "c2" as ClientId];

/**
 * Clients that start at genesis: never completed a handshake, so no epoch
 * confirmed (§3.5) and no schema generation negotiated (§7.5). Seeding this
 * client is what stops §8.38/§8.39 from passing on an empty set. Grounded
 * the ordinary way: a handshake the generator puts on the wire and delivers.
 */
export const GENESIS_CLIENT_IDS: readonly ClientId[] = ["c3" as ClientId];

export const CLIENT_IDS: readonly ClientId[] = [...GROUNDED_CLIENT_IDS, ...GENESIS_CLIENT_IDS];
/** Reserved for `clone_client`; never present in the initial world. */
export const CLONE_CLIENT_IDS: readonly ClientId[] = ["c1x" as ClientId, "c2x" as ClientId];

export function isGenesisClient(clientId: ClientId): boolean {
  return GENESIS_CLIENT_IDS.some((id) => String(id) === String(clientId));
}

// ---------------------------------------------------------------------------
// Canonical value encoding
// ---------------------------------------------------------------------------

const ENCODER = new TextEncoder();

export function canonical(text: string): CanonicalBytes {
  return ENCODER.encode(text);
}

// Re-exported rather than reimplemented: `core/relay/core.ts` compares
// HLC-reuse candidates with this (§4.6); a second copy here could drift.
export { bytesEqual } from "../core/shared/index.ts";

/** FNV-1a over the canonical rendering. Deterministic, no crypto, no clock. */
function digest(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function renderBytes(value: CanonicalBytes): string {
  return Array.from(value)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function valueDigest(value: CanonicalBytes): Digest {
  return `d:${digest(renderBytes(value))}` as Digest;
}

/**
 * One variable-length component, length-prefixed: the same scheme
 * `codegen/runtime.ts` uses: joining on a separator alone lets two different
 * bodies render identically whenever a client-chosen name contains it.
 */
function part(text: string): string {
  return `${String(text.length)}:${text}`;
}

function renderHlc(hlc: Hlc): string {
  return part(`${hlc.wallMs}.${hlc.logicalCounter}.${String(hlc.writerId)}`);
}

function renderOp(op: MutationOp): string {
  switch (op.kind) {
    case "create":
      return `${op.kind}|${part(String(op.table))}|${part(String(op.rowUid))}|${part(String(op.creatorRowSeq))}|${renderHlc(op.hlc)}`;
    case "delete":
    case "restore":
      return `${op.kind}|${part(String(op.table))}|${part(String(op.rowUid))}|${renderHlc(op.hlc)}`;
    case "set":
      return [
        "set",
        op.mode,
        part(String(op.table)),
        part(String(op.rowUid)),
        part(String(op.field)),
        renderBytes(op.value),
        renderHlc(op.hlc),
        op.mode === "exact_base"
          ? op.base.kind === "absent"
            ? "base|absent"
            : `base|present|${renderHlc(op.base.hlc)}|${part(String(op.base.hash))}`
          : "base|none",
      ].join("|");
  }
}

/**
 * §2.4. The attempt hash covers the semantic body only, so a re-stamped
 * clock-repair suffix produces a different hash and a different attempt
 * identity (§8.25 clause 5).
 */
export function attemptHashOf(body: SemanticAttemptBody): AttemptHash {
  const header = [
    part(String(body.protocolVersion)),
    part(String(body.writerId)),
    part(String(body.deviceTxnSeq)),
    part(String(body.txnId)),
    part(String(body.attemptNo)),
    part(String(body.authoredEpoch)),
    part(String(body.authoredSchemaGeneration)),
  ].join("|");
  const payload =
    body.kind === "abort" ? `abort|${part(body.reason)}` : `mutation|ops|${body.ops.map(renderOp).join(";")}`;
  return `h:${digest(`${header}||${payload}`)}` as AttemptHash;
}

/**
 * §2.12 durable local identity, minted as a pure function of the state it is
 * minted against so a replayed trace mints the same ids. `purpose` separates
 * concurrent authoring paths so two records at the same revision cannot collide.
 */
export const demoAuthoringConfig: ClientAuthoringConfig = {
  attemptHash: attemptHashOf,
  /**
   * §3.20 the client's own budget, read from the same constant
   * `inv_client_retry_limit` checks. Must stay strictly below R. At equality
   * the relay terminalizes first (`protocol_retry_cap_exceeded`) and §3.19's
   * client-side abort is unreachable.
   */
  clientRetryLimit: DEFAULT_WORLD_CONFIG.clientRetryLimit,
  /**
   * §2.12 the bound on held intent, read from the same constant
   * `inv_held_intent_bounded` checks.
   */
  heldIntentLimitBytes: DEFAULT_WORLD_CONFIG.heldIntentLimitBytes,
  digest: valueDigest,
  encodeRowUid: makeRowUid,
  /**
   * §2.1 / §2.7 a writer identity this installation has never used. `revision`
   * is durable and monotone, so appending it cannot collide with a writer this
   * database created earlier, which is required because the uid embeds the writer.
   */
  mintWriter(durable) {
    return `w-${String(durable.clientId)}-r${String(durable.revision)}` as WriterId;
  },
  /**
   * §4.9 stand-in for the application's diff3. Must be deterministic (the
   * harness replays traces) and must incorporate the current relay version:
   * rebasing onto a value the merge ignored would defeat the exact-base
   * successor rule it is repairing for.
   */
  resolveMerge({ local, current }) {
    if (current.kind === "absent") return local;
    return canonical(`${renderBytes(current.record.value)}+${renderBytes(local)}`);
  },
  mintIds(durable, purpose) {
    const rev = String(durable.revision);
    const cid = String(durable.clientId);
    return {
      localTxnRecordId: `ltr:${cid}:${purpose}:${rev}` as LocalTxnRecordId,
      logicalIntentId: `intent:${cid}:${purpose}:${rev}` as LogicalIntentId,
      txnId: `txn:${String(durable.writerId)}:${String(durable.nextDeviceTxnSeq)}:${rev}` as TxnId,
    };
  },
};

// ---------------------------------------------------------------------------
// Physical row identity
// ---------------------------------------------------------------------------

/**
 * §2.6 `row_uid = (creator_writer_id, creator_row_seq)`. `core/protocol`
 * declares `RowUidParts` but exports no codec, so the world publishes one.
 * The relay must not parse it: §8.8's watermark check is a relay-side claim
 * about `WriterState.maxCreatedRowSeq`; the harness only decodes it to state
 * that invariant.
 */
export function makeRowUid(creatorWriterId: WriterId, creatorRowSeq: CreatorRowSeq): RowUid {
  return `${String(creatorWriterId)}#${String(creatorRowSeq)}` as RowUid;
}

export function parseRowUid(
  uid: RowUid,
): { readonly creatorWriterId: WriterId; readonly creatorRowSeq: CreatorRowSeq } | null {
  const raw = String(uid);
  const at = raw.lastIndexOf("#");
  if (at <= 0) return null;
  const seq = Number(raw.slice(at + 1));
  if (!Number.isInteger(seq)) return null;
  return {
    creatorWriterId: raw.slice(0, at) as WriterId,
    creatorRowSeq: seq as CreatorRowSeq,
  };
}

// ---------------------------------------------------------------------------
// Initial world
// ---------------------------------------------------------------------------

export function initialScopeState(nowMs: number): ScopeState {
  return {
    scopeId: SCOPE_ID,
    epoch: INITIAL_EPOCH,
    relaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    schemaVersion: INITIAL_SCHEMA_VERSION,
    schemaHash: INITIAL_SCHEMA_HASH,
    schemaGeneration: INITIAL_SCHEMA_GENERATION,
    schemaRegistry: {
      [String(INITIAL_SCHEMA_VERSION)]: {
        hash: INITIAL_SCHEMA_HASH,
        firstGeneration: INITIAL_SCHEMA_GENERATION,
      },
    },
    schemaPinned: false,
    pinnedVersion: null,
    safeRelayTimeMs: nowMs,
    gcClockStatus: "ok",
  };
}

export function initialRelayState(nowMs: number): RelayState {
  return {
    scopes: { [String(SCOPE_ID)]: initialScopeState(nowMs) },
    writers: {},
    receipts: {},
    fields: {},
    rows: {},
  };
}

/**
 * An already-negotiated client (`c1`/`c2`).
 *
 * `writerEpoch` and `schemaGeneration` are seeded at the relay's values as
 * after an earlier handshake; `writerFence` is null because a fence does not
 * survive a session (§2.2). Epoch known and fence absent is the routine
 * between-sessions state (§2.1). Losing a fence does not unlearn an
 * epoch. Genesis is a client that has never confirmed one.
 */
export function initialDurableState(clientId: ClientId): ClientDurableState {
  return {
    revision: 0 as Revision,
    clientId,
    scopeId: SCOPE_ID,
    installationId: `inst-${String(clientId)}` as InstallationId,

    writerId: `w-${String(clientId)}` as WriterId,
    writerEpoch: INITIAL_EPOCH,
    writerFence: null,
    // §2.3: a new writer's transaction sequence starts at 1.
    nextDeviceTxnSeq: 1 as DeviceTxnSeq,
    nextCreatorRowSeq: 1 as CreatorRowSeq,
    receiptAckSeqs: {},

    shadowEpoch: INITIAL_EPOCH,
    lastRelaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    schemaGeneration: INITIAL_SCHEMA_GENERATION,
    schemaRefusal: null,
    schemaVersion: INITIAL_SCHEMA_VERSION,
    schemaHash: INITIAL_SCHEMA_HASH,

    observedHlcFloor: null,
    lastEmittedHlc: null,
    blockedClock: false,

    shadow: { epoch: INITIAL_EPOCH, fields: {}, rows: {} },
    overlay: { fields: {}, rows: {} },
    pendingTransactions: {},
    heldIntents: {},
    quarantine: {},
    resyncRequired: false,
  };
}

/**
 * A genesis client: the durable state `client/bootstrap.ts` writes for an
 * empty store, with deterministic identities substituted for random ones
 * (`crypto.randomUUID` would make a trace unreplayable).
 *
 *   writerEpoch      null    : never confirmed, so §2.12 holds local
 *                               mutation rather than stamping an epoch no
 *                               relay holds (§2.1).
 *   schemaGeneration null    : never negotiated. §7.5 grants a generation
 *                               only to a handshake that accepts this build,
 *                               independently of the epoch.
 *   shadowEpoch      sentinel: a different question (what epoch is the
 *                               shadow content from); an empty shadow has no
 *                               answer. `admitHandshake` adopts the relay's
 *                               epoch at `lastRelaySeq === 0`.
 *   lastRelaySeq     0       : first pull is from the beginning.
 *
 * Seeding a "close enough" epoch or pre-adopting the relay's generation would
 * rebuild the blind spot this client exists to remove.
 */
export function genesisDurableState(clientId: ClientId): ClientDurableState {
  return {
    revision: 0 as Revision,
    clientId,
    scopeId: SCOPE_ID,
    installationId: `inst-${String(clientId)}` as InstallationId,

    writerId: `w-${String(clientId)}` as WriterId,
    writerEpoch: null,
    writerFence: null,
    nextDeviceTxnSeq: 1 as DeviceTxnSeq,
    nextCreatorRowSeq: 1 as CreatorRowSeq,
    receiptAckSeqs: {},

    shadowEpoch: UNNEGOTIATED_EPOCH,
    lastRelaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    // §7.5: this build's own wire identity. Same values the grounded
    // clients present, so the genesis client differs in exactly the
    // two facts under test.
    schemaGeneration: null,
    schemaRefusal: null,
    schemaVersion: INITIAL_SCHEMA_VERSION,
    schemaHash: INITIAL_SCHEMA_HASH,

    observedHlcFloor: null,
    lastEmittedHlc: null,
    blockedClock: false,

    shadow: { epoch: UNNEGOTIATED_EPOCH, fields: {}, rows: {} },
    overlay: { fields: {}, rows: {} },
    pendingTransactions: {},
    heldIntents: {},
    quarantine: {},
    resyncRequired: false,
  };
}

/** The durable state the initial world seeds `clientId` from. */
export function durableStateFor(clientId: ClientId): ClientDurableState {
  return isGenesisClient(clientId) ? genesisDurableState(clientId) : initialDurableState(clientId);
}

export function initialAuthContext(clientId: ClientId): AuthContext {
  return {
    subject: `subject-${String(clientId)}`,
    authorizedScopes: new Set<ScopeId>([SCOPE_ID]),
  };
}

export function createInitialWorld(
  hydrate: (durable: ClientDurableState) => ClientState,
  clientIds: readonly ClientId[] = CLIENT_IDS,
  nowMs: number = INITIAL_NOW_MS,
): WorldState {
  const clients: Record<string, ClientState> = {};
  const authByClient: Record<string, AuthContext> = {};
  for (const clientId of clientIds) {
    clients[String(clientId)] = hydrate(durableStateFor(clientId));
    authByClient[String(clientId)] = initialAuthContext(clientId);
  }
  return {
    nowMs,
    clients,
    authByClient,
    relay: initialRelayState(nowMs),
    network: [],
    timers: [],
    clientCheckpoints: {},
    relayBackups: {},
  };
}

// ---------------------------------------------------------------------------
// Local mutation model
// ---------------------------------------------------------------------------

/**
 * Application-level intent. `targetIndex` selects from a deterministic,
 * state-derived candidate list so the value stays shrinkable and cannot name
 * a row that does not exist.
 */
export type DemoMutation =
  | {
      readonly kind: "create_row";
      readonly field: FieldName;
      readonly value: string;
    }
  | {
      readonly kind: "set_field";
      readonly targetIndex: number;
      readonly field: FieldName;
      readonly value: string;
    }
  | {
      readonly kind: "exact_edit";
      readonly targetIndex: number;
      readonly field: FieldName;
      readonly value: string;
    }
  | { readonly kind: "delete_row"; readonly targetIndex: number }
  | { readonly kind: "restore_row"; readonly targetIndex: number };

/**
 * A row the application may address: one the client's relay shadow holds, or
 * one a still-unresolved local transaction created (which makes §2.13
 * `PENDING` references reachable).
 *
 * Addresses only. Register version, provenance, and liveness are protocol
 * facts the core reads when it resolves the target (§4.5, §2.13): supplying
 * them here would hand the core the answers §8.22 and §8.25 test it on.
 */
function rowCandidates(durable: ClientDurableState): readonly RowAddress[] {
  const out: RowAddress[] = [];
  const seen = new Set<string>();
  const add = (address: RowAddress): void => {
    const key = rowKey(address);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(address);
  };
  for (const key of Object.keys(durable.shadow.rows).sort()) {
    const record = durable.shadow.rows[key];
    add({ table: record.table, rowUid: record.rowUid });
  }
  for (const recordId of Object.keys(durable.pendingTransactions).sort()) {
    const txn = durable.pendingTransactions[recordId];
    if (txn.slotState.kind === "terminal_finalized") continue;
    const body = latestBody(txn);
    if (body === null || body.kind !== "mutation") continue;
    for (const op of body.ops) {
      if (op.kind !== "create") continue;
      add({ table: op.table, rowUid: op.rowUid });
    }
  }
  // §2.12 a row created by held intent is addressable: its uid was allocated
  // at hold time (§2.6) and the row is already on the user's screen. Under
  // §2.1's genesis condition the hold lasts until the first handshake, so
  // without this the model could never edit a row a fresh offline client created.
  for (const recordId of Object.keys(durable.heldIntents).sort()) {
    const held = durable.heldIntents[recordId];
    for (const reserved of held.reservedRows) {
      if (reserved.writerId !== durable.writerId) continue;
      const op = held.intent.ops[reserved.opIndex];
      if (op === undefined || op.kind !== "create") continue;
      add({ table: op.table, rowUid: reserved.rowUid });
    }
  }
  return out;
}

export function latestBody(txn: PendingTransaction): SemanticAttemptBody | null {
  if (txn.attempts.length === 0) return null;
  return txn.attempts[txn.attempts.length - 1].semanticBody;
}

/**
 * §7.13. The world names the row and the value; the core does everything else.
 * Protocol-derived fields (HLCs, writer sequence, row uids, expected
 * registers, exact bases, overlay write) live in `core/client/mutation.ts`,
 * which is what makes §8.22 and §8.25 non-vacuous for the real authoring path.
 *
 * `targetIndex` selects from a deterministic, state-derived candidate list so
 * a generated value stays shrinkable and cannot name a missing row.
 */
export const demoLocalMutationModel: WorldLocalMutationModel<DemoMutation> = {
  intent(client: ClientState, mutation: DemoMutation): LocalMutationIntent | null {
    const candidates = rowCandidates(client.durable);

    if (mutation.kind === "create_row") {
      return {
        ops: [
          { kind: "create", table: TABLE },
          {
            kind: "set",
            // §2.13: the register this set is guarded against is the one the
            // create in this transaction installs. The world says "the row
            // op 0 makes"; the core resolves it (§4.16).
            target: { kind: "created", opIndex: 0 },
            field: mutation.field,
            value: canonical(mutation.value),
            mode: mergeModeOf(mutation.field),
          },
        ],
      };
    }

    if (candidates.length === 0) return null;
    const row = candidates[mutation.targetIndex % candidates.length];
    const target: LocalMutationTarget = { kind: "row", row };

    switch (mutation.kind) {
      case "set_field":
      case "exact_edit":
        // Editing a row the shadow says is deleted is an ordinary field
        // write (§4.6, §8.23). The application does not suppress it.
        return {
          ops: [
            {
              kind: "set",
              target,
              field: mutation.field,
              value: canonical(mutation.value),
              // §7.2 the declaration is the client schema's. Both modes against
              // both field kinds so the relay's blindness to it is exercised.
              mode: mutation.kind === "exact_edit" ? "exact_base" : "lww",
            },
          ],
        };
      case "delete_row":
        return { ops: [{ kind: "delete", target }] };
      default:
        return { ops: [{ kind: "restore", target }] };
    }
  },
};

/** The demo client schema's declaration for a field (§7.2). Relay-opaque. */
function mergeModeOf(field: FieldName): LocalFieldMergeMode {
  return EXACT_FIELDS.includes(field) ? "exact_base" : "lww";
}

/** Every row address any participant currently mentions, for reporting. */
export function worldRowKeys(world: WorldState): readonly string[] {
  const keys = new Set<string>();
  for (const key of Object.keys(world.relay.rows)) {
    keys.add(rowKey(world.relay.rows[key]));
  }
  for (const clientKey of Object.keys(world.clients)) {
    const shadow = world.clients[clientKey].durable.shadow.rows;
    for (const key of Object.keys(shadow)) keys.add(rowKey(shadow[key]));
  }
  return [...keys].sort();
}

export function scopeOf(relay: RelayState, scopeId: ScopeId = SCOPE_ID) {
  const key = String(scopeId);
  return Object.prototype.hasOwnProperty.call(relay.scopes, key) ? relay.scopes[key] : null;
}
