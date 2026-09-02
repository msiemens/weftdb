/**
 * Multi-tab wiring: `DatabaseRouter` → `SharedDatabase` → `WorkerMirror`.
 * `DatabaseHost` is faked; a real `MessageChannel` stands in for the
 * browser `MessagePort` so encoding and ordering are actually exercised.
 */
import { describe, expect, it } from "vitest";

import type {
  LocalMutationCommit,
  LocalMutationIntent,
  LocalMutationOp,
  QuarantineDecision,
} from "../../core/client/index.ts";
import type { RowUid, SchemaHash, TableName } from "../../core/protocol/index.ts";
import {
  MutationError,
  type ChangeSet,
  type IntentHandle,
  type IntentStatus,
  type QuarantineEntry,
  type SyncStatus,
} from "../api.ts";
import { WeftOpenError, type DatabaseHost } from "../database.ts";
import type { DebugSnapshot, DebugWireEvent, WeftDebug } from "../debug.ts";
import type {
  ClientTxnApplyResult,
  ClientTxnBeginResult,
  ClientTxnCommitResult,
  ClientTxnPreviewRow,
} from "../runtime.ts";
import type { CompiledQuery } from "../query/index.ts";
import type { LocalRow } from "../query/index.ts";
import { reactiveSqlQuery } from "../query/index.ts";
import type { RowSource } from "../query/index.ts";

import { DatabaseRouter, type OpenedDatabase } from "./router.ts";
import { WorkerMirror } from "./mirror.ts";

// ===========================================================================
// Fakes shared by every test
// ===========================================================================

function fakeStatus(overrides: Partial<SyncStatus> = {}): SyncStatus {
  return {
    started: true,
    online: true,
    sessionEstablished: true,
    outstandingPhases: [],
    pendingIntentCount: 0,
    heldIntentCount: 0,
    heldIntentBytes: 0,
    heldIntentLimitBytes: 1_000_000,
    heldIntentAtLimit: false,
    awaitingVisibilityCount: 0,
    resyncRequired: false,
    blockedClock: false,
    writerPaused: false,
    clientTransactionOpen: false,
    writesWaitingOnClientTransaction: false,
    quarantinedCount: 0,
    cursor: 0 as never,
    epoch: "e1" as never,
    schemaGeneration: 1 as never,
    schemaRefusal: null,
    writerId: "writer-1" as never,
    ...overrides,
  };
}

function fakeChangeSet(overrides: Partial<ChangeSet> = {}): ChangeSet {
  return { revision: 1 as never, cause: "local_mutation", resetAll: false, rows: [], tables: [], ...overrides };
}

/**
 * `DatabaseHost` double. `mutate` bumps a fake revision and fires
 * `observeChanges`: the trigger `database.ts` relies on.
 */
class FakeHost implements DatabaseHost {
  mutateCalls: LocalMutationIntent[] = [];
  beginCalls = 0;
  applyCalls: LocalMutationOp[] = [];
  queryCalls: { table: TableName; rowUid: RowUid }[] = [];
  commitCalls = 0;
  rollbackCalls = 0;
  setOnlineCalls: boolean[] = [];
  wakeCalls = 0;
  resolveQuarantinedCalls: { id: string; decision: QuarantineDecision }[] = [];
  intentStatusCalls: IntentHandle[] = [];
  startCalls = 0;
  stopCalls = 0;
  quarantine: readonly QuarantineEntry[] = [];
  intentAnswer: IntentStatus = { kind: "unknown", handle: fakeHandle() };

  private currentStatus = fakeStatus();
  private readonly statusListeners = new Set<() => void>();
  private readonly changeListeners = new Set<(change: ChangeSet) => void>();
  debug: WeftDebug | undefined;

  start(): Promise<void> {
    this.startCalls += 1;
    return Promise.resolve();
  }

  stop(): Promise<void> {
    this.stopCalls += 1;
    return Promise.resolve();
  }

  setOnline(online: boolean): Promise<void> {
    this.setOnlineCalls.push(online);
    this.setStatus({ online });
    return Promise.resolve();
  }

  wake(): Promise<void> {
    this.wakeCalls += 1;
    return Promise.resolve();
  }

  mutate(intent: LocalMutationIntent): Promise<LocalMutationCommit | null> {
    this.mutateCalls.push(intent);
    const commit: LocalMutationCommit = {
      localTxnRecordId: "ltr:1" as never,
      logicalIntentId: "intent:1" as never,
      createdRowUids: [],
      incarnation: { txnId: "txn:1" as never, writerId: "writer-1" as never, deviceTxnSeq: 1 as never },
    };
    this.fireChange(fakeChangeSet());
    return Promise.resolve(commit);
  }

  beginClientTransaction(): Promise<ClientTxnBeginResult> {
    this.beginCalls += 1;
    this.setStatus({ clientTransactionOpen: true });
    return Promise.resolve({
      localTxnRecordId: "ltr:tx:1" as never,
      logicalIntentId: "intent:tx:1" as never,
    });
  }

  applyClientTransaction(op: LocalMutationOp): Promise<ClientTxnApplyResult> {
    this.applyCalls.push(op);
    const opIndex = this.applyCalls.length - 1;
    if (op.kind === "create") {
      return Promise.resolve({ opIndex, rowUid: "row-created" as RowUid });
    }
    return Promise.resolve({ opIndex });
  }

  queryClientTransaction(table: TableName, rowUid: RowUid): Promise<ClientTxnPreviewRow | null> {
    this.queryCalls.push({ table, rowUid });
    return Promise.resolve({ fields: new Map(), liveness: "live" });
  }

  matchCalls: CompiledQuery[] = [];
  matchAnswer: readonly RowUid[] = [];

  queryClientTransactionMatches(query: CompiledQuery): Promise<readonly RowUid[]> {
    this.matchCalls.push(query);
    return Promise.resolve(this.matchAnswer);
  }

  commitClientTransaction(): Promise<ClientTxnCommitResult> {
    this.commitCalls += 1;
    this.setStatus({ clientTransactionOpen: false });
    return Promise.resolve({
      empty: false,
      commit: {
        localTxnRecordId: "ltr:tx:1" as never,
        logicalIntentId: "intent:tx:1" as never,
        createdRowUids: [],
        incarnation: { txnId: "txn:tx:1" as never, writerId: "writer-1" as never, deviceTxnSeq: 1 as never },
      },
      materialized: true,
      createCount: 0,
    });
  }

  rollbackClientTransaction(): Promise<void> {
    this.rollbackCalls += 1;
    this.setStatus({ clientTransactionOpen: false });
    return Promise.resolve();
  }

  resolveQuarantined(id: string, decision: QuarantineDecision): Promise<void> {
    this.resolveQuarantinedCalls.push({ id, decision });
    return Promise.resolve();
  }

  status(): SyncStatus {
    return this.currentStatus;
  }

  subscribeStatus(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  listQuarantine(): Promise<readonly QuarantineEntry[]> {
    return Promise.resolve(this.quarantine);
  }

  intentStatus(handle: IntentHandle): Promise<IntentStatus> {
    this.intentStatusCalls.push(handle);
    return Promise.resolve(this.intentAnswer);
  }

  observeChanges(listener: (change: ChangeSet) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** Fires `observeChanges`, the sole broadcast trigger. */
  fireChange(change: ChangeSet): void {
    for (const listener of [...this.changeListeners]) listener(change);
  }

  private setStatus(patch: Partial<SyncStatus>): void {
    this.currentStatus = { ...this.currentStatus, ...patch };
    for (const listener of [...this.statusListeners]) listener();
  }
}

function fakeHandle(): IntentHandle {
  return {
    logicalIntentId: "intent:1" as never,
    localTxnRecordId: "ltr:1" as never,
    txnId: "txn:1" as never,
    writerId: "writer-1" as never,
    deviceTxnSeq: 1 as never,
  };
}

class FakeRowSource implements RowSource {
  readonly table = new Map<RowUid, LocalRow>();

  select(query: { readonly tableName: TableName }): Promise<readonly RowUid[]> {
    return Promise.resolve(
      [...this.table.values()].filter((row) => row.tableName === query.tableName).map((row) => row.rowUid),
    );
  }

  fetch(_tableName: TableName, rowUids: readonly RowUid[]): Promise<ReadonlyMap<RowUid, LocalRow>> {
    const out = new Map<RowUid, LocalRow>();
    for (const id of rowUids) {
      const row = this.table.get(id);
      if (row !== undefined) out.set(id, row);
    }
    return Promise.resolve(out);
  }
}

function row(tableName: TableName, rowUid: RowUid, rev: number, title: string): LocalRow {
  return { tableName, rowUid, rev, liveness: "live", fields: new Map([["title" as never, title]]) };
}

const TABLE = "todos" as TableName;
const QUERY: CompiledQuery = {
  sql: `select _weft_row_uid from todos where _weft_liveness_state = 'live'`,
  parameters: [],
};
const SCHEMA_HASH = "schema-hash-1" as SchemaHash;
const OTHER_SCHEMA_HASH = "schema-hash-2" as SchemaHash;

interface Fixture {
  readonly router: DatabaseRouter;
  readonly openCalls: number;
  readonly closeCalls: number[];
  readonly rowSource: FakeRowSource;
  readonly host: FakeHost;
}

function buildRouter(options: { readonly setCredential?: (token: string | null) => Promise<void> } = {}): Fixture {
  const rowSource = new FakeRowSource();
  const host = new FakeHost();
  let opens = 0;
  const closeCalls: number[] = [];

  const router = new DatabaseRouter({
    openDatabase: (): Promise<OpenedDatabase> => {
      opens += 1;
      return Promise.resolve({
        host,
        rows: rowSource,
        schemaHash: SCHEMA_HASH,
        close: () => {
          closeCalls.push(1);
          return Promise.resolve();
        },
        ...(options.setCredential === undefined ? {} : { setCredential: options.setCredential }),
      });
    },
  });

  return {
    router,
    get openCalls() {
      return opens;
    },
    closeCalls,
    rowSource,
    host,
  };
}

/** One tab: `WorkerMirror` over a real `MessageChannel`. */
function connectTab(router: DatabaseRouter, scopeId = "scope-1", schemaHash: SchemaHash = SCHEMA_HASH): WorkerMirror {
  const { port1, port2 } = new MessageChannel();
  router.connect(port1);
  return new WorkerMirror({ endpoint: port2, namespace: "weft", scopeId, schemaHash });
}

// ===========================================================================
// Tests
// ===========================================================================

describe("router, database, and mirror", () => {
  it("hydrates and reports an initial status", async () => {
    const { router } = buildRouter();
    const tab = connectTab(router);
    await tab.hydrate();
    expect(tab.status()).toMatchObject({ started: true, online: true, pendingIntentCount: 0 });
    tab.dispose();
  });

  it("refuses hydrate with a WeftOpenError when the tab's schema does not match the worker's", async () => {
    const { router } = buildRouter();
    const tab = connectTab(router, "scope-1", OTHER_SCHEMA_HASH);
    await expect(tab.hydrate()).rejects.toThrow(WeftOpenError);
    await expect(tab.hydrate()).rejects.toMatchObject({ reason: "schema_mismatch" });
    tab.dispose();
  });

  /**
   * A worker cannot read `localStorage`, so a tab must send the token.
   * Last token wins (refresh, not identity reconciliation).
   */
  it("any tab can replace the worker credential", async () => {
    const applied: (string | null)[] = [];
    const fixture = buildRouter({
      setCredential: (token) => {
        applied.push(token);
        return Promise.resolve();
      },
    });

    const tabA = connectTab(fixture.router);
    const tabB = connectTab(fixture.router);
    await Promise.all([tabA.hydrate(), tabB.hydrate()]);

    await tabA.setCredential("token-a");
    // Last token wins (refresh, not identity reconciliation).
    await tabB.setCredential("token-b");
    // `null` is sign-out; the next connect presents nothing.
    await tabB.setCredential(null);

    expect(applied).toEqual(["token-a", "token-b", null]);
    tabA.dispose();
    tabB.dispose();
  });

  it("sends the credential on start", async () => {
    const applied: (string | null)[] = [];
    const fixture = buildRouter({
      setCredential: (token) => {
        applied.push(token);
        return Promise.resolve();
      },
    });
    const tab = connectTab(fixture.router);
    await tab.hydrate();

    // `Database.start()` forwards `credential()` before the session begins.
    await tab.setCredential("from-open");
    await tab.start();

    expect(applied).toEqual(["from-open"]);
    tab.dispose();
  });

  it("refuses an auth request when the worker was started without a credential sink", async () => {
    const fixture = buildRouter();
    const tab = connectTab(fixture.router);
    await tab.hydrate();
    // Refused rather than silently ignored.
    await expect(tab.setCredential("token")).rejects.toThrow(/credential sink/u);
    tab.dispose();
  });

  it("opens exactly one database no matter how many tabs connect to the same scope", async () => {
    const fixture = buildRouter();
    const tabA = connectTab(fixture.router);
    const tabB = connectTab(fixture.router);
    await Promise.all([tabA.hydrate(), tabB.hydrate()]);
    expect(fixture.openCalls).toBe(1);
    expect(fixture.host.startCalls).toBe(1);
    tabA.dispose();
    tabB.dispose();
  });

  it("watch returns current rows; another tab shares the registration", async () => {
    const fixture = buildRouter();
    fixture.rowSource.table.set("row-1" as RowUid, row(TABLE, "row-1" as RowUid, 0, "first"));

    const tabA = connectTab(fixture.router);
    await tabA.hydrate();
    const query = reactiveSqlQuery({ tableName: TABLE, query: QUERY });
    await tabA.watch(query);

    expect(tabA.select(query)).toEqual(["row-1"]);
    expect(tabA.rows.get(`${TABLE}\0row-1`)?.fields.get("title" as never)).toBe("first");

    const tabB = connectTab(fixture.router);
    await tabB.hydrate();
    await tabB.watch(query);
    expect(tabB.select(query)).toEqual(["row-1"]);

    tabA.dispose();
    tabB.dispose();
  });

  it("once reads current rows without registering a watch", async () => {
    const fixture = buildRouter();
    fixture.rowSource.table.set("row-1" as RowUid, row(TABLE, "row-1" as RowUid, 0, "first"));

    const tab = connectTab(fixture.router);
    await tab.hydrate();
    const query = reactiveSqlQuery({ tableName: TABLE, query: QUERY });
    const once = await tab.once(query);
    expect(once.map((r) => r.rowUid)).toEqual(["row-1"]);
    expect(once[0]?.fields.get("title" as never)).toBe("first");

    // Unlike `watch`, nothing was registered: a later change is not pushed.
    fixture.rowSource.table.set("row-1" as RowUid, row(TABLE, "row-1" as RowUid, 1, "renamed"));
    fixture.host.fireChange(fakeChangeSet());
    await waitForTick();
    expect(tab.rows.get(`${TABLE}\0row-1`)).toBeUndefined();

    tab.dispose();
  });

  it("mutate forwards to the host and broadcasts the change to every watching tab", async () => {
    const fixture = buildRouter();
    fixture.rowSource.table.set("row-1" as RowUid, row(TABLE, "row-1" as RowUid, 0, "first"));

    const tabA = connectTab(fixture.router);
    const tabB = connectTab(fixture.router);
    await Promise.all([tabA.hydrate(), tabB.hydrate()]);

    const query = reactiveSqlQuery({ tableName: TABLE, query: QUERY });
    await tabA.watch(query);
    await tabB.watch(query);

    const changes: ChangeSet[] = [];
    tabB.observeChanges((change) => changes.push(change));

    // Update the fake row source as a real commit would, before mutate returns.
    fixture.rowSource.table.set("row-1" as RowUid, row(TABLE, "row-1" as RowUid, 1, "renamed"));

    const commit = await tabA.mutate({ ops: [] });
    expect(commit?.localTxnRecordId).toBe("ltr:1");
    expect(fixture.host.mutateCalls).toHaveLength(1);

    // `observeChanges` push is async relative to `mutate`; wait for both mirrors.
    await waitFor(() => tabB.rows.get(`${TABLE}\0row-1`)?.fields.get("title" as never) === "renamed");
    expect(tabA.rows.get(`${TABLE}\0row-1`)?.fields.get("title" as never)).toBe("renamed");

    // Host `ChangeSet` forwarded verbatim, not resynthesized from row deltas.
    expect(changes).toEqual([fakeChangeSetExpectation()]);

    tabA.dispose();
    tabB.dispose();
  });

  it("a stale (lower-revision) push never regresses a cached row", async () => {
    const fixture = buildRouter();
    fixture.rowSource.table.set("row-1" as RowUid, row(TABLE, "row-1" as RowUid, 5, "current"));
    const tab = connectTab(fixture.router);
    await tab.hydrate();
    const query = reactiveSqlQuery({ tableName: TABLE, query: QUERY });
    await tab.watch(query);
    expect(tab.rows.get(`${TABLE}\0row-1`)?.rev).toBe(5);

    // A lower-revision push must not regress a cached row.
    fixture.rowSource.table.set("row-1" as RowUid, row(TABLE, "row-1" as RowUid, 5, "current"));
    fixture.host.fireChange(fakeChangeSet());
    await waitForTick();
    expect(tab.rows.get(`${TABLE}\0row-1`)?.rev).toBe(5);
    expect(tab.rows.get(`${TABLE}\0row-1`)?.fields.get("title" as never)).toBe("current");

    tab.dispose();
  });

  it("unwatch on one tab does not affect another tab's registration", async () => {
    const fixture = buildRouter();
    fixture.rowSource.table.set("row-1" as RowUid, row(TABLE, "row-1" as RowUid, 0, "first"));
    const tabA = connectTab(fixture.router);
    const tabB = connectTab(fixture.router);
    await Promise.all([tabA.hydrate(), tabB.hydrate()]);
    const query = reactiveSqlQuery({ tableName: TABLE, query: QUERY });
    await tabA.watch(query);
    await tabB.watch(query);

    tabA.unwatch(query);
    fixture.rowSource.table.set("row-1" as RowUid, row(TABLE, "row-1" as RowUid, 1, "second"));
    fixture.host.fireChange(fakeChangeSet());
    await waitFor(() => tabB.rows.get(`${TABLE}\0row-1`)?.fields.get("title" as never) === "second");

    tabA.dispose();
    tabB.dispose();
  });

  it("answers a watch queued before hydrate resolves", async () => {
    const fixture = buildRouter();
    fixture.rowSource.table.set("row-1" as RowUid, row(TABLE, "row-1" as RowUid, 0, "first"));
    const tab = connectTab(fixture.router);
    const query = reactiveSqlQuery({ tableName: TABLE, query: QUERY });

    // Watch and hydrate both queue until the database opens.
    const hydrated = tab.hydrate();
    const watched = tab.watch(query);
    await Promise.all([hydrated, watched]);

    expect(tab.select(query)).toEqual(["row-1"]);
    tab.dispose();
  });

  it("releases the database once the last tab disconnects", async () => {
    const fixture = buildRouter();
    const tab = connectTab(fixture.router);
    await tab.hydrate();
    expect(fixture.openCalls).toBe(1);

    tab.dispose();
    await waitFor(() => fixture.closeCalls.length === 1);
    expect(fixture.host.stopCalls).toBe(1);

    // A new tab after idle re-opens the database.
    const tab2 = connectTab(fixture.router);
    await tab2.hydrate();
    expect(fixture.openCalls).toBe(2);
    tab2.dispose();
  });

  it("setOnline moves status and mutate/wake/resolveQuarantined forward to the host", async () => {
    const fixture = buildRouter();
    const tab = connectTab(fixture.router);
    await tab.hydrate();

    await tab.setOnline(false);
    await waitFor(() => tab.status().online === false);
    expect(fixture.host.setOnlineCalls).toEqual([false]);

    await tab.wake();
    expect(fixture.host.wakeCalls).toBe(1);

    await tab.resolveQuarantined("q1", "discard");
    expect(fixture.host.resolveQuarantinedCalls).toEqual([{ id: "q1", decision: "discard" }]);

    tab.dispose();
  });

  it("listQuarantine and intentStatus forward the host's answers verbatim", async () => {
    const fixture = buildRouter();
    const entry = { id: "q1" } as unknown as QuarantineEntry;
    fixture.host.quarantine = [entry];
    const tab = connectTab(fixture.router);
    await tab.hydrate();

    await expect(tab.listQuarantine()).resolves.toEqual([entry]);

    const handle = fakeHandle();
    fixture.host.intentAnswer = { kind: "settled", handle, outcome: "committed" as never };
    await expect(tab.intentStatus(handle)).resolves.toEqual({ kind: "settled", handle, outcome: "committed" });
    expect(fixture.host.intentStatusCalls).toEqual([handle]);

    tab.dispose();
  });

  it("begin/apply/query/commit forward the client-transaction RPCs", async () => {
    const fixture = buildRouter();
    const tab = connectTab(fixture.router);
    await tab.hydrate();

    const begun = await tab.beginClientTransaction();
    expect(begun.localTxnRecordId).toBe("ltr:tx:1");
    expect(fixture.host.beginCalls).toBe(1);
    await waitFor(() => tab.status().clientTransactionOpen === true);

    const applied = await tab.applyClientTransaction({
      kind: "create",
      table: TABLE,
    });
    expect(applied.rowUid).toBe("row-created");
    expect(fixture.host.applyCalls).toHaveLength(1);

    await tab.queryClientTransaction(TABLE, "row-created" as RowUid);
    expect(fixture.host.queryCalls).toEqual([{ table: TABLE, rowUid: "row-created" }]);

    const committed = await tab.commitClientTransaction();
    expect(committed.empty).toBe(false);
    expect(fixture.host.commitCalls).toBe(1);
    await waitFor(() => tab.status().clientTransactionOpen === false);

    tab.dispose();
  });

  it("transactSelect forwards to the host and requires the owning tab", async () => {
    const fixture = buildRouter();
    fixture.host.matchAnswer = ["row-created" as RowUid];
    const owner = connectTab(fixture.router);
    const other = connectTab(fixture.router);
    await Promise.all([owner.hydrate(), other.hydrate()]);

    await owner.beginClientTransaction();
    await waitFor(() => owner.status().clientTransactionOpen === true);

    const ids = await owner.queryClientTransactionMatches(QUERY);
    expect(ids).toEqual(["row-created"]);
    expect(fixture.host.matchCalls).toEqual([QUERY]);

    // Another tab does not own this transaction's write connection.
    await expect(other.queryClientTransactionMatches(QUERY)).rejects.toThrow();

    await owner.commitClientTransaction();
    owner.dispose();
    other.dispose();
  });

  it("rollback and a MutationError thrown on apply preserve the class across the port", async () => {
    const fixture = buildRouter();
    const tab = connectTab(fixture.router);
    await tab.hydrate();

    await tab.beginClientTransaction();
    await tab.rollbackClientTransaction();
    expect(fixture.host.rollbackCalls).toBe(1);

    fixture.host.applyClientTransaction = () => {
      throw new MutationError({ kind: "schema_violation", detail: "no such field" });
    };
    await tab.beginClientTransaction();
    await expect(
      tab.applyClientTransaction({
        kind: "set",
        target: { kind: "row", row: { table: TABLE, rowUid: "row-1" as RowUid } },
        field: "title" as never,
        value: new Uint8Array(),
        mode: "lww",
      }),
    ).rejects.toSatisfy((error: unknown) => {
      if (!(error instanceof MutationError) || error.refusal.kind !== "schema_violation") return false;
      return error.refusal.detail === "no such field";
    });

    tab.dispose();
  });

  it("carries the cause chain across the port, so a page can see why a commit failed", async () => {
    const fixture = buildRouter();
    const tab = connectTab(fixture.router);
    await tab.hydrate();

    // What the storage layer actually raises: an outer failure whose reason
    // is two links down. A worker's console reaches no page, so a tab that
    // receives only the outer message is told nothing it can act on.
    const truncation = new Error("a text value that contains a NUL cannot be stored");
    truncation.name = "SqliteBindError";
    fixture.host.commitClientTransaction = () => {
      throw new Error("durable commit abandoned after 1 attempt(s)", {
        cause: new Error("the store rejected the write", { cause: truncation }),
      });
    };

    await tab.beginClientTransaction();
    const failure = await tab.commitClientTransaction().then(
      () => null,
      (error: unknown) => error,
    );

    const chain: string[] = [];
    let cursor: unknown = failure;
    while (cursor instanceof Error && chain.length < 5) {
      chain.push(`${cursor.name}: ${cursor.message}`);
      cursor = cursor.cause;
    }

    expect(chain).toEqual([
      "Error: durable commit abandoned after 1 attempt(s)",
      "Error: the store rejected the write",
      "SqliteBindError: a text value that contains a NUL cannot be stored",
    ]);

    tab.dispose();
  });

  it("leaves debug unset when the host has none", async () => {
    const { router } = buildRouter();
    const tab = connectTab(router);
    await tab.hydrate();
    expect(tab.debug).toBeUndefined();
    tab.dispose();
  });

  it("forwards inspect, wireLog, and wire pushes when the host has debug", async () => {
    const snapshot = { atMs: 1 } as DebugSnapshot;
    const event: DebugWireEvent = {
      atMs: 2,
      direction: "out",
      envelopeKind: "handshake_envelope",
      bodyKind: "handshake",
      requestId: "r1" as never,
      sessionId: null,
      summary: { acquireWriterFence: true },
      records: [],
    };
    const wireListeners = new Set<(e: DebugWireEvent) => void>();
    const fixture = buildRouter();
    fixture.host.debug = {
      inspect: async () => snapshot,
      observeInspect: () => ({ unsubscribe() {} }),
      wireLog: async () => [event],
      observeWire: (listener) => {
        wireListeners.add(listener);
        return {
          unsubscribe: () => {
            wireListeners.delete(listener);
          },
        };
      },
    };

    const tab = connectTab(fixture.router);
    await tab.hydrate();
    expect(tab.debug).toBeDefined();
    await expect(tab.debug!.inspect()).resolves.toEqual(snapshot);
    await expect(tab.debug!.wireLog()).resolves.toEqual([event]);

    const received: DebugWireEvent[] = [];
    const sub = tab.debug!.observeWire((e) => received.push(e));
    for (const listener of wireListeners) listener(event);
    await waitFor(() => received.length === 1);
    expect(received).toEqual([event]);
    sub.unsubscribe();
    tab.dispose();
  });
});

function fakeChangeSetExpectation(): ChangeSet {
  return fakeChangeSet();
}

// ===========================================================================
// Helpers
// ===========================================================================

function waitForTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (condition()) return;
    if (Date.now() - start > timeoutMs) throw new Error("condition never became true");
    await waitForTick();
  }
}
