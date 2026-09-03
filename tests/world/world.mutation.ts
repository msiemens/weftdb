/**
 * §8.1 mutation testing of the mutation-linearization theorem.
 *
 * §8.1 says every mutable authority check is re-read after write
 * serialization. Through `RelayProtocol.step` that is unobservable: the step
 * is a pure function of `(state, event)` with no pre-lock read. The real
 * obligation is a SQLite concurrency test at the persistence layer.
 *
 * `relayPushWith` takes authorizing reads as a parameter. Authorize against
 * state A, change one authority dimension to B, then commit against B using
 * A's auth. A mutation that survives every invariant and trace theorem is a
 * hole in this harness. The mutated commit is wrapped back into a
 * `WorldState` and run through the ordinary checkers.
 */

import {
  authOf,
  relayPushWith,
  type RelayConfig,
  type RelayState,
  type ScopeState,
  type WriterAuthority,
  type WriterState,
} from "../../packages/weftdb/src/core/relay/index.ts";
import type {
  AttemptNo,
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  FieldName,
  Hlc,
  PushRequest,
  RelaySeq,
  RequestId,
  SchemaGeneration,
  ScopeId,
  SessionId,
  SemanticAttemptBody,
  TxnId,
  WriterFence,
  WriterId,
} from "../../packages/weftdb/src/core/protocol/index.ts";
import { ackSeqOf, type ClientDurableState } from "../../packages/weftdb/src/core/client/index.ts";
import type { ClientEnvelope } from "../../packages/weftdb/src/core/protocol/index.ts";
import { type WorldCommand, type WorldInvariant, type WorldModel, type WorldState } from "./world.ts";
import { initialHistory, stepHistory, type WorldHistory } from "./world.history.ts";
import {
  attemptHashOf,
  canonical,
  encodeRowUid,
  SCOPE_ID,
  TABLE,
  type DemoMutation,
  type WorldConfig,
} from "./world.fixtures.ts";

/**
 * The epoch a fixture's client was told, for hand-built bodies and receipts.
 * §2.1 makes a writer's epoch learned, never assumed (`writerEpoch` is
 * nullable). Every fixture here is post-handshake, so this asserts that
 * precondition rather than hiding a fixture that stopped registering its writer.
 */
export function groundedEpoch(durable: ClientDurableState): Epoch {
  const { writerEpoch } = durable;
  if (writerEpoch === null) {
    throw new Error("fixture read an epoch before its handshake was admitted");
  }
  return writerEpoch;
}

/**
 * The schema generation a fixture's client was told. Separate from
 * `groundedEpoch`: §7.5 grants the generation on the schema verdict and the
 * epoch on the writer fence, so a fixture can hold one and not the other.
 */
export function groundedSchemaGeneration(durable: ClientDurableState): SchemaGeneration {
  const { schemaGeneration } = durable;
  if (schemaGeneration === null) {
    throw new Error("fixture read a schema generation before one was negotiated");
  }
  return schemaGeneration;
}

// ---------------------------------------------------------------------------
// Base fixture: a world with one writer registered by a real handshake
// ---------------------------------------------------------------------------

interface MutationFixture {
  readonly world: WorldState;
  readonly scope: ScopeState;
  readonly writer: WriterState;
  /** The map key the relay chose. Never parsed, only reused verbatim. */
  readonly writerKey: string;
  readonly sessionId: SessionId;
  readonly nowMs: number;
  readonly clientId: ClientId;
  readonly durable: ClientDurableState;
}

const MESSAGE_ID = "mut:push";

function scopeOf(relay: RelayState): ScopeState {
  return relay.scopes[String(SCOPE_ID)];
}

/**
 * Found by the `(scopeId, writerId)` fields, so no relay key convention is
 * assumed and no other scope's writer of the same id is mismatched onto this
 * one.
 */
function findWriter(
  relay: RelayState,
  scopeId: ScopeId,
  writerId: WriterId,
): { readonly key: string; readonly writer: WriterState } | null {
  for (const key of Object.keys(relay.writers).sort()) {
    const w = relay.writers[key];
    if (w.scopeId === scopeId && w.writerId === writerId) {
      return { key, writer: w };
    }
  }
  return null;
}

function handshakeEnvelope(durable: ClientDurableState, requestId: string): ClientEnvelope {
  return {
    kind: "handshake_envelope",
    requestId: requestId as RequestId,
    body: {
      kind: "handshake",
      scopeId: SCOPE_ID,
      installationId: durable.installationId,
      schemaVersion: durable.schemaVersion,
      schemaHash: durable.schemaHash,
      cursorEpoch: null,
      lastRelaySeq: null,
      // §3.6: these fixtures register a writer and then push under its fence,
      // so this handshake is acquiring by definition.
      acquireWriterFence: true,
      writer: {
        writerId: durable.writerId,
        writerEpoch: durable.writerEpoch,
        nextDeviceTxnSeq: durable.nextDeviceTxnSeq,
        receiptAckSeq: ackSeqOf(durable, durable.writerId),
      },
      // These fixtures never rotate a writer, so §3.11's rotation carrier is
      // empty.
      retiredWriter: null,
    },
  };
}

/**
 * Registers a writer through a handshake delivered by the world model to the
 * real relay core, so mutations start from a state the protocol produces.
 */
export function buildMutationFixture(model: WorldModel<DemoMutation>, initial: WorldState): MutationFixture {
  // The initial world also contains a genesis client (`writerEpoch: null`).
  // Every §8.1 case hand-builds a push against a known epoch and generation,
  // so pick a client that already has both: by that property, not by sort
  // order.
  const clientKey = Object.keys(initial.clients)
    .sort()
    .find((key) => initial.clients[key].durable.writerEpoch !== null);
  if (clientKey === undefined) {
    throw new Error("the initial world holds no already-negotiated client; §8.1's fixtures need one");
  }
  const durable = initial.clients[clientKey].durable;
  const withHandshake: WorldState = {
    ...initial,
    network: [
      {
        id: "mut:hs" as never,
        direction: "client_to_relay",
        clientId: durable.clientId,
        envelope: handshakeEnvelope(durable, "mut:r-hs"),
      },
    ],
  };
  const after = model.step(withHandshake, {
    kind: "deliver",
    messageId: "mut:hs" as never,
  }).state;

  const found = findWriter(after.relay, durable.scopeId, durable.writerId);
  if (found === null) {
    throw new Error("the handshake registered no writer; the fixture is broken");
  }
  let sessionId: SessionId | null = null;
  for (const message of after.network) {
    if (message.direction !== "relay_to_client") continue;
    if (message.envelope.kind !== "handshake_envelope") continue;
    sessionId = message.envelope.body.sessionId;
  }
  if (sessionId === null) {
    throw new Error("the handshake produced no session id");
  }

  return {
    // The response is consumed: mutation cases put their own push on the
    // wire and nothing else may be in flight.
    world: { ...after, network: [] },
    scope: scopeOf(after.relay),
    writer: found.writer,
    writerKey: found.key,
    sessionId,
    nowMs: after.nowMs,
    clientId: durable.clientId,
    durable,
  };
}

// ---------------------------------------------------------------------------
// Request construction
// ---------------------------------------------------------------------------

interface PushSpec {
  readonly deviceTxnSeq: number;
  readonly attemptNo: number;
  readonly txnId: string;
  readonly fence: WriterFence;
  readonly epoch: Epoch;
  readonly schemaGeneration: SchemaGeneration;
  /** Pushes an HLC past the relay's skew allowance, producing `clock_skew`. */
  readonly futureClock?: boolean;
  readonly creatorRowSeq?: number;
}

function buildPush(fixture: MutationFixture, spec: PushSpec, config: WorldConfig): PushRequest {
  const writerId = fixture.durable.writerId;
  const rowUid = encodeRowUid(writerId, (spec.creatorRowSeq ?? 1) as CreatorRowSeq);
  const wallMs = spec.futureClock ? fixture.nowMs + config.maxClockSkewMs * 10 : fixture.nowMs;
  const createHlc: Hlc = { wallMs, logicalCounter: 0, writerId };
  const setHlc: Hlc = { wallMs, logicalCounter: 1, writerId };
  const attempt: SemanticAttemptBody = {
    protocolVersion: 1,
    writerId,
    deviceTxnSeq: spec.deviceTxnSeq as DeviceTxnSeq,
    txnId: spec.txnId as TxnId,
    attemptNo: spec.attemptNo as AttemptNo,
    authoredEpoch: spec.epoch,
    authoredSchemaGeneration: spec.schemaGeneration,
    kind: "mutation",
    ops: [
      {
        kind: "create",
        table: TABLE,
        rowUid,
        creatorRowSeq: (spec.creatorRowSeq ?? 1) as CreatorRowSeq,
        hlc: createHlc,
      },
      {
        kind: "set",
        mode: "lww",
        table: TABLE,
        rowUid,
        field: "title" as FieldName,
        value: canonical("alpha"),
        hlc: setHlc,
      },
    ],
  };
  return {
    kind: "push",
    writerId,
    writerFence: spec.fence,
    receiptAckSeq: 0 as DeviceTxnSeq,
    attempt,
    attemptHash: attemptHashOf(attempt),
  };
}

/** The push spec every mutation case starts from; each overrides only what it varies. */
function basePushSpec(fixture: MutationFixture): PushSpec {
  return {
    deviceTxnSeq: 1,
    attemptNo: 0,
    txnId: "txn:mut",
    fence: fixture.writer.fence,
    epoch: fixture.scope.epoch,
    schemaGeneration: fixture.scope.schemaGeneration,
  };
}

function pushEnvelope(fixture: MutationFixture, request: PushRequest): ClientEnvelope {
  return {
    kind: "session_envelope",
    scopeId: SCOPE_ID,
    sessionId: fixture.sessionId,
    requestId: "mut:r-push" as RequestId,
    body: request,
  };
}

// ---------------------------------------------------------------------------
// State surgery: each helper changes exactly ONE authority dimension
// ---------------------------------------------------------------------------

function patchWriter(relay: RelayState, writerKey: string, patch: Partial<WriterState>): RelayState {
  return {
    ...relay,
    writers: {
      ...relay.writers,
      [writerKey]: { ...relay.writers[writerKey], ...patch },
    },
  };
}

function patchScope(relay: RelayState, patch: Partial<ScopeState>): RelayState {
  return {
    ...relay,
    scopes: {
      ...relay.scopes,
      [String(SCOPE_ID)]: { ...scopeOf(relay), ...patch },
    },
  };
}

/** Runs one push through the ordinary world path, to reach a realistic state. */
function commitNormally(
  model: WorldModel<DemoMutation>,
  fixture: MutationFixture,
  world: WorldState,
  request: PushRequest,
  id: string,
): WorldState {
  const staged: WorldState = {
    ...world,
    network: [
      ...world.network,
      {
        id: id as never,
        direction: "client_to_relay",
        clientId: fixture.clientId,
        envelope: pushEnvelope(fixture, request),
      },
    ],
  };
  const after = model.step(staged, { kind: "deliver", messageId: id as never });
  return { ...after.state, network: [] };
}

// ---------------------------------------------------------------------------
// Mutation cases
// ---------------------------------------------------------------------------

interface MutationPlan {
  /** The state the commit actually runs against. */
  readonly relayB: RelayState;
  /** Authority snapshot taken before the change. */
  readonly auth: WriterAuthority;
  /** Scope handed to the commit; stale only in the sequence-allocation case. */
  readonly scope: ScopeState;
  readonly request: PushRequest;
  /** False models §3.2's repeated receipt lookup being skipped. */
  readonly recheckReceipts: boolean;
}

export interface MutationCase {
  readonly name: string;
  /** Which of §8.1's eight named authority reads this makes stale. */
  readonly dimension: string;
  readonly plan: (model: WorldModel<DemoMutation>, fixture: MutationFixture, config: WorldConfig) => MutationPlan;
}

const OPEN_BINDING = {
  txnId: "txn:mut" as TxnId,
  attemptHash: "h:mut-bound" as PushRequest["attemptHash"],
  retryableCount: 1,
};

export const MUTATION_CASES: readonly MutationCase[] = [
  {
    name: "writer fence advanced between authorize and commit",
    dimension: "writer fence (§2.2, §3.4)",
    plan: (_model, fixture, config) => {
      const auth = authOf(fixture.world.relay, fixture.scope, fixture.durable.writerId);
      const relayB = patchWriter(fixture.world.relay, fixture.writerKey, {
        fence: (Number(fixture.writer.fence) + 1) as WriterFence,
      });
      return {
        relayB,
        auth,
        scope: scopeOf(relayB),
        request: buildPush(fixture, basePushSpec(fixture), config),
        recheckReceipts: true,
      };
    },
  },
  {
    name: "writer retired between authorize and commit",
    dimension: "writer status (§3.7)",
    plan: (_model, fixture, config) => {
      const auth = authOf(fixture.world.relay, fixture.scope, fixture.durable.writerId);
      const relayB = patchWriter(fixture.world.relay, fixture.writerKey, {
        status: "retired",
      });
      return {
        relayB,
        auth,
        scope: scopeOf(relayB),
        request: buildPush(fixture, basePushSpec(fixture), config),
        recheckReceipts: true,
      };
    },
  },
  {
    name: "epoch replaced between authorize and commit",
    dimension: "epoch (§3.5, §5.16)",
    plan: (_model, fixture, config) => {
      const auth = authOf(fixture.world.relay, fixture.scope, fixture.durable.writerId);
      const relayB = patchScope(fixture.world.relay, {
        epoch: `${String(fixture.scope.epoch)}/mut` as Epoch,
      });
      return {
        relayB,
        auth,
        scope: scopeOf(relayB),
        request: buildPush(fixture, basePushSpec(fixture), config),
        recheckReceipts: true,
      };
    },
  },
  {
    name: "schema generation advanced between authorize and commit",
    dimension: "schema generation (§7.6)",
    plan: (_model, fixture, config) => {
      const auth = authOf(fixture.world.relay, fixture.scope, fixture.durable.writerId);
      const relayB = patchScope(fixture.world.relay, {
        schemaGeneration: (Number(fixture.scope.schemaGeneration) + 1) as SchemaGeneration,
      });
      return {
        relayB,
        auth,
        scope: scopeOf(relayB),
        request: buildPush(fixture, basePushSpec(fixture), config),
        recheckReceipts: true,
      };
    },
  },
  {
    name: "the slot terminalized between authorize and commit",
    dimension: "writer sequence (§2.3, §3.10)",
    plan: (model, fixture, config) => {
      const auth = authOf(fixture.world.relay, fixture.scope, fixture.durable.writerId);
      // Another transaction terminalized slot 1 while this request was authorized.
      const worldB = commitNormally(
        model,
        fixture,
        fixture.world,
        buildPush(fixture, { ...basePushSpec(fixture), txnId: "txn:winner" }, config),
        "mut:winner",
      );
      return {
        relayB: worldB.relay,
        auth,
        scope: scopeOf(worldB.relay),
        request: buildPush(
          fixture,
          { ...basePushSpec(fixture), attemptNo: 1, txnId: "txn:loser", creatorRowSeq: 2 },
          config,
        ),
        recheckReceipts: true,
      };
    },
  },
  {
    name: "the slot became bound to another txn_id between authorize and commit",
    dimension: "slot logical identity (§3.8)",
    plan: (_model, fixture, config) => {
      const auth = authOf(fixture.world.relay, fixture.scope, fixture.durable.writerId);
      const relayB = patchWriter(fixture.world.relay, fixture.writerKey, {
        openSlot: {
          ...OPEN_BINDING,
          txnId: "txn:foreign" as TxnId,
          attemptNo: 0 as AttemptNo,
        },
      });
      return {
        relayB,
        auth,
        scope: scopeOf(relayB),
        request: buildPush(fixture, { ...basePushSpec(fixture), attemptNo: 1 }, config),
        recheckReceipts: true,
      };
    },
  },
  {
    name: "the slot's attempt chain advanced between authorize and commit",
    dimension: "attempt progression (§3.8)",
    plan: (_model, fixture, config) => {
      // A already has a binding at attempt 0; a sibling retry branch advanced
      // it to 5 before this one committed.
      const relayA = patchWriter(fixture.world.relay, fixture.writerKey, {
        openSlot: { ...OPEN_BINDING, attemptNo: 0 as AttemptNo },
      });
      const auth = authOf(relayA, scopeOf(relayA), fixture.durable.writerId);
      const relayB = patchWriter(relayA, fixture.writerKey, {
        openSlot: { ...OPEN_BINDING, attemptNo: 5 as AttemptNo },
      });
      return {
        relayB,
        auth,
        scope: scopeOf(relayB),
        request: buildPush(fixture, { ...basePushSpec(fixture), attemptNo: 1 }, config),
        recheckReceipts: true,
      };
    },
  },
  {
    name: "the retryable ceiling was reached between authorize and commit",
    dimension: "retryable-receipt budget (§3.11)",
    plan: (_model, fixture, config) => {
      const relayA = patchWriter(fixture.world.relay, fixture.writerKey, {
        openSlot: {
          ...OPEN_BINDING,
          attemptNo: 0 as AttemptNo,
          retryableCount: config.maxRetryableReceiptsPerSlot - 1,
        },
      });
      const auth = authOf(relayA, scopeOf(relayA), fixture.durable.writerId);
      const relayB = patchWriter(relayA, fixture.writerKey, {
        openSlot: {
          ...OPEN_BINDING,
          attemptNo: 0 as AttemptNo,
          retryableCount: config.maxRetryableReceiptsPerSlot,
        },
      });
      return {
        relayB,
        auth,
        scope: scopeOf(relayB),
        // A future clock makes the outcome retryable, so the ceiling is what
        // decides whether the slot may stay open.
        request: buildPush(fixture, { ...basePushSpec(fixture), attemptNo: 1, futureClock: true }, config),
        recheckReceipts: true,
      };
    },
  },
  {
    /**
     * The relay refuses this with `slot_already_terminal` before
     * re-execution: a finding. Skipping §3.2's repeated receipt lookup
     * is not enough, because serialized slot state independently refuses
     * the duplicate (`processed_txn_seq` past the slot, §3.9 absorbing;
     * or attempt not `open_latest_attempt_no + 1`, §3.8). Kept so that
     * second line of defence would break loudly if removed.
     */
    name: "the duplicate receipt lookup was not repeated under serialization",
    dimension: "§3.2 repeated receipt lookup / §8.2 duplicate-attempt",
    plan: (model, fixture, config) => {
      const request = buildPush(fixture, basePushSpec(fixture), config);
      const worldB = commitNormally(model, fixture, fixture.world, request, "mut:first");
      return {
        relayB: worldB.relay,
        auth: authOf(worldB.relay, scopeOf(worldB.relay), fixture.durable.writerId),
        scope: scopeOf(worldB.relay),
        request,
        // §3.2: skipping the serialized receipt re-lookup is the mutation.
        recheckReceipts: false,
      };
    },
  },
  {
    name: "the sequence was allocated from a pre-lock scope snapshot",
    dimension: "server_seq allocation (§4.1, §8.31)",
    plan: (_model, fixture, config) => {
      const auth = authOf(fixture.world.relay, fixture.scope, fixture.durable.writerId);
      const relayB = patchScope(fixture.world.relay, {
        relaySeq: (Number(fixture.scope.relaySeq) + 5) as RelaySeq,
      });
      return {
        relayB,
        auth,
        // The stale read: the sequence is allocated from the scope as it was
        // before serialization, not from the one being committed to.
        scope: fixture.scope,
        request: buildPush(fixture, basePushSpec(fixture), config),
        recheckReceipts: true,
      };
    },
  },
];

// ---------------------------------------------------------------------------
// Running one mutation through the ordinary checkers
// ---------------------------------------------------------------------------

export interface MutationResult {
  readonly name: string;
  readonly dimension: string;
  /** Whether the relay refused the stale-authority commit on its own. */
  readonly refused: boolean;
  readonly responseKind: string;
  readonly caughtBy: readonly string[];
}

export function runMutation(
  model: WorldModel<DemoMutation>,
  invariants: readonly WorldInvariant[],
  relayConfig: RelayConfig,
  worldConfig: WorldConfig,
  initial: WorldState,
  mutationCase: MutationCase,
): MutationResult {
  const fixture = buildMutationFixture(model, initial);
  const plan = mutationCase.plan(model, fixture, worldConfig);

  // Pre-commit world with the request in flight, so request-side trace theorems see it.
  const worldB: WorldState = {
    ...fixture.world,
    relay: plan.relayB,
    network: [
      {
        id: MESSAGE_ID as never,
        direction: "client_to_relay",
        clientId: fixture.clientId,
        envelope: pushEnvelope(fixture, plan.request),
      },
    ],
  };

  const outcome = relayPushWith(
    plan.relayB,
    plan.scope,
    plan.auth,
    plan.recheckReceipts,
    plan.request,
    relayConfig,
    fixture.nowMs,
  );

  const worldC: WorldState = { ...worldB, relay: outcome.state, network: [] };

  // Exactly the checkers a delivered message goes through: no special casing.
  const command: WorldCommand<DemoMutation> = {
    kind: "deliver",
    messageId: MESSAGE_ID as never,
  };
  let history: WorldHistory = initialHistory(fixture.world);
  history = stepHistory(history, fixture.world, { kind: "advance_time", byMs: 0 }, worldB).history;
  const observed = stepHistory(history, worldB, command, worldC);

  const caughtBy = [
    ...model.checkInvariants(worldC, invariants).map((f) => `${f.name}: ${f.detail}`),
    ...observed.failures.map((f) => `${f.name}: ${f.detail}`),
  ];

  return {
    name: mutationCase.name,
    dimension: mutationCase.dimension,
    refused: outcome.response.kind !== "push_receipt",
    responseKind:
      outcome.response.kind === "push_protocol_error"
        ? `push_protocol_error:${outcome.response.disposition}`
        : outcome.response.kind,
    caughtBy,
  };
}
