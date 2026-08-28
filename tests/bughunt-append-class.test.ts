// Bug: the server's append-class guard is evaluated against pre-transaction state, so a
// `delete` or `restore` sharing the creating `append` op's `txn_id` is accepted in full and
// tombstones an event-log row.
//
// Rules violated:
//   §9.18  "task_status_history rows are never removed by any path."
//   §9.23  "A row created by an `append` op never accepts a `set` or `delete`, from any
//           client." §5.9's op table is blunter still: an `append` row is "Never deletable,
//           never restorable." §5.3 step 4 attaches the "later-transaction" qualifier to
//           `set` alone — `delete` and `restore` carry no such exemption.
//
// Origin: packages/weftdb/src/server/index.ts:305 tests `row?.class === "append"`, where
// `row` is `this.rows.get(rowKey(op))` read *before* the batch is applied. For a row the
// same batch is creating, `row` is `undefined`, so the guard never fires. The
// `createdInTxn` escape hatch at the same line — which §5.9 introduces purely so an
// `append` can carry its opening `set` ops — then exempts every op kind, not just `set`.
//
// Reproduce:
//   pnpm test -- tests/bughunt-append-class.test.ts
//   WEFT_PROPERTY_SEED=1 pnpm test -- tests/bughunt-append-class.test.ts
// Shrunk counterexample: a two-op batch, `append` then `delete`, sharing one txn id, is
// accepted (`ok: true`) and leaves the row holding a `deletedHlc`.
import assert from "node:assert/strict";
import { test } from "vitest";
import fc from "fast-check";
import { deviceId, encodeHlc, fieldName, rowId, txnId, type HlcString, type WeftOp } from "weftdb/core";
import { createWorld, EVENTS, propertyScope, SCENARIO_RUNS, type PropertyWorld } from "./property-model.ts";

const LIFECYCLE_KINDS = ["delete", "restore"] as const;

/**
 * The whole space the rule quantifies over: any batch that creates an append-class row and
 * also carries lifecycle ops against it. Both orderings of the two lifecycle kinds, batches
 * that repeat one, and the choice of whether the lifecycle ops ride the creating transaction
 * or a later one — the last being the axis the existing §9.23 test already covers, kept in so
 * a fix cannot pass by breaking the case that works today.
 */
const batchArb = fc.record({
  lifecycle: fc.array(fc.constantFrom(...LIFECYCLE_KINDS), { minLength: 1, maxLength: 3 }),
  sameTxn: fc.boolean(),
  status: fc.string({ minLength: 1, maxLength: 8 }),
});

test("§9.18/§9.23 an append-class row is never tombstoned, whatever transaction the delete rides in", () => {
  fc.assert(
    fc.property(batchArb, ({ lifecycle, sameTxn, status }) => {
      const world = createWorld(1);
      const event = rowId("event-row");
      const creating = txnId("creating");

      const ops: WeftOp[] = [
        {
          scopeId: propertyScope,
          tableName: EVENTS,
          rowId: event,
          kind: "append",
          hlc: stamp(world, 0),
          txnId: creating,
        },
        {
          scopeId: propertyScope,
          tableName: EVENTS,
          rowId: event,
          kind: "set",
          field: fieldName("status"),
          value: status,
          hlc: stamp(world, 1),
          txnId: creating,
        },
      ];
      for (const [index, kind] of lifecycle.entries()) {
        ops.push({
          scopeId: propertyScope,
          tableName: EVENTS,
          rowId: event,
          kind,
          hlc: stamp(world, index + 2),
          txnId: sameTxn ? creating : txnId(`later-${index}`),
        });
      }

      // Each transaction is pushed as its own batch, which is what a real client does and
      // what makes `sameTxn` the axis under test rather than an artefact of batching.
      for (const batch of Map.groupBy(ops, (op) => op.txnId).values()) {
        world.server.push(world.scopeId, batch);
      }

      // The rule, stated over the server's own record of the row rather than over the push
      // result: however the batch was arranged, an append-class row is still live. Asserting
      // the rejection reason instead would pin the fix to one shape.
      for (const record of world.server.snapshot(world.scopeId).rows) {
        if (record.class !== "append") continue;
        assert.equal(
          record.deletedHlc,
          null,
          `append-class row ${record.rowId} was tombstoned by a ${lifecycle.join("+")} ` +
            `${sameTxn ? "sharing its creating transaction" : "in a later transaction"}`,
        );
      }
    }),
    { numRuns: SCENARIO_RUNS },
  );
});

function stamp(world: PropertyWorld, counter: number): HlcString {
  return encodeHlc({ wallMs: world.now, counter, deviceId: deviceId("bughunt-device") });
}
