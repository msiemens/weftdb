/**
 * The client runtime and the mutation / materialization glue above it.
 *
 * `packages/weftdb/src/tests/world.*` builds `createClientProtocol` and
 * nothing else, so `client/database.ts`, `client/persistence/materialize.ts`,
 * `client/runtime.ts` and `client/connectors/` are never reached from there.
 * Everything below drives the shipped `WeftDatabase` over real SQLite, with a
 * real relay wherever the property needs one.
 *
 * The schema declares two collections whose field names do not overlap. One
 * collection cannot show a transaction attributing a create's opening fields
 * to the wrong table, because every field name is then declared by the only
 * table there is.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import {
  configureClient,
  MutationError,
  sqlite,
  type ClientConfig,
  type IntentHandle,
  type QuarantinedIntent,
  type RelayTransport,
  type WeftDatabase,
} from "../packages/weftdb/src/client/index.ts";
import { nodeSqlite, nodeSqliteFile } from "../packages/weftdb/src/client/storage/node.ts";
import { initialDurableState } from "../packages/weftdb/src/client/bootstrap.ts";
import { installClientSchema, SqliteClientStore } from "../packages/weftdb/src/client/persistence/sqlite.ts";
import type { TimerScheduler } from "../packages/weftdb/src/client/runtime.ts";
import { buildSchemaDescriptor, defineSchema, S } from "../packages/weftdb/src/schema.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import {
  asyncSqlExecutor,
  type AsyncSqlExecutor,
  type SqlExecutor,
  type SqlParameters,
} from "../packages/weftdb/src/shared/sql/executor.ts";
import { startTestRelay } from "./e2e/support/relay.ts";
import type {
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  FieldName,
  Hlc,
  LogicalIntentId,
  RowUid,
  ScopeId,
  TableName,
  TimerId,
  TxnId,
} from "../packages/weftdb/src/core/protocol/index.ts";

// ===========================================================================
// Schema
// ===========================================================================

const definition = defineSchema({
  notes: S.collection({
    title: S.string(),
    body: S.string({ merge: "diff3" }),
    pinned: S.boolean(),
  }),
  tags: S.collection({
    label: S.string(),
    hue: S.number(),
  }),
});

/**
 * Type-level face of `definition`. `configureClient`'s `S extends SchemaShape`
 * needs the implicit index signature an object type literal gets and an
 * interface never does.
 */
type Shape = {
  readonly notes: {
    readonly row: { readonly title: string; readonly body: string; readonly pinned: boolean };
  };
  readonly tags: {
    readonly row: { readonly label: string; readonly hue: number };
  };
};

type TestDatabase = WeftDatabase<Shape>;

// ===========================================================================
// Harness
// ===========================================================================

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function databaseFile(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), `${prefix}-`));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "client.db");
}

/** A relay that accepts every send and answers none. */
const silentRelay: RelayTransport = () => ({
  send: async () => undefined,
  subscribe: () => () => undefined,
});

/** A relay no send ever reaches. */
const refusingRelay: RelayTransport = () => ({
  send: () => Promise.reject(new Error("connection refused")),
  subscribe: () => () => undefined,
});

interface OpenOptions {
  readonly file: string;
  readonly scopeId: string;
  readonly relay: RelayTransport;
  readonly credential?: () => string | null;
  readonly timers?: TimerScheduler;
  /** Supply to wrap the connection; otherwise `nodeSqlite` opens `file`. */
  readonly executor?: AsyncSqlExecutor;
  /** Two handles on one file need distinct identities to avoid sharing a connection. */
  readonly namespace?: string;
  readonly onError?: (error: Error) => void;
  /** §2.12. Small enough that a handful of writes reaches the bound. */
  readonly heldIntentLimitBytes?: number;
}

async function openDatabase(options: OpenOptions): Promise<TestDatabase> {
  const timers = options.timers === undefined ? {} : { timers: options.timers };
  const storage: ClientConfig["storage"] =
    options.executor === undefined
      ? nodeSqlite({ file: options.file, definition, relay: options.relay, ...timers })
      : sqlite({ executor: options.executor, definition, relay: options.relay, ...timers });

  const client = configureClient<Shape>({
    schema: (scopeId) =>
      buildSchemaDescriptor(definition, {
        scopeId,
        ...(options.heldIntentLimitBytes === undefined ? {} : { heldIntentLimitBytes: options.heldIntentLimitBytes }),
      }),
    storage,
    namespace: options.namespace ?? options.file,
  });
  const db = await client.open(options.scopeId, {
    ...(options.credential === undefined ? {} : { credential: options.credential }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  cleanups.push(() => db.close());
  await db.start();
  return db;
}

/** One in-memory relay authorized for `scopeId`, plus a client bound to it. */
async function connectedDatabase(prefix: string): Promise<{ db: TestDatabase; file: string }> {
  const relay = startTestRelay();
  relay.authorize("dev-token", "dev-user", ["scope-a"]);
  const file = databaseFile(prefix);
  const db = await openDatabase({
    file,
    scopeId: "scope-a",
    credential: () => "dev-token",
    relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
  });
  await until(
    () => db.status().sessionEstablished && !db.status().resyncRequired && db.status().outstandingPhases.length === 0,
    "the client never reached a steady session",
  );
  return { db, file };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check: () => boolean | Promise<boolean>, message: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(message);
    await delay(5);
  }
}

/**
 * Domain columns as a second connection sees them. Reading through `db.query`
 * would report the row cache, which is fed from the same observer under test.
 */
function readDomainRows(file: string, table: string): readonly Record<string, unknown>[] {
  const executor = openSqliteExecutor(nodeSqliteFile(file, "scope-a"));
  try {
    return executor.all({
      sql: `SELECT * FROM "${table}"`,
      parameters: [],
      decode: (row) => ({ ...row }),
    });
  } finally {
    executor.close();
  }
}

/**
 * Fails `INSERT` into one table on demand. §7.13 has no other reachable
 * failure point once the durable UPDATE has already succeeded inside the
 * same SQLite transaction.
 */
interface ArmableExecutor extends SqlExecutor {
  failInsertsInto(table: string | null): void;
}

function armableExecutor(inner: SqlExecutor): ArmableExecutor {
  let armed: string | null = null;
  return {
    all: inner.all.bind(inner),
    get: inner.get.bind(inner),
    run(statement: { readonly sql: string; readonly parameters: SqlParameters }): void {
      if (armed !== null && statement.sql.startsWith(`INSERT INTO "${armed}"`)) {
        throw new Error(`injected failure writing ${armed}`);
      }
      inner.run(statement);
    },
    transaction<Result>(body: () => Result): Result {
      return inner.transaction(body);
    },
    failInsertsInto(table: string | null): void {
      armed = table;
    },
  };
}

/**
 * Holds every scheduled callback until a test fires it. Timing is the only
 * thing this replaces: `armed` is what `TimerScheduler.cancel` removed, and
 * `everArmed` is what was scheduled at any point.
 */
class RecordingTimers implements TimerScheduler {
  readonly armed = new Map<TimerId, () => void>();
  readonly everArmed = new Set<TimerId>();

  schedule(timerId: TimerId, _delayMs: number, fire: () => void): void {
    this.armed.set(timerId, fire);
    this.everArmed.add(timerId);
  }

  cancel(timerId: TimerId): void {
    this.armed.delete(timerId);
  }

  fireAll(): void {
    for (const [timerId, fire] of [...this.armed]) {
      this.armed.delete(timerId);
      fire();
    }
  }
}

/** `RECONNECT_TIMER_ID` in `client/runtime.ts`, which does not export it. */
const RECONNECT_TIMER_ID = "weft-runtime/reconnect" as TimerId;

// ===========================================================================
// 1. A transaction that creates rows in more than one table
// ===========================================================================

describe("a transaction spanning two tables", () => {
  it("materializes every row and every opening field on the table that declares it", async () => {
    const { db, file } = await connectedDatabase("weft-client-runtime-multi");

    const result = await db.transact(async (tx) => {
      const first = await tx.create("notes", { title: "spec", body: "draft", pinned: false });
      const tag = await tx.create("tags", { label: "urgent", hue: 3 });
      const second = await tx.create("notes", { title: "minutes", body: "", pinned: true });
      return { first, tag, second };
    });

    expect(result.kind).toBe("authored");
    if (result.kind !== "authored") throw new Error("unreachable");
    expect(result.createdRowUids).toEqual([result.value.first, result.value.tag, result.value.second]);

    // A create's opening-field sets name the create by its index in the
    // transaction's op list. Numbering them against the create's own array
    // sent every set to the transaction's first create, so `tags` fields
    // landed on `notes`, which does not declare them.
    const notes = readDomainRows(file, "notes");
    expect(notes).toHaveLength(2);
    const spec = notes.find((row) => row["_weft_row_uid"] === String(result.value.first));
    expect(spec?.["title"]).toBe("spec");
    expect(spec?.["body"]).toBe("draft");
    expect(spec?.["pinned"]).toBe(0);
    const minutes = notes.find((row) => row["_weft_row_uid"] === String(result.value.second));
    expect(minutes?.["title"]).toBe("minutes");
    expect(minutes?.["pinned"]).toBe(1);

    const tags = readDomainRows(file, "tags");
    expect(tags).toHaveLength(1);
    expect(tags[0]?.["_weft_row_uid"]).toBe(String(result.value.tag));
    expect(tags[0]?.["label"]).toBe("urgent");
    expect(tags[0]?.["hue"]).toBe(3);

    // Three creates, one slot: `transact` is one semantic attempt.
    expect(db.status().pendingIntentCount + db.status().awaitingVisibilityCount).toBeLessThanOrEqual(1);
  });

  it("shows a later op in the transaction the writes the earlier ops made", async () => {
    const { db, file } = await connectedDatabase("weft-client-runtime-preview");

    // Every op after the first writes against a row this same transaction
    // inserted. A read on the write connection has to see those writes,
    // because §7.11 / §5.9 give the transaction connection isolation.
    const result = await db.transact(async (tx) => {
      const note = await tx.create("notes", { title: "first", body: "", pinned: false });
      await tx.set("notes", note, "title", "second");
      const seen = await tx.get("notes", note);
      await tx.delete("notes", note);
      const deleted = await tx.get("notes", note);
      return { title: seen?.title, liveness: deleted === null ? null : "read" };
    });

    expect(result.kind).toBe("authored");
    if (result.kind !== "authored") throw new Error("unreachable");
    expect(result.value.title).toBe("second");
    expect(result.value.liveness).toBe("read");

    // One row survives, so nothing was left uncommitted and nothing was
    // inserted twice under one row uid.
    const notes = readDomainRows(file, "notes");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.["title"]).toBe("second");
    expect(notes[0]?.["_weft_liveness_state"]).toBe("deleted");
  });
});

// ===========================================================================
// 2. Abandoning a transaction
// ===========================================================================

describe("a transaction that does not commit", () => {
  it("leaves no domain row and no pending intent after tx.rollback()", async () => {
    const { db, file } = await connectedDatabase("weft-client-runtime-rollback");
    const before = db.status().pendingIntentCount;

    const result = await db.transact(async (tx) => {
      await tx.create("notes", { title: "ghost", body: "", pinned: false });
      await tx.create("tags", { label: "ghost", hue: 0 });
      tx.rollback();
    });

    expect(result).toEqual({ kind: "rolled_back" });
    expect(readDomainRows(file, "notes")).toHaveLength(0);
    expect(readDomainRows(file, "tags")).toHaveLength(0);
    expect(db.status().pendingIntentCount).toBe(before);
    expect(db.status().clientTransactionOpen).toBe(false);
  });

  it("leaves no domain row and no pending intent when the callback throws", async () => {
    const { db, file } = await connectedDatabase("weft-client-runtime-throw");
    const before = db.status().pendingIntentCount;

    await expect(
      db.transact(async (tx) => {
        await tx.create("notes", { title: "ghost", body: "", pinned: false });
        throw new Error("the application changed its mind");
      }),
    ).rejects.toThrow("the application changed its mind");

    expect(readDomainRows(file, "notes")).toHaveLength(0);
    expect(db.status().pendingIntentCount).toBe(before);
    expect(db.status().clientTransactionOpen).toBe(false);

    // The write connection has to come back, or every later durable commit
    // waits on a transaction nobody will close.
    const after = await db.transact(async (tx) => tx.create("notes", { title: "kept", body: "", pinned: false }));
    expect(after.kind).toBe("authored");
    expect(readDomainRows(file, "notes")).toHaveLength(1);
  });

  it("refuses a nested transaction rather than joining it", async () => {
    const { db } = await connectedDatabase("weft-client-runtime-nested");
    await expect(
      db.transact(async () => {
        await db.transact(async () => "inner");
      }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof MutationError && error.refusal.kind === "transaction_open",
    );
    expect(db.status().clientTransactionOpen).toBe(false);
  });
});

// ===========================================================================
// 3. §7.13 atomicity of the durable commit
// ===========================================================================

describe("a durable mutation and its synchronization intent", () => {
  it("commit together, or neither commits", async () => {
    const file = databaseFile("weft-client-runtime-atomicity");
    const raw = openSqliteExecutor(nodeSqliteFile(file, "scope-a"));
    cleanups.push(() => raw.close());
    const armable = armableExecutor(raw);

    const db = await openDatabase({
      file,
      scopeId: "scope-a",
      relay: silentRelay,
      executor: asyncSqlExecutor(armable),
      namespace: "armed",
      onError: () => undefined,
    });

    const created = await db.create("notes", { title: "kept", body: "", pinned: false });
    expect(created.rowUid).not.toBeNull();
    const intentsAfterFirst = db.status().pendingIntentCount;
    expect(intentsAfterFirst).toBeGreaterThan(0);
    expect(readDomainRows(file, "notes")).toHaveLength(1);

    // The durable UPDATE runs before materialization inside one SQLite
    // transaction. Failing the domain INSERT reaches the state §7.13 forbids,
    // where synchronization intent is on disk with no application mutation
    // behind it.
    armable.failInsertsInto("notes");
    await expect(db.create("notes", { title: "torn", body: "", pinned: false })).rejects.toThrow();
    armable.failInsertsInto(null);

    expect(readDomainRows(file, "notes")).toHaveLength(1);
    await db.close();

    const reopened = await openDatabase({
      file,
      scopeId: "scope-a",
      relay: silentRelay,
      namespace: "verify",
    });
    // Durable state as the store hands it back. The refused mutation left no
    // intent, so the client will not push a transaction whose row is absent.
    expect(reopened.status().pendingIntentCount).toBe(intentsAfterFirst);
    expect(readDomainRows(file, "notes")).toHaveLength(1);
  });
});

// ===========================================================================
// 4. §2.12 held intent
// ===========================================================================

describe("a write accepted before any epoch is negotiated", () => {
  it("is held, materialized, and counted as unsettled work", async () => {
    const file = databaseFile("weft-client-runtime-held");
    const db = await openDatabase({ file, scopeId: "scope-a", relay: silentRelay });

    // §2.1: the epoch is learned, never assumed. This relay answers nothing,
    // so authoring is paused and §2.12 accepts the write unauthored.
    expect(db.status().epoch).toBeNull();

    const created = await db.create("notes", { title: "held", body: "prose", pinned: true });
    expect(created.held).toBe(true);
    // §2.6 needs only the writer and the local creation sequence, so a held
    // create has row identity and is optimistically visible.
    expect(created.rowUid).not.toBeNull();

    const rows = readDomainRows(file, "notes");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["_weft_row_uid"]).toBe(String(created.rowUid));
    expect(rows[0]?.["title"]).toBe("held");
    expect(rows[0]?.["body"]).toBe("prose");
    expect(rows[0]?.["pinned"]).toBe(1);

    // Counting only authored slots under-reports while authoring is paused,
    // which is the case an unsaved-changes badge most needs to render.
    expect(db.status().pendingIntentCount).toBe(1);
    expect(db.status().awaitingVisibilityCount).toBe(0);
    // §2.12 requires the pressure to be exposed, and the held part told
    // apart from work that drains when the network returns.
    expect(db.status().heldIntentCount).toBe(1);
    expect(db.status().heldIntentBytes).toBeGreaterThan(0);
    expect(db.status().heldIntentAtLimit).toBe(false);
  });

  /**
   * §2.12. Held intent accumulates for as long as the condition lasts, and
   * both routes in are open-ended, so the queue closes at a declared bound
   * instead of taking writes until storage gives out.
   *
   * The refusal is the only shape that neither loses the user's work nor
   * grows without end. Dropping the oldest would discard accepted writes in
   * silence, and dropping the newest would report a success that did not
   * happen.
   */
  it("stops accepting at the declared bound, keeps everything already held, and says so", async () => {
    const file = databaseFile("weft-client-runtime-held-bound");
    // A `create` with one opening field is two ops. Two of them fit; a
    // third does not.
    const db = await openDatabase({
      file,
      scopeId: "scope-a",
      relay: silentRelay,
      heldIntentLimitBytes: 1_200,
    });
    expect(db.status().epoch).toBeNull();

    const first = await db.create("notes", { title: "one" });
    const second = await db.create("notes", { title: "two" });
    expect(first.held).toBe(true);
    expect(second.held).toBe(true);

    const full = db.status();
    expect(full.heldIntentCount).toBe(2);
    expect(full.heldIntentLimitBytes).toBe(1_200);
    expect(full.heldIntentAtLimit).toBe(true);
    expect(db.health()).toMatchObject({ kind: "attention", reasons: ["held_intent_limit"] });

    await expect(db.create("notes", { title: "three" })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof MutationError &&
        error.refusal.kind === "held_intent_limit" &&
        error.refusal.heldBytes === full.heldIntentBytes &&
        error.refusal.limitBytes === 1_200,
    );
    // A single op is no cheaper than the bound allows either.
    await expect(db.set("notes", first.rowUid!, "title", "edited")).rejects.toSatisfy(
      (error: unknown) => error instanceof MutationError && error.refusal.kind === "held_intent_limit",
    );

    // Nothing already accepted was dropped to make room, and the refused
    // writes left no domain change behind (§7.13).
    const after = db.status();
    expect(after.heldIntentCount).toBe(2);
    expect(after.heldIntentBytes).toBe(full.heldIntentBytes);
    const rows = readDomainRows(file, "notes");
    expect(rows.map((row) => row["title"])).toEqual(["one", "two"]);
  });

  /**
   * §2.12's accept-never-refuse rule still governs a write the application
   * could have made with authoring live. A single intent larger than the
   * whole bound is refused only for the pause, which is exactly the
   * invisible failure the rule exists to prevent, so the bound binds on
   * accumulation and the first intent goes in whatever its size.
   */
  it("admits one oversized intent into an empty queue, then closes", async () => {
    const file = databaseFile("weft-client-runtime-held-oversize");
    const db = await openDatabase({
      file,
      scopeId: "scope-a",
      relay: silentRelay,
      heldIntentLimitBytes: 64,
    });

    const created = await db.create("notes", { title: "x".repeat(5_000) });
    expect(created.held).toBe(true);
    const status = db.status();
    expect(status.heldIntentCount).toBe(1);
    // The value is charged, so a count of ops cannot be the unit.
    expect(status.heldIntentBytes).toBeGreaterThan(5_000);
    expect(status.heldIntentAtLimit).toBe(true);

    await expect(db.create("notes", { title: "y" })).rejects.toSatisfy(
      (error: unknown) => error instanceof MutationError && error.refusal.kind === "held_intent_limit",
    );
    expect(db.status().heldIntentCount).toBe(1);
  });

  /**
   * A client transaction commits as one intent (§7.13), so the bound refuses
   * it as one. The preview writes it made on the write connection go back
   * with it, leaving no domain change with nothing behind it.
   */
  it("refuses a whole client transaction at the bound and rolls its preview back", async () => {
    const file = databaseFile("weft-client-runtime-held-transact");
    const db = await openDatabase({
      file,
      scopeId: "scope-a",
      relay: silentRelay,
      heldIntentLimitBytes: 1_200,
    });

    await db.create("notes", { title: "one" });
    await db.create("notes", { title: "two" });
    expect(db.status().heldIntentAtLimit).toBe(true);

    await expect(
      db.transact(async (tx) => {
        await tx.create("notes", { title: "three" });
      }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof MutationError && error.refusal.kind === "held_intent_limit",
    );

    expect(db.status().heldIntentCount).toBe(2);
    expect(readDomainRows(file, "notes").map((row) => row["title"])).toEqual(["one", "two"]);
  });
});

// ===========================================================================
// 5. Connectivity the application asked for
// ===========================================================================

describe("an explicit setOnline", () => {
  it("is not overturned by the reconnect a failed send armed", async () => {
    const file = databaseFile("weft-client-runtime-online");
    const timers = new RecordingTimers();
    const db = await openDatabase({
      file,
      scopeId: "scope-a",
      relay: refusingRelay,
      timers,
      onError: () => undefined,
    });

    await until(
      () => timers.everArmed.has(RECONNECT_TIMER_ID) && !db.status().online,
      "the refused send never armed a reconnect",
    );

    const seen: boolean[] = [];
    const subscription = db.observeStatus((status) => seen.push(status.online));

    await db.setOnline(false);
    expect(db.status().online).toBe(false);
    // The caller who says offline is the one who says online. A dial armed
    // by an earlier failed send fires `transport_online` on success, which
    // would put the client back online against the application's word.
    expect(timers.armed.has(RECONNECT_TIMER_ID)).toBe(false);

    timers.fireAll();
    await delay(50);
    expect(seen.some((online) => online)).toBe(false);
    expect(db.status().online).toBe(false);

    seen.length = 0;
    await db.setOnline(true);
    expect(seen.some((online) => online)).toBe(true);

    subscription.unsubscribe();
  });
});

// ===========================================================================
// 6. §5.9 observation timing
// ===========================================================================

describe("change observation", () => {
  it("reaches an observer only once the durable commit is visible to another connection", async () => {
    const file = databaseFile("weft-client-runtime-observe");
    const db = await openDatabase({ file, scopeId: "scope-a", relay: silentRelay });

    const observed: (number | null)[] = [];
    const subscription = db.observeChanges((change) => {
      if (!change.tables.some((table) => String(table) === "notes")) return;
      // A second connection cannot see an uncommitted write, and is locked
      // out while the writing transaction is open. Either answer proves the
      // observer ran too early; only a committed row is 1.
      try {
        observed.push(readDomainRows(file, "notes").length);
      } catch {
        observed.push(null);
      }
    });

    await db.create("notes", { title: "committed", body: "", pinned: false });
    subscription.unsubscribe();

    expect(observed.length).toBeGreaterThan(0);
    for (const count of observed) expect(count).toBe(1);
  });
});

// ===========================================================================
// 7. Quarantine and intent projections (§7.11, §3.16)
// ===========================================================================

/**
 * Seeds one quarantined intent into the durable blob before any client opens
 * the file. `bootstrap` is `ON CONFLICT DO NOTHING`, so this must run first.
 *
 * The intent includes its own `create`, because `recoverSafe` refuses to
 * report a set against a row no shadow record holds.
 */
async function seedQuarantinedIntent(
  file: string,
  scopeId: string,
): Promise<{ readonly id: string; readonly logicalIntentId: LogicalIntentId; readonly title: string }> {
  const raw = openSqliteExecutor(nodeSqliteFile(file, "scope-a"));
  try {
    const executor = asyncSqlExecutor(raw);
    await installClientSchema(executor, definition);
    const schema = buildSchemaDescriptor(definition, { scopeId: scopeId as ScopeId });
    const base = initialDurableState(schema, { scopeId: scopeId as ScopeId });

    const notes = schema.tables.find((table) => String(table.table) === "notes");
    if (notes === undefined) throw new Error("the schema lost its notes table");
    const title = notes.fields.find((field) => String(field.field) === "title");
    if (title === undefined) throw new Error("the schema lost notes.title");

    const creatorRowSeq = 1 as CreatorRowSeq;
    const rowUid: RowUid = schema.encodeRowUid(base.writerId, creatorRowSeq);
    const hlc: Hlc = { wallMs: 1_000, logicalCounter: 0, writerId: base.writerId };
    const intent: QuarantinedIntent = {
      id: "ltr:seeded",
      logicalIntentId: "intent:seeded" as LogicalIntentId,
      originalWriterId: base.writerId,
      originalDeviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "txn:seeded" as TxnId,
      reason: "retry_exhausted",
      recoveryClassification: "proven_unprocessed",
      ops: [
        { kind: "create", table: "notes" as TableName, rowUid, creatorRowSeq, hlc },
        {
          kind: "set",
          mode: "lww",
          table: "notes" as TableName,
          rowUid,
          field: "title" as FieldName,
          value: title.codec.encode("work nobody adjudicated"),
          hlc,
        },
      ],
    };

    await store(executor).bootstrap({ ...base, quarantine: { [intent.id]: intent } });
    return { id: intent.id, logicalIntentId: intent.logicalIntentId, title: "work nobody adjudicated" };
  } finally {
    raw.close();
  }
}

function store(executor: AsyncSqlExecutor): SqliteClientStore {
  return new SqliteClientStore(executor);
}

describe("the quarantine projection", () => {
  it("reports what durable state holds, and statusOf agrees with it", async () => {
    const file = databaseFile("weft-client-runtime-quarantine");
    const seeded = await seedQuarantinedIntent(file, "scope-a");
    const db = await openDatabase({ file, scopeId: "scope-a", relay: silentRelay });

    expect(db.status().quarantinedCount).toBe(1);
    expect(db.quarantine.count()).toBe(1);
    // §7.11 material a user cannot recover from unaided outranks connectivity.
    expect(db.health()).toEqual({ kind: "attention", reasons: ["quarantined"] });

    const entries = await db.quarantine.list();
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    if (entry === undefined) throw new Error("unreachable");
    expect(entry.id).toBe(seeded.id);
    // `recoverable` is read from the core, never re-derived here.
    expect(entry.recoverable).toBe(true);
    // §3.15 historically_ambiguous is the only classification with no
    // automatic path out; this one is not it.
    expect(entry.undecidable).toBe(false);
    expect(entry.ops.map((op) => op.op.kind)).toEqual(["create", "set"]);
    // Decoded through the field's codec, so a human sees what was written
    // beside what is authoritative now. Nothing here is authoritative, so the
    // shadow reads null.
    expect(entry.ops[0]?.localValue).toBeNull();
    expect(entry.ops[1]?.localValue).toBe(seeded.title);
    expect(entry.ops[1]?.authoritativeField).toBeNull();
    expect(entry.ops[1]?.authoritativeRow).toBeNull();

    const handle = entry.handle;
    if (handle === null) throw new Error("a quarantined entry must rebuild its handle");
    expect(handle.logicalIntentId).toBe(seeded.logicalIntentId);
    expect(await db.statusOf(handle)).toMatchObject({ kind: "quarantined" });

    await db.quarantine.discard(seeded.id);
    expect(db.status().quarantinedCount).toBe(0);
    expect(await db.quarantine.list()).toEqual([]);
    // §1.6 keeps receipts bounded, so a discarded intent stops answering.
    // An outcome here would claim history the protocol does not retain.
    expect(await db.statusOf(handle)).toEqual({ kind: "unknown", handle });
  });

  it("is empty for a client whose intent settles, and statusOf follows the slot", async () => {
    const { db } = await connectedDatabase("weft-client-runtime-intent");

    const created = await db.create("notes", { title: "pushed", body: "", pinned: false });
    const live = await db.statusOf(created.handle);
    expect(["pending", "repairing", "awaiting_visibility", "settled"]).toContain(live.kind);

    await until(async () => {
      const status = await db.statusOf(created.handle);
      return status.kind === "settled";
    }, "the intent never settled");

    const settled = await db.statusOf(created.handle);
    expect(settled.kind).toBe("settled");
    expect(db.quarantine.count()).toBe(0);
    expect(await db.quarantine.list()).toEqual([]);

    const stranger: IntentHandle = {
      ...created.handle,
      logicalIntentId: "intent:never-authored" as LogicalIntentId,
    };
    expect(await db.statusOf(stranger)).toEqual({ kind: "unknown", handle: stranger });
  });
});

// §3.8 / §3.9 / §3.17.
describe("a cloned writer identity colliding on the relay", () => {
  it("diverges and quarantines instead of retrying the losing push forever", async () => {
    const relay = startTestRelay();
    relay.authorize("dev-token", "dev-user", ["scope-a"]);

    const fileA = databaseFile("weft-clone-a");
    const dbA = await openDatabase({
      file: fileA,
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    await until(
      () =>
        dbA.status().sessionEstablished && !dbA.status().resyncRequired && dbA.status().outstandingPhases.length === 0,
      "dbA never reached a steady session",
    );

    await dbA.close();
    const fileB = databaseFile("weft-clone-b");
    copyFileSync(nodeSqliteFile(fileA, "scope-a"), nodeSqliteFile(fileB, "scope-a"));

    const dbA2 = await openDatabase({
      file: fileA,
      namespace: "weft-a2",
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: relay.transportFor(randomUUID() as ClientId, "dev-token"),
    });
    await until(
      () =>
        dbA2.status().sessionEstablished &&
        !dbA2.status().resyncRequired &&
        dbA2.status().outstandingPhases.length === 0,
      "dbA2 never reached a steady session",
    );
    await dbA2.create("notes", { title: "from-A", body: "", pinned: false });
    await until(() => dbA2.status().pendingIntentCount === 0, "A2's create never settled");

    let pushCount = 0;
    let capped = false;
    const innerTransportB = relay.transportFor(randomUUID() as ClientId, "dev-token");
    const boundedTransportB: RelayTransport = (context) => {
      const inner = innerTransportB(context);
      return {
        send: (envelope) => {
          if (!capped) return inner.send(envelope);
          pushCount += 1;
          if (pushCount > 5) return Promise.reject(new Error("transport capped after 5 retries"));
          return inner.send(envelope);
        },
        subscribe: (listener) => inner.subscribe(listener),
      };
    };

    const dbB = await openDatabase({
      file: fileB,
      namespace: "weft-b",
      scopeId: "scope-a",
      credential: () => "dev-token",
      relay: boundedTransportB,
    });
    await until(
      () =>
        dbB.status().sessionEstablished && !dbB.status().resyncRequired && dbB.status().outstandingPhases.length === 0,
      "dbB never reached a steady session",
    );

    capped = true;
    await dbB.create("notes", { title: "from-B", body: "", pinned: false });

    await until(() => dbB.status().quarantinedCount > 0, "dbB never quarantined the colliding write");

    expect(pushCount).toBeLessThanOrEqual(5);
    expect(dbB.status().quarantinedCount).toBeGreaterThan(0);
  });
});
