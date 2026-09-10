/**
 * `SqliteClientStore` and materialization writes against `node:sqlite` via
 * `asyncSqlExecutor`: the port this store is built on, so no WASM.
 */

import { describe, expect, it } from "vitest";

import { asyncSqlExecutor } from "../../shared/sql/executor.ts";
import { openSqliteExecutor } from "../../relay/storage/node-sqlite.ts";
import { defineSchema, identityOf, S } from "../../codegen/dsl.ts";
import { buildSchemaDescriptor } from "../../codegen/runtime.ts";
import { isRevisionConflict, RevisionConflictError } from "./index.ts";
import { applyMaterializationBatch, buildMaterializationBatch, createMaterializationHook } from "./materialize.ts";
import { installFrameworkSchema, reconcileClientSchema, SqliteClientStore } from "./sqlite.ts";
import { fieldKeyOf, rowKeyOf } from "../../core/client/index.ts";
import type { ClientDurableState, PendingTransaction } from "../../core/client/index.ts";
import {
  ALL_FIELDS,
  CLIENT_IDS,
  SCOPE_ID,
  TABLE,
  canonical,
  initialDurableState,
  encodeRowUid,
} from "../../../../../tests/world/world.fixtures.ts";
import type {
  CanonicalBytes,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  FieldName,
  Hlc,
  RelaySeq,
  Revision,
  RowUid,
  TxnId,
  WriterId,
} from "../../core/protocol/index.ts";
import { WEFT_PROTOCOL_VERSION } from "../../core/protocol/index.ts";

const schema = defineSchema({
  [TABLE]: S.collection({
    // `id` is an ordinary LWW domain field. Protocol identity is `_weft_row_uid`.
    id: S.string(),
    title: S.string(),
    tag: S.string({ nullable: true }),
    body: S.string({ merge: "diff3" }),
  }),
});

const generated = buildSchemaDescriptor(schema, { scopeId: SCOPE_ID });

function freshStore() {
  const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
  return { executor };
}

async function setUp() {
  const { executor } = freshStore();
  await installFrameworkSchema(executor);
  await reconcileClientSchema(executor, schema, generated, initialDurableState(CLIENT_IDS[0]));
  const store = new SqliteClientStore(executor);
  return { executor, store };
}

function hlc(wallMs: number, writerId: WriterId): Hlc {
  return { wallMs, logicalCounter: 0, writerId };
}

describe("SqliteClientStore", () => {
  it("load() before bootstrap fails rather than inventing a state", async () => {
    const { store } = await setUp();
    await expect(store.load()).rejects.toThrow(/bootstrap/);
  });

  it("load() reports doc_json corruption by name, not a bare JSON.parse crash", async () => {
    const { executor, store } = await setUp();
    await store.bootstrap(initialDurableState(CLIENT_IDS[0]));
    await executor.run({ sql: `UPDATE _weft_client_doc SET doc_json = '' WHERE id = 1`, parameters: [] });
    const attempt = store.load();
    await expect(attempt).rejects.toThrow(/doc_json/);
    await expect(attempt).rejects.toSatisfy((error: unknown) => (error as Error).cause instanceof SyntaxError);
  });

  it("bootstrap then load round-trips durable state, including nested bytes", async () => {
    const { store } = await setUp();
    const writerId = "w-1" as WriterId;
    const rowUid = encodeRowUid(writerId, 1 as CreatorRowSeq);
    const initial: ClientDurableState = {
      ...initialDurableState(CLIENT_IDS[0]),
      overlay: {
        fields: {
          [fieldKeyOf({ table: TABLE, rowUid, field: ALL_FIELDS[0] })]: {
            table: TABLE,
            rowUid,
            field: ALL_FIELDS[0],
            value: canonical("hello world"),
          },
        },
        rows: {
          [rowKeyOf({ table: TABLE, rowUid })]: { table: TABLE, rowUid, liveness: "live" },
        },
      },
    };

    await store.bootstrap(initial);
    const loaded = await store.load();
    expect(loaded).toEqual(initial);
    // Round-trip must be a Uint8Array. JSON would decode as an
    // array-of-numbers.
    const loadedValue = loaded.overlay.fields[fieldKeyOf({ table: TABLE, rowUid, field: ALL_FIELDS[0] })]?.value;
    expect(loadedValue).toBeInstanceOf(Uint8Array);
  });

  it("binds a map key as a blob, because a key holds NUL and SQLite text stops there", async () => {
    const { executor, store } = await setUp();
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

    // Read the stored key back as raw SQL. A text bind would have been
    // truncated at the first separator by any driver that treats text as a
    // C string, so the column must hold every byte the key has.
    const stored = await executor.all({
      sql: `SELECT key FROM _weft_client_overlay_field`,
      parameters: [],
      decode: (row) => row["key"],
    });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(stored[0] as Uint8Array)).toBe(key);
  });

  it("round-trips §3.11's per-writer acknowledgement map, retired entries included", async () => {
    const { store } = await setUp();
    const current = "w-next" as WriterId;
    const retired = "w-old" as WriterId;
    const initial: ClientDurableState = {
      ...initialDurableState(CLIENT_IDS[0]),
      writerId: current,
      receiptAckSeqs: {
        [String(current)]: 3 as DeviceTxnSeq,
        [String(retired)]: 7 as DeviceTxnSeq,
      },
    };

    await store.bootstrap(initial);
    const loaded = await store.load();

    // §3.11's map lives in the JSON document, so a shape change needs no
    // storage change. Asserted rather than assumed: the codec's `$bin` walk
    // rewrites objects, and a keyed map is the shape it rewrites.
    expect(loaded.receiptAckSeqs).toEqual(initial.receiptAckSeqs);
    expect(Number(loaded.receiptAckSeqs[String(retired)])).toBe(7);
  });

  it("commit() advances the stored revision and is visible to the next load()", async () => {
    const { store } = await setUp();
    const initial = initialDurableState(CLIENT_IDS[0]);
    await store.bootstrap(initial);

    const next: ClientDurableState = { ...initial, revision: 1 as Revision, resyncRequired: true };
    await store.commit(initial.revision, next);

    const loaded = await store.load();
    expect(loaded.revision).toBe(1);
    expect(loaded.resyncRequired).toBe(true);
  });

  it("commit() throws a revision conflict when the stored revision has moved on", async () => {
    const { store } = await setUp();
    const initial = initialDurableState(CLIENT_IDS[0]);
    await store.bootstrap(initial);

    const first: ClientDurableState = { ...initial, revision: 1 as Revision };
    await store.commit(initial.revision, first);

    const second: ClientDurableState = { ...initial, revision: 2 as Revision };
    const attempt = store.commit(initial.revision, second);
    await expect(attempt).rejects.toBeInstanceOf(RevisionConflictError);
    await expect(attempt.catch((error: unknown) => error)).resolves.toSatisfy((error: unknown) =>
      isRevisionConflict(error),
    );

    // Rejected commit must not have touched stored state.
    expect((await store.load()).revision).toBe(1);
  });

  it("domainTransaction().run() calling store.commit() inside it does not deadlock", async () => {
    const { store } = await setUp();
    const initial = initialDurableState(CLIENT_IDS[0]);
    await store.bootstrap(initial);

    const next: ClientDurableState = { ...initial, revision: 1 as Revision };
    const result = await store.domainTransaction().run(async () => {
      await store.commit(initial.revision, next);
      return "done";
    });

    expect(result).toBe("done");
    expect((await store.load()).revision).toBe(1);
  }, 5_000);

  it("a failed commit inside domainTransaction().run() rolls back and leaves the store untouched", async () => {
    const { store } = await setUp();
    const initial = initialDurableState(CLIENT_IDS[0]);
    await store.bootstrap(initial);

    const stale: ClientDurableState = { ...initial, revision: 99 as Revision };
    await expect(
      store.domainTransaction().run(async () => {
        await store.commit(1 as Revision /* wrong expected revision */, stale);
      }),
    ).rejects.toBeInstanceOf(RevisionConflictError);

    expect((await store.load()).revision).toBe(initial.revision);
  }, 5_000);

  it("a rolled-back domainTransaction().run() puts the diff base back", async () => {
    const { store } = await setUp();
    const initial = initialDurableState(CLIENT_IDS[0]);
    await store.bootstrap(initial);

    const writerId = "w-2" as WriterId;
    const rowUid = encodeRowUid(writerId, 1 as CreatorRowSeq);
    const withOverlay: ClientDurableState = {
      ...initial,
      revision: 1 as Revision,
      overlay: {
        fields: {
          [fieldKeyOf({ table: TABLE, rowUid, field: ALL_FIELDS[0] })]: {
            table: TABLE,
            rowUid,
            field: ALL_FIELDS[0],
            value: canonical("rolled back"),
          },
        },
        rows: { [rowKeyOf({ table: TABLE, rowUid })]: { table: TABLE, rowUid, liveness: "live" } },
      },
    };

    await expect(
      store.domainTransaction().run(async () => {
        await store.commit(initial.revision, withOverlay);
        throw new Error("the domain write failed");
      }),
    ).rejects.toThrow("the domain write failed");

    // The rollback took those overlay rows with it. Committing the same
    // entries again must write them, not skip them as already stored.
    await store.commit(initial.revision, withOverlay);
    expect(await store.load()).toEqual(withOverlay);
  }, 5_000);
});

// ---------------------------------------------------------------------------
// Materialization
// ---------------------------------------------------------------------------

/** Wire identity for a schema field per §7.3. */
function identityFor(localName: string): FieldName {
  const declared = schema.collections[String(TABLE)]?.fields[localName];
  if (declared === undefined) throw new Error(`fixture: ${String(TABLE)}.${localName} is not declared`);
  return identityOf(localName, declared) as FieldName;
}

const WRITER = "w-mat" as WriterId;
const ROW_UID: RowUid = encodeRowUid(WRITER, 1 as CreatorRowSeq);
const TITLE_FIELD = identityFor("title");
const BODY_FIELD = identityFor("body"); // diff3, but still the JSON string codec (§7.3)
const ID_FIELD = identityFor("id");

/** Canonical field bytes per §7.3. */
function fieldValue(_field: (typeof ALL_FIELDS)[number], value: string): CanonicalBytes {
  return canonical(value);
}

function overlayField(field: (typeof ALL_FIELDS)[number], value: string) {
  return { table: TABLE, rowUid: ROW_UID, field, value: fieldValue(field, value) };
}

const overlayRowLive = { table: TABLE, rowUid: ROW_UID, liveness: "live" as const };

/** Pending txn whose current attempt creates the row and sets id/title/body. */
function pendingCreate(nowMs: number, values: { readonly title: string; readonly body: string }): PendingTransaction {
  const stamp = hlc(nowMs, WRITER);
  // Diff consults only kind/address/hlc (`ownedDeleteHlc`/`openLocalKeys`),
  // so every `set` is a plain `lww` op regardless of declared merge mode.
  const set = (field: (typeof ALL_FIELDS)[number], value: string) => ({
    kind: "set" as const,
    table: TABLE,
    rowUid: ROW_UID,
    field,
    value: fieldValue(field, value),
    hlc: stamp,
    mode: "lww" as const,
  });
  const ops = [
    { kind: "create" as const, table: TABLE, rowUid: ROW_UID, creatorRowSeq: 1 as CreatorRowSeq, hlc: stamp },
    set(ID_FIELD, String(ROW_UID)),
    set(TITLE_FIELD, values.title),
    set(BODY_FIELD, values.body),
  ];
  return {
    localTxnRecordId: "ltr:1" as PendingTransaction["localTxnRecordId"],
    logicalIntentId: "intent:1" as PendingTransaction["logicalIntentId"],
    writerId: WRITER,
    deviceTxnSeq: 1 as DeviceTxnSeq,
    txnId: "txn:1" as TxnId,
    attempts: [
      {
        attemptNo: 0 as PendingTransaction["attempts"][number]["attemptNo"],
        semanticBody: {
          protocolVersion: WEFT_PROTOCOL_VERSION,
          writerId: WRITER,
          deviceTxnSeq: 1 as DeviceTxnSeq,
          txnId: "txn:1" as TxnId,
          attemptNo: 0 as PendingTransaction["attempts"][number]["attemptNo"],
          authoredEpoch: "E1" as Epoch,
          kind: "mutation",
          ops,
        },
        attemptHash: "h:1" as PendingTransaction["attempts"][number]["attemptHash"],
      },
    ],
    slotState: {
      kind: "unprocessed",
      currentAttemptNo: 0 as PendingTransaction["attempts"][number]["attemptNo"],
      latestEvaluatedAttemptNo: null,
    },
    opMetadata: [],
    rebaseAttempts: 0,
    skewAttempts: 0,
    recoveryClassification: null,
    explicitlyRecovered: false,
    withdrawnTo: null,
  };
}

async function domainRow(executor: ReturnType<typeof asyncSqlExecutor>, rowUid: string) {
  return executor.get({
    sql: `SELECT * FROM ${TABLE} WHERE _weft_row_uid = ?`,
    parameters: [rowUid],
    decode: (row) => row,
  });
}

describe("materialization diff", () => {
  it("an unsettled local create+set is visible optimistically in the domain columns", async () => {
    const { executor, store } = await setUp();
    const initial = initialDurableState(CLIENT_IDS[0]);
    await store.bootstrap(initial);

    const txn = pendingCreate(1_000, { title: "Local Title", body: "Local Body" });
    const next: ClientDurableState = {
      ...initial,
      revision: 1 as Revision,
      pendingTransactions: { [txn.localTxnRecordId]: txn },
      overlay: {
        fields: {
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: ID_FIELD })]: overlayField(ID_FIELD, String(ROW_UID)),
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: TITLE_FIELD })]: overlayField(TITLE_FIELD, "Local Title"),
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: BODY_FIELD })]: overlayField(BODY_FIELD, "Local Body"),
        },
        rows: { [rowKeyOf({ table: TABLE, rowUid: ROW_UID })]: overlayRowLive },
      },
    };

    await store.domainTransaction().run(async (tx) => {
      await store.commit(initial.revision, next);
      const batch = buildMaterializationBatch(generated, initial, next);
      await applyMaterializationBatch(tx, generated, batch);
    });

    const row = await domainRow(executor, String(ROW_UID));
    expect(row).toBeDefined();
    expect(row?.["title"]).toBe("Local Title");
    expect(row?.["body"]).toBe("Local Body");
    expect(row?.["_weft_liveness_state"]).toBe("live");
    expect(row?.["_weft_dirty"]).toBe(1);
    // Never admitted: shadow columns stay untouched.
    expect(row?.["_weft_relay_title"]).toBeNull();
  });

  it("finalization switches the domain column to the shadow value and clears dirty", async () => {
    const { executor, store } = await setUp();
    const initial = initialDurableState(CLIENT_IDS[0]);
    await store.bootstrap(initial);

    const txn = pendingCreate(1_000, { title: "Local Title", body: "Local Body" });
    const stamp = hlc(1_000, WRITER);
    const overlayFields = {
      [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: ID_FIELD })]: overlayField(ID_FIELD, String(ROW_UID)),
      [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: TITLE_FIELD })]: overlayField(TITLE_FIELD, "Local Title"),
      [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: BODY_FIELD })]: overlayField(BODY_FIELD, "Local Body"),
    };
    const overlayRows = { [rowKeyOf({ table: TABLE, rowUid: ROW_UID })]: overlayRowLive };
    const step1: ClientDurableState = {
      ...initial,
      revision: 1 as Revision,
      pendingTransactions: { [txn.localTxnRecordId]: txn },
      overlay: { fields: overlayFields, rows: overlayRows },
    };
    await store.domainTransaction().run(async (tx) => {
      await store.commit(initial.revision, step1);
      await applyMaterializationBatch(tx, generated, buildMaterializationBatch(generated, initial, step1));
    });

    // Transaction settled: shadow holds admitted records; overlay matches
    // shadow (`reconcileOverlay`) because nothing local owns these keys.
    const finalizedTxn: PendingTransaction = {
      ...txn,
      slotState: {
        kind: "terminal_finalized",
        terminalAttemptNo: 0 as PendingTransaction["attempts"][number]["attemptNo"],
        receipt: {
          scopeId: SCOPE_ID,
          writerId: WRITER,
          deviceTxnSeq: 1 as DeviceTxnSeq,
          txnId: "txn:1" as TxnId,
          attemptNo: 0 as PendingTransaction["attempts"][number]["attemptNo"],
          attemptHash: "h:1" as PendingTransaction["attempts"][number]["attemptHash"],
          outcomeEpoch: "E1" as Epoch,
          terminal: true,
          outcome: { kind: "committed", changedCurrentState: true, opDispositions: [] },
          outcomeRelaySeq: 1 as RelaySeq,
        },
      },
    };
    const shadowFieldRecord = (field: (typeof ALL_FIELDS)[number], value: string) => ({
      table: TABLE,
      rowUid: ROW_UID,
      field,
      scopeId: SCOPE_ID,
      value: fieldValue(field, value),
      hlc: stamp,
      relaySeq: 1 as RelaySeq,
    });
    const shadowFields = {
      [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: ID_FIELD })]: shadowFieldRecord(ID_FIELD, String(ROW_UID)),
      [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: TITLE_FIELD })]: shadowFieldRecord(
        TITLE_FIELD,
        "Local Title",
      ),
      [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: BODY_FIELD })]: shadowFieldRecord(BODY_FIELD, "Local Body"),
    };
    const shadowRows = {
      [rowKeyOf({ table: TABLE, rowUid: ROW_UID })]: {
        table: TABLE,
        rowUid: ROW_UID,
        scopeId: SCOPE_ID,
        liveness: { state: "live" as const, hlc: stamp },
        relaySeq: 1 as RelaySeq,
      },
    };
    const step2: ClientDurableState = {
      ...step1,
      revision: 2 as Revision,
      pendingTransactions: { [finalizedTxn.localTxnRecordId]: finalizedTxn },
      shadow: { epoch: step1.shadow.epoch, fields: shadowFields, rows: shadowRows },
      overlay: { fields: overlayFields, rows: overlayRows },
    };

    await store.domainTransaction().run(async (tx) => {
      await store.commit(step1.revision, step2);
      await applyMaterializationBatch(tx, generated, buildMaterializationBatch(generated, step1, step2));
    });

    const row = await domainRow(executor, String(ROW_UID));
    expect(row?.["title"]).toBe("Local Title");
    expect(row?.["_weft_dirty"]).toBe(0);
    expect(row?.["_weft_relay_title"]).toBeInstanceOf(Uint8Array);
    expect(row?.["_weft_row_server_seq"]).toBe(1);
  });

  it("a row purged from the shadow with no local owner is deleted from the domain table", async () => {
    const { executor, store } = await setUp();
    const initial = initialDurableState(CLIENT_IDS[0]);
    await store.bootstrap(initial);

    const stamp = hlc(1_000, WRITER);
    const shadowFieldRecord = (field: (typeof ALL_FIELDS)[number], value: string) => ({
      table: TABLE,
      rowUid: ROW_UID,
      field,
      scopeId: SCOPE_ID,
      value: fieldValue(field, value),
      hlc: stamp,
      relaySeq: 1 as RelaySeq,
    });
    const present: ClientDurableState = {
      ...initial,
      revision: 1 as Revision,
      shadow: {
        epoch: initial.shadow.epoch,
        fields: {
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: ID_FIELD })]: shadowFieldRecord(
            ID_FIELD,
            String(ROW_UID),
          ),
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: TITLE_FIELD })]: shadowFieldRecord(
            TITLE_FIELD,
            "Gone Soon",
          ),
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: BODY_FIELD })]: shadowFieldRecord(
            BODY_FIELD,
            "Gone Soon",
          ),
        },
        rows: {
          [rowKeyOf({ table: TABLE, rowUid: ROW_UID })]: {
            table: TABLE,
            rowUid: ROW_UID,
            scopeId: SCOPE_ID,
            liveness: { state: "live" as const, hlc: stamp },
            relaySeq: 1 as RelaySeq,
          },
        },
      },
      overlay: {
        fields: {
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: ID_FIELD })]: overlayField(ID_FIELD, String(ROW_UID)),
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: TITLE_FIELD })]: overlayField(TITLE_FIELD, "Gone Soon"),
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: BODY_FIELD })]: overlayField(BODY_FIELD, "Gone Soon"),
        },
        rows: { [rowKeyOf({ table: TABLE, rowUid: ROW_UID })]: overlayRowLive },
      },
    };

    await store.domainTransaction().run(async (tx) => {
      await store.commit(initial.revision, present);
      await applyMaterializationBatch(tx, generated, buildMaterializationBatch(generated, initial, present));
    });
    expect(await domainRow(executor, String(ROW_UID))).toBeDefined();

    // Snapshot / tombstone-floor purge: gone from shadow, nothing local owns it.
    const gone: ClientDurableState = {
      ...present,
      revision: 2 as Revision,
      shadow: { epoch: present.shadow.epoch, fields: {}, rows: {} },
      overlay: { fields: {}, rows: {} },
    };
    await store.domainTransaction().run(async (tx) => {
      await store.commit(present.revision, gone);
      await applyMaterializationBatch(tx, generated, buildMaterializationBatch(generated, present, gone));
    });

    expect(await domainRow(executor, String(ROW_UID))).toBeUndefined();
  });

  it("createMaterializationHook diffs then applies", async () => {
    const { executor, store } = await setUp();
    const initial = initialDurableState(CLIENT_IDS[0]);
    await store.bootstrap(initial);
    const hook = createMaterializationHook(generated);

    const txn = pendingCreate(2_000, { title: "Via Hook", body: "Via Hook" });
    const next: ClientDurableState = {
      ...initial,
      revision: 1 as Revision,
      pendingTransactions: { [txn.localTxnRecordId]: txn },
      overlay: {
        fields: {
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: ID_FIELD })]: overlayField(ID_FIELD, String(ROW_UID)),
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: TITLE_FIELD })]: overlayField(TITLE_FIELD, "Via Hook"),
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: BODY_FIELD })]: overlayField(BODY_FIELD, "Via Hook"),
        },
        rows: { [rowKeyOf({ table: TABLE, rowUid: ROW_UID })]: overlayRowLive },
      },
    };

    await store.domainTransaction().run(async (tx) => {
      await store.commit(initial.revision, next);
      await hook(tx, initial, next);
    });

    const row = await domainRow(executor, String(ROW_UID));
    expect(row?.["title"]).toBe("Via Hook");
  });

  it("writes NULL with presence 0, and never throws, for bytes that do not decode under a declared identity", async () => {
    const { executor, store } = await setUp();
    const initial = initialDurableState(CLIENT_IDS[0]);
    await store.bootstrap(initial);

    const next: ClientDurableState = {
      ...initial,
      revision: 1 as Revision,
      shadow: {
        ...initial.shadow,
        fields: {
          [fieldKeyOf({ table: TABLE, rowUid: ROW_UID, field: TITLE_FIELD })]: {
            table: TABLE,
            rowUid: ROW_UID,
            field: TITLE_FIELD,
            scopeId: SCOPE_ID,
            // Non-conformant peer bytes.
            value: new TextEncoder().encode("not json"),
            hlc: hlc(1_000, WRITER),
            relaySeq: 1 as RelaySeq,
          },
        },
        rows: {
          [rowKeyOf({ table: TABLE, rowUid: ROW_UID })]: {
            table: TABLE,
            rowUid: ROW_UID,
            scopeId: SCOPE_ID,
            liveness: { state: "live", hlc: hlc(1_000, WRITER) },
            relaySeq: 1 as RelaySeq,
          },
        },
      },
    };

    await expect(
      store.domainTransaction().run(async (tx) => {
        await store.commit(initial.revision, next);
        await applyMaterializationBatch(tx, generated, buildMaterializationBatch(generated, initial, next));
      }),
    ).resolves.not.toThrow();

    const row = await domainRow(executor, String(ROW_UID));
    expect(row?.["title"]).toBeNull();
    expect(row?.["_weft_present_title"]).toBe(0);
  });
});

describe("reconcileClientSchema migration", () => {
  it("adds and indexes a brand-new index: true field on an existing table, without throwing", async () => {
    const before = defineSchema({
      [TABLE]: S.collection({
        id: S.string(),
        title: S.string(),
        tag: S.string({ nullable: true }),
        body: S.string({ merge: "diff3" }),
      }),
    });
    // `priority` did not exist on the table `before` was installed against.
    // The column and its index both have to be new for this to exercise
    // §3's ordering: an index on a column ADD COLUMN has not run yet.
    const after = defineSchema({
      [TABLE]: S.collection({
        id: S.string(),
        title: S.string(),
        tag: S.string({ nullable: true }),
        body: S.string({ merge: "diff3" }),
        priority: S.number({ nullable: true, index: true }),
      }),
    });

    const { executor } = freshStore();
    const durable = initialDurableState(CLIENT_IDS[0]);
    await installFrameworkSchema(executor);
    await reconcileClientSchema(executor, before, buildSchemaDescriptor(before, { scopeId: SCOPE_ID }), durable);
    await expect(
      reconcileClientSchema(executor, after, buildSchemaDescriptor(after, { scopeId: SCOPE_ID }), durable),
    ).resolves.not.toThrow();

    const indexes = await executor.all({
      sql: `PRAGMA index_list(${JSON.stringify(TABLE)})`,
      parameters: [],
      decode: (row) => String(row["name"]),
    });
    expect(indexes).toContain(`${TABLE}_priority`);
  });

  it("adds a missing column and materializes it from shadow data already held under its identity", async () => {
    const before = defineSchema({ [TABLE]: S.collection({ title: S.string() }) });
    const after = defineSchema({ [TABLE]: S.collection({ title: S.string(), subtitle: S.string() }) });

    const rowUid = encodeRowUid(WRITER, 1 as CreatorRowSeq);
    const stamp = hlc(1_000, WRITER);
    const subtitleIdentity = identityOf("subtitle", after.collections[String(TABLE)].fields["subtitle"]);
    const address = { table: TABLE, rowUid, field: subtitleIdentity as FieldName };
    const durable: ClientDurableState = {
      ...initialDurableState(CLIENT_IDS[0]),
      shadow: {
        epoch: initialDurableState(CLIENT_IDS[0]).shadow.epoch,
        fields: {
          [fieldKeyOf(address)]: {
            ...address,
            scopeId: SCOPE_ID,
            value: canonical("a subtitle"),
            hlc: stamp,
            relaySeq: 1 as RelaySeq,
          },
        },
        rows: {
          [rowKeyOf({ table: TABLE, rowUid })]: {
            table: TABLE,
            rowUid,
            scopeId: SCOPE_ID,
            liveness: { state: "live", hlc: stamp },
            relaySeq: 1 as RelaySeq,
          },
        },
      },
    };

    const { executor } = freshStore();
    await installFrameworkSchema(executor);
    // Shadow bytes for undeclared field `subtitle` sit unmaterialized.
    await reconcileClientSchema(executor, before, buildSchemaDescriptor(before, { scopeId: SCOPE_ID }), durable);
    const beforeRow = await domainRow(executor, String(rowUid));
    expect(Object.keys(beforeRow ?? {})).not.toContain("subtitle");

    // Declaring the field materializes its shadow value.
    await reconcileClientSchema(executor, after, buildSchemaDescriptor(after, { scopeId: SCOPE_ID }), durable);
    const afterRow = await domainRow(executor, String(rowUid));
    expect(afterRow?.["subtitle"]).toBe("a subtitle");
    expect(afterRow?.["_weft_present_subtitle"]).toBe(1);
  });

  it("clears a column whose tracked identity changed, and does not refill it from stale shadow data", async () => {
    const before = defineSchema({ [TABLE]: S.collection({ note: S.string() }) });
    const after = defineSchema({ [TABLE]: S.collection({ note: S.number() }) });

    const rowUid = encodeRowUid(WRITER, 1 as CreatorRowSeq);
    const stamp = hlc(1_000, WRITER);
    const noteIdentity = identityOf("note", before.collections[String(TABLE)].fields["note"]);
    const address = { table: TABLE, rowUid, field: noteIdentity as FieldName };
    const durable: ClientDurableState = {
      ...initialDurableState(CLIENT_IDS[0]),
      shadow: {
        epoch: initialDurableState(CLIENT_IDS[0]).shadow.epoch,
        fields: {
          [fieldKeyOf(address)]: {
            ...address,
            scopeId: SCOPE_ID,
            value: canonical("a note"),
            hlc: stamp,
            relaySeq: 1 as RelaySeq,
          },
        },
        rows: {
          [rowKeyOf({ table: TABLE, rowUid })]: {
            table: TABLE,
            rowUid,
            scopeId: SCOPE_ID,
            liveness: { state: "live", hlc: stamp },
            relaySeq: 1 as RelaySeq,
          },
        },
      },
    };

    const { executor } = freshStore();
    await installFrameworkSchema(executor);
    await reconcileClientSchema(executor, before, buildSchemaDescriptor(before, { scopeId: SCOPE_ID }), durable);
    expect((await domainRow(executor, String(rowUid)))?.["note"]).toBe("a note");

    // Field codec changed; shadow value clears when identities don't match.
    await reconcileClientSchema(executor, after, buildSchemaDescriptor(after, { scopeId: SCOPE_ID }), durable);
    const row = await domainRow(executor, String(rowUid));
    expect(row?.["note"]).toBeNull();
    expect(row?.["_weft_present_note"]).toBe(0);
    expect(row?.["_weft_relay_note"]).toBeNull();
    expect(row?.["_weft_relay_hlc_note"]).toBeNull();
  });
});
