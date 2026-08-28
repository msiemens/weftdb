// Bug: the CLI's JSON-schema path skips the name validation the TypeScript DSL applies, so
// `weft hash`, `weft generate` and `weft doctor` accept collection and field names the
// library refuses — including empty ones and ones carrying control characters.
//
// Rule violated: `TESTING.md`'s SQL Safety section states the guarantee outright —
// "`defineSchema` refuses names carrying control characters because SQLite truncates
// identifiers at a NUL." That holds for `.ts` input and not for `.json`, though `loadSchema`
// treats the two as interchangeable. Stated as a rule and proposed as a new number:
//
//   §9.49  Every schema ingestion path enforces the same name rules. A schema one entry
//          point refuses is refused by all of them.
//
// Origin: `loadSchema` (weftdb-cli/src/index.ts:105-116) parses `.json` and hands it to
// `validateSchemaJson` (weftdb-cli/src/index.ts:215-279), whose success branch is a bare
// `return { ok: true, schema: value as unknown as SchemaDefinition }` — a type assertion, not
// a construction. `defineSchema` and therefore `assertUsableName`
// (weftdb/src/schema.ts:154-161) are never called. `validateSchemaJson` checks the `_weft_`
// prefix on field names and the presence of the base fields; it never checks emptiness or
// control characters, and never checks collection names at all. On the `.ts` path
// `assertUsableName` has already run at module-evaluation time, inside the project's own
// `defineSchema` call, which is why the divergence is invisible from that side.
//
// The consequence is not silent corruption: `node:sqlite` refuses the resulting DDL outright
// with `unrecognized token`, rather than truncating the identifier as `schema.ts`'s own
// comment predicts. So the failure mode is that `weft doctor` certifies a schema whose
// generated SQL cannot run — a build-time footgun, not an injection vector. It is still a
// real divergence between two paths documented as equivalent, and it is untested: every test
// in `tests/property-sql-safety.test.ts` drives `defineSchema` directly and none of them
// reach `loadSchema`/`validateSchemaJson`.
//
// Reproduce:
//   pnpm test -- tests/bughunt-cli-schema.test.ts
//   WEFT_PROPERTY_SEED=1 pnpm test -- tests/bughunt-cli-schema.test.ts
// Shrunk counterexample: a field named with a single NUL — `defineSchema` throws
// "contains a control character", `loadSchema` on the equivalent JSON returns ok.
import assert from "node:assert/strict";
import { test } from "vitest";
import fc from "fast-check";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineSchema, S } from "weftdb/schema";
import { loadSchema } from "weftdb-cli";
import { SCENARIO_RUNS } from "./property-model.ts";

/** Written this way so no literal control character ends up in this source file. */
const NUL = String.fromCharCode(0);

/**
 * Names that sit either side of `assertUsableName`'s rule, so the property covers agreement
 * as well as divergence: a fix that made the JSON path refuse *everything* would fail here
 * just as loudly as today's accepting everything.
 */
const nameArb = fc.constantFrom("ok_name", "alsoFine", "", " ", `bad${NUL}name`, `${NUL}`, "line\nbreak", "tab\there");

test("§9.49 the CLI's JSON schema path refuses exactly the names defineSchema refuses", async () => {
  await fc.assert(
    fc.asyncProperty(nameArb, fc.constantFrom("collection", "field"), async (name, position) => {
      const collectionName = position === "collection" ? name : "things";
      const fieldName = position === "field" ? name : "label";

      // What the TypeScript DSL does with this schema.
      let dslAccepts: boolean;
      try {
        defineSchema({ [collectionName]: S.collection({ [fieldName]: S.string() }) });
        dslAccepts = true;
      } catch {
        dslAccepts = false;
      }

      // What the CLI's JSON path does with the same schema.
      const directory = await mkdtemp(path.join(tmpdir(), "weft-bughunt-"));
      try {
        const file = path.join(directory, "schema.json");
        await writeFile(
          file,
          JSON.stringify({
            schemaVersion: 1,
            collections: {
              [collectionName]: {
                kind: "collection",
                fields: {
                  id: { type: "string", merge: "immutable", nullable: false },
                  scope_id: { type: "string", merge: "immutable", nullable: false },
                  created: { type: "date", merge: "immutable", nullable: false },
                  [fieldName]: { type: "string", merge: "lww", nullable: false },
                },
                relationships: {},
              },
            },
          }),
          "utf8",
        );

        const loaded = await loadSchema(file);
        assert.equal(
          loaded.ok,
          dslAccepts,
          `defineSchema ${dslAccepts ? "accepts" : "refuses"} a ${position} named ` +
            `${JSON.stringify(name)} but the CLI's JSON path ${loaded.ok ? "accepts" : "refuses"} it`,
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }),
    { numRuns: Math.min(SCENARIO_RUNS, 40) },
  );
});
