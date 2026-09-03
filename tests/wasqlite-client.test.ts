/**
 * The real client (`configureClient` + `sqlite()`) over wa-sqlite under
 * Node. This puts the class of defect in `9f69a98` and `2d7eb6d` in the
 * ordinary suite.
 *
 * `client/storage/wasm-sqlite.test.ts` sets up wa-sqlite under Node and
 * exercises `waSqliteExecutor` alone. This file wires that executor into
 * `sqlite()` the same way `tests/client-transaction.test.ts` wires
 * `openSqliteExecutor` (`node:sqlite`) in, so the two suites cover the same
 * client assembly over different drivers.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import factory from "wa-sqlite/dist/wa-sqlite.mjs";
import { Factory } from "wa-sqlite";

import {
  adoptWaSqlite,
  waSqliteExecutor,
  type WaSqliteApi,
} from "../packages/weftdb/src/client/storage/wasm-sqlite.ts";
import {
  configureClient,
  sqlite,
  type RelayTransport,
  type WeftDatabase,
} from "../packages/weftdb/src/client/index.ts";
import { installClientSchema, SqliteClientStore } from "../packages/weftdb/src/client/persistence/sqlite.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import {
  asyncSqlExecutor,
  type AsyncSqlExecutor,
  type AsyncSqlTransaction,
  type SqlParameters,
  type SqlStatement,
} from "../packages/weftdb/src/shared/sql/executor.ts";
import { buildSchemaDescriptor } from "../packages/weftdb/src/codegen/runtime.ts";
import { defineSchema, S } from "../packages/weftdb/src/codegen/dsl.ts";
import { fieldKeyOf } from "../packages/weftdb/src/core/client/index.ts";
import type { TableName } from "../packages/weftdb/src/core/protocol/index.ts";
import type { CreatorRowSeq, WriterId } from "../packages/weftdb/src/core/protocol/index.ts";
import { reactiveSqlQuery, LIVENESS_STATE_COLUMN } from "../packages/weftdb/src/client/query/index.ts";
import { ALL_FIELDS, CLIENT_IDS, TABLE, canonical, initialDurableState, encodeRowUid } from "./world/world.fixtures.ts";

const resolver = createRequire(import.meta.url);

let sqlite3: WaSqliteApi;

beforeAll(async () => {
  // The Emscripten glue fetches its `.wasm`, which has no `file:` handler in Node.
  const binary = readFileSync(resolver.resolve("wa-sqlite/dist/wa-sqlite.wasm"));
  sqlite3 = adoptWaSqlite(Factory(await factory({ wasmBinary: binary })));
});

async function waExecutor(): Promise<AsyncSqlExecutor> {
  const handle = await sqlite3.open_v2(":memory:");
  return waSqliteExecutor(sqlite3, handle);
}

// ---------------------------------------------------------------------------
// Case 1 creates a diff3 field with an empty string and reads it back
// through the real client, the shape of `2d7eb6d`'s failure.
// ---------------------------------------------------------------------------

const ITEMS = "items" as TableName;

const itemsDefinition = defineSchema({
  items: S.collection({ title: S.string(), body: S.string({ merge: "diff3" }) }),
});

type ItemsShape = {
  readonly items: { readonly row: { readonly title: string; readonly body: string } };
};

const silentRelay: RelayTransport = () => ({
  send: () => Promise.resolve(),
  subscribe: () => () => undefined,
});

async function openItemsDatabase(executor: AsyncSqlExecutor): Promise<WeftDatabase<ItemsShape>> {
  const client = configureClient<ItemsShape>({
    schema: (scopeId) => buildSchemaDescriptor(itemsDefinition, { scopeId }),
    storage: sqlite({ executor, definition: itemsDefinition, relay: silentRelay }),
    namespace: `wasqlite-client-${crypto.randomUUID()}`,
  });
  const db = await client.open("scope-1");
  await db.start();
  return db;
}

const liveItems = reactiveSqlQuery({
  tableName: ITEMS,
  query: { sql: `SELECT _weft_row_uid FROM "items" WHERE ${LIVENESS_STATE_COLUMN} = 'live'`, parameters: [] },
});

describe("the real client over wa-sqlite", () => {
  it("creates and reads back a diff3 field whose value is an empty string", async () => {
    const db = await openItemsDatabase(await waExecutor());
    const result = await db.transact(async (tx) => tx.create("items", { title: "note", body: "" }));
    expect(result.kind).not.toBe("rolled_back");

    const rows = await db.query.once(liveItems);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.fields.get("body" as never)).toBe("");

    await db.close();
  });
});

// ---------------------------------------------------------------------------
// Case 2 round-trips durable state through `load()`, composite map keys
// carrying NUL included, the shape of `9f69a98`'s failure.
// ---------------------------------------------------------------------------

const durableSchema = defineSchema({
  [TABLE]: S.collection({
    id: S.string(),
    title: S.string(),
    tag: S.string({ nullable: true }),
    body: S.string({ merge: "diff3" }),
  }),
});

async function freshDurableStore(): Promise<{ executor: AsyncSqlExecutor; store: SqliteClientStore }> {
  const executor = await waExecutor();
  await installClientSchema(executor, durableSchema);
  return { executor, store: new SqliteClientStore(executor) };
}

describe("durable state round-trips through load(), over wa-sqlite", () => {
  it("keeps a map key intact, NUL separators included", async () => {
    const { executor, store } = await freshDurableStore();
    const rowUid = encodeRowUid("w-1" as WriterId, 1 as CreatorRowSeq);
    const key = fieldKeyOf({ table: TABLE, rowUid, field: ALL_FIELDS[0] });
    expect(key).toContain(String.fromCharCode(0));

    await store.bootstrap({
      ...initialDurableState(CLIENT_IDS[0]),
      overlay: {
        fields: { [key]: { table: TABLE, rowUid, field: ALL_FIELDS[0], value: canonical("hello") } },
        rows: {},
      },
    });

    const loaded = await store.load();
    expect(Object.keys(loaded.overlay.fields)).toEqual([key]);
    expect(loaded.overlay.fields[key]?.value).toEqual(canonical("hello"));

    // A text bind truncates at the first NUL; the raw column must not have.
    const stored = await executor.all({
      sql: `SELECT key FROM _weft_client_overlay_field`,
      parameters: [],
      decode: (row) => row["key"],
    });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(stored[0] as Uint8Array)).toBe(key);
  });

  it("round-trips an empty overlay field value as zero bytes, not NULL", async () => {
    const { store } = await freshDurableStore();
    const rowUid = encodeRowUid("w-1" as WriterId, 1 as CreatorRowSeq);
    const key = fieldKeyOf({ table: TABLE, rowUid, field: ALL_FIELDS[0] });

    await store.bootstrap({
      ...initialDurableState(CLIENT_IDS[0]),
      overlay: {
        fields: { [key]: { table: TABLE, rowUid, field: ALL_FIELDS[0], value: new Uint8Array(0) } },
        rows: {},
      },
    });

    const loaded = await store.load();
    const value = loaded.overlay.fields[key]?.value;
    expect(value).toBeInstanceOf(Uint8Array);
    expect(value?.byteLength).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Case 3 forces a failed durable write inside `db.transact`, unreproduced so
// far. `shouldFail` names the exact SQL of the durable UPDATE, so the
// failure lands on the durable write itself and not on an earlier preview
// write.
// ---------------------------------------------------------------------------

class InjectedFailure extends Error {
  constructor() {
    super("injected failure: the durable UPDATE");
    this.name = "InjectedFailure";
  }
}

function failingDurableWrite(inner: AsyncSqlExecutor): AsyncSqlExecutor & { arm(): void } {
  const shouldFail = (sql: string): boolean => /UPDATE\s+_weft_client_doc/iu.test(sql);
  let armed = false;

  const run = async (statement: { readonly sql: string; readonly parameters: SqlParameters }): Promise<void> => {
    if (armed && shouldFail(statement.sql)) throw new InjectedFailure();
    return inner.run(statement);
  };

  function wrapTx(tx: AsyncSqlTransaction): AsyncSqlTransaction {
    return {
      all: <Decoded>(statement: SqlStatement<Decoded>) => tx.all(statement),
      get: <Decoded>(statement: SqlStatement<Decoded>) => tx.get(statement),
      run: async (statement) => {
        if (armed && shouldFail(statement.sql)) throw new InjectedFailure();
        return tx.run(statement);
      },
      transaction: (body) => tx.transaction((nested) => body(wrapTx(nested))),
    };
  }

  return {
    all: <Decoded>(statement: SqlStatement<Decoded>) => inner.all(statement),
    get: <Decoded>(statement: SqlStatement<Decoded>) => inner.get(statement),
    run,
    transaction: (body) => inner.transaction((tx) => body(wrapTx(tx))),
    arm: () => {
      armed = true;
    },
  };
}

async function durableWriteFailureThrough(executor: AsyncSqlExecutor & { arm(): void }): Promise<unknown> {
  const db = await openItemsDatabase(executor);
  executor.arm();
  let caught: unknown;
  await db
    .transact(async (tx) => tx.create("items", { title: "note", body: "b" }))
    .catch((error: unknown) => {
      caught = error;
    });
  await db.close().catch(() => undefined);
  return caught;
}

describe("a failed durable write inside db.transact", () => {
  it("over node:sqlite, surfaces the real error (control)", async () => {
    const executor = failingDurableWrite(asyncSqlExecutor(openSqliteExecutor(":memory:")));
    const caught = await durableWriteFailureThrough(executor);
    expect(caught).toBeInstanceOf(InjectedFailure);
  });

  it("over wa-sqlite, surfaces the real error rather than a JSON parse failure", async () => {
    const executor = failingDurableWrite(await waExecutor());
    const caught = await durableWriteFailureThrough(executor);
    expect(caught).toBeInstanceOf(InjectedFailure);
  });
});

// ---------------------------------------------------------------------------
// Case 4 opens, over wa-sqlite, a database created before
// `_weft_present_<field>` existed: the real `ALTER TABLE ADD COLUMN` plus
// same-transaction backfill path in `installClientSchema`.
// ---------------------------------------------------------------------------

const presenceDefinition = defineSchema({
  items: S.collection({ title: S.string(), tag: S.string({ nullable: true }) }),
});

type PresenceShape = {
  readonly items: { readonly row: { readonly title: string; readonly tag: string | null | undefined } };
};

/** `generateClientDdl`'s shape for this table before `_weft_present_<field>` existed. */
const PRE_PRESENCE_DDL = `
CREATE TABLE "items" (
  "_weft_row_uid" TEXT NOT NULL,
  "title" TEXT,
  "tag" TEXT,
  "_weft_relay_title" BLOB,
  "_weft_relay_hlc_title" TEXT,
  "_weft_relay_tag" BLOB,
  "_weft_relay_hlc_tag" TEXT,
  "_weft_relay_liveness_state" TEXT CHECK ("_weft_relay_liveness_state" IS NULL OR "_weft_relay_liveness_state" IN ('live','deleted')),
  "_weft_relay_liveness_hlc" TEXT,
  "_weft_row_server_seq" INTEGER,
  "_weft_tombstone_seq" INTEGER,
  "_weft_rev" INTEGER NOT NULL DEFAULT 0,
  "_weft_dirty" INTEGER NOT NULL DEFAULT 0,
  "_weft_liveness_state" TEXT NOT NULL DEFAULT 'live' CHECK ("_weft_liveness_state" IN ('live','deleted')),
  "_weft_deleted_hlc" TEXT,
  PRIMARY KEY ("_weft_row_uid")
);
`;

describe("opening a database created before _weft_present_<field> existed, over wa-sqlite", () => {
  it("backfills a stored value as present, and a pre-existing stored NULL as absent", async () => {
    const executor = await waExecutor();
    await executor.run({ sql: PRE_PRESENCE_DDL, parameters: [] });
    await executor.run({
      sql: `INSERT INTO "items" (_weft_row_uid, title, tag) VALUES (?, ?, ?)`,
      parameters: ["row-a", "Has Title", null],
    });
    await executor.run({
      sql: `INSERT INTO "items" (_weft_row_uid, title, tag) VALUES (?, ?, ?)`,
      parameters: ["row-b", "Has Title Too", "value"],
    });

    // The real migration path: `sqlite()` runs `installClientSchema` before
    // the store's first `load()`.
    const client = configureClient<PresenceShape>({
      schema: (scopeId) => buildSchemaDescriptor(presenceDefinition, { scopeId }),
      storage: sqlite({ executor, definition: presenceDefinition, relay: silentRelay }),
      namespace: `wasqlite-client-${crypto.randomUUID()}`,
    });
    const db = await client.open("scope-1");
    await db.start();

    const rows = await db.query.once(
      reactiveSqlQuery({
        tableName: ITEMS,
        query: {
          sql: `SELECT _weft_row_uid FROM "items" WHERE ${LIVENESS_STATE_COLUMN} = 'live' ORDER BY _weft_row_uid`,
          parameters: [],
        },
      }),
    );
    expect(rows.map((row) => row.rowUid)).toEqual(["row-a", "row-b"]);
    // A pre-existing NULL predates the presence column: unrecoverably ABSENT.
    expect(rows[0]?.fields.has("tag" as never)).toBe(false);
    // A pre-existing non-null value backfills to PRESENT.
    expect(rows[1]?.fields.get("tag" as never)).toBe("value");

    await db.close();
  });
});
