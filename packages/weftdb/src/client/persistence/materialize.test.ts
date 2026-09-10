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
import {
  ensureRow,
  hlcAt,
  identityFor as sharedIdentityFor,
  withLocalOp,
  withRawShadowField as sharedWithRawShadowField,
  withShadowField as sharedWithShadowField,
  type FixtureContext,
} from "../../../../../tests/world/durable-state.ts";
import { buildSchemaDescriptor } from "../../codegen/runtime.ts";
import { defineSchema, S } from "../../schema.ts";
import type { CreatorRowSeq, FieldName, RowUid, WriterId } from "../../core/protocol/index.ts";

const definition = defineSchema({
  notes: S.collection({
    title: S.string(),
    tag: S.string({ nullable: true }),
    body: S.string({ merge: "diff3", default: "" }),
  }),
});
const schema = buildSchemaDescriptor(definition, { scopeId: SCOPE_ID });
const ctx: FixtureContext = { definition, table: TABLE, scopeId: SCOPE_ID };

const base = (): ClientDurableState => initialDurableState(CLIENT_IDS[0]);

const rowUidFor = (n: number): RowUid => encodeRowUid(`w-${String(CLIENT_IDS[0])}` as WriterId, n as CreatorRowSeq);

const HLC = hlcAt(1, "w-remote" as WriterId);

const identityFor = (field: string): FieldName => sharedIdentityFor(ctx, field);

/** Authoritative row with no fields. `authorLocalMutation` resolves against shadow rows or returns null. */
function withRow(state: ClientDurableState, rowUid: RowUid): ClientDurableState {
  return ensureRow(state, ctx, rowUid, HLC);
}

/** Shadow (authoritative) field value under an arbitrary wire identity, pulled from the relay. */
function withRawShadowField(
  state: ClientDurableState,
  table: typeof TABLE,
  rowUid: RowUid,
  identity: FieldName,
  value: string,
): ClientDurableState {
  return sharedWithRawShadowField(state, { ...ctx, table }, rowUid, identity, canonical(value), HLC);
}

/** Shadow (authoritative) field value, as a pull would install. */
function withShadowField(state: ClientDurableState, rowUid: RowUid, field: string, value: string): ClientDurableState {
  return sharedWithShadowField(state, ctx, rowUid, field, canonical(value), HLC);
}

/** Unsettled local intent over one field, via `authorLocalMutation`. */
function withLocalEdit(state: ClientDurableState, rowUid: RowUid, field: string, value: string): ClientDurableState {
  const outcome = withLocalOp(state, ctx, rowUid, { kind: "set", field, value }, demoAuthoringConfig, 1_000, HLC);
  if (!outcome.authored) throw new Error("fixture failed to author; the test would prove nothing");
  return outcome.durable;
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
    const write = batch.domain.find((w) => w.column === "title");
    expect(write?.source).toBe("authoritative");
    expect(write?.value).toEqual(canonical("from relay"));
  });

  it("shows the local value while unsettled intent owns the key, even against a newer shadow", () => {
    // §2.12: the user's edit stays on screen while in flight, even if
    // the relay has a newer shadow.
    const withRemote = withShadowField(base(), rowUid, "title", "from relay");
    const next = withLocalEdit(withRemote, rowUid, "title", "mine");
    const batch = buildMaterializationBatch(schema, base(), next);
    const write = batch.domain.find((w) => w.column === "title");
    expect(write?.source).toBe("local");
    expect(write?.value).toEqual(canonical("mine"));
  });

  it("writes null for a key that has become absent, rather than skipping it", () => {
    // §2.10 absence must be written; skipping the column keeps a stale value.
    const previous = withShadowField(base(), rowUid, "tag", "was here");
    const next: ClientDurableState = { ...previous, shadow: { ...previous.shadow, fields: {} } };
    const batch = buildMaterializationBatch(schema, previous, next);
    const write = batch.domain.find((w) => w.column === "tag");
    expect(write?.value).toBeNull();
  });

  it("maps a field to its generated column name", () => {
    const next = withShadowField(base(), rowUid, "title", "x");
    const batch = buildMaterializationBatch(schema, base(), next);
    const write = batch.domain.find((w) => String(w.address.field) === identityFor("title"));
    // Column name comes from the descriptor. The field name can differ
    // after a rename.
    expect(write?.column).toBe(
      schema.tables
        .find((t) => String(t.table) === String(TABLE))
        ?.fields.find((f) => String(f.field) === identityFor("title"))?.column,
    );
  });

  it("drops a shadow field whose identity this schema does not declare, but still materializes its row", () => {
    const ghost = "mystery~string" as FieldName;
    let next = withShadowField(base(), rowUid, "title", "declared");
    next = withRawShadowField(next, TABLE, rowUid, ghost, "undeclared");
    const batch = buildMaterializationBatch(schema, base(), next);
    expect(batch.domain.some((w) => String(w.address.field) === ghost)).toBe(false);
    expect(batch.domain.find((w) => w.column === "title")?.value).toEqual(canonical("declared"));
    // The row still materializes even when not every touched field is declared.
    // Liveness and dirty tracking remain independent of field coverage.
    expect(batch.liveness.some((w) => rowKeyOf(w.row) === rowKeyOf({ table: TABLE, rowUid }))).toBe(true);
  });

  it("drops every write for a table this schema does not declare", () => {
    const ghostTable = "ghost_table" as typeof TABLE;
    const next = withRawShadowField(base(), ghostTable, rowUid, "mystery~string" as FieldName, "x");
    const batch = buildMaterializationBatch(schema, base(), next);
    expect(batch.domain).toEqual([]);
    expect(batch.shadow).toEqual([]);
    expect(batch.liveness).toEqual([]);
    expect(batch.deleteRows).toEqual([]);
  });

  it("marks a row dirty for an owned field the identity filter excludes from the domain write", () => {
    // §7.3 reconciliation. `dirtyRows` reads `ownership.fields` directly.
    // Skipped identities flag their row dirty via that path.
    const next = withLocalEdit(withRow(base(), rowUid), rowUid, "title", "mine");
    const batch = buildMaterializationBatch(schema, base(), next, new Set());
    expect(batch.domain).toEqual([]);
    const liveness = batch.liveness.find((w) => rowKeyOf(w.row) === rowKeyOf({ table: TABLE, rowUid }));
    expect(liveness?.dirty).toBe(true);
  });
});
