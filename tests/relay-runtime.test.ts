/**
 * `RelayRuntime` and the two `LinearizableStore` implementations, driven
 * through envelopes.
 *
 * `packages/weftdb/src/tests/world.*` already covers the protocol core as a
 * pure function. What is left is the glue that authenticates outside the store
 * transaction, chooses between `writeSerialized` and `readSnapshot` (§3.1,
 * §8.1), and dispatches effects only after the commit.
 *
 * The envelopes below are a real client's. A `WeftDatabase` over `nodeSqlite`
 * was run against this relay and every `ClientEnvelope` it sent was recorded;
 * ops, HLCs, canonical values, and the attempt hash are the ones it produced.
 * Only the writer, installation, and request identities are substituted, so a
 * test can name them.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createRelayProtocol,
  digestCanonicalBytes,
  emptyRelayState,
  parseRowUid,
  scopeKey,
  DEFAULT_RELAY_LIMITS,
  InMemoryLinearizableStore,
  RelayRuntime,
  type LinearizableStore,
  type RelayConfig,
  type RelayResponseSink,
  type RelayState,
} from "weftdb/relay";
import { authContext, staticTokenAuthenticator } from "weftdb/relay/http/handler";
import { receiptKey, writerKey } from "weftdb/core/relay";
import { installRelaySchema, SqliteRelayStore } from "weftdb/relay/persistence/sqlite";
import { openSqliteExecutor } from "weftdb/relay/storage/node-sqlite";
import type {
  AttemptHash,
  AttemptNo,
  CanonicalBytes,
  ClientEnvelope,
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  FieldName,
  Hlc,
  InstallationId,
  MutationOp,
  PullRequest,
  RelayEnvelope,
  RelaySeq,
  RequestId,
  RowUid,
  SchemaGeneration,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  SessionClientBody,
  SessionId,
  TableName,
  TxnId,
  WriterFence,
  WriterId,
} from "weftdb/core/protocol";

// ---------------------------------------------------------------------------
// Identities
// ---------------------------------------------------------------------------

const SCOPE = "scope-a" as ScopeId;
const UNHELD_SCOPE = "scope-b" as ScopeId;
const TOKEN = "dev-token";
const SUBJECT = "dev-user";

const WRITER = "w:writer-1" as WriterId;
const INSTALLATION = "inst:installation-1" as InstallationId;
const TABLE = "items" as TableName;
const ROW_UID = "w:writer-1#1" as RowUid;

/** `startTestRelay`'s deterministic `mintEpoch`, so a fresh scope is nameable. */
const EPOCH = `epoch:fixed:${String(SCOPE)}` as Epoch;

const SCHEMA_V1 = 1 as SchemaVersion;
const HASH_V1 = "06f47d683c2fe14717a21d641ba857b22a954fcb5373f7e8d0a66b1f35815324" as SchemaHash;
const SCHEMA_V2 = 2 as SchemaVersion;
const HASH_V2 = "5c1a0f7e2b9d4836a10c6f5e8d7b3924cfe0a15d6b8437205e9c1fa3d70b6482" as SchemaHash;

/**
 * §7.5 has a brand-new scope adopt the first build it is handed without
 * incrementing, so the first negotiated generation is 0.
 */
const GENERATION_0 = 0 as SchemaGeneration;
const GENERATION_1 = 1 as SchemaGeneration;

/** The captured attempt's wall clock. Every fake relay clock starts here so
 * §6.1's future-clock ceiling admits the ops as authored. */
const BASE_MS = 1_788_262_332_503;
const THIRTY_ONE_DAYS_MS = 31 * 24 * 60 * 60 * 1000;

const ENCODER = new TextEncoder();
const bytes = (text: string): CanonicalBytes => ENCODER.encode(text);

let requestCounter = 0;
const nextRequestId = (): RequestId => `req:${String((requestCounter += 1))}` as RequestId;

// ---------------------------------------------------------------------------
// Captured envelopes
// ---------------------------------------------------------------------------

const hlc = (logicalCounter: number, wallMs: number = BASE_MS): Hlc => ({
  wallMs,
  logicalCounter,
  writerId: WRITER,
});

/** The four ops one `db.create("items", ...)` produced. */
function createOps(): readonly MutationOp[] {
  return [
    { kind: "create", table: TABLE, rowUid: ROW_UID, creatorRowSeq: 1 as CreatorRowSeq, hlc: hlc(0) },
    {
      kind: "set",
      mode: "lww",
      table: TABLE,
      rowUid: ROW_UID,
      field: "title" as FieldName,
      value: bytes('"captured"'),
      hlc: hlc(1),
    },
    {
      kind: "set",
      mode: "exact_base",
      table: TABLE,
      rowUid: ROW_UID,
      field: "note" as FieldName,
      value: bytes("n"),
      hlc: hlc(2),
      base: { kind: "absent" },
    },
    {
      kind: "set",
      mode: "lww",
      table: TABLE,
      rowUid: ROW_UID,
      field: "done" as FieldName,
      value: bytes("false"),
      hlc: hlc(3),
    },
  ];
}

const CREATE_HASH = "sha256:1cd619bd6fb5a5080a29996694dd2ff82023f58bfdcbc33dba71771c2d311f04" as AttemptHash;

interface HandshakeOptions {
  readonly scopeId?: ScopeId;
  readonly schemaVersion?: SchemaVersion;
  readonly schemaHash?: SchemaHash;
  readonly acquireWriterFence?: boolean;
  readonly cursorEpoch?: Epoch | null;
  readonly lastRelaySeq?: RelaySeq | null;
  readonly writerEpoch?: Epoch | null;
}

function handshakeEnvelope(options: HandshakeOptions = {}): ClientEnvelope {
  return {
    kind: "handshake_envelope",
    requestId: nextRequestId(),
    body: {
      kind: "handshake",
      scopeId: options.scopeId ?? SCOPE,
      installationId: INSTALLATION,
      schemaVersion: options.schemaVersion ?? SCHEMA_V1,
      schemaHash: options.schemaHash ?? HASH_V1,
      cursorEpoch: options.cursorEpoch ?? null,
      lastRelaySeq: options.lastRelaySeq ?? (0 as RelaySeq),
      acquireWriterFence: options.acquireWriterFence ?? true,
      writer: {
        writerId: WRITER,
        writerEpoch: options.writerEpoch === undefined ? EPOCH : options.writerEpoch,
        nextDeviceTxnSeq: 1 as DeviceTxnSeq,
        receiptAckSeq: 0 as DeviceTxnSeq,
      },
      retiredWriter: null,
    },
  };
}

/** `sessionId` is echoed, never read for a protocol decision, so one constant serves. */
const SESSION = "session-1" as SessionId;

function sessionEnvelope(body: SessionClientBody, scopeId: ScopeId = SCOPE): ClientEnvelope {
  return {
    kind: "session_envelope",
    scopeId,
    sessionId: SESSION,
    requestId: nextRequestId(),
    body,
  };
}

interface PushOptions {
  readonly writerFence?: WriterFence;
  readonly deviceTxnSeq?: DeviceTxnSeq;
  readonly attemptNo?: AttemptNo;
  readonly txnId?: TxnId;
  readonly attemptHash?: AttemptHash;
  readonly authoredSchemaGeneration?: SchemaGeneration;
  readonly ops?: readonly MutationOp[];
}

function pushEnvelope(options: PushOptions = {}): ClientEnvelope {
  return sessionEnvelope({
    kind: "push",
    writerId: WRITER,
    writerFence: options.writerFence ?? (1 as WriterFence),
    receiptAckSeq: 0 as DeviceTxnSeq,
    attempt: {
      protocolVersion: 1,
      writerId: WRITER,
      deviceTxnSeq: options.deviceTxnSeq ?? (1 as DeviceTxnSeq),
      txnId: options.txnId ?? ("txn:local:create-1" as TxnId),
      attemptNo: options.attemptNo ?? (0 as AttemptNo),
      authoredEpoch: EPOCH,
      authoredSchemaGeneration: options.authoredSchemaGeneration ?? GENERATION_0,
      kind: "mutation",
      ops: options.ops ?? createOps(),
    },
    attemptHash: options.attemptHash ?? CREATE_HASH,
  });
}

/** Removes the created row so a §6.8 sweep has a tombstone to age out. */
function deletePushEnvelope(): ClientEnvelope {
  return pushEnvelope({
    deviceTxnSeq: 2 as DeviceTxnSeq,
    txnId: "txn:local:delete-1" as TxnId,
    attemptHash: "sha256:delete-1" as AttemptHash,
    ops: [{ kind: "delete", table: TABLE, rowUid: ROW_UID, hlc: hlc(0, BASE_MS + 1) }],
  });
}

function pullEnvelope(fromSeq: number, generation: SchemaGeneration = GENERATION_0): ClientEnvelope {
  const body: PullRequest = {
    kind: "pull",
    epoch: EPOCH,
    schemaGeneration: generation,
    fromSeq: fromSeq as RelaySeq,
  };
  return sessionEnvelope(body);
}

function snapshotEnvelope(generation: SchemaGeneration = GENERATION_0): ClientEnvelope {
  return sessionEnvelope({ kind: "snapshot", epoch: EPOCH, schemaGeneration: generation });
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** Records which store method each request took, so §3.1's boundary is observable. */
class RecordingStore implements LinearizableStore {
  readonly calls: ("read" | "write")[] = [];

  constructor(private readonly inner: LinearizableStore) {}

  readSnapshot<T>(fn: (state: Readonly<RelayState>) => T): Promise<T> {
    this.calls.push("read");
    return this.inner.readSnapshot(fn);
  }

  writeSerialized<T>(
    fn: (state: Readonly<RelayState>) => { readonly nextState: RelayState; readonly result: T },
  ): Promise<T> {
    this.calls.push("write");
    return this.inner.writeSerialized(fn);
  }
}

/**
 * Runs `beforeWrite` once, after the request has arrived and before its
 * transition is evaluated. §8.1 names this window, because authority read
 * before it is stale by the time the write commits.
 */
class HookedStore implements LinearizableStore {
  beforeWrite: (() => Promise<void>) | null = null;

  constructor(private readonly inner: LinearizableStore) {}

  readSnapshot<T>(fn: (state: Readonly<RelayState>) => T): Promise<T> {
    return this.inner.readSnapshot(fn);
  }

  async writeSerialized<T>(
    fn: (state: Readonly<RelayState>) => { readonly nextState: RelayState; readonly result: T },
  ): Promise<T> {
    const hook = this.beforeWrite;
    this.beforeWrite = null;
    if (hook !== null) await hook();
    return this.inner.writeSerialized(fn);
  }
}

interface Harness {
  readonly runtime: RelayRuntime<string>;
  readonly store: LinearizableStore;
  /** Sends one envelope and returns the single reply the sink collected. */
  send(envelope: ClientEnvelope, options?: { readonly token?: string }): Promise<RelayEnvelope>;
  /** Sends one envelope through a caller-supplied sink. */
  deliver(envelope: ClientEnvelope, sink: RelayResponseSink, token?: string): Promise<void>;
  state(): Promise<RelayState>;
  setNow(ms: number): void;
}

const CLIENT = "client-1" as ClientId;

function relayConfig(): RelayConfig {
  return {
    limits: DEFAULT_RELAY_LIMITS,
    digest: digestCanonicalBytes,
    parseRowUid,
    mintEpoch: (scopeId) => `epoch:fixed:${String(scopeId)}` as Epoch,
  };
}

function startRelay(store: LinearizableStore = new InMemoryLinearizableStore(emptyRelayState())): Harness {
  const tokens = new Map([[TOKEN, authContext(SUBJECT, [SCOPE])]]);
  let now = BASE_MS;
  let sessionCounter = 0;

  const runtime = new RelayRuntime<string>({
    core: createRelayProtocol(relayConfig()),
    store,
    authenticator: staticTokenAuthenticator(tokens),
    sessions: { mint: () => `session:${String((sessionCounter += 1))}` as SessionId },
    nowMs: () => now,
  });

  return {
    runtime,
    store,
    async send(envelope, options = {}) {
      const collected: RelayEnvelope[] = [];
      const sink: RelayResponseSink = {
        send: async (clientId, reply) => {
          if (clientId === CLIENT) collected.push(reply);
        },
      };
      await runtime.handle({ clientId: CLIENT, credential: options.token ?? TOKEN, envelope }, sink);
      const [reply] = collected;
      if (reply === undefined) throw new Error(`no reply for ${envelope.requestId}`);
      return reply;
    },
    async deliver(envelope, sink, token = TOKEN) {
      await runtime.handle({ clientId: CLIENT, credential: token, envelope }, sink);
    },
    state: () => store.readSnapshot((state) => state),
    setNow: (ms) => {
      now = ms;
    },
  };
}

/** The reply body, narrowed to a session response. */
function sessionBody(envelope: RelayEnvelope) {
  if (envelope.kind !== "session_envelope") throw new Error(`expected a session reply, got ${envelope.kind}`);
  return envelope.body;
}

function handshakeBody(envelope: RelayEnvelope) {
  if (envelope.kind !== "handshake_envelope") throw new Error(`expected a handshake reply, got ${envelope.kind}`);
  return envelope.body;
}

const scopeOf = (state: RelayState) => state.scopes[scopeKey(SCOPE)];
const writerOf = (state: RelayState) => state.writers[writerKey(SCOPE, WRITER)];

/** Handshake, then the captured create. Leaves fence 1, slot 1 terminal. */
async function seedCreatedRow(relay: Harness): Promise<void> {
  await relay.send(handshakeEnvelope());
  const reply = sessionBody(await relay.send(pushEnvelope()));
  if (reply.kind !== "push_receipt" || reply.receipt.outcome.kind !== "committed") {
    throw new Error(`seed push did not commit: ${reply.kind}`);
  }
}

// ---------------------------------------------------------------------------
// §3.1 the serialized write boundary
// ---------------------------------------------------------------------------

describe("the serialized write boundary", () => {
  it("runs a request that may change state under writeSerialized and a read under readSnapshot", async () => {
    const store = new RecordingStore(new InMemoryLinearizableStore(emptyRelayState()));
    const relay = startRelay(store);

    await relay.send(handshakeEnvelope());
    await relay.send(pushEnvelope());
    await relay.send(pullEnvelope(0));
    await relay.send(snapshotEnvelope());
    await relay.send(
      sessionEnvelope({
        kind: "txn_status",
        writerId: WRITER,
        writerFence: 1 as WriterFence,
        deviceTxnSeq: 1 as DeviceTxnSeq,
      }),
    );
    await relay.send(sessionEnvelope({ kind: "retire_writer", writerId: WRITER, writerFence: 1 as WriterFence }));

    // Handshake is a write because §3.6 acquires a writer fence. Retirement is
    // a write because §3.7 changes writer status.
    expect(store.calls).toEqual(["write", "write", "read", "read", "read", "write"]);
  });

  it("runs an operator sweep and a schema rollback on the same write boundary", async () => {
    const store = new RecordingStore(new InMemoryLinearizableStore(emptyRelayState()));
    const relay = startRelay(store);
    await relay.send(handshakeEnvelope());
    store.calls.length = 0;

    await relay.runtime.gc(SCOPE);
    await relay.runtime.rollbackSchema(SCOPE, SCHEMA_V1, HASH_V1);

    expect(store.calls).toEqual(["write", "write"]);
  });

  it("evaluates authority against the state it commits to, not a snapshot taken on arrival", async () => {
    const store = new HookedStore(new InMemoryLinearizableStore(emptyRelayState()));
    const relay = startRelay(store);
    await relay.send(handshakeEnvelope());

    // A second acquiring handshake serializes between this push arriving and
    // its transaction, so §2.2 makes the push's fence the older one and it may
    // create no new outcome. Authority read before the transaction would still
    // say fence 1 and let the push commit.
    store.beforeWrite = async () => {
      const reply = handshakeBody(await relay.send(handshakeEnvelope()));
      expect(reply.writer?.writerFence).toBe(2);
    };
    const reply = sessionBody(await relay.send(pushEnvelope({ writerFence: 1 as WriterFence })));

    expect(reply).toEqual({ kind: "push_protocol_error", disposition: "stale_writer_fence", detail: null });
    const state = await relay.state();
    expect(Object.keys(state.receipts)).toEqual([]);
    expect(scopeOf(state)?.relaySeq).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// §3.3 effects follow the commit
// ---------------------------------------------------------------------------

describe("effect dispatch", () => {
  it("hands a receipt to the sink only once the store already holds it", async () => {
    const relay = startRelay();
    await relay.send(handshakeEnvelope());

    // §3.3: a receipt delivered before the commit would let the client's retry
    // reach a relay with no record of the attempt, which reads as a first one.
    const receiptsAtSend: number[] = [];
    const sink: RelayResponseSink = {
      send: async () => {
        const state = await relay.state();
        receiptsAtSend.push(Object.keys(state.receipts).length);
      },
    };
    await relay.deliver(pushEnvelope(), sink);

    expect(receiptsAtSend).toEqual([1]);
  });

  it("has the attempt slot bound before the first response leaves, so a body racing it is a conflict", async () => {
    const relay = startRelay();
    await relay.send(handshakeEnvelope());

    // §3.8 binds one (writer, device_txn_seq, attempt_no) to one hash. A
    // response dispatched before its commit would let this second body take
    // the slot as though nothing had claimed it.
    const replies: RelayEnvelope[] = [];
    let raced = false;
    const sink: RelayResponseSink = {
      send: async (_clientId, reply) => {
        replies.push(reply);
        if (raced) return;
        raced = true;
        await relay.deliver(pushEnvelope({ attemptHash: "sha256:a-racing-body" as AttemptHash }), sink);
      },
    };
    await relay.deliver(pushEnvelope(), sink);

    const outcomes = replies.map(sessionBody);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]?.kind).toBe("push_receipt");
    expect(outcomes[1]).toEqual({
      kind: "attempt_identity_conflict",
      writerId: WRITER,
      deviceTxnSeq: 1,
      attemptNo: 0,
      storedTxnId: "txn:local:create-1",
      storedAttemptHash: CREATE_HASH,
    });
    // One evaluation leaves one receipt and one sequence advance.
    const state = await relay.state();
    expect(Object.keys(state.receipts)).toHaveLength(1);
    expect(scopeOf(state)?.relaySeq).toBe(1);
    expect(writerOf(state)?.processedTxnSeq).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// §3.3 / §3.8 / §8.2 attempt identity
// ---------------------------------------------------------------------------

describe("attempt identity", () => {
  it("returns the stored receipt for an exact duplicate and does not re-execute it", async () => {
    const relay = startRelay();
    await relay.send(handshakeEnvelope());

    const first = sessionBody(await relay.send(pushEnvelope()));
    const beforeRetry = await relay.state();
    const second = sessionBody(await relay.send(pushEnvelope()));

    expect(first.kind).toBe("push_receipt");
    expect(second).toEqual(first);
    const after = await relay.state();
    expect(scopeOf(after)?.relaySeq).toBe(scopeOf(beforeRetry)?.relaySeq);
    expect(scopeOf(after)?.rows).toEqual(scopeOf(beforeRetry)?.rows);
    expect(scopeOf(after)?.fields).toEqual(scopeOf(beforeRetry)?.fields);
    expect(writerOf(after)).toEqual(writerOf(beforeRetry));
  });

  it("refuses a second hash for one attempt slot and creates no state transition", async () => {
    const relay = startRelay();
    await relay.send(handshakeEnvelope());
    await relay.send(pushEnvelope());
    const before = await relay.state();

    const reply = sessionBody(
      await relay.send(pushEnvelope({ attemptHash: "sha256:a-different-body" as AttemptHash })),
    );

    expect(reply).toEqual({
      kind: "attempt_identity_conflict",
      writerId: WRITER,
      deviceTxnSeq: 1,
      attemptNo: 0,
      storedTxnId: "txn:local:create-1",
      storedAttemptHash: CREATE_HASH,
    });
    expect(await relay.state()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// §2.2 / §8.4 writer fencing
// ---------------------------------------------------------------------------

describe("writer fencing", () => {
  it("refuses a new outcome under an older fence but still returns an existing receipt", async () => {
    const relay = startRelay();
    await seedCreatedRow(relay);
    const receipted = sessionBody(await relay.send(pushEnvelope()));

    const reacquired = handshakeBody(await relay.send(handshakeEnvelope()));
    expect(reacquired.writer?.writerFence).toBe(2);
    expect(reacquired.writer?.fenceAcquired).toBe(true);
    const beforeStale = await relay.state();

    // §2.2: retrieval is not a state transition, so the older fence keeps it.
    const retrieved = sessionBody(await relay.send(pushEnvelope({ writerFence: 1 as WriterFence })));
    expect(retrieved).toEqual(receipted);

    // A slot the relay has no receipt for is a new outcome, and the older
    // fence may not create one.
    const refused = sessionBody(
      await relay.send(
        pushEnvelope({
          writerFence: 1 as WriterFence,
          deviceTxnSeq: 2 as DeviceTxnSeq,
          txnId: "txn:local:create-2" as TxnId,
          attemptHash: "sha256:create-2" as AttemptHash,
          ops: [{ kind: "delete", table: TABLE, rowUid: ROW_UID, hlc: hlc(0, BASE_MS + 1) }],
        }),
      ),
    );
    expect(refused).toEqual({ kind: "push_protocol_error", disposition: "stale_writer_fence", detail: null });
    expect(await relay.state()).toEqual(beforeStale);
  });

  it("advances the fence only for a handshake that asks for authority", async () => {
    const relay = startRelay();
    await relay.send(handshakeEnvelope());

    const reply = handshakeBody(await relay.send(handshakeEnvelope({ acquireWriterFence: false })));

    expect(reply.writer?.writerFence).toBe(1);
    expect(reply.writer?.fenceAcquired).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// §2.3 / §8.3 writer sequencing
// ---------------------------------------------------------------------------

describe("writer sequencing", () => {
  it("holds slot N+1 ineligible until slot N is terminal", async () => {
    const relay = startRelay();
    await relay.send(handshakeEnvelope());
    const before = await relay.state();

    const ahead = sessionBody(
      await relay.send(
        pushEnvelope({
          deviceTxnSeq: 2 as DeviceTxnSeq,
          txnId: "txn:local:create-2" as TxnId,
          attemptHash: "sha256:create-2" as AttemptHash,
        }),
      ),
    );
    expect(ahead).toEqual({ kind: "push_protocol_error", disposition: "missing_predecessor", detail: null });
    expect(await relay.state()).toEqual(before);

    await relay.send(pushEnvelope());
    const after = sessionBody(await relay.send(deletePushEnvelope()));
    expect(after.kind).toBe("push_receipt");
    if (after.kind !== "push_receipt") throw new Error("unreachable");
    expect(after.receipt.terminal).toBe(true);
    expect(writerOf(await relay.state())?.processedTxnSeq).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// §5.7 the tombstone floor
// ---------------------------------------------------------------------------

describe("pull below the tombstone floor", () => {
  it("refuses a cursor the sweep has passed, and a snapshot is the way out", async () => {
    const relay = startRelay();
    await seedCreatedRow(relay);
    await relay.send(deletePushEnvelope());

    relay.setNow(BASE_MS + THIRTY_ONE_DAYS_MS);
    await relay.runtime.gc(SCOPE);

    const swept = await relay.state();
    expect(scopeOf(swept)?.rows).toEqual({});
    expect(scopeOf(swept)?.fields).toEqual({});
    const floor = scopeOf(swept)?.tombstoneFloorSeq ?? 0;
    expect(floor).toBeGreaterThan(0);

    const refused = sessionBody(await relay.send(pullEnvelope(0)));
    expect(refused.kind).toBe("pull");
    if (refused.kind !== "pull") throw new Error("unreachable");
    expect(refused.disposition).toBe("cursor_below_tombstone_floor");
    expect(refused.fieldChanges).toEqual([]);
    expect(refused.rowChanges).toEqual([]);

    const admitted = sessionBody(await relay.send(pullEnvelope(floor)));
    if (admitted.kind !== "pull") throw new Error("unreachable");
    expect(admitted.disposition).toBeNull();

    const snapshot = sessionBody(await relay.send(snapshotEnvelope()));
    if (snapshot.kind !== "snapshot") throw new Error("unreachable");
    expect(snapshot.tombstoneFloorSeq).toBe(floor);
    expect(snapshot.throughSeq).toBe(scopeOf(swept)?.relaySeq);
    expect(snapshot.rows).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// §7.5 / §7.7 the schema handshake
// ---------------------------------------------------------------------------

describe("the schema handshake", () => {
  it("adopts a higher unpinned version and increments the generation", async () => {
    const relay = startRelay();
    const first = handshakeBody(await relay.send(handshakeEnvelope()));
    expect(first.disposition).toBe("normal");
    expect(first.schemaGeneration).toBe(GENERATION_0);

    const upgraded = handshakeBody(
      await relay.send(handshakeEnvelope({ schemaVersion: SCHEMA_V2, schemaHash: HASH_V2 })),
    );

    expect(upgraded.disposition).toBe("normal");
    expect(upgraded.schemaRefusal).toBeNull();
    expect(upgraded.schemaVersion).toBe(SCHEMA_V2);
    expect(upgraded.schemaGeneration).toBe(GENERATION_1);
  });

  it("refuses a lower version as a mismatch", async () => {
    const relay = startRelay();
    await relay.send(handshakeEnvelope());
    await relay.send(handshakeEnvelope({ schemaVersion: SCHEMA_V2, schemaHash: HASH_V2 }));

    const older = handshakeBody(await relay.send(handshakeEnvelope()));

    expect(older.disposition).toBe("schema_mismatch");
    expect(older.schemaRefusal).toBe("schema_mismatch");
    expect(older.schemaVersion).toBe(SCHEMA_V2);
  });

  it("pins the selection on an operator rollback, so a newer build cannot undo it", async () => {
    const relay = startRelay();
    await relay.send(handshakeEnvelope());
    await relay.send(handshakeEnvelope({ schemaVersion: SCHEMA_V2, schemaHash: HASH_V2 }));

    await relay.runtime.rollbackSchema(SCOPE, SCHEMA_V1, HASH_V1);
    const rolled = await relay.state();
    expect(scopeOf(rolled)?.schemaVersion).toBe(SCHEMA_V1);
    expect(scopeOf(rolled)?.schemaPinned).toBe(true);

    const blocked = handshakeBody(
      await relay.send(handshakeEnvelope({ schemaVersion: SCHEMA_V2, schemaHash: HASH_V2 })),
    );

    expect(blocked.disposition).toBe("schema_mismatch");
    expect(blocked.schemaRefusal).toBe("schema_upgrade_blocked");
    expect(scopeOf(await relay.state())?.schemaVersion).toBe(SCHEMA_V1);
  });
});

// ---------------------------------------------------------------------------
// Authentication and scope authority
// ---------------------------------------------------------------------------

describe("authentication", () => {
  it("leaves the store untouched when the credential is not recognised", async () => {
    const relay = startRelay();
    const before = await relay.state();

    // The HTTP adapter turns this rejection into a 401, so it has to reach it.
    await expect(relay.send(handshakeEnvelope(), { token: "not-a-token" })).rejects.toThrow(/unknown token/u);

    expect(await relay.state()).toBe(before);
  });

  it("brings no scope into existence for a subject that does not hold it", async () => {
    const relay = startRelay();

    const collected: RelayEnvelope[] = [];
    const sink: RelayResponseSink = {
      send: async (_clientId, reply) => {
        collected.push(reply);
      },
    };
    await relay.deliver(handshakeEnvelope({ scopeId: UNHELD_SCOPE }), sink);

    // A handshake naming an unauthorized scope is answered with nothing at
    // all, because a reply would disclose whether that scope exists.
    expect(collected).toEqual([]);
    expect(await relay.state()).toEqual(emptyRelayState());

    const forbidden = sessionBody(await relay.send(sessionEnvelope(pullBody(), UNHELD_SCOPE)));
    expect(forbidden).toEqual({ kind: "push_protocol_error", disposition: "scope_forbidden", detail: null });
    expect(await relay.state()).toEqual(emptyRelayState());
  });
});

function pullBody(): PullRequest {
  return { kind: "pull", epoch: EPOCH, schemaGeneration: GENERATION_0, fromSeq: 0 as RelaySeq };
}

// ---------------------------------------------------------------------------
// The two stores
// ---------------------------------------------------------------------------

describe("the two LinearizableStore implementations", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function tempDbPath(): string {
    const dir = mkdtempSync(join(tmpdir(), "weft-relay-runtime-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "relay.sqlite");
  }

  interface OpenStore {
    readonly store: SqliteRelayStore;
    close(): void;
  }

  function openSqliteStore(path: string): OpenStore {
    const executor = openSqliteExecutor(path);
    let open = true;
    const close = (): void => {
      if (!open) return;
      open = false;
      executor.close();
    };
    cleanups.push(close);
    installRelaySchema(executor);
    return { store: new SqliteRelayStore(executor), close };
  }

  /** The same envelopes both stores are driven with. */
  async function driveOneSession(relay: Harness): Promise<void> {
    await relay.send(handshakeEnvelope());
    await relay.send(pushEnvelope());
    await relay.send(deletePushEnvelope());
    await relay.send(pullEnvelope(0));
  }

  it("agree on the state one session leaves behind, including what SQLite reloads", async () => {
    const memory = startRelay();
    await driveOneSession(memory);

    const path = tempDbPath();
    const opened = openSqliteStore(path);
    const sqlite = startRelay(opened.store);
    await driveOneSession(sqlite);

    expect(await sqlite.state()).toEqual(await memory.state());

    // `SqliteRelayStore` answers from its own cached copy, so only a second
    // connection over the file shows what the write-behind diff put there.
    opened.close();
    const reopened = openSqliteStore(path);
    expect(await reopened.store.readSnapshot((state) => state)).toEqual(await memory.state());
  });

  it("keeps §3.3 duplicate suppression across a relay restart when the store is SQLite", async () => {
    const path = tempDbPath();
    const opened = openSqliteStore(path);
    const first = startRelay(opened.store);
    await seedCreatedRow(first);
    const receipted = sessionBody(await first.send(pushEnvelope()));
    opened.close();

    // A second connection over the same file is what a restarted relay sees.
    const restarted = startRelay(openSqliteStore(path).store);
    const reloaded = await restarted.state();
    expect(reloaded.receipts[receiptKey(SCOPE, WRITER, 1 as DeviceTxnSeq, 0 as AttemptNo)]).toBeDefined();

    const retry = sessionBody(await restarted.send(pushEnvelope()));
    expect(retry).toEqual(receipted);
    expect(scopeOf(await restarted.state())?.relaySeq).toBe(scopeOf(reloaded)?.relaySeq);

    const pulled = sessionBody(await restarted.send(pullEnvelope(0)));
    if (pulled.kind !== "pull") throw new Error("unreachable");
    expect(pulled.disposition).toBeNull();
    expect(pulled.rowChanges.map((row) => row.rowUid)).toEqual([ROW_UID]);
    expect(pulled.fieldChanges).toHaveLength(3);
  });
});
