/**
 * `Database.clientTx()`: the bulk `delete(table, { where })` dispatch and
 * `once(query)`, against a faked `DatabaseHost`. Proves the wiring from
 * `ClientTransaction` to `DatabaseHost.queryClientTransactionMatches` /
 * `applyClientTransaction` / `queryClientTransaction`, without a real SQLite
 * connection. `tests/client-transaction.test.ts` proves the read itself
 * observes an open transaction's own writes.
 */
import { describe, expect, it } from "vitest";

import type {
  LocalMutationCommit,
  LocalMutationIntent,
  LocalMutationOp,
  QuarantineDecision,
} from "../core/client/index.ts";
import type { RowUid, ScopeId, TableName } from "../core/protocol/index.ts";
import { S, defineSchema } from "../codegen/dsl.ts";
import { buildSchemaDescriptor } from "../codegen/runtime.ts";
import { reactiveSqlQuery, LIVENESS_STATE_COLUMN, type CompiledQuery, type ReactiveSqlQuery } from "./query/index.ts";
import type { ChangeSet, IntentHandle, IntentStatus, QuarantineEntry, SyncStatus, ClientTransaction } from "./api.ts";
import { configureClient, diffChanges, type Connector, type DatabaseHost } from "./database.ts";
import type {
  ClientTxnApplyResult,
  ClientTxnBeginResult,
  ClientTxnCommitResult,
  ClientTxnPreviewRow,
  LocalChangeNotice,
} from "./runtime.ts";
import type { WeftDatabase } from "./api.ts";
import type { SchemaShape } from "./schema.ts";
import { initialDurableState } from "./bootstrap.ts";

interface AppSchema extends SchemaShape {
  items: { row: { readonly title: string; readonly projectId: string } };
}

const ITEMS = "items" as TableName;
const definition = defineSchema({
  items: S.collection({ title: S.string(), projectId: S.string() }),
});

function fakeStatus(): SyncStatus {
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
  };
}

/** Everything `Database` needs from a host; only client-transaction calls are exercised here. */
class FakeHost implements DatabaseHost {
  applyCalls: LocalMutationOp[] = [];
  matchCalls: CompiledQuery[] = [];
  matchAnswer: readonly RowUid[] = [];
  rowFields = new Map<RowUid, ReadonlyMap<string, unknown>>();

  start(): Promise<void> {
    return Promise.resolve();
  }
  stop(): Promise<void> {
    return Promise.resolve();
  }
  setOnline(_online: boolean): Promise<void> {
    return Promise.resolve();
  }
  wake(): Promise<void> {
    return Promise.resolve();
  }
  mutate(_intent: LocalMutationIntent): Promise<LocalMutationCommit | null> {
    return Promise.resolve(null);
  }
  beginClientTransaction(): Promise<ClientTxnBeginResult> {
    return Promise.resolve({ localTxnRecordId: "ltr:tx:1" as never, logicalIntentId: "intent:tx:1" as never });
  }
  applyClientTransaction(op: LocalMutationOp): Promise<ClientTxnApplyResult> {
    this.applyCalls.push(op);
    return Promise.resolve({ opIndex: this.applyCalls.length - 1 });
  }
  queryClientTransaction(_table: TableName, rowUid: RowUid): Promise<ClientTxnPreviewRow | null> {
    const fields = this.rowFields.get(rowUid);
    if (fields === undefined) return Promise.resolve(null);
    return Promise.resolve({ fields: fields as ReadonlyMap<never, unknown>, liveness: "live" });
  }
  queryClientTransactionMatches(query: CompiledQuery): Promise<readonly RowUid[]> {
    this.matchCalls.push(query);
    return Promise.resolve(this.matchAnswer);
  }
  commitClientTransaction(): Promise<ClientTxnCommitResult> {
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
    return Promise.resolve();
  }
  resolveQuarantined(_id: string, _decision: QuarantineDecision): Promise<void> {
    return Promise.resolve();
  }
  status(): SyncStatus {
    return fakeStatus();
  }
  subscribeStatus(_listener: () => void): () => void {
    return () => undefined;
  }
  listQuarantine(): Promise<readonly QuarantineEntry[]> {
    return Promise.resolve([]);
  }
  intentStatus(handle: IntentHandle): Promise<IntentStatus> {
    return Promise.resolve({ kind: "unknown", handle });
  }
  observeChanges(_listener: (change: ChangeSet) => void): () => void {
    return () => undefined;
  }
}

function fakeConnector(host: FakeHost): Connector {
  return () =>
    Promise.resolve({
      host,
      query: {
        engine: undefined as never,
        rows: new Map(),
        select: () => undefined,
        watch: () => Promise.resolve(),
        unwatch: () => undefined,
        once: () => Promise.resolve([]),
      },
      dispose: () => Promise.resolve(),
    });
}

async function openTestDatabase(): Promise<{ readonly db: WeftDatabase<AppSchema>; readonly host: FakeHost }> {
  const host = new FakeHost();
  const client = configureClient<AppSchema>({
    schema: (scopeId) => buildSchemaDescriptor(definition, { scopeId }),
    storage: fakeConnector(host),
    namespace: `test-${crypto.randomUUID()}`,
  });
  const db = await client.open("scope-1");
  return { db, host };
}

function whereQuery(sql: string): ReactiveSqlQuery {
  return reactiveSqlQuery({
    tableName: ITEMS,
    query: {
      sql: `SELECT _weft_row_uid FROM "items" WHERE ${LIVENESS_STATE_COLUMN} = 'live' AND ${sql}`,
      parameters: [],
    },
  });
}

describe("diffChanges", () => {
  it("memoizes by notice, so two subscribers of one commit reuse one diff", () => {
    const scopeId = "scope-diff" as ScopeId;
    const schema = buildSchemaDescriptor(definition, { scopeId });
    const durable = initialDurableState(schema, { scopeId });
    const notice: LocalChangeNotice = {
      revision: durable.revision,
      previous: durable,
      next: durable,
      event: { kind: "pull" } as unknown as LocalChangeNotice["event"],
    };

    const first = diffChanges(notice);
    const second = diffChanges(notice);
    expect(second).toBe(first);

    const otherNotice: LocalChangeNotice = { ...notice };
    const third = diffChanges(otherNotice);
    expect(third).not.toBe(first);
    expect(third).toEqual(first);
  });
});

describe("ClientTransaction.delete bulk form", () => {
  it("deletes every row the where query matches, inside one transaction", async () => {
    const { db, host } = await openTestDatabase();
    host.matchAnswer = ["row-1" as RowUid, "row-2" as RowUid];

    const result = await db.transact(async (tx: ClientTransaction<AppSchema>) => {
      return tx.delete("items", { where: whereQuery(`"projectId" = 'p1'`) });
    });

    expect(host.matchCalls).toHaveLength(1);
    expect(host.applyCalls).toEqual([
      { kind: "delete", target: { kind: "row", row: { table: ITEMS, rowUid: "row-1" } } },
      { kind: "delete", target: { kind: "row", row: { table: ITEMS, rowUid: "row-2" } } },
    ]);
    expect(result.kind === "authored" ? result.value : null).toBe(2);
  });

  it("deletes nothing when the where query matches nothing", async () => {
    const { db, host } = await openTestDatabase();
    host.matchAnswer = [];

    const result = await db.transact(async (tx: ClientTransaction<AppSchema>) => {
      return tx.delete("items", { where: whereQuery(`"projectId" = 'gone'`) });
    });

    expect(host.applyCalls).toEqual([]);
    expect(result.kind === "authored" ? result.value : null).toBe(0);
  });

  it("still deletes a single row by uid, unaffected by the bulk overload", async () => {
    const { db, host } = await openTestDatabase();

    await db.transact(async (tx: ClientTransaction<AppSchema>) => {
      await tx.delete("items", "row-1" as RowUid);
    });

    expect(host.matchCalls).toEqual([]);
    expect(host.applyCalls).toEqual([
      { kind: "delete", target: { kind: "row", row: { table: ITEMS, rowUid: "row-1" } } },
    ]);
  });
});

describe("ClientTransaction.once", () => {
  it("reads every row a compiled query matches on the write connection", async () => {
    const { db, host } = await openTestDatabase();
    host.matchAnswer = ["row-1" as RowUid];
    host.rowFields.set("row-1" as RowUid, new Map([["title", "first"]]));

    const rows = await db.transact(async (tx: ClientTransaction<AppSchema>) => {
      return tx.once(whereQuery(`"projectId" = 'p1'`));
    });

    const value = rows.kind === "authored" || rows.kind === "empty" ? rows.value : null;
    expect(value?.map((row) => row.rowUid)).toEqual(["row-1"]);
    expect(value?.[0]?.fields.get("title" as never)).toBe("first");
  });
});
