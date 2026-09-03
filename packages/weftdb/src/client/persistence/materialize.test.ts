/**
 * `buildMaterializationBatch`: the §2.12 domain-column rule as column writes.
 * World invariants assert the same rule over in-memory overlay; this tests
 * the writes that implement it.
 *
 * Overlay if the key is in `openLocalKeys`, else shadow. Ownership is
 * established via `authorLocalMutation` so it cannot drift from what
 * `openLocalKeys` counts.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { buildMaterializationBatch } from "./materialize.ts";
import { openLocalKeys } from "../../core/client/index.ts";
import { authorLocalMutation } from "../../core/client/index.ts";
import { fieldKeyOf, rowKeyOf } from "../../core/client/index.ts";
import type { ClientDurableState } from "../../core/client/index.ts";
import {
  ALL_FIELDS,
  CLIENT_IDS,
  SCOPE_ID,
  TABLE,
  canonical,
  demoAuthoringConfig,
  initialDurableState,
  encodeRowUid,
} from "../../../../../tests/world/world.fixtures.ts";
import { buildSchemaDescriptor } from "../../codegen/runtime.ts";
import { defineSchema, S } from "../../schema.ts";
import type { CreatorRowSeq, FieldName, Hlc, RowUid, WriterId } from "../../core/protocol/index.ts";

const definition = defineSchema({
  notes: S.collection({
    title: S.string(),
    tag: S.string({ nullable: true }),
    body: S.string({ merge: "diff3", default: "" }),
  }),
});
const schema = buildSchemaDescriptor(definition, { scopeId: SCOPE_ID });

const base = (): ClientDurableState => initialDurableState(CLIENT_IDS[0]);

const rowUidFor = (n: number): RowUid => encodeRowUid(`w-${String(CLIENT_IDS[0])}` as WriterId, n as CreatorRowSeq);

const HLC = { wallMs: 1, counter: 1, writerId: "w-remote" } as unknown as Hlc;

/**
 * Authoritative row with no fields. `authorLocalMutation` resolves against
 * shadow rows; without one, authoring returns null. Installing rows only as
 * a side effect of fields cannot express §2.10 (edit a row whose fields
 * are all absent).
 */
function withRow(state: ClientDurableState, rowUid: RowUid): ClientDurableState {
  return {
    ...state,
    shadow: {
      ...state.shadow,
      rows: {
        ...state.shadow.rows,
        [rowKeyOf({ table: TABLE, rowUid })]: {
          table: TABLE,
          rowUid,
          liveness: { state: "live", hlc: HLC },
        } as never,
      },
    },
  };
}

/** Shadow (authoritative) field value, as a pull would install. */
function withShadowField(state: ClientDurableState, rowUid: RowUid, field: string, value: string): ClientDurableState {
  const address = { table: TABLE, rowUid, field: field as FieldName };
  const hlc = { wallMs: 1, counter: 1, writerId: "w-remote" } as unknown as Hlc;
  return {
    ...state,
    shadow: {
      ...state.shadow,
      fields: {
        ...state.shadow.fields,
        [fieldKeyOf(address)]: { ...address, value: canonical(value), hlc } as never,
      },
      rows: {
        ...state.shadow.rows,
        [rowKeyOf({ table: TABLE, rowUid })]: {
          table: TABLE,
          rowUid,
          liveness: { state: "live", hlc },
        } as never,
      },
    },
  };
}

/** Unsettled local intent over one field, via `authorLocalMutation`. */
function withLocalEdit(state: ClientDurableState, rowUid: RowUid, field: string, value: string): ClientDurableState {
  const authored = authorLocalMutation(
    state,
    {
      ops: [
        {
          kind: "set",
          target: { kind: "row", row: { table: TABLE, rowUid } },
          field: field as FieldName,
          value: canonical(value),
          // Schema merge mode is `mode`, not `merge`. Wrong name makes
          // `authorLocalMutation` return null: a test that skips the
          // check would pass while proving nothing.
          mode: "lww",
        },
      ],
    } as never,
    demoAuthoringConfig,
    1_000,
  );
  if (authored === null) throw new Error("fixture failed to author; the test would prove nothing");
  return authored.durable;
}

describe("buildMaterializationBatch ownership", () => {
  it("writes the overlay value for an owned key and the shadow value for an unowned one", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            field: fc.constantFrom(...ALL_FIELDS.map(String)),
            shadow: fc.option(fc.string({ maxLength: 6 }), { nil: undefined }),
            local: fc.option(fc.string({ maxLength: 6 }), { nil: undefined }),
          }),
          { minLength: 1, maxLength: 3 },
        ),
        (specs) => {
          const rowUid = rowUidFor(1);
          // Row exists even when every field is absent, so a local edit
          // can resolve its target (§2.10).
          let next = withRow(base(), rowUid);
          // Shadow fields next: a local edit's exact base reads them.
          for (const spec of specs) {
            if (spec.shadow !== undefined) next = withShadowField(next, rowUid, spec.field, spec.shadow);
          }
          for (const spec of specs) {
            if (spec.local !== undefined) next = withLocalEdit(next, rowUid, spec.field, spec.local);
          }

          const batch = buildMaterializationBatch(schema, base(), next);
          const owned = openLocalKeys(next).fields;

          for (const write of batch.domain) {
            const key = fieldKeyOf(write.address);
            const isOwned = owned.has(key);
            // Overlay if owned, else shadow.
            expect(write.source).toBe(isOwned ? "local" : "authoritative");
            const expected = isOwned
              ? (next.overlay.fields[key]?.value ?? null)
              : (next.shadow.fields[key]?.value ?? null);
            expect(write.value).toEqual(expected);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("touches only keys one of the two states mentions", () => {
    fc.assert(
      fc.property(fc.constantFrom(...ALL_FIELDS.map(String)), fc.string({ maxLength: 6 }), (field, value) => {
        const rowUid = rowUidFor(1);
        const previous = base();
        const next = withShadowField(previous, rowUid, field, value);
        const batch = buildMaterializationBatch(schema, previous, next);
        // Rewriting untouched columns would make every pull a whole-table
        // write and defeat §8.21 (shadow-only must leave a local edit alone).
        const keys = new Set([
          ...Object.keys(previous.shadow.fields),
          ...Object.keys(next.shadow.fields),
          ...Object.keys(previous.overlay.fields),
          ...Object.keys(next.overlay.fields),
        ]);
        for (const write of batch.domain) expect(keys.has(fieldKeyOf(write.address))).toBe(true);
      }),
      { numRuns: 150 },
    );
  });

  it("is a pure function of its two states", () => {
    fc.assert(
      fc.property(fc.constantFrom(...ALL_FIELDS.map(String)), fc.string({ maxLength: 6 }), (field, value) => {
        const rowUid = rowUidFor(1);
        const previous = base();
        const next = withLocalEdit(withShadowField(previous, rowUid, field, "remote"), rowUid, field, value);
        // Retry-safe: the hook may run twice in one transaction, so the
        // batch must not depend on call order.
        expect(buildMaterializationBatch(schema, previous, next)).toEqual(
          buildMaterializationBatch(schema, previous, next),
        );
      }),
      { numRuns: 150 },
    );
  });
});

describe("buildMaterializationBatch cases", () => {
  const rowUid = rowUidFor(1);

  it("shows an authoritative value when no local intent owns the key", () => {
    const next = withShadowField(base(), rowUid, "title", "from relay");
    const batch = buildMaterializationBatch(schema, base(), next);
    const write = batch.domain.find((w) => String(w.address.field) === "title");
    expect(write?.source).toBe("authoritative");
    expect(write?.value).toEqual(canonical("from relay"));
  });

  it("shows the local value while unsettled intent owns the key, even against a newer shadow", () => {
    // §2.12: the user's edit stays on screen while in flight, even if
    // the relay has a newer shadow.
    const withRemote = withShadowField(base(), rowUid, "title", "from relay");
    const next = withLocalEdit(withRemote, rowUid, "title", "mine");
    const batch = buildMaterializationBatch(schema, base(), next);
    const write = batch.domain.find((w) => String(w.address.field) === "title");
    expect(write?.source).toBe("local");
    expect(write?.value).toEqual(canonical("mine"));
  });

  it("writes null for a key that has become absent, rather than skipping it", () => {
    // §2.10 absence must be written; skipping the column keeps a stale value.
    const previous = withShadowField(base(), rowUid, "tag", "was here");
    const next: ClientDurableState = { ...previous, shadow: { ...previous.shadow, fields: {} } };
    const batch = buildMaterializationBatch(schema, previous, next);
    const write = batch.domain.find((w) => String(w.address.field) === "tag");
    expect(write?.value).toBeNull();
  });

  it("maps a field to its generated column name", () => {
    const next = withShadowField(base(), rowUid, "title", "x");
    const batch = buildMaterializationBatch(schema, base(), next);
    const write = batch.domain.find((w) => String(w.address.field) === "title");
    // Column name comes from the descriptor. The field name can differ
    // after a rename.
    expect(write?.column).toBe(
      schema.tables.find((t) => String(t.table) === String(TABLE))?.fields.find((f) => String(f.field) === "title")
        ?.column,
    );
  });
});
