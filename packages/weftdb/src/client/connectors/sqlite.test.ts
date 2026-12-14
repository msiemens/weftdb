/**
 * `RowCache` live-query cache: `rows` and watched `results` must stay in
 * sync from `ChangeSet`s. A result set frozen at `watch` time would leave
 * later inserts permanently absent from live queries.
 *
 * Joined queries can move when a table other than `query.tableName` changes.
 * Shadow-only changes must not re-run (§8.21); `resetAll` includes no rows
 * (§5.14). Watch is ref-counted by `queryCacheKey`.
 *
 * Runs against `node:sqlite` through `asyncSqlExecutor`.
 */
import { describe, expect, it, vi } from "vitest";

import type { ChangeSet, ChangedRow } from "../api.ts";
import type {
  FieldName,
  FieldRecord,
  RelaySeq,
  Revision,
  RowUid,
  ScopeId,
  TableName,
} from "../../core/protocol/index.ts";
import type { ClientDurableState } from "../../core/client/index.ts";
import { asyncSqlExecutor, type AsyncSqlExecutor, type SqlStatement } from "../../shared/sql/executor.ts";
import { openSqliteExecutor } from "../../relay/storage/node-sqlite.ts";
import { buildSchemaDescriptor } from "../../codegen/runtime.ts";
import { defineSchema, identityOf, S } from "../../codegen/dsl.ts";
import { installFrameworkSchema, reconcileClientSchema } from "../persistence/sqlite.ts";
import { initialDurableState } from "../bootstrap.ts";
import { reactiveSqlQuery, type ReactiveSqlQuery } from "../query/index.ts";
import { LIVENESS_STATE_COLUMN } from "../query/index.ts";
import { RowCache, reportDevModeSchemaDrift, sqlite } from "./sqlite.ts";
import { configureClient } from "../open.ts";
import { setWeftLogger, type WeftLogEvent } from "../log.ts";
import type { RelayTransport } from "../transport/relay.ts";
import type { MessageTransport } from "../../shared/transport.ts";
import type { DatabaseIdentity } from "../storage/database-key.ts";

const NOTES = "notes" as TableName;
const TAGS = "tags" as TableName;

const definition = defineSchema({
  notes: S.collection({ title: S.string(), pinned: S.boolean() }),
  tags: S.collection({ label: S.string() }),
});

const schema = buildSchemaDescriptor(definition, { scopeId: "scope-1" as ScopeId });

/** Type-level face of `definition`, for `configureClient`'s `S extends SchemaShape`. */
type Shape = {
  readonly notes: { readonly row: { readonly title: string; readonly pinned: boolean } };
  readonly tags: { readonly row: { readonly label: string } };
};

/** A fresh identity per `sqlite()` open, because the runtime lock is process-wide. */
let scopeCounter = 0;
function freshIdentity(): DatabaseIdentity {
  scopeCounter += 1;
  return { namespace: "test", scopeId: `scope-${String(scopeCounter)}` };
}

function schemaFor(id: DatabaseIdentity) {
  return buildSchemaDescriptor(definition, { scopeId: id.scopeId as ScopeId });
}

function silentTransport(): MessageTransport {
  return {
    send: () => Promise.resolve(),
    subscribe: () => () => {},
  };
}

function silentRelay(): RelayTransport {
  return () => silentTransport();
}

function memoryExecutor() {
  return asyncSqlExecutor(openSqliteExecutor(":memory:"));
}

/**
 * Records every `all()`/`get()` statement's SQL at the raw executor level.
 * `asyncSqlExecutor` wraps this executor. Internal transactions' `tx.get`/`tx.all`
 * do not route through an `AsyncSqlExecutor` wrapper, so they appear here too.
 */
function recordingExecutor(inner: ReturnType<typeof openSqliteExecutor>): {
  readonly executor: ReturnType<typeof openSqliteExecutor>;
  readonly sqls: string[];
} {
  const sqls: string[] = [];
  return {
    executor: {
      ...inner,
      all: <Decoded>(statement: SqlStatement<Decoded>) => {
        sqls.push(statement.sql);
        return inner.all(statement);
      },
      get: <Decoded>(statement: SqlStatement<Decoded>) => {
        sqls.push(statement.sql);
        return inner.get(statement);
      },
    },
    sqls,
  };
}

/** Query emitted by a generated live-notes hook. */
function liveNotes(): ReactiveSqlQuery {
  return reactiveSqlQuery({
    tableName: NOTES,
    query: {
      sql: `SELECT _weft_row_uid FROM "notes" WHERE ${LIVENESS_STATE_COLUMN} = 'live' ORDER BY _weft_row_uid`,
      parameters: [],
    },
  });
}

/**
 * Joined query: `tableName` is `notes`, but the result also moves when
 * `tags` changes: `ReactiveSqlQuery.tableName` alone cannot scope that.
 */
function taggedNotes(): ReactiveSqlQuery {
  return reactiveSqlQuery({
    tableName: NOTES,
    query: {
      sql:
        `SELECT notes._weft_row_uid FROM "notes" JOIN "tags" ON tags.label = notes.title ` +
        `WHERE notes.${LIVENESS_STATE_COLUMN} = 'live' AND tags.${LIVENESS_STATE_COLUMN} = 'live'`,
      parameters: [],
    },
  });
}

/** Fails the `failAt`-th `all()` call after `arm`, once, then falls through. */
function armableExecutor(inner: AsyncSqlExecutor): {
  readonly executor: AsyncSqlExecutor;
  arm(failAt: number | null): void;
} {
  let failAt: number | null = null;
  let count = 0;
  return {
    executor: {
      ...inner,
      all: async <Decoded>(statement: SqlStatement<Decoded>) => {
        count += 1;
        if (count === failAt) {
          failAt = null;
          throw new Error("injected apply failure");
        }
        return inner.all(statement);
      },
    },
    arm(next) {
      failAt = next;
      count = 0;
    },
  };
}

async function setUp() {
  const record = recordingExecutor(openSqliteExecutor(":memory:"));
  const raw = asyncSqlExecutor(record.executor);
  await installFrameworkSchema(raw);
  await reconcileClientSchema(raw, definition, schema, initialDurableState({ scopeId: "scope-1" as ScopeId }));
  const cache = new RowCache(raw, schema);
  await cache.prime();
  const runs = (sql: string): number => record.sqls.filter((recorded) => recorded === sql).length;
  return { executor: raw, cache, context: cache.context(), runs };
}

/** Every inserted column is PRESENT (§2.10): sets its `_weft_present_<column>` flag too. */
async function insertRow(
  executor: AsyncSqlExecutor,
  table: TableName,
  rowUid: string,
  columns: Readonly<Record<string, string | number>>,
  options: { readonly rev?: number; readonly liveness?: string } = {},
): Promise<void> {
  const names = Object.keys(columns);
  const presenceNames = names.map((name) => `_weft_present_${name}`);
  await executor.run({
    sql:
      `INSERT INTO "${String(table)}" (_weft_row_uid, _weft_rev, ${LIVENESS_STATE_COLUMN}` +
      `${[...names, ...presenceNames].map((name) => `, "${name}"`).join("")}) ` +
      `VALUES (?, ?, ?${names.map(() => ", ?").join("")}${presenceNames.map(() => ", 1").join("")})`,
    parameters: [rowUid, options.rev ?? 1, options.liveness ?? "live", ...names.map((name) => columns[name] as string)],
  });
}

function changedRow(table: TableName, rowUid: string, overrides: Partial<ChangedRow> = {}): ChangedRow {
  return {
    address: { table, rowUid: rowUid as RowUid },
    visibleFields: [],
    shadowOnlyFields: [],
    livenessChanged: false,
    purged: false,
    ...overrides,
  };
}

function changeSet(rows: readonly ChangedRow[], overrides: Partial<ChangeSet> = {}): ChangeSet {
  return {
    revision: 1 as Revision,
    cause: "local_mutation",
    resetAll: false,
    rows,
    tables: [...new Set(rows.map((row) => row.address.table))],
    ...overrides,
  };
}

/** Watched uid list materialized from the row cache. */
function rendered(context: ReturnType<RowCache["context"]>, query: ReactiveSqlQuery): readonly string[] {
  return context.engine.getSqlSnapshot(query, context.select, context.rows).rows.map((row) => String(row.rowUid));
}

describe("RowCache live queries", () => {
  it("shows a row created after the watch was registered", async () => {
    const { executor, cache, context } = await setUp();
    const query = liveNotes();
    await context.watch(query);
    expect(rendered(context, query)).toEqual([]);

    await insertRow(executor, NOTES, "note-1", { title: "first", pinned: 0 });
    await cache.apply(changeSet([changedRow(NOTES, "note-1", { visibleFields: ["title" as FieldName] })]));

    // Refreshing `rows` without the watched uid list would leave this empty.
    expect(rendered(context, query)).toEqual(["note-1"]);
  });

  it("drops a row the change archived (§7.11 visible liveness)", async () => {
    const { executor, cache, context } = await setUp();
    await insertRow(executor, NOTES, "note-1", { title: "first", pinned: 0 });
    const query = liveNotes();
    await context.watch(query);
    expect(rendered(context, query)).toEqual(["note-1"]);

    await executor.run({
      sql: `UPDATE "notes" SET ${LIVENESS_STATE_COLUMN} = 'deleted', _weft_rev = 2 WHERE _weft_row_uid = ?`,
      parameters: ["note-1"],
    });
    await cache.apply(changeSet([changedRow(NOTES, "note-1", { livenessChanged: true })]));

    expect(context.select(query)).toEqual([]);
    expect(rendered(context, query)).toEqual([]);
  });

  it("re-runs every watched statement on §5.14 set replacement", async () => {
    const { executor, cache, context } = await setUp();
    const query = liveNotes();
    await context.watch(query);

    await insertRow(executor, NOTES, "note-1", { title: "pulled", pinned: 0 });
    // `resetAll` includes no rows: every consumer must re-read from scratch.
    await cache.apply(changeSet([], { resetAll: true, cause: "pull" }));

    expect(rendered(context, query)).toEqual(["note-1"]);
  });
});

describe("RowCache statement invalidation", () => {
  it("does not re-run a statement for a shadow-only change (§8.21)", async () => {
    const { executor, cache, context, runs } = await setUp();
    await insertRow(executor, NOTES, "note-1", { title: "first", pinned: 0 });
    const query = liveNotes();
    await context.watch(query);
    const before = runs(query.compiled.sql);

    // Shadow-only: the domain column the statement reads did not change.
    await cache.apply(changeSet([changedRow(NOTES, "note-1", { shadowOnlyFields: ["title" as FieldName] })]));

    expect(runs(query.compiled.sql)).toBe(before);
    expect(rendered(context, query)).toEqual(["note-1"]);
  });

  it("does not re-run a statement for a change to a table it does not read", async () => {
    const { executor, cache, context, runs } = await setUp();
    await insertRow(executor, NOTES, "note-1", { title: "first", pinned: 0 });
    const query = liveNotes();
    await context.watch(query);
    const before = runs(query.compiled.sql);

    await insertRow(executor, TAGS, "tag-1", { label: "red" });
    await cache.apply(changeSet([changedRow(TAGS, "tag-1", { visibleFields: ["label" as FieldName] })]));

    expect(runs(query.compiled.sql)).toBe(before);
  });

  it("re-runs a joined statement when the joined table changes", async () => {
    const { executor, cache, context } = await setUp();
    await insertRow(executor, NOTES, "note-1", { title: "red", pinned: 0 });
    const query = taggedNotes();
    await context.watch(query);
    expect(rendered(context, query)).toEqual([]);

    // Invalidating only `query.tableName` would miss this joined `tags` dependency.
    await insertRow(executor, TAGS, "tag-1", { label: "red" });
    await cache.apply(changeSet([changedRow(TAGS, "tag-1", { visibleFields: ["label" as FieldName] })]));

    expect(rendered(context, query)).toEqual(["note-1"]);
  });
});

describe("RowCache.once", () => {
  it("reads current rows without registering a watch", async () => {
    const { executor, context } = await setUp();
    await insertRow(executor, NOTES, "note-1", { title: "first", pinned: 0 });
    const query = liveNotes();

    const once = await context.once(query);
    expect(once.map((r) => r.rowUid)).toEqual(["note-1"]);
    expect(once[0]?.fields.get("title" as FieldName)).toBe("first");

    // Nothing watches this statement, so a later change is not tracked.
    await insertRow(executor, NOTES, "note-2", { title: "second", pinned: 0 });
    expect(context.select(query)).toBeUndefined();
  });

  it("reflects a write made after the previous once call", async () => {
    const { executor, context } = await setUp();
    await insertRow(executor, NOTES, "note-1", { title: "first", pinned: 0 });
    const query = liveNotes();
    expect((await context.once(query)).map((r) => r.rowUid)).toEqual(["note-1"]);

    await insertRow(executor, NOTES, "note-2", { title: "second", pinned: 0 });
    expect((await context.once(query)).map((r) => r.rowUid)).toEqual(["note-1", "note-2"]);
  });

  it("omits an archived row (§7.11 visible liveness)", async () => {
    const { executor, context } = await setUp();
    await insertRow(executor, NOTES, "note-1", { title: "first", pinned: 0 }, { liveness: "deleted" });
    const query = liveNotes();

    expect(await context.once(query)).toEqual([]);
  });
});

describe("RowCache row reads", () => {
  it("reads fields whose names are SQL keywords", async () => {
    const keywordDefinition = defineSchema({ sections: S.collection({ group: S.string(), order: S.number() }) });
    const keywordSchema = buildSchemaDescriptor(keywordDefinition, { scopeId: "scope-1" as ScopeId });
    const executor = memoryExecutor();
    await installFrameworkSchema(executor);
    await reconcileClientSchema(
      executor,
      keywordDefinition,
      keywordSchema,
      initialDurableState({ scopeId: "scope-1" as ScopeId }),
    );
    const sections = "sections" as TableName;
    await insertRow(executor, sections, "section-1", { group: "dairy", order: 2 });
    const cache = new RowCache(executor, keywordSchema);
    await cache.prime();
    const query = reactiveSqlQuery({
      tableName: sections,
      query: { sql: `SELECT _weft_row_uid FROM "sections" WHERE ${LIVENESS_STATE_COLUMN} = 'live'`, parameters: [] },
    });

    const [row] = await cache.context().once(query);

    expect(row?.fields.get("group" as FieldName)).toBe("dairy");
    expect(row?.fields.get("order" as FieldName)).toBe(2);
  });
});

describe("RowCache watch registration", () => {
  it("is ref-counted: one unmount does not drop other subscribers", async () => {
    const { executor, context } = await setUp();
    await insertRow(executor, NOTES, "note-1", { title: "first", pinned: 0 });
    // Generated hooks share one `ReactiveSqlQuery`; unwatch is ref-counted.
    const query = liveNotes();
    await context.watch(query);
    await context.watch(query);

    context.unwatch(query);
    expect(rendered(context, query)).toEqual(["note-1"]);

    context.unwatch(query);
    expect(context.select(query)).toBeUndefined();
  });

  it("shares one registration between separately compiled, identical statements", async () => {
    const { executor, cache, context } = await setUp();
    await insertRow(executor, NOTES, "note-1", { title: "first", pinned: 0 });
    const mine = liveNotes();
    const yours = liveNotes();
    expect(mine).not.toBe(yours);

    await context.watch(mine);
    await context.watch(yours);
    context.unwatch(mine);

    await insertRow(executor, NOTES, "note-2", { title: "second", pinned: 0 });
    await cache.apply(changeSet([changedRow(NOTES, "note-2", { visibleFields: ["title" as FieldName] })]));

    expect(rendered(context, yours)).toEqual(["note-1", "note-2"]);
  });
});

describe("RowCache.apply failure isolation", () => {
  it("still lands a second apply after the first one's apply rejects", async () => {
    const raw = asyncSqlExecutor(openSqliteExecutor(":memory:"));
    await installFrameworkSchema(raw);
    await reconcileClientSchema(raw, definition, schema, initialDurableState({ scopeId: "scope-1" as ScopeId }));
    const armable = armableExecutor(raw);
    const cache = new RowCache(armable.executor, schema);
    await cache.prime();
    const context = cache.context();
    const query = liveNotes();
    await context.watch(query);

    armable.arm(1);
    await insertRow(raw, NOTES, "note-1", { title: "first", pinned: 0 });
    const first = cache.apply(changeSet([changedRow(NOTES, "note-1", { visibleFields: ["title" as FieldName] })]));
    await expect(first).rejects.toThrow("injected apply failure");

    await insertRow(raw, NOTES, "note-2", { title: "second", pinned: 0 });
    await cache.apply(changeSet([changedRow(NOTES, "note-2", { visibleFields: ["title" as FieldName] })]));

    expect(rendered(context, query)).toEqual(["note-2"]);
  });
});

describe("sqlite() connector: lazy `query`", () => {
  it("never scans a table when only `host`/`rows` are used", async () => {
    const id = freshIdentity();
    const record = recordingExecutor(openSqliteExecutor(":memory:"));
    const connector = sqlite({ executor: asyncSqlExecutor(record.executor), definition, relay: silentRelay() });
    const opened = await connector(id, schemaFor(id), {});
    await opened.host.start();

    expect(opened.host.status()).toBeDefined();
    expect(record.sqls.some((sql) => sql.includes('FROM "notes"'))).toBe(false);
    expect(record.sqls.some((sql) => sql.includes('FROM "tags"'))).toBe(false);

    await opened.dispose();
  });

  it("disposes cleanly when `query` was never touched", async () => {
    const id = freshIdentity();
    const connector = sqlite({ executor: memoryExecutor(), definition, relay: silentRelay() });
    const opened = await connector(id, schemaFor(id), {});

    await expect(opened.dispose()).resolves.toBeUndefined();
  });

  it("scans on first `watch` and reads correctly primed rows", async () => {
    const id = freshIdentity();
    const record = recordingExecutor(openSqliteExecutor(":memory:"));
    const executor = asyncSqlExecutor(record.executor);
    await installFrameworkSchema(executor);
    await reconcileClientSchema(
      executor,
      definition,
      schemaFor(id),
      initialDurableState({ scopeId: id.scopeId as ScopeId }),
    );
    await insertRow(executor, NOTES, "note-1", { title: "first", pinned: 0 });

    const connector = sqlite({ executor, definition, relay: silentRelay() });
    const opened = await connector(id, schemaFor(id), {});
    expect(record.sqls.some((sql) => sql.includes('FROM "notes"'))).toBe(false);

    const query = liveNotes();
    await opened.query.watch(query);

    expect(record.sqls.some((sql) => sql.includes('FROM "notes"'))).toBe(true);
    expect(rendered(opened.query, query)).toEqual(["note-1"]);

    await opened.dispose();
  });
});

describe("sqlite() connector: one load per open", () => {
  it("reads _weft_client_doc exactly once across open and start", async () => {
    const id = freshIdentity();
    const record = recordingExecutor(openSqliteExecutor(":memory:"));
    const connector = sqlite({ executor: asyncSqlExecutor(record.executor), definition, relay: silentRelay() });
    const opened = await connector(id, schemaFor(id), {});
    await opened.host.start();

    expect(record.sqls.filter((sql) => sql.includes("doc_json")).length).toBe(1);

    await opened.dispose();
  });
});

describe("sqlite() connector: `query` touched by an in-process caller", () => {
  it("primes transparently, then stays live across a real commit", async () => {
    const id = freshIdentity();
    const client = configureClient<Shape>({
      schema: () => schemaFor(id),
      storage: sqlite({ executor: memoryExecutor(), definition, relay: silentRelay() }),
      namespace: `test-${id.scopeId}`,
    });
    const db = await client.open(id.scopeId);
    await db.start();

    const first = await db.create("notes", { title: "first", pinned: false });
    const firstUid = first.rowUid;
    if (firstUid === null) throw new Error("expected a physical rowUid");
    const query = liveNotes();
    await db.query.watch(query);
    expect(rendered(db.query, query)).toEqual([firstUid]);

    const second = await db.create("notes", { title: "second", pinned: false });
    const secondUid = second.rowUid;
    if (secondUid === null) throw new Error("expected a physical rowUid");
    await vi.waitFor(() => {
      expect(rendered(db.query, query)).toEqual([firstUid, secondUid].sort());
    });

    await db.close();
  });
});

describe("sqlite() connector: `online: false`", () => {
  it("sends nothing to the relay until setOnline(true)", async () => {
    const id = freshIdentity();
    const sent: unknown[] = [];
    const relay: RelayTransport = () => ({
      send: (envelope) => {
        sent.push(envelope);
        return Promise.resolve();
      },
      subscribe: () => () => {},
    });
    const client = configureClient<Shape>({
      schema: () => schemaFor(id),
      storage: sqlite({ executor: memoryExecutor(), definition, relay }),
      namespace: `test-${id.scopeId}`,
    });
    const db = await client.open(id.scopeId, { online: false });

    await db.create("notes", { title: "offline", pinned: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toEqual([]);

    await db.setOnline(true);
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));

    await db.close();
  });
});

describe("reportDevModeSchemaDrift (§7.3 dev-mode signal)", () => {
  function captureSchemaMessages(): { readonly messages: string[]; readonly restore: () => void } {
    const messages: string[] = [];
    setWeftLogger((event: WeftLogEvent) => {
      if (event.topic === "schema") messages.push(event.message);
    });
    return { messages, restore: () => setWeftLogger(null) };
  }

  it("reports the row count and field a table's required-column predicate hides", async () => {
    const executor = memoryExecutor();
    await installFrameworkSchema(executor);
    await reconcileClientSchema(executor, definition, schema, initialDurableState({ scopeId: "scope-1" as ScopeId }));
    await insertRow(executor, NOTES, "note-1", { title: "kept", pinned: 1 });
    // Absent `title` fails the required predicate `title IS NOT NULL AND _weft_present_title = 1`.
    await executor.run({
      sql: `INSERT INTO "notes" (_weft_row_uid, _weft_rev, ${LIVENESS_STATE_COLUMN}, pinned, _weft_present_pinned) VALUES (?, 1, 'live', 1, 1)`,
      parameters: ["note-2"],
    });

    const capture = captureSchemaMessages();
    try {
      await reportDevModeSchemaDrift(executor, schema, initialDurableState({ scopeId: "scope-1" as ScopeId }));
    } finally {
      capture.restore();
    }

    expect(
      capture.messages.some((m) => m.startsWith("notes:") && m.includes("1 row(s) hidden") && m.includes("title")),
    ).toBe(true);
  });

  it("prints nothing for a scope with no drift and no hidden rows", async () => {
    const executor = memoryExecutor();
    await installFrameworkSchema(executor);
    await reconcileClientSchema(executor, definition, schema, initialDurableState({ scopeId: "scope-1" as ScopeId }));
    await insertRow(executor, NOTES, "note-1", { title: "kept", pinned: 1 });

    const capture = captureSchemaMessages();
    try {
      await reportDevModeSchemaDrift(executor, schema, initialDurableState({ scopeId: "scope-1" as ScopeId }));
    } finally {
      capture.restore();
    }

    expect(capture.messages).toEqual([]);
  });

  it("reports a row held under an identity no field declares, and nothing once retired names it", async () => {
    const executor = memoryExecutor();
    await installFrameworkSchema(executor);
    await reconcileClientSchema(executor, definition, schema, initialDurableState({ scopeId: "scope-1" as ScopeId }));

    const oldIdentity = identityOf("status", { type: "string", merge: "lww", nullable: false }) as FieldName;
    const base = initialDurableState({ scopeId: "scope-1" as ScopeId });
    const record: FieldRecord = {
      table: NOTES,
      rowUid: "note-1" as RowUid,
      field: oldIdentity,
      scopeId: "scope-1" as ScopeId,
      value: new TextEncoder().encode(JSON.stringify("archived")),
      hlc: { wallMs: 1, logicalCounter: 0, writerId: base.writerId },
      relaySeq: 0 as RelaySeq,
    };
    const withDrift: ClientDurableState = { ...base, shadow: { ...base.shadow, fields: { k1: record } } };

    const capture = captureSchemaMessages();
    try {
      await reportDevModeSchemaDrift(executor, schema, withDrift);
    } finally {
      capture.restore();
    }
    expect(capture.messages.some((m) => m.includes('"status~string"') && m.includes("1 row(s) hold"))).toBe(true);

    const retiredDefinition = defineSchema({
      notes: S.collection({ title: S.string(), pinned: S.boolean() }, {}, { retired: ["status~string"] }),
      tags: S.collection({ label: S.string() }),
    });
    const retiredSchema = buildSchemaDescriptor(retiredDefinition, { scopeId: "scope-1" as ScopeId });
    const secondCapture = captureSchemaMessages();
    try {
      await reportDevModeSchemaDrift(executor, retiredSchema, withDrift);
    } finally {
      secondCapture.restore();
    }
    expect(secondCapture.messages.some((m) => m.includes("status~string"))).toBe(false);
  });

  it("reports a shadow value under an undeclared table as a removed collection, and nothing once retired names it", async () => {
    const executor = memoryExecutor();
    await installFrameworkSchema(executor);
    await reconcileClientSchema(executor, definition, schema, initialDurableState({ scopeId: "scope-1" as ScopeId }));

    const base = initialDurableState({ scopeId: "scope-1" as ScopeId });
    const record: FieldRecord = {
      table: "archive" as TableName,
      rowUid: "row-1" as RowUid,
      field: "title~string" as FieldName,
      scopeId: "scope-1" as ScopeId,
      value: new TextEncoder().encode(JSON.stringify("gone")),
      hlc: { wallMs: 1, logicalCounter: 0, writerId: base.writerId },
      relaySeq: 0 as RelaySeq,
    };
    const withDrift: ClientDurableState = { ...base, shadow: { ...base.shadow, fields: { k1: record } } };

    const capture = captureSchemaMessages();
    try {
      await reportDevModeSchemaDrift(executor, schema, withDrift);
    } finally {
      capture.restore();
    }
    expect(
      capture.messages.some(
        (m) => m.startsWith("archive:") && m.includes("collection removed") && m.includes("1 row(s)"),
      ),
    ).toBe(true);

    const retiredSchema = { ...schema, retired: ["archive"] };
    const secondCapture = captureSchemaMessages();
    try {
      await reportDevModeSchemaDrift(executor, retiredSchema, withDrift);
    } finally {
      secondCapture.restore();
    }
    expect(secondCapture.messages.some((m) => m.includes("archive"))).toBe(false);
  });
});
