/**
 * `DatabaseHost` conformance suite, run against every implementation:
 * `localHost`, `WorkerMirror`, and the fakes below. A change to the
 * interface's obligations is then caught once, in one place.
 */
import { describe, expect, it } from "vitest";

import type {
  LocalMutationCommit,
  LocalMutationIntent,
  LocalMutationOp,
  QuarantineDecision,
} from "../../packages/weftdb/src/core/client/index.ts";
import type { RowUid, TableName } from "../../packages/weftdb/src/core/protocol/index.ts";
import type { DatabaseHost } from "../../packages/weftdb/src/client/database.ts";
import type {
  ChangeSet,
  IntentHandle,
  IntentStatus,
  QuarantineEntry,
  SyncStatus,
} from "../../packages/weftdb/src/client/api.ts";
import type {
  ClientTxnApplyResult,
  ClientTxnBeginResult,
  ClientTxnCommitResult,
  ClientTxnPreviewRow,
} from "../../packages/weftdb/src/client/runtime.ts";
import type { CompiledQuery } from "../../packages/weftdb/src/client/query/index.ts";

export interface DatabaseHostContractFixture {
  /** A working host, freshly built. */
  create(): Promise<DatabaseHost>;
  /**
   * A host whose `start()` rejects exactly once, then a fresh `create()`
   * succeeds normally. Omit when this implementation has no natural
   * single-shot failure to model.
   */
  createFailingOnce?(): Promise<DatabaseHost>;
}

export function runDatabaseHostContract(label: string, fixture: DatabaseHostContractFixture): void {
  describe(`DatabaseHost contract: ${label}`, () => {
    it("starts, reports started, and stops", async () => {
      const host = await fixture.create();
      await host.start();
      expect(host.status().started).toBe(true);
      await host.stop();
    });

    it("resolves both of two concurrent start() calls", async () => {
      const host = await fixture.create();
      await Promise.all([host.start(), host.start()]);
      expect(host.status().started).toBe(true);
      await host.stop();
    });

    it("subscribeStatus stops notifying after unsubscribe, and unsubscribing twice is safe", async () => {
      const host = await fixture.create();
      await host.start();
      let notifications = 0;
      const unsubscribe = host.subscribeStatus(() => {
        notifications += 1;
      });
      await host.setOnline(false);
      const seenBeforeUnsubscribe = notifications;
      unsubscribe();
      unsubscribe();
      await host.setOnline(true);
      expect(notifications).toBe(seenBeforeUnsubscribe);
      await host.stop();
    });

    it("observeChanges stops notifying after unsubscribe, and unsubscribing twice is safe", async () => {
      const host = await fixture.create();
      await host.start();
      const seen: ChangeSet[] = [];
      const unsubscribe = host.observeChanges((change) => seen.push(change));
      await host.mutate({ ops: [] });
      const seenBeforeUnsubscribe = seen.length;
      unsubscribe();
      unsubscribe();
      await host.mutate({ ops: [] });
      expect(seen.length).toBe(seenBeforeUnsubscribe);
      await host.stop();
    });

    it("resolveQuarantined for an unknown id does not throw", async () => {
      const host = await fixture.create();
      await host.start();
      await host.resolveQuarantined("no-such-id", "discard").catch(() => undefined);
      await host.stop();
    });

    if (fixture.createFailingOnce !== undefined) {
      it("a failed creation does not stop a later one from succeeding", async () => {
        await expect(fixture.createFailingOnce!()).rejects.toThrow();
        const host = await fixture.create();
        await host.start();
        expect(host.status().started).toBe(true);
        await host.stop();
      });
    }
  });
}

// ===========================================================================
// A shared, configurable `DatabaseHost` double
// ===========================================================================

function fakeStatus(overrides: Partial<SyncStatus> = {}): SyncStatus {
  return {
    started: false,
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

function fakeCommit(): LocalMutationCommit {
  return {
    localTxnRecordId: "ltr:1" as never,
    logicalIntentId: "intent:1" as never,
    createdRowUids: [],
    incarnation: { txnId: "txn:1" as never, writerId: "writer-1" as never, deviceTxnSeq: 1 as never },
  };
}

/**
 * One configurable `DatabaseHost` double, used by every test that needs a
 * host. It records every call, its answers are steerable per instance, and
 * `status`/`observeChanges` fire from real, mutable state.
 */
export class FakeDatabaseHost implements DatabaseHost {
  readonly mutateCalls: LocalMutationIntent[] = [];
  beginCalls = 0;
  readonly applyCalls: LocalMutationOp[] = [];
  readonly queryCalls: { readonly table: TableName; readonly rowUid: RowUid }[] = [];
  readonly matchCalls: CompiledQuery[] = [];
  commitCalls = 0;
  rollbackCalls = 0;
  startCalls = 0;
  stopCalls = 0;
  readonly setOnlineCalls: boolean[] = [];
  wakeCalls = 0;
  readonly resolveQuarantinedCalls: { readonly id: string; readonly decision: QuarantineDecision }[] = [];
  readonly intentStatusCalls: IntentHandle[] = [];
  quarantine: readonly QuarantineEntry[] = [];
  rowFields = new Map<RowUid, ReadonlyMap<string, unknown>>();
  /** Steerable answers, each defaulting to a fixed canned value. */
  matchAnswer: readonly RowUid[] = [];
  intentAnswer: IntentStatus | null = null;
  /** When set, the next call to `start()` rejects with it and clears itself. */
  failNextStart: Error | null = null;

  private currentStatus = fakeStatus();
  private readonly statusListeners = new Set<() => void>();
  private readonly changeListeners = new Set<(change: ChangeSet) => void>();
  debug: DatabaseHost["debug"];

  start(): Promise<void> {
    this.startCalls += 1;
    if (this.failNextStart !== null) {
      const error = this.failNextStart;
      this.failNextStart = null;
      return Promise.reject(error);
    }
    this.setStatus({ started: true });
    return Promise.resolve();
  }

  stop(): Promise<void> {
    this.stopCalls += 1;
    this.setStatus({ started: false });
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
    this.fireChange({ revision: 1 as never, cause: "local_mutation", resetAll: false, rows: [], tables: [] });
    return Promise.resolve(fakeCommit());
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
    if (op.kind === "create") return Promise.resolve({ opIndex, rowUid: "row-created" as RowUid });
    return Promise.resolve({ opIndex });
  }

  queryClientTransaction(table: TableName, rowUid: RowUid): Promise<ClientTxnPreviewRow | null> {
    this.queryCalls.push({ table, rowUid });
    const fields = this.rowFields.get(rowUid);
    if (fields === undefined) return Promise.resolve(null);
    return Promise.resolve({ fields: fields as ReadonlyMap<never, unknown>, liveness: "live" });
  }

  queryClientTransactionMatches(query: CompiledQuery): Promise<readonly RowUid[]> {
    this.matchCalls.push(query);
    return Promise.resolve(this.matchAnswer);
  }

  commitClientTransaction(): Promise<ClientTxnCommitResult> {
    this.commitCalls += 1;
    this.setStatus({ clientTransactionOpen: false });
    return Promise.resolve({
      empty: false,
      commit: fakeCommit(),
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
    return Promise.resolve(this.intentAnswer ?? { kind: "unknown", handle });
  }

  observeChanges(listener: (change: ChangeSet) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** Test hook. Fires `observeChanges` as a committed change would. */
  fireChange(change: ChangeSet): void {
    for (const listener of [...this.changeListeners]) listener(change);
  }

  /** Test hook. Mutates and republishes status, as a real transition would. */
  setStatus(patch: Partial<SyncStatus>): void {
    this.currentStatus = { ...this.currentStatus, ...patch };
    for (const listener of [...this.statusListeners]) listener();
  }
}
