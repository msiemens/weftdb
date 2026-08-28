// Bug: restoring a row without its diff3 field, then editing that field before the next
// pull, merges the edit against an empty base and bakes conflict markers into prose that
// nobody else touched.
//
// Rule violated: §6 and §5.4. diff3 exists so that concurrent prose edits "degrade to
// visible markers rather than silent loss" — markers are the signal that two writers
// contended. Here there is one device and no contention at all, and the markers still
// appear, so the signal is false. Stated as a rule and proposed as a new number:
//
//   §9.35a  Conflict markers appear only where two writers actually contended. A field only
//           ever written by one device never comes back marked.
//
// Origin: `restore` (client/index.ts:208-242) rebuilds the row through `emptyInternals(1,1)`
// (client/index.ts:220), whose `diff3Base` map is empty, and emits `set` ops only for the
// fields the caller passed (client/index.ts:235-240). A later `update` on an un-restored
// diff3 field therefore computes `baseHash = stableHash(pendingValue ?? diff3Base.get(field)
// ?? null)` (client/index.ts:176-179), i.e. the hash of `null`. The server still holds the
// field — a delete retains field records, and `restore` re-stamps every retained field via
// `replayRowFields` (server/index.ts:389-395) — so the fast-forward check fails and returns
// `merge_required`. `rebase` (client/index.ts:568-600) then merges with
// `diff3Base.get(field) ?? ""`, and `diff3("", local, remote)` (core.ts:360-385) cannot match
// either side, so it emits a conflict block. `rebase` returns true, the retry carries the
// now-correct base hash, and the marked value is accepted and propagates.
//
// Partial restore is the documented, tested usage, not caller error: §9.23c makes "a
// restored row returns with every field it had at deletion" a protocol guarantee delivered
// by server-side retention and replay, and `tests/property-row-lifecycle.test.ts:434` passes
// an entirely empty values map as a first-class case. The window is ordinary too — sync is
// debounced 150ms after a mutation (client/session.ts:186-198), so a restore and an edit in
// the same interaction batch into one push with no pull between them.
//
// Severity is corruption, not loss: both sides survive verbatim inside the markers, and
// §9.37 says removing them by hand clears the conflict. It is also not wholly silent — §6
// says conflicts are surfaced by scanning for marker syntax at app open, and this text would
// be found by that scan. What is wrong is that a single-writer field is marked at all.
//
// Reproduce:
//   pnpm test -- tests/bughunt-restore-diff3.test.ts
//   WEFT_PROPERTY_SEED=1 pnpm test -- tests/bughunt-restore-diff3.test.ts
// Shrunk counterexample: create, sync, delete, sync, restore carrying no fields, edit the
// notes, sync — the server's notes value comes back wrapped in WEFT_LOCAL/WEFT_REMOTE.
import assert from "node:assert/strict";
import { test } from "vitest";
import fc from "fast-check";
import { rowId, txnId, type WireValue } from "weftdb/core";
import { inProcessTransport } from "weftdb/client";
import {
  AUTO_DELETE_DAYS,
  BASE_NOTES,
  CONSUMED_AT,
  createWorld,
  deviceAt,
  NOTES,
  propertySchemaHash,
  RANK,
  SCENARIO_RUNS,
  STATUS,
  TASKS,
  TITLE,
} from "./property-model.ts";

const MARKERS = ["<<<<<<<", "=======", ">>>>>>>", "WEFT_LOCAL", "WEFT_REMOTE"];

test("§9.35a a field only one device ever wrote never comes back carrying conflict markers", async () => {
  await fc.assert(
    fc.asyncProperty(
      // The whole space: which fields the restore carries, including all of them and none.
      // Only the variants that carry NOTES are what the existing suite ever builds.
      fc.uniqueArray(fc.constantFrom(TITLE, STATUS, NOTES), { maxLength: 3 }),
      fc.string({ minLength: 1, maxLength: 12 }),
      fc.string({ minLength: 1, maxLength: 12 }),
      async (restored, restoreTitle, editedNotes) => {
        // One device, so nothing can contend with it. Any marker is self-inflicted.
        const world = createWorld(1);
        const client = deviceAt(world, 0).client;
        const row = rowId("task-1");

        await client.create(
          TASKS,
          row,
          {
            [TITLE]: "original",
            [STATUS]: "open",
            [NOTES]: BASE_NOTES,
            [RANK]: "a0:seed",
            [CONSUMED_AT]: world.now,
            [AUTO_DELETE_DAYS]: 30,
          },
          txnId("create"),
        );
        await client.syncWith(inProcessTransport(world.server), propertySchemaHash);

        await client.delete(TASKS, row, txnId("delete"));
        await client.syncWith(inProcessTransport(world.server), propertySchemaHash);

        const values: Record<string, WireValue> = {};
        if (restored.includes(TITLE)) values[TITLE] = restoreTitle;
        if (restored.includes(STATUS)) values[STATUS] = "open";
        if (restored.includes(NOTES)) values[NOTES] = BASE_NOTES;
        await client.restore(TASKS, row, values, txnId("restore"));

        // The edit lands before any pull refreshes the merge base — the ordinary case, since
        // sync is debounced rather than forced between two mutations.
        await client.update(TASKS, row, { [NOTES]: editedNotes }, txnId("edit-notes"));
        await client.syncWith(inProcessTransport(world.server), propertySchemaHash);

        const stored = world.server
          .snapshot(world.scopeId)
          .fields.find((record) => record.rowId === row && record.field === NOTES)?.value;

        const marker = MARKERS.find((needle) => typeof stored === "string" && stored.includes(needle));
        assert.equal(
          marker,
          undefined,
          `notes came back marked with ${String(marker)} after a restore carrying ` +
            `${restored.length === 0 ? "no fields" : restored.join("+")}, though only one device ever ` +
            `wrote the field: ${JSON.stringify(stored)}`,
        );
      },
    ),
    { numRuns: SCENARIO_RUNS },
  );
});
