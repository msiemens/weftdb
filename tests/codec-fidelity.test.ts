/**
 * §2.10 Codec fidelity across field codec and store boundaries.
 */

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import fc from "fast-check";
import { Temporal } from "@js-temporal/polyfill";
import factory from "wa-sqlite/dist/wa-sqlite.mjs";
import { Factory } from "wa-sqlite";

import {
  adoptWaSqlite,
  waSqliteExecutor,
  type WaSqliteApi,
} from "../packages/weftdb/src/client/storage/wasm-sqlite.ts";
import {
  installFrameworkSchema,
  reconcileClientSchema,
  SqliteClientStore,
} from "../packages/weftdb/src/client/persistence/sqlite.ts";
import {
  applyMaterializationBatch,
  buildMaterializationBatch,
} from "../packages/weftdb/src/client/persistence/materialize.ts";
import { configureClient, sqlite, type RelayTransport } from "../packages/weftdb/src/client/index.ts";
import { LIVENESS_STATE_COLUMN, reactiveSqlQuery } from "../packages/weftdb/src/client/query/index.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import { decodeHlc, encodeHlc } from "../packages/weftdb/src/shared/codec/hlc.ts";
import { asyncSqlExecutor, type AsyncSqlExecutor } from "../packages/weftdb/src/shared/sql/executor.ts";
import { buildSchemaDescriptor, codecForToken } from "../packages/weftdb/src/codegen/runtime.ts";
import { defineSchema, identityOf, S } from "../packages/weftdb/src/codegen/dsl.ts";
import { fieldKeyOf, rowKeyOf, type ClientDurableState } from "../packages/weftdb/src/core/client/index.ts";
import type {
  CreatorRowSeq,
  FieldName,
  Hlc,
  RelaySeq,
  ScopeId,
  TableName,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";
import { CLIENT_IDS, TABLE, encodeRowUid, initialDurableState } from "./world/world.fixtures.ts";

const resolver = createRequire(import.meta.url);

let sqlite3: WaSqliteApi;

beforeAll(async () => {
  const binary = readFileSync(resolver.resolve("wa-sqlite/dist/wa-sqlite.wasm"));
  sqlite3 = adoptWaSqlite(Factory(await factory({ wasmBinary: binary })));
});

const NUL = String.fromCharCode(0);

/** Strings that have been mishandled at a boundary, plus their neighbours. */
const STRINGS: readonly string[] = [
  "",
  " ",
  "\t\n\r",
  "a",
  NUL,
  `a${NUL}b`,
  `${NUL}${NUL}`,
  `trailing${NUL}`,
  `${NUL}leading`,
  "héllo wörld",
  "\u{1F600}",
  "quote\"and'apostrophe",
  "back\\slash",
  "line\nbreak",
  "null",
  "undefined",
  "0",
  "[]",
  "x".repeat(10_000),
];

const NUMBERS: readonly number[] = [
  0,
  1,
  -1,
  0.5,
  -0.5,
  1.7976931348623157e308,
  5e-324,
  Number.MAX_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER,
];

const JSON_VALUES: readonly unknown[] = [
  null,
  true,
  false,
  0,
  "",
  [],
  {},
  { a: 1 },
  { "": "" },
  [null, 0, "", false],
  { nested: { deep: [1, "two", null] } },
  { [`key${NUL}`]: `value${NUL}` },
  { "\u{1F600}": "\u{1F600}" },
];

// ===========================================================================
// The codec boundary
// ===========================================================================

const codecSchema = defineSchema({
  values: S.collection({
    text: S.string(),
    count: S.number(),
    flag: S.boolean(),
    payload: S.json(),
    body: S.string({ merge: "diff3" }),
    when: S.date(),
  }),
});

function codecFor(field: string) {
  const declared = codecSchema.collections["values"]?.fields[field];
  if (declared === undefined) throw new Error(`no field ${field}`);
  const identity = identityOf(field, declared);
  const descriptor = buildSchemaDescriptor(codecSchema, { scopeId: "scope-1" as ScopeId });
  const table = descriptor.tables.find((t) => String(t.table) === "values");
  const found = table?.fields.find((f) => String(f.field) === identity);
  if (found === undefined) throw new Error(`no field ${field}`);
  return found.codec;
}

describe("a field codec returns exactly what it was given", () => {
  it.each(STRINGS.map((value, index) => [index, value] as const))("json codec, string %i", (_index, value) => {
    const codec = codecFor("text");
    expect(codec.decode(codec.encode(value))).toBe(value);
  });

  it.each(STRINGS.map((value, index) => [index, value] as const))("diff3 codec, string %i", (_index, value) => {
    const codec = codecFor("body");
    expect(codec.decode(codec.encode(value))).toBe(value);
  });

  it.each(NUMBERS.map((value, index) => [index, value] as const))("json codec, number %i", (_index, value) => {
    const codec = codecFor("count");
    expect(codec.decode(codec.encode(value))).toBe(value);
  });

  it.each([true, false])("json codec, boolean %s", (value) => {
    const codec = codecFor("flag");
    expect(codec.decode(codec.encode(value))).toBe(value);
  });

  it.each(JSON_VALUES.map((value, index) => [index, value] as const))("json codec, value %i", (_index, value) => {
    const codec = codecFor("payload");
    expect(codec.decode(codec.encode(value))).toEqual(value);
  });

  /**
   * §2.8. A writer id is arbitrary text and is the last field, so a dot or a
   * NUL inside one has nothing to break: everything past the second dot is the
   * id. The counter and wall clock are digit runs of any width.
   */
  it.each(STRINGS.map((value, index) => [index, value] as const))("hlc, writer id %i", (_index, writerId) => {
    const hlc = { wallMs: 1798963200123, logicalCounter: 7, writerId: writerId as WriterId };

    expect(decodeHlc(encodeHlc(hlc))).toEqual(hlc);
  });

  it.each([
    [0, 0],
    [1, 1],
    [9, 99999],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  ])("hlc, wallMs %i counter %i", (wallMs, logicalCounter) => {
    const hlc = { wallMs, logicalCounter, writerId: "w-1" as WriterId };

    expect(decodeHlc(encodeHlc(hlc))).toEqual(hlc);
  });

  it("encodes one hlc to one string, whatever order the object was built in", () => {
    const a = { wallMs: 1, logicalCounter: 2, writerId: "w-1" as WriterId };
    const b = { writerId: "w-1" as WriterId, logicalCounter: 2, wallMs: 1 };

    expect(encodeHlc(b)).toBe(encodeHlc(a));
    // What `JSON.stringify` could not promise: the encoding is a property of
    // the value, not of how the value was constructed.
    expect(JSON.stringify(b)).not.toBe(JSON.stringify(a));
  });

  it("refuses text that is not an encoded hlc", () => {
    expect(() => decodeHlc("1.2")).toThrow(/two dots/u);
    expect(() => decodeHlc("x.2.w-1")).toThrow(/digit runs/u);
  });
});

/** §2.10 Fidelity per JSON's value representation. */
function withoutNegativeZero(value: unknown): unknown {
  if (typeof value === "number") return Object.is(value, -0) ? 0 : value;
  if (Array.isArray(value)) return value.map(withoutNegativeZero);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withoutNegativeZero(entry)]));
  }
  return value;
}

describe("a field codec round-trips arbitrary values (fast-check)", () => {
  it("string codec", () => {
    const codec = codecFor("text");
    fc.assert(
      fc.property(fc.string(), (value) => {
        expect(codec.decode(codec.encode(value))).toBe(value);
      }),
      { numRuns: 200 },
    );
  });

  it("number codec", () => {
    const codec = codecFor("count");
    fc.assert(
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true }).filter((value) => !Object.is(value, -0)),
        (value) => {
          expect(codec.decode(codec.encode(value))).toBe(value);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("boolean codec", () => {
    const codec = codecFor("flag");
    fc.assert(
      fc.property(fc.boolean(), (value) => {
        expect(codec.decode(codec.encode(value))).toBe(value);
      }),
      { numRuns: 200 },
    );
  });

  it("json codec", () => {
    const codec = codecFor("payload");
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        expect(codec.decode(codec.encode(value))).toEqual(withoutNegativeZero(value));
      }),
      { numRuns: 200 },
    );
  });

  it("date codec round-trips an arbitrary instant, decoded as a Temporal.Instant", () => {
    const codec = codecFor("when");
    fc.assert(
      fc.property(fc.integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 }), (epochMs) => {
        const instant = Temporal.Instant.fromEpochMilliseconds(epochMs);
        const decoded = codec.decode(codec.encode(instant));
        expect(decoded instanceof Temporal.Instant).toBe(true);
        expect((decoded as Temporal.Instant).equals(instant)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });
});

// ===========================================================================
// §7.3 Materialization boundary codec mismatches
// ===========================================================================

describe("applyMaterializationBatch on a cross-codec decode failure (§7.3)", () => {
  const crossDefinition = defineSchema({
    values: S.collection({ count: S.number() }),
  });
  const crossSchema = buildSchemaDescriptor(crossDefinition, { scopeId: "scope-1" as ScopeId });
  const crossTable = "values" as TableName;

  it("writes SQL NULL and clears presence for bytes encoded under a different declared codec token, without throwing", async () => {
    const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
    await installFrameworkSchema(executor);
    const durable = initialDurableState(CLIENT_IDS[0]);
    await reconcileClientSchema(executor, crossDefinition, crossSchema, durable);

    const countField = crossDefinition.collections["values"]?.fields["count"];
    if (countField === undefined) throw new Error("fixture: values.count is not declared");
    const identity = identityOf("count", countField) as FieldName;
    const rowUid = encodeRowUid("w-1" as WriterId, 1 as CreatorRowSeq);
    const hlc: Hlc = { wallMs: 1, logicalCounter: 1, writerId: "w-remote" as WriterId };
    const address = { table: crossTable, rowUid, field: identity };

    const dateBytes = codecForToken("date").encode(Temporal.Now.instant());

    const previous: ClientDurableState = durable;
    const next: ClientDurableState = {
      ...durable,
      shadow: {
        ...durable.shadow,
        rows: {
          ...durable.shadow.rows,
          [rowKeyOf({ table: crossTable, rowUid })]: {
            table: crossTable,
            rowUid,
            scopeId: "scope-1" as ScopeId,
            liveness: { state: "live", hlc },
            relaySeq: 1 as RelaySeq,
          },
        },
        fields: {
          ...durable.shadow.fields,
          [fieldKeyOf(address)]: {
            ...address,
            scopeId: "scope-1" as ScopeId,
            value: dateBytes,
            hlc,
            relaySeq: 1 as RelaySeq,
          },
        },
      },
    };

    const batch = buildMaterializationBatch(crossSchema, previous, next);
    await expect(
      executor.transaction(async (tx) => {
        await applyMaterializationBatch(tx, crossSchema, batch);
      }),
    ).resolves.toBeUndefined();

    const row = await executor.get({
      sql: `SELECT count, _weft_present_count FROM "values" WHERE _weft_row_uid = ?`,
      parameters: [String(rowUid)],
      decode: (raw) => raw,
    });
    expect(row?.["count"]).toBeNull();
    expect(row?.["_weft_present_count"]).toBe(0);
  });
});

// ===========================================================================
// Store boundary
// ===========================================================================

async function nodeExecutor(): Promise<AsyncSqlExecutor> {
  return asyncSqlExecutor(openSqliteExecutor(":memory:"));
}

async function waExecutor(): Promise<AsyncSqlExecutor> {
  return waSqliteExecutor(sqlite3, await sqlite3.open_v2(":memory:"));
}

const DRIVERS: readonly (readonly [string, () => Promise<AsyncSqlExecutor>])[] = [
  ["node:sqlite", nodeExecutor],
  ["wa-sqlite", waExecutor],
];

/** §3.21 Valid field byte values. */
const BYTE_VALUES: readonly Uint8Array[] = [
  new Uint8Array([0]),
  new Uint8Array([0, 0, 0]),
  new Uint8Array([0xff]),
  new Uint8Array(Array.from({ length: 256 }, (_, i) => i)),
  new TextEncoder().encode("héllo \u{1F600}"),
  new TextEncoder().encode(`embedded${NUL}nul`),
  new Uint8Array(4096).fill(0x41),
];

/** Field names that make a joined key awkward. §2.6 separates with NUL. */
const FIELD_NAMES: readonly string[] = ["title", "with space", "with'quote", "\u{1F600}", "x".repeat(500)];

// ===========================================================================
// The domain projection, against both drivers. Domain columns are TEXT, so
// they carry the exposure `9f69a98` removed from the store's key columns.
// ===========================================================================

const domainDefinition = defineSchema({
  items: S.collection({ title: S.string() }),
});

type DomainShape = { readonly items: { readonly row: { readonly title: string } } };

const silentRelay: RelayTransport = () => ({
  send: () => Promise.resolve(),
  subscribe: () => () => undefined,
});

const liveItems = reactiveSqlQuery({
  tableName: "items" as TableName,
  query: { sql: `SELECT _weft_row_uid FROM "items" WHERE ${LIVENESS_STATE_COLUMN} = 'live'`, parameters: [] },
});

/** Domain columns are TEXT, and SQLite text is a C string; see the skipped case below. */
const DOMAIN_STRINGS: readonly string[] = STRINGS.filter((value) => !value.includes(NUL));

describe.each(DRIVERS)("a domain string field survives the round trip, over %s", (_name, makeExecutor) => {
  /**
   * §2.12 accepts a local write rather than refusing it, and §2.10 puts no
   * restriction on a string's bytes, so this should hold for every string.
   * It does not: a NUL-bearing value reaches wa-sqlite's text guard and the
   * commit is abandoned, while `node:sqlite` stores it. Unskip once the
   * domain projection stops binding protocol values as SQL text.
   */
  it.skip("round-trips a domain string containing NUL, on every driver", () => {});

  it.each(DOMAIN_STRINGS.map((value, index) => [index, value] as const))(
    "round-trips domain string %i",
    async (_index, value) => {
      const client = configureClient<DomainShape>({
        schema: (scopeId) => buildSchemaDescriptor(domainDefinition, { scopeId }),
        storage: sqlite({ executor: await makeExecutor(), definition: domainDefinition, relay: silentRelay }),
        namespace: `codec-fidelity-${crypto.randomUUID()}`,
      });
      const db = await client.open("scope-1");
      await db.start();

      await db.create("items", { title: value });
      const rows = await db.query.once(liveItems);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.fields.get("title" as FieldName)).toBe(value);

      await db.close();
    },
  );
});

describe.each(DRIVERS)("the client store returns what it was given, over %s", (_name, makeExecutor) => {
  async function freshStore(): Promise<SqliteClientStore> {
    const executor = await makeExecutor();
    await installFrameworkSchema(executor);
    return new SqliteClientStore(executor);
  }

  it.each(BYTE_VALUES.map((value, index) => [index, value] as const))(
    "round-trips overlay field value %i",
    async (_index, value) => {
      const store = await freshStore();
      const rowUid = encodeRowUid("w-1" as WriterId, 1 as CreatorRowSeq);
      const field = "title" as FieldName;
      const key = fieldKeyOf({ table: TABLE, rowUid, field });

      await store.bootstrap({
        ...initialDurableState(CLIENT_IDS[0]),
        overlay: { fields: { [key]: { table: TABLE, rowUid, field, value } }, rows: {} },
      });

      const loaded = await store.load();
      expect(loaded.overlay.fields[key]?.value).toEqual(value);
    },
  );

  it.each(FIELD_NAMES.map((name, index) => [index, name] as const))(
    "round-trips a key built from field name %i",
    async (_index, name) => {
      const store = await freshStore();
      const rowUid = encodeRowUid("w-1" as WriterId, 1 as CreatorRowSeq);
      const field = name as FieldName;
      const key = fieldKeyOf({ table: TABLE, rowUid, field });

      await store.bootstrap({
        ...initialDurableState(CLIENT_IDS[0]),
        overlay: {
          fields: { [key]: { table: TABLE, rowUid, field, value: new TextEncoder().encode("v") } },
          rows: {},
        },
      });

      const loaded = await store.load();
      expect(Object.keys(loaded.overlay.fields)).toEqual([key]);
      expect(loaded.overlay.fields[key]?.field).toBe(field);
    },
  );

  /**
   * §2.6: a field name holding a NUL is not reachable through the schema DSL,
   * so a driver may refuse it. What neither may do is keep a truncated prefix,
   * which is how `9f69a98` lost every key past its first separator.
   */
  it("either round-trips a NUL-bearing field name or refuses it, never truncates", async () => {
    const store = await freshStore();
    const rowUid = encodeRowUid("w-1" as WriterId, 1 as CreatorRowSeq);
    const field = `with${NUL}nul` as FieldName;
    const key = fieldKeyOf({ table: TABLE, rowUid, field });

    const refusal = await store
      .bootstrap({
        ...initialDurableState(CLIENT_IDS[0]),
        overlay: {
          fields: { [key]: { table: TABLE, rowUid, field, value: new TextEncoder().encode("v") } },
          rows: {},
        },
      })
      .then(
        () => null,
        (error: unknown) => (error instanceof Error ? error.message : JSON.stringify(error)),
      );

    if (refusal !== null) {
      expect(refusal).toContain("NUL");
      return;
    }
    const loaded = await store.load();
    expect(Object.keys(loaded.overlay.fields)).toEqual([key]);
    expect(loaded.overlay.fields[key]?.field).toBe(field);
  });

  it("keeps two keys distinct that agree on everything before the first NUL", async () => {
    const store = await freshStore();
    const rowUid = encodeRowUid("w-1" as WriterId, 1 as CreatorRowSeq);
    const first = "title" as FieldName;
    const second = "body" as FieldName;
    const keyA = fieldKeyOf({ table: TABLE, rowUid, field: first });
    const keyB = fieldKeyOf({ table: TABLE, rowUid, field: second });
    const encoder = new TextEncoder();

    await store.bootstrap({
      ...initialDurableState(CLIENT_IDS[0]),
      overlay: {
        fields: {
          [keyA]: { table: TABLE, rowUid, field: first, value: encoder.encode("A") },
          [keyB]: { table: TABLE, rowUid, field: second, value: encoder.encode("B") },
        },
        rows: {},
      },
    });

    const loaded = await store.load();
    expect(Object.keys(loaded.overlay.fields).sort()).toEqual([keyA, keyB].sort());
    expect(loaded.overlay.fields[keyA]?.value).toEqual(encoder.encode("A"));
    expect(loaded.overlay.fields[keyB]?.value).toEqual(encoder.encode("B"));
  });
});
