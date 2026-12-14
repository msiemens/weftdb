/**
 * `WeftDatabase` implementation.
 *
 * `api.ts` states the contract. This file takes no protocol decision: every
 * method projects `ClientState` or turns a call into one `ClientEvent`.
 * Storage arrangement is a deployment question (`Connection` in `host.ts`);
 * §2.2's writer fence is what makes a second database using one writer
 * identity safe.
 */

import type { LocalMutationCommit, LocalMutationOp } from "../core/client/index.ts";
import type { FieldName, InstallationId, RowUid, TableName } from "../core/protocol/index.ts";
import type { ClientTxnCommitResult, ClientTxnPreviewRow } from "./runtime.ts";
import type { MaterializedRow, QueryContext, ReactiveSqlQuery } from "./query/index.ts";
import type { SchemaDescriptor, SchemaShape, TableOf, RowOf, WriteRowOf, FieldOf } from "./schema.ts";
import {
  DEFAULT_CLIENT_TRANSACTION_MS,
  MutationError,
  type ChangeObserver,
  type ClientTransaction,
  type CreateCommit,
  type IntentHandle,
  type IntentStatus,
  type MutationCommit,
  type QuarantineView,
  type Subscription,
  type SyncHealth,
  type SyncStatus,
  type TransactOptions,
  type TransactionResult,
  type WeftDatabase,
} from "./api.ts";
import type { WeftDebug } from "./debug.ts";
import { buildCreateRowOps, type OpeningField } from "./create-ops.ts";
import type { Connection, OpenOptions } from "./host.ts";
import { projectHealth } from "./status.ts";

/** `DatabaseHost` unsubscribes with a bare function; `api.ts` with an object. */
const asSubscription = (unsubscribe: () => void): Subscription => ({ unsubscribe });

export class Database<S extends SchemaShape> implements WeftDatabase<S> {
  private closed = false;
  private ambient: AmbientTxn | null = null;
  private guardedQuery: QueryContext | null = null;

  constructor(
    readonly schema: SchemaDescriptor,
    private readonly conn: Connection,
    private readonly options: OpenOptions,
    private readonly release: () => Promise<void>,
  ) {}

  get query(): QueryContext {
    const inner = this.conn.query;
    this.guardedQuery ??= {
      get engine() {
        return inner.engine;
      },
      get rows() {
        return inner.rows;
      },
      get select() {
        return inner.select;
      },
      watch: (query) => inner.watch(query),
      unwatch: (query) => inner.unwatch(query),
      once: async (query) => {
        // A client transaction owns the write connection, so this read would
        // wait on a lock the caller itself holds.
        if (this.ambient !== null) throw new MutationError({ kind: "transaction_open" });
        return inner.once(query);
      },
    };
    return this.guardedQuery;
  }

  get debug(): WeftDebug | undefined {
    return this.conn.host.debug;
  }

  get installationId(): InstallationId {
    const value = this.conn.host.installationId;
    if (value === undefined) throw new Error("this database is not started");
    return value;
  }

  // ---- lifecycle -------------------------------------------------------

  async start(): Promise<void> {
    // Send the credential before the session that needs it begins. A remote
    // runtime cannot see the accessor supplied to `open()`. Only send when
    // this database has an accessor; sending `null` would clobber a worker's
    // static-token configuration. `refreshCredential()` remains for rotation.
    if (this.options.credential !== undefined) {
      await this.conn.host.setCredential?.(this.options.credential() ?? null);
    }
    await this.conn.host.start();
  }

  stop(): Promise<void> {
    return this.conn.host.stop();
  }

  setOnline(online: boolean): Promise<void> {
    return this.conn.host.setOnline(online);
  }

  wake(): Promise<void> {
    return this.conn.host.wake();
  }

  async refreshCredential(): Promise<void> {
    const token = this.options.credential?.() ?? null;
    const host = this.conn.host;
    if (host.setCredential !== undefined) {
      // SharedWorker: send the token; the runtime cannot see this accessor.
      await host.setCredential(token);
      return;
    }
    // In-process: nothing stores the credential; the transport re-reads the
    // accessor on its next connect.
    await host.wake();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.release();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  // ---- status ----------------------------------------------------------

  status(): SyncStatus {
    return this.conn.host.status();
  }

  health(): SyncHealth {
    return projectHealth(this.status());
  }

  observeStatus(listener: (status: SyncStatus) => void): Subscription {
    return asSubscription(this.conn.host.subscribeStatus(() => listener(this.status())));
  }

  observeChanges(listener: ChangeObserver): Subscription {
    return asSubscription(this.conn.host.observeChanges(listener));
  }

  statusOf(handle: IntentHandle): Promise<IntentStatus> {
    return this.conn.host.intentStatus(handle);
  }

  observeIntent(handle: IntentHandle, listener: (status: IntentStatus) => void): Subscription {
    // Re-asked on each status move: an intent only changes as part of a
    // transition, and a transition always moves `SyncStatus`.
    return asSubscription(
      this.conn.host.subscribeStatus(() => {
        void this.conn.host.intentStatus(handle).then(listener);
      }),
    );
  }

  // ---- mutations (§7.13) -----------------------------------------------

  async create<T extends TableOf<S>>(table: T, openingFields: Partial<WriteRowOf<S, T>>): Promise<CreateCommit> {
    this.assertWritable();
    const ops = this.createOps(table, openingFields);
    if (this.ambient !== null) {
      let rowUid: RowUid | null = null;
      // `createOps` numbers the opening-field sets against its own array, where
      // the create is op 0. Inside a transaction the ops join a list that
      // already holds earlier ones, so the index the create actually took is
      // what the sets have to name. Sending 0 attributed a second create's
      // opening fields to the transaction's first create, and materialization
      // then refused a field that table does not declare.
      let createdAt: number | null = null;
      for (const op of ops) {
        const targeted =
          op.kind === "set" && op.target.kind === "created" && createdAt !== null
            ? { ...op, target: { kind: "created" as const, opIndex: createdAt } }
            : op;
        const applied = await this.conn.host.applyClientTransaction(targeted);
        if (applied.rowUid !== undefined) {
          rowUid = applied.rowUid;
          if (op.kind === "create") {
            createdAt = applied.opIndex;
            // Opening-field sets also return this uid. Recording them would
            // make later ops CREATED-name a set, and `tableOfCreated` would miss.
            this.ambient.created.set(String(applied.rowUid), applied.opIndex);
          }
        }
      }
      if (rowUid === null) {
        throw new MutationError({ kind: "not_authorable", detail: "create allocated no row uid" });
      }
      return { handle: this.ambient.handle, held: false, rowUid };
    }
    const commit = await this.conn.host.mutate({ ops });
    return this.createCommitOf(commit);
  }

  async set<T extends TableOf<S>, F extends FieldOf<S, T>>(
    table: T,
    rowUid: RowUid,
    field: F,
    value: WriteRowOf<S, T>[F],
  ): Promise<MutationCommit> {
    this.assertWritable();
    const op = this.setOp(table, rowUid, field, value);
    return this.emit(op);
  }

  async delete<T extends TableOf<S>>(table: T, rowUid: RowUid): Promise<MutationCommit> {
    this.assertWritable();
    const descriptor = this.requireTable(table);
    if (descriptor.kind === "log") {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)} is a log; its rows cannot be deleted`,
      });
    }
    return this.emit({
      kind: "delete",
      target: this.targetOf(descriptor.table, rowUid),
    });
  }

  async restore<T extends TableOf<S>>(table: T, rowUid: RowUid): Promise<MutationCommit> {
    this.assertWritable();
    const descriptor = this.requireTable(table);
    if (descriptor.kind === "log") {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)} is a log; its rows cannot be restored`,
      });
    }
    return this.emit({
      kind: "restore",
      target: this.targetOf(descriptor.table, rowUid),
    });
  }

  async update<T extends TableOf<S>>(
    table: T,
    rowUid: RowUid,
    fields: Partial<WriteRowOf<S, T>>,
  ): Promise<MutationCommit> {
    this.assertWritable();
    const ops = this.updateOps(table, rowUid, fields);
    if (ops.length === 0) {
      throw new MutationError({
        kind: "schema_violation",
        detail: "update requires at least one field",
      });
    }
    if (this.ambient !== null) {
      for (const op of ops) await this.conn.host.applyClientTransaction(op);
      return { handle: this.ambient.handle, held: false };
    }
    // Several fields, one slot. Without this, each `set` would be its own
    // writer slot.
    const result = await this.transact(async (tx) => {
      await tx.update(table, rowUid, fields);
    });
    return mutationCommitOf(result);
  }

  async transact<T>(
    fn: (tx: ClientTransaction<S>) => Promise<T> | T,
    options?: TransactOptions,
  ): Promise<TransactionResult<T>> {
    if (this.ambient !== null) {
      throw new MutationError({ kind: "transaction_open" });
    }
    this.assertWritable();
    const maxDurationMs = options?.maxDurationMs ?? DEFAULT_CLIENT_TRANSACTION_MS;
    const begun = await this.conn.host.beginClientTransaction();
    const handle: IntentHandle = {
      logicalIntentId: begun.logicalIntentId,
      localTxnRecordId: begun.localTxnRecordId,
      txnId: null,
      writerId: null,
      deviceTxnSeq: null,
    };
    const ambient: AmbientTxn = { handle, created: new Map() };
    this.ambient = ambient;
    const tx = this.clientTx();
    const deadline = Date.now() + maxDurationMs;
    try {
      const value = await Promise.resolve(fn(tx));
      if (Date.now() > deadline) {
        await this.conn.host.rollbackClientTransaction();
        throw new MutationError({ kind: "transaction_expired" });
      }
      const committed = await this.conn.host.commitClientTransaction();
      return transactionResultOf(committed, value);
    } catch (error) {
      if (error instanceof TransactionRollback) {
        await this.conn.host.rollbackClientTransaction();
        return { kind: "rolled_back" };
      }
      try {
        await this.conn.host.rollbackClientTransaction();
      } catch {
        // Already rolled back or never begun on the host.
      }
      throw error;
    } finally {
      this.ambient = null;
    }
  }

  // ---- quarantine (§7.11, §3.16) ---------------------------------------

  readonly quarantine: QuarantineView = {
    list: () => this.conn.host.listQuarantine(),
    // Off `SyncStatus`, so a badge costs nothing and matches the rest of status.
    count: () => this.status().quarantinedCount,
    subscribe: (listener) =>
      asSubscription(
        this.conn.host.subscribeStatus(() => {
          void this.conn.host.listQuarantine().then(listener);
        }),
      ),
    recover: (id) => this.quarantine.resolve(id, "recover"),
    discard: (id) => this.quarantine.resolve(id, "discard"),
    resolve: (id, decision) => this.conn.host.resolveQuarantined(id, decision),
  };

  // ---- internals -------------------------------------------------------

  private tableOf(table: string) {
    return this.schema.tables.find((t) => String(t.table) === table) ?? null;
  }

  private requireTable(table: string) {
    const descriptor = this.tableOf(table);
    if (descriptor === null) {
      throw new MutationError({
        kind: "schema_violation",
        detail: `unknown table ${String(table)}`,
      });
    }
    return descriptor;
  }

  private assertWritable(): void {
    if (this.conn.host.status().resyncRequired) {
      throw new MutationError({ kind: "resync_required" });
    }
  }

  private createOps(table: string, openingFields: object): LocalMutationOp[] {
    const descriptor = this.requireTable(table);
    const fields: OpeningField[] = [];
    const supplied = new Set<string>();
    for (const [name, value] of Object.entries(openingFields)) {
      if (value === undefined) continue;
      supplied.add(name);
      const field = descriptor.fields.find((f) => f.column === name);
      if (field === undefined) {
        throw new MutationError({
          kind: "schema_violation",
          detail: `${String(table)} has no field ${name}`,
        });
      }
      this.assertEnumValue(table, field, value);
      fields.push({
        field: field.field,
        value: field.codec.encode(value),
        mode: field.merge === "diff3" ? "exact_base" : "lww",
      });
    }
    // Per §7.3, a non-nullable field's default reaches the wire on create.
    for (const field of descriptor.fields) {
      if (field.nullable || field.fallback === undefined || supplied.has(field.column)) continue;
      fields.push({
        field: field.field,
        value: field.codec.encode(field.fallback),
        mode: field.merge === "diff3" ? "exact_base" : "lww",
      });
    }
    return buildCreateRowOps(descriptor.table, fields);
  }

  private setOp(table: string, rowUid: RowUid, field: string, value: unknown): LocalMutationOp {
    const descriptor = this.requireTable(table);
    if (descriptor.kind === "log") {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)} is a log; its rows cannot be set`,
      });
    }
    const declared = descriptor.fields.find((f) => f.column === field);
    if (declared === undefined) {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)} has no field ${String(field)}`,
      });
    }
    if (declared.merge === "immutable") {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)}.${String(field)} is immutable (§7.2)`,
      });
    }
    this.assertEnumValue(table, declared, value);
    return {
      kind: "set",
      target: this.targetOf(descriptor.table, rowUid),
      field: declared.field,
      value: declared.codec.encode(value),
      mode: declared.merge === "diff3" ? "exact_base" : "lww",
    };
  }

  /** Per §7.3, the write side stays closed at runtime. */
  private assertEnumValue(
    table: string,
    field: SchemaDescriptor["tables"][number]["fields"][number],
    value: unknown,
  ): void {
    if (field.values === undefined) return;
    if (typeof value !== "string" || !field.values.includes(value)) {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)}.${field.column} must be one of ${field.values.join(", ")}`,
      });
    }
  }

  private updateOps(table: string, rowUid: RowUid, fields: object): LocalMutationOp[] {
    const descriptor = this.requireTable(table);
    if (descriptor.kind === "log") {
      throw new MutationError({
        kind: "schema_violation",
        detail: `${String(table)} is a log; its rows cannot be updated`,
      });
    }
    const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
    for (const [name] of entries) {
      const declared = descriptor.fields.find((f) => f.column === name);
      if (declared === undefined) {
        throw new MutationError({
          kind: "schema_violation",
          detail: `${String(table)} has no field ${name}`,
        });
      }
      if (declared.merge === "immutable") {
        throw new MutationError({
          kind: "schema_violation",
          detail: `${String(table)}.${name} is immutable (§7.2)`,
        });
      }
    }
    return entries.map(([name, value]) => this.setOp(table, rowUid, name, value));
  }

  private targetOf(table: TableName, rowUid: RowUid): Extract<LocalMutationOp, { kind: "set" }>["target"] {
    const created = this.ambient?.created.get(String(rowUid));
    if (created !== undefined) return { kind: "created", opIndex: created };
    return { kind: "row", row: { table, rowUid } };
  }

  private async emit(op: LocalMutationOp): Promise<MutationCommit> {
    if (this.ambient !== null) {
      // Joins the open transaction; `transact`'s result reports `held`.
      await this.conn.host.applyClientTransaction(op);
      return { handle: this.ambient.handle, held: false };
    }
    const commit = await this.conn.host.mutate({ ops: [op] });
    if (commit === null) {
      throw new MutationError({ kind: "not_authorable", detail: "the core produced no commit" });
    }
    return { handle: handleOf(commit), held: commit.incarnation === null };
  }

  private createCommitOf(commit: LocalMutationCommit | null): CreateCommit {
    if (commit === null) {
      throw new MutationError({ kind: "not_authorable", detail: "the core produced no commit" });
    }
    const handle = handleOf(commit);
    const held = commit.incarnation === null;
    if (held) {
      return { handle, held: true, rowUid: commit.createdRowUids[0] ?? null };
    }
    const rowUid = commit.createdRowUids[0];
    if (rowUid === undefined) {
      throw new MutationError({ kind: "not_authorable", detail: "create allocated no row uid" });
    }
    return { handle, held: false, rowUid };
  }

  private clientTx(): ClientTransaction<S> {
    return {
      create: async (table, openingFields) => {
        const created = await this.create(table, openingFields);
        if (created.rowUid === null) {
          throw new MutationError({
            kind: "not_authorable",
            detail: "create allocated no row uid",
          });
        }
        return created.rowUid;
      },
      set: async (table, rowUid, field, value) => {
        await this.set(table, rowUid, field, value);
      },
      delete: (async (table: TableOf<S>, target: RowUid | { readonly where: ReactiveSqlQuery }) => {
        if (typeof target === "string") {
          await this.delete(table, target);
          return undefined;
        }
        const descriptor = this.requireTable(table);
        const ids = await this.conn.host.queryClientTransactionMatches(target.where.compiled);
        for (const rowUid of ids) {
          await this.conn.host.applyClientTransaction({
            kind: "delete",
            target: this.targetOf(descriptor.table, rowUid),
          });
        }
        return ids.length;
      }) as ClientTransaction<S>["delete"],
      restore: async (table, rowUid) => {
        await this.restore(table, rowUid);
      },
      update: async (table, rowUid, fields) => {
        await this.update(table, rowUid, fields);
      },
      rollback: (): never => {
        throw new TransactionRollback();
      },
      writerId: this.status().writerId,
      get: async (table, rowUid) => {
        const snapshot = await this.conn.host.queryClientTransaction(this.requireTable(table).table, rowUid);
        if (snapshot === null) return null;
        return rowOfSnapshot(this.requireTable(table), snapshot);
      },
      once: async (query) => {
        const ids = await this.conn.host.queryClientTransactionMatches(query.compiled);
        const rows: MaterializedRow[] = [];
        for (const rowUid of ids) {
          const snapshot = await this.conn.host.queryClientTransaction(query.tableName, rowUid);
          if (snapshot === null) continue;
          rows.push(Object.freeze({ rowUid, fields: new Map(snapshot.fields) }));
        }
        return rows;
      },
    };
  }
}

class TransactionRollback extends Error {
  constructor() {
    super("client transaction rollback");
    this.name = "TransactionRollback";
  }
}

interface AmbientTxn {
  readonly handle: IntentHandle;
  /** Create-op indexes only; see `create()`, where opening-field sets share the uid. */
  readonly created: Map<string, number>;
}

function mutationCommitOf<T>(result: TransactionResult<T>): MutationCommit {
  if (result.kind === "authored") return { handle: result.handle, held: false };
  if (result.kind === "held") return { handle: result.handle, held: true };
  throw new MutationError({
    kind: "not_authorable",
    detail: "update produced no durable intent",
  });
}

function transactionResultOf<T>(committed: ClientTxnCommitResult, value: T): TransactionResult<T> {
  if (committed.empty) return { kind: "empty", value };
  const handle = handleOf(committed.commit);
  if (committed.commit.incarnation === null) {
    return {
      kind: "held",
      handle,
      value,
      materialized: committed.materialized,
      createdRowUids: committed.materialized
        ? committed.commit.createdRowUids
        : padCreated(committed.commit.createdRowUids, committed.createCount),
    };
  }
  return {
    kind: "authored",
    handle,
    value,
    createdRowUids: committed.commit.createdRowUids,
  };
}

function padCreated(uids: readonly RowUid[], createCount: number): readonly (RowUid | null)[] {
  const out: (RowUid | null)[] = [...uids];
  while (out.length < createCount) out.push(null);
  return out;
}

function rowOfSnapshot<S extends SchemaShape>(
  descriptor: SchemaDescriptor["tables"][number],
  snapshot: ClientTxnPreviewRow,
): RowOf<S, TableOf<S>> {
  const row: Record<string, unknown> = {};
  for (const field of descriptor.fields) {
    const local = field.column as FieldName;
    if (snapshot.fields.has(local)) {
      row[field.column] = snapshot.fields.get(local);
    } else if ((field as { readonly fallback?: unknown }).fallback !== undefined) {
      row[field.column] = (field as { readonly fallback?: unknown }).fallback;
    }
  }
  return row;
}

function handleOf(commit: {
  readonly localTxnRecordId: IntentHandle["localTxnRecordId"];
  readonly logicalIntentId: IntentHandle["logicalIntentId"];
  readonly incarnation: {
    readonly txnId: IntentHandle["txnId"];
    readonly writerId: IntentHandle["writerId"];
    readonly deviceTxnSeq: IntentHandle["deviceTxnSeq"];
  } | null;
}): IntentHandle {
  // A §2.12 held intent has the two identities independent of incarnation.
  // Lookups use `logicalIntentId`, so the handle still answers.
  const incarnation = commit.incarnation;
  return {
    logicalIntentId: commit.logicalIntentId,
    localTxnRecordId: commit.localTxnRecordId,
    txnId: incarnation?.txnId ?? null,
    writerId: incarnation?.writerId ?? null,
    deviceTxnSeq: incarnation?.deviceTxnSeq ?? null,
  };
}
