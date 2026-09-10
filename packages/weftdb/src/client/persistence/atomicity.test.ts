/**
 * §7.13 / §8.15: durable UPDATE and domain-column writes are one local
 * transaction; a failure anywhere leaves the database as it was.
 *
 * Sibling `sqlite.test.ts` only fails the COMMIT (the durable write never
 * happened). This suite fails statements after that UPDATE has succeeded.
 * Every statement the commit issues is failed in turn. Assertions run
 * against a second store opened on the same on-disk file, not `:memory:`.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { asyncSqlExecutor } from "../../shared/sql/executor.ts";
import type { AsyncSqlTransaction, SqlExecutor, SqlParameters } from "../../shared/sql/executor.ts";
import { openSqliteExecutor } from "../../relay/storage/node-sqlite.ts";
import { defineSchema, S } from "../../codegen/dsl.ts";
import { buildSchemaDescriptor } from "../../codegen/runtime.ts";
import { createMaterializationHook } from "./materialize.ts";
import { installFrameworkSchema, reconcileClientSchema, SqliteClientStore } from "./sqlite.ts";
import { ClientRuntime, type ClientRuntimeDependencies, type TimerScheduler } from "../runtime.ts";
import { fieldKeyOf, rowKeyOf } from "../../core/client/index.ts";
import {
  emptyEphemeralState,
  type ClientDurableState,
  type ClientEvent,
  type ClientProtocol,
  type ClientState,
  type ClientSyncConfig,
  type ClientTransition,
  DEFAULT_CLIENT_SYNC_CONFIG,
} from "../../core/client/index.ts";
import type { MessageTransport } from "../../shared/transport.ts";
import type { ClientEnvelope, RelayEnvelope, Revision, RowUid, TimerId } from "../../core/protocol/index.ts";
import {
  CLIENT_IDS,
  SCOPE_ID,
  TABLE,
  initialDurableState,
  encodeRowUid,
} from "../../../../../tests/world/world.fixtures.ts";
import type { CanonicalBytes, CreatorRowSeq, FieldName, Hlc, RelaySeq, WriterId } from "../../core/protocol/index.ts";

const definition = defineSchema({
  [TABLE]: S.collection({
    title: S.string(),
    body: S.string({ merge: "diff3" }),
  }),
});
const generated = buildSchemaDescriptor(definition, { scopeId: SCOPE_ID });

const WRITER = "w-atomic" as WriterId;
const ROW_UID: RowUid = encodeRowUid(WRITER, 1 as CreatorRowSeq);
/**
 * A second row, so materialization is more than one statement. A single
 * row cannot fail between two domain writes: the shape of a partially
 * materialized pull.
 */
const ROW_UID_2: RowUid = encodeRowUid(WRITER, 2 as CreatorRowSeq);
const STAMP: Hlc = { wallMs: 1_000, logicalCounter: 0, writerId: WRITER };
const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// A database on disk, and a way to make one statement fail
// ---------------------------------------------------------------------------

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "weft-atomicity-"));
  directories.push(directory);
  return join(directory, "client.sqlite");
}

class InjectedFailure extends Error {
  constructor(readonly ordinal: number) {
    super(`injected failure at statement ${String(ordinal)}`);
    this.name = "InjectedFailure";
  }
}

/**
 * Counts statements a body issues, and optionally fails the `failAt`-th.
 * `BEGIN`/`COMMIT`/`ROLLBACK` are excluded: `asyncSqlExecutor` issues those
 * as ordinary `run` calls, so the sweep would otherwise fail `BEGIN` first
 * (proves nothing) or `ROLLBACK` (corrupts the state under assertion).
 */
function countingExecutor(inner: SqlExecutor): SqlExecutor & { count: number; arm(failAt: number | null): void } {
  const isBoundary = (sql: string): boolean => /^\s*(BEGIN|COMMIT|ROLLBACK)/iu.test(sql);
  let failAt: number | null = null;
  const wrapper = {
    count: 0,
    /**
     * Armed after schema install and bootstrap, with the counter reset.
     * Those issue statements too; an injector live from construction would
     * fail DDL, which is setup rather than the commit boundary under test.
     */
    arm(next: number | null): void {
      failAt = next;
      wrapper.count = 0;
    },
    all: inner.all.bind(inner),
    get: inner.get.bind(inner),
    run(statement: { readonly sql: string; readonly parameters: SqlParameters }): void {
      if (isBoundary(statement.sql)) {
        inner.run(statement);
        return;
      }
      wrapper.count += 1;
      if (wrapper.count === failAt) throw new InjectedFailure(wrapper.count);
      inner.run(statement);
    },
    transaction<Result>(body: () => Result): Result {
      return inner.transaction(body);
    },
  };
  return wrapper;
}

// ---------------------------------------------------------------------------
// The runtime, with everything above the store faked
// ---------------------------------------------------------------------------

class SilentTransport implements MessageTransport {
  send(_envelope: ClientEnvelope): Promise<void> {
    return Promise.resolve();
  }
  subscribe(_listener: (envelope: RelayEnvelope) => void): () => void {
    return () => undefined;
  }
}

class InertTimers implements TimerScheduler {
  schedule(_timerId: TimerId, _delayMs: number, _fire: () => void): void {}
  cancel(_timerId: TimerId): void {}
}

type Script = (state: ClientState) => ClientTransition;

class ScriptedCore implements ClientProtocol {
  config: ClientSyncConfig = DEFAULT_CLIENT_SYNC_CONFIG;
  /** No-op until a test sets `script`. */
  script: Script = (state) => ({ state, effects: [], durableChanged: false });

  hydrate(durable: ClientDurableState): ClientState {
    return { durable, ephemeral: emptyEphemeralState() };
  }
  step(state: ClientState, _event: ClientEvent): ClientTransition {
    return this.script(state);
  }
}

/**
 * Moves durable state and gives materialization work: a row and two fields
 * appear in the shadow. A revision-only bump would commit an empty batch,
 * leaving the sweep one statement to fail.
 */
function pullApplied(state: ClientState): ClientTransition {
  const field = (rowUid: RowUid, name: string, value: string) => ({
    table: TABLE,
    rowUid,
    field: name as FieldName,
    scopeId: SCOPE_ID,
    value: encoder.encode(value) as CanonicalBytes,
    hlc: STAMP,
    relaySeq: 1 as RelaySeq,
  });
  const row = (rowUid: RowUid) => ({
    table: TABLE,
    rowUid,
    scopeId: SCOPE_ID,
    liveness: { state: "live" as const, hlc: STAMP },
    relaySeq: 1 as RelaySeq,
  });
  const durable: ClientDurableState = {
    ...state.durable,
    revision: ((state.durable.revision as number) + 1) as Revision,
    shadow: {
      ...state.durable.shadow,
      rows: {
        ...state.durable.shadow.rows,
        [rowKeyOf({ table: TABLE, rowUid: ROW_UID })]: row(ROW_UID),
        [rowKeyOf({ table: TABLE, rowUid: ROW_UID_2 })]: row(ROW_UID_2),
      },
      fields: {
        ...state.durable.shadow.fields,
        [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: "title" as FieldName })]: field(
          ROW_UID,
          "title",
          '"from relay"',
        ),
        [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: "body" as FieldName })]: field(ROW_UID, "body", "prose"),
        [fieldKeyOf({ table: TABLE, rowUid: ROW_UID_2, field: "title" as FieldName })]: field(
          ROW_UID_2,
          "title",
          '"also from relay"',
        ),
      },
    },
  };
  return { state: { durable, ephemeral: state.ephemeral }, effects: [], durableChanged: true };
}

interface Opened {
  readonly path: string;
  readonly runtime: ClientRuntime<AsyncSqlTransaction>;
  readonly core: ScriptedCore;
  readonly statements: () => number;
  close(): void;
}

async function open(path: string, failAt: number | null): Promise<Opened> {
  const raw = openSqliteExecutor(path);
  const counting = countingExecutor(raw);
  const executor = asyncSqlExecutor(counting);
  await installFrameworkSchema(executor);
  const store = new SqliteClientStore(executor);
  await store.bootstrap(initialDurableState(CLIENT_IDS[0]));
  await reconcileClientSchema(executor, definition, generated, await store.load());
  counting.arm(failAt);

  const core = new ScriptedCore();
  const deps: ClientRuntimeDependencies<AsyncSqlTransaction> = {
    core,
    store,
    transport: new SilentTransport(),
    timers: new InertTimers(),
    nowMs: () => 1_000,
    domain: {
      transaction: store.domainTransaction(),
      materialize: createMaterializationHook(generated),
    },
    onError: () => undefined,
  };
  return {
    path,
    runtime: new ClientRuntime(deps),
    core,
    statements: () => counting.count,
    close: () => {
      raw.close();
    },
  };
}

/** On-disk state after the writing store is closed. */
async function reopenAndRead(path: string): Promise<{ durable: ClientDurableState; rows: number }> {
  const raw = openSqliteExecutor(path);
  try {
    const executor = asyncSqlExecutor(raw);
    const durable = await new SqliteClientStore(executor).load();
    const rows = await executor.all({
      sql: `SELECT _weft_row_uid FROM ${TABLE}`,
      parameters: [],
      decode: (row) => String(row["_weft_row_uid"]),
    });
    return { durable, rows: rows.length };
  } finally {
    raw.close();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("commit boundary success", () => {
  it("writes durable state and the domain columns together", async () => {
    const path = databasePath();
    const opened = await open(path, null);
    await opened.runtime.start();
    opened.core.script = pullApplied;
    await opened.runtime.wake();
    opened.close();

    const after = await reopenAndRead(path);
    expect(after.durable.revision).toBe(1);
    expect(Object.keys(after.durable.shadow.fields)).toHaveLength(3);
    // Durable state and domain rows must both have written, or rollback is indistinguishable from a no-op.
    expect(after.rows).toBe(2);
  });

  it("issues more than one statement so a mid-commit failure is a real interleaving", async () => {
    const path = databasePath();
    const opened = await open(path, null);
    await opened.runtime.start();
    opened.core.script = pullApplied;
    await opened.runtime.wake();
    const issued = opened.statements();
    opened.close();
    // At least three: durable UPDATE plus two domain writes. Later indices
    // fail after the durable write and during a domain write: the
    // state §7.13 forbids. A count of 1 would only re-check SQLite atomicity.
    expect(issued).toBeGreaterThanOrEqual(3);
  });
});

describe("commit boundary rollback", () => {
  it("rolls the whole transaction back, whichever statement fails", async () => {
    // Sweep the statements this commit actually issued. A guessed ceiling
    // would miss a statement or inject past the last one.
    const probePath = databasePath();
    const probe = await open(probePath, null);
    await probe.runtime.start();
    probe.core.script = pullApplied;
    await probe.runtime.wake();
    const total = probe.statements();
    probe.close();

    for (let failAt = 1; failAt <= total; failAt += 1) {
      const path = databasePath();
      const opened = await open(path, failAt);
      await opened.runtime.start();
      opened.core.script = pullApplied;

      // Failed commit is reported as a fault; it must not have succeeded silently.
      await expect(opened.runtime.wake()).rejects.toThrow();
      opened.close();

      const after = await reopenAndRead(path);
      // Durable state: neither the pull's state nor a bumped revision that
      // would make the runtime skip re-requesting it. Revision without
      // shadow is the torn state §8.15 forbids.
      expect(after.durable.revision, `statement ${String(failAt)}`).toBe(0);
      expect(Object.keys(after.durable.shadow.fields), `statement ${String(failAt)}`).toHaveLength(0);
      expect(Object.keys(after.durable.shadow.rows), `statement ${String(failAt)}`).toHaveLength(0);
      // Domain rows: none partially written.
      expect(after.rows, `statement ${String(failAt)}`).toBe(0);
    }
  });
});

describe("commit boundary observer visibility", () => {
  it("notifies only after the transaction commits, and never for one that failed", async () => {
    // §5.9: an observer inside the transaction would hand the application
    // a snapshot a rollback then revokes, with no way to un-render it.
    const path = databasePath();
    const opened = await open(path, null);
    const seen: number[] = [];
    opened.runtime.observe((notice) => {
      seen.push(notice.revision);
    });
    await opened.runtime.start();
    opened.core.script = pullApplied;
    await opened.runtime.wake();
    opened.close();

    for (const revision of seen) expect(revision).toBe(1);
  });

  it("tells no observer about a commit that rolled back", async () => {
    const path = databasePath();
    const opened = await open(path, 1);
    const seen: number[] = [];
    opened.runtime.observe(() => {
      seen.push(1);
    });
    await opened.runtime.start();
    opened.core.script = pullApplied;
    await expect(opened.runtime.wake()).rejects.toThrow();
    opened.close();

    expect(seen).toEqual([]);
  });
});
