// Bug: a schema the library accepts can generate a database in which a collection has no
// table of its own. Two ways in, both ending in a silently-skipped
// `CREATE TABLE IF NOT EXISTS`:
//
//   1. A collection named after one of the framework's own tables — `outbox`,
//      `outbox_quarantine`, `tombstones`, `sync_state`. `generateClientDdl` emits those four
//      first (codegen/index.ts:133-178, unprefixed), so the user's identical statement is a
//      no-op. `SqliteClientStore.installSchema` (client/sqlite.ts:34-50) then runs
//      `generateClientAddMissingColumnDdl`, which diffs against the columns that are really
//      there and bolts the collection's columns onto the framework's live write queue.
//   2. Two collections whose names differ only in case beyond the first character —
//      `FOO` and `foo`. SQLite folds ASCII case for identifiers; the guard meant to catch
//      this does not. `assertDistinctGeneratedNames` (codegen/index.ts:286-299) compares
//      `typeName` output, and `typeName` (codegen/index.ts:659-665) uppercases only the
//      first character of each segment, so `FOO` -> "FOO" and `foo` -> "Foo" read as
//      distinct. The guard's own docstring, and the comment at codegen/index.ts:128-130,
//      say it exists because "table names are compared case-insensitively by SQLite" — so
//      this is a guard failing at the job it names, not an absent one.
//
// Rule violated: unlisted. §2 and §4.1 make codegen the sole author of the client's storage
// layout, and §9.20 keeps the framework's own bookkeeping off the application's surface.
// Proposed as a new number:
//
//   §9.46  A schema `defineSchema` accepts generates a database in which every collection
//          has a table of its own carrying its own declared columns, and no collection's
//          DDL alters a framework table.
//
// Note the shape of the assertion: a schema the library *refuses* is fine — refusing is a
// correct outcome for an ambiguous name. What must not happen is accepting a schema and then
// silently building the wrong database. The test therefore treats a throw as a pass.
//
// Reproduce:
//   pnpm test -- tests/bughunt-schema-names.test.ts
//   WEFT_PROPERTY_SEED=1 pnpm test -- tests/bughunt-schema-names.test.ts
// Shrunk counterexample: the single collection `outbox` — accepted by `defineSchema`, and
// after its DDL runs, `PRAGMA table_info("outbox")` reports the framework's outbox columns
// and none of the collection's own.
import assert from "node:assert/strict";
import { test } from "vitest";
import fc from "fast-check";
import { DatabaseSync } from "node:sqlite";
import { defineSchema, S } from "weftdb/schema";
import { generateClientDdl } from "weftdb/codegen";
import { SCENARIO_RUNS } from "./property-model.ts";

/** The four tables `generateClientDdl` emits before it reaches any collection. */
const FRAMEWORK_TABLES = ["outbox", "outbox_quarantine", "tombstones", "sync_state"] as const;

// Names drawn from the three interesting neighbourhoods: the framework's own, pairs that
// differ only in case, and ordinary ones. Ordinary names are in the pool so a fix cannot
// pass by refusing everything.
const nameArb = fc.constantFrom(
  ...FRAMEWORK_TABLES,
  "FOO",
  "foo",
  "fooBar",
  "foobar",
  "Items",
  "items",
  "notes",
  "tasks",
);

test("§9.46 every collection of an accepted schema gets its own table with its own columns", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(nameArb, { minLength: 1, maxLength: 3 }),
      fc.string({ unit: fc.constantFrom("a", "b", "c"), minLength: 1, maxLength: 4 }),
      (names, fieldSuffix) => {
        // One distinct declared field per collection, so a table carrying the wrong
        // collection's columns is as visible as a table carrying none.
        const declared = new Map(names.map((name, index) => [name, `field_${fieldSuffix}_${index}`]));

        let ddl: string;
        try {
          const schema = defineSchema(
            Object.fromEntries([...declared].map(([name, field]) => [name, S.collection({ [field]: S.string() })])),
          );
          ddl = generateClientDdl(schema);
        } catch {
          // Refusing an ambiguous or reserved name is a correct outcome, not a failure.
          return;
        }

        const database = new DatabaseSync(":memory:");
        try {
          database.exec(ddl);

          for (const [name, field] of declared) {
            const columns = database
              .prepare(`PRAGMA table_info(${quote(name)})`)
              .all()
              .map((column) => String((column as { name: unknown }).name));

            assert.equal(
              columns.includes(field),
              true,
              `collection ${JSON.stringify(name)} was accepted but its table has no ${field} column ` +
                `(it has: ${columns.join(", ") || "no columns at all"})`,
            );
          }

          // And the framework's own tables are untouched by any collection's DDL.
          for (const table of FRAMEWORK_TABLES) {
            if (declared.has(table)) continue;
            const columns = database
              .prepare(`PRAGMA table_info(${quote(table)})`)
              .all()
              .map((column) => String((column as { name: unknown }).name));
            for (const field of declared.values()) {
              assert.equal(columns.includes(field), false, `framework table ${table} grew an application column`);
            }
          }
        } finally {
          database.close();
        }
      },
    ),
    { numRuns: SCENARIO_RUNS },
  );
});

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}
