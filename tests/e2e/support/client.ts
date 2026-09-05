/**
 * Assembles a real `WeftDatabase` for the Node suite: SQLite + the `sqlite()`
 * connector (schema install, bootstrap, materialization), over the test's
 * `RelayTransport`.
 *
 * Restart is `close()` then `openClient()` with the same `file` and
 * `scopeId`. `configureClient` only shares a connection while a handle is
 * open, so `close()` first makes the next open a fresh `ClientRuntime`
 * hydrating from disk.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Temporal } from "@js-temporal/polyfill";

import { configureClient } from "../../../packages/weftdb/src/client/open.ts";
import type { OpenOptions } from "../../../packages/weftdb/src/client/host.ts";
import type { WeftDatabase } from "../../../packages/weftdb/src/client/api.ts";
import type { DebugSnapshot } from "../../../packages/weftdb/src/client/debug.ts";
import { nodeSqlite, nodeSqliteFile } from "../../../packages/weftdb/src/client/storage/node.ts";
import { buildSchemaDescriptor } from "../../../packages/weftdb/src/codegen/runtime.ts";
import type { RelayTransport } from "../../../packages/weftdb/src/client/transport/relay.ts";
import type { TimerScheduler } from "../../../packages/weftdb/src/client/runtime.ts";
import { openSqliteExecutor } from "../../../packages/weftdb/src/relay/storage/node-sqlite.ts";
import { asyncSqlExecutor } from "../../../packages/weftdb/src/shared/sql/executor.ts";
import { installClientSchema, SqliteClientStore } from "../../../packages/weftdb/src/client/persistence/sqlite.ts";
import { initialDurableState } from "../../../packages/weftdb/src/client/bootstrap.ts";
import type { Epoch, ScopeId } from "../../../packages/weftdb/src/core/protocol/index.ts";
import { testSchema } from "./schema.ts";

/**
 * Type-level face of `testSchema`. `configureClient`'s `S extends SchemaShape`
 * needs the implicit index signature an object type literal gets and an
 * interface never does.
 */
type TestSchemaShape = {
  readonly items: {
    readonly row: {
      readonly title: string;
      readonly note: string;
      readonly done: boolean;
      readonly archivedAt: Temporal.Instant | null;
    };
  };
};

export type TestDatabase = WeftDatabase<TestSchemaShape>;

export interface OpenClientOptions {
  readonly file: string;
  readonly scopeId: string;
  readonly relay: RelayTransport;
  readonly credential?: () => string | null;
  readonly onError?: OpenOptions["onError"];
  readonly timers?: TimerScheduler;
  readonly nowMs?: () => number;
  /** Forwarded to `buildSchemaDescriptor`; keep small so retry-exhaustion cases stay fast. */
  readonly clientRetryLimit?: number;
  readonly debug?: boolean;
  readonly wireLogLimit?: number;
}

/** One open `WeftDatabase`, plus `close()` so a test can model a restart. */
export async function openClient(options: OpenClientOptions): Promise<TestDatabase> {
  const client = configureClient<TestSchemaShape>({
    schema: (scopeId) => buildSchemaDescriptor(testSchema, { scopeId, clientRetryLimit: options.clientRetryLimit }),
    storage: nodeSqlite({
      file: options.file,
      definition: testSchema,
      relay: options.relay,
      ...(options.timers === undefined ? {} : { timers: options.timers }),
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    }),
    // Namespaced by file path so two tests cannot collide if they reuse a path.
    namespace: options.file,
  });
  const db = await client.open(options.scopeId, {
    ...(options.credential === undefined ? {} : { credential: options.credential }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
    ...(options.debug === true ? { debug: true } : {}),
    ...(options.wireLogLimit === undefined ? {} : { wireLogLimit: options.wireLogLimit }),
  });
  await db.start();
  return db;
}

/** Close the handle, then open a fresh runtime over the same file. */
export async function restartClient(db: TestDatabase, options: OpenClientOptions): Promise<TestDatabase> {
  await db.close();
  return openClient(options);
}

/**
 * Epoch `startTestRelay` mints for a scope. Deterministic from the scope id
 * so this and the relay can agree without the client talking to the relay.
 */
export function negotiatedEpochFor(scopeId: string): Epoch {
  return `epoch:fixed:${scopeId}` as Epoch;
}

/**
 * Pre-seeds the identity row with a writer epoch that already matches the
 * relay. An ordinary client's `writerEpoch` is bootstrapped to a sentinel and
 * never updated, so every attempt is stamped `authoredEpoch` = that sentinel
 * and `relayPush` refuses it `epoch_changed` (see
 * `writer-epoch-never-negotiated.test.ts`).
 *
 * Call before `openClient` on the same file: `SqliteClientStore.bootstrap`
 * is `ON CONFLICT DO NOTHING`, so seeding first makes the connector's
 * sentinel-epoch bootstrap a no-op.
 */
export async function seedNegotiatedIdentity(file: string, scopeId: string): Promise<void> {
  const raw = openSqliteExecutor(nodeSqliteFile(file, scopeId));
  try {
    const executor = asyncSqlExecutor(raw);
    await installClientSchema(executor, testSchema);
    const schema = buildSchemaDescriptor(testSchema, { scopeId: scopeId as ScopeId });
    const store = new SqliteClientStore(executor);
    const base = initialDurableState(schema, { scopeId: scopeId as ScopeId });
    const epoch = negotiatedEpochFor(scopeId);
    await store.bootstrap({
      ...base,
      writerEpoch: epoch,
      shadowEpoch: epoch,
      shadow: { ...base.shadow, epoch },
    });
  } finally {
    raw.close();
  }
}

export interface TempDatabaseFile {
  readonly path: string;
  readonly cleanup: () => void;
}

/**
 * Fresh on-disk SQLite file so a restart reopens the same database.
 * `:memory:` would vanish on close.
 */
export function tempDatabaseFile(prefix: string): TempDatabaseFile {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  return {
    path: join(dir, "client.db"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Waits past the first handshake and its snapshot. Those are not the same
 * moment (see `refresh-quarantine.test.ts`). Ordinary tests use this before
 * mutating so they do not trip that window by accident.
 */
export async function waitForSteadyState(db: TestDatabase, options?: { readonly timeoutMs?: number }): Promise<void> {
  await waitFor(
    () => db.status().sessionEstablished && !db.status().resyncRequired && db.status().outstandingPhases.length === 0,
    options,
  );
}

/**
 * Reads domain columns from the SQLite file, bypassing the query layer.
 * A second connection seeing what `materialize.ts` actually wrote.
 */
export function readDomainRows(file: string, scopeId: string, table: string): readonly Record<string, unknown>[] {
  const executor = openSqliteExecutor(nodeSqliteFile(file, scopeId));
  try {
    return executor.all({ sql: `SELECT * FROM "${table}"`, parameters: [], decode: (row) => ({ ...row }) });
  } finally {
    executor.close();
  }
}

/**
 * Polls `check` until true or `timeoutMs`. Settles already-queued
 * in-process microtasks; not a wall-clock race wait.
 */
export async function waitFor(
  check: () => boolean | Promise<boolean>,
  options: { readonly timeoutMs?: number; readonly intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 2_000;
  const intervalMs = options.intervalMs ?? 5;
  const start = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** `inspect()` for a database opened with `debug: true`. */
export async function inspect(db: TestDatabase): Promise<DebugSnapshot> {
  const debug = db.debug;
  if (debug === undefined) {
    throw new Error("inspect requires openClient({ debug: true })");
  }
  return debug.inspect();
}

/**
 * Polls `inspect()` until `check` is true. Returns the snapshot that passed.
 */
export async function waitForInspect(
  db: TestDatabase,
  check: (snapshot: DebugSnapshot) => boolean,
  options?: { readonly timeoutMs?: number; readonly intervalMs?: number },
): Promise<DebugSnapshot> {
  let snapshot: DebugSnapshot | null = null;
  await waitFor(async () => {
    snapshot = await inspect(db);
    return check(snapshot);
  }, options);
  if (snapshot === null) throw new Error("waitForInspect: inspect never ran");
  return snapshot;
}

/**
 * Overlay empty, nothing held, and every remaining slot `terminal_finalized`.
 * `pendingIntentCount === 0` also treats `terminal_awaiting_cursor` as done
 * for the pending counter (it lives on `awaitingVisibilityCount`).
 */
export function inspectSettled(snapshot: DebugSnapshot): boolean {
  return (
    snapshot.held.length === 0 &&
    snapshot.overlayDiff.length === 0 &&
    snapshot.overlayRows.length === 0 &&
    snapshot.pending.every((txn) => txn.slot === "terminal_finalized")
  );
}
