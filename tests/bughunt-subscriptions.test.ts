// Bug: a live row is dropped from its own collection's default query whenever any nullable
// field of that collection has never been written.
//
// Rule violated: §8.3 — a subscription returns the rows of the query it names. A collection
// query must return that collection's rows; which optional fields happen to be populated is
// not a filter anyone asked for. Stated as a rule and proposed as a new number:
//
//   §9.39a  A query's result is decided by the rows the query selects, never by which
//           nullable fields happen to be present. A live row of a collection appears in that
//           collection's default query for every subset of its optional fields that has been
//           written, including the empty subset.
//
// Origin: packages/weftdb/src/client/subscriptions.ts:156-160 —
// `rowMatches` is `row.tableName === key.tableName && key.fields.every((f) => row.fields.has(f))`.
// `queryKey` (subscriptions.ts:44-64) defaults `fields` to *every* declared field of the
// collection, base fields included. A nullable field never written is legitimately absent
// from `LocalRow.fields` rather than present-as-null: `WeftClient.create`
// (client/index.ts:112-143) seeds the map only from the values passed plus the three base
// fields, and `SqliteClientStore.decodeLocalRow` (client/sqlite.ts:318-337) skips SQL NULLs
// on the way back in. The codegen decoder treats that absence as "reads as null", so absence
// is the designed representation — but `rowMatches` reads it as "does not match".
//
// Only the table check is justified by the comment above it ("two collections can declare
// the same field names"); the field-presence half has no stated purpose and no projection or
// partial-hydration mechanism anywhere in the source that would need it. The consequence is
// not staleness: a React component subscribed to the collection never renders the row at
// all, before or after a reload.
//
// Reproduce:
//   pnpm test -- tests/bughunt-subscriptions.test.ts
//   WEFT_PROPERTY_SEED=1 pnpm test -- tests/bughunt-subscriptions.test.ts
// Shrunk counterexample: one row created with its single nullable field omitted — the
// collection's default query returns zero rows.
import assert from "node:assert/strict";
import { test } from "vitest";
import fc from "fast-check";
import { deviceId, rowId, scopeId, tableName, txnId, type FieldName, type WireValue } from "weftdb/core";
import { defineSchema, S } from "weftdb/schema";
import { WeftClient } from "weftdb/client";
import { queryKey, SubscriptionEngine } from "weftdb/client";
import { SCENARIO_RUNS } from "./property-model.ts";

const schema = defineSchema({
  notes: S.collection({
    title: S.string(),
    body: S.string({ nullable: true }),
    pinned: S.boolean({ nullable: true }),
    reminder: S.date({ nullable: true }),
  }),
});

const SCOPE = scopeId("subscription-scope");
const OPTIONAL = ["body", "pinned", "reminder"] as const;
const OPTIONAL_VALUES: Record<(typeof OPTIONAL)[number], WireValue> = {
  body: "some body text",
  pinned: true,
  reminder: "2024-06-01T00:00:00.000Z",
};

test("§9.39a a live row appears in its collection's default query whatever subset of nullable fields is set", async () => {
  await fc.assert(
    fc.asyncProperty(
      // The whole space the rule quantifies over: every subset of the optional fields,
      // including the empty one and the complete one. Only the complete subset is what the
      // existing suite ever builds, which is why this went unseen.
      fc.uniqueArray(fc.constantFrom(...OPTIONAL), { maxLength: OPTIONAL.length }),
      fc.string({ minLength: 1, maxLength: 10 }),
      async (written, title) => {
        const client = new WeftClient(SCOPE, deviceId("laptop"), schema, () => 1_000);
        const engine = new SubscriptionEngine();
        const row = rowId("note-1");

        await client.create(
          tableName("notes"),
          row,
          { title, ...Object.fromEntries(written.map((field) => [field, OPTIONAL_VALUES[field]])) } as Record<
            FieldName,
            WireValue
          >,
          txnId("create-note"),
        );

        const snapshot = engine.getSnapshot(queryKey(schema, "notes"), client.rows.values());
        assert.deepEqual(
          snapshot.rows.map((materialized) => materialized.id),
          [row],
          `a live row with ${written.length === 0 ? "no" : written.join("+")} optional field(s) set is ` +
            `missing from its own collection's default query`,
        );
      },
    ),
    { numRuns: SCENARIO_RUNS },
  );
});
