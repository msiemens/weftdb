// Bug: the server's in-memory store builds its composite keys by joining scope, table, row
// and field with a NUL character, and nothing rejects a NUL *inside* any of those strings.
// Two rows that are distinct on the wire therefore collapse onto one storage identity.
//
// Rule violated: §4.2 gives the server's `fields` table
// `PRIMARY KEY (scope_id, table_name, row_id, field)` — four independent columns. The
// in-memory representation flattens them into one delimited string, so it decides row
// identity by a different, coarser rule than the durable store it is supposed to mirror.
// Stated as a rule this suite can check, and proposed as a new numbered invariant:
//
//   §9.31a  Row identity is the tuple, not its rendering: two ops differing in `table_name`
//           or `row_id` address two different rows, for every value those strings can take.
//
// Origin: packages/weftdb/src/server/index.ts:435-441 — `rowKey` and `fieldKey` interpolate
// the segments into a NUL-joined template with no escaping, while `core.ts`'s `tableName`
// and `rowId` brand constructors are bare identity casts and `isWeftOp` checks only
// `typeof === "string" && length > 0`. `schema.ts:154-161` (`assertUsableName`) rejects
// control characters in schema-declared names for exactly this reason, and says so in a
// comment — the guard was simply never extended to row ids, which are runtime data.
//
// This is not a cross-scope leak: `scopeId` comes from the authenticated token and
// `validateTxn` rejects a mismatch, so the damage is confined to one authenticated scope.
// Within it, a `set` under one identity lands in the other's field storage, and because the
// SQLite store keys on the real columns it keeps both rows — so a reload disagrees with the
// running server about how many rows exist.
//
// Reproduce:
//   pnpm test -- tests/bughunt-row-identity.test.ts
//   WEFT_PROPERTY_SEED=1 pnpm test -- tests/bughunt-row-identity.test.ts
// Shrunk counterexample: the identities ("a", NUL+"a") and ("a"+NUL, "a") are distinct as
// tuples but render to the same key; the second create is refused as `row_exists` and the
// server ends up holding one row where two were addressed.
import assert from "node:assert/strict";
import { test } from "vitest";
import fc from "fast-check";
import {
  deviceId,
  encodeHlc,
  fieldName,
  rowId,
  tableName,
  txnId,
  type HlcString,
  type RowId,
  type TableName,
  type WeftOp,
} from "weftdb/core";
import { createWorld, propertyScope, SCENARIO_RUNS, type PropertyWorld } from "./property-model.ts";

const PAYLOAD = fieldName("payload");
/** Written this way so no literal control character ends up in this source file. */
const NUL = String.fromCharCode(0);

interface Identity {
  readonly table: string;
  readonly row: string;
}

/**
 * Pairs of identities, drawn from the whole space the rule quantifies over.
 *
 * Half the draws are two independent identities over an alphabet that includes the
 * delimiter; those mostly do not collide, and they are here so a fix cannot pass by
 * breaking ordinary rows. The other half cuts one token stream at two different points,
 * which is the family of pairs that render alike — distinct as tuples, identical once
 * joined. Sampling that family directly is not overfitting to one counterexample: it is
 * the whole sub-space where the rule can fail, and a uniform `fc.string()` would need
 * astronomically many draws to land two cuts on the same stream by chance.
 */
const pairArb = fc.oneof(
  fc
    .record({
      table: fc.string({ unit: fc.constantFrom("a", "b", NUL), minLength: 1, maxLength: 4 }),
      row: fc.string({ unit: fc.constantFrom("a", "b", NUL), minLength: 1, maxLength: 4 }),
    })
    .chain((left) =>
      fc
        .record({
          table: fc.string({ unit: fc.constantFrom("a", "b", NUL), minLength: 1, maxLength: 4 }),
          row: fc.string({ unit: fc.constantFrom("a", "b", NUL), minLength: 1, maxLength: 4 }),
        })
        .map((right) => [left, right] as const),
    ),
  fc
    .array(fc.string({ unit: fc.constantFrom("a", "b"), minLength: 1, maxLength: 2 }), {
      minLength: 3,
      maxLength: 5,
    })
    .chain((chunks) =>
      fc
        .tuple(fc.integer({ min: 1, max: chunks.length - 1 }), fc.integer({ min: 1, max: chunks.length - 1 }))
        .map(([first, second]) => {
          const cut = (at: number): Identity => ({
            table: chunks.slice(0, at).join(NUL),
            row: chunks.slice(at).join(NUL),
          });
          return [cut(first), cut(second)] as const;
        }),
    ),
);

test("§9.31a two rows differing in table or id never share one storage identity", () => {
  fc.assert(
    fc.property(
      pairArb,
      fc.string({ minLength: 1, maxLength: 6 }),
      fc.string({ minLength: 1, maxLength: 6 }),
      ([left, right], leftValue, rightValue) => {
        // Only pairs that genuinely name two different rows. Equal tuples are allowed to
        // share storage; that is what makes them the same row.
        fc.pre(left.table !== right.table || left.row !== right.row);

        const world = createWorld(1);
        create(world, tableName(left.table), rowId(left.row), leftValue, 0);
        create(world, tableName(right.table), rowId(right.row), rightValue, 2);

        const snapshot = world.server.snapshot(world.scopeId);
        assert.equal(
          snapshot.rows.length,
          2,
          `two distinct identities ${render(left)} and ${render(right)} produced ` +
            `${snapshot.rows.length} row(s) on the server`,
        );

        // And each row keeps its own value: a collision that still stored two rows but
        // crossed their fields would be just as wrong.
        for (const [identity, value] of [
          [left, leftValue],
          [right, rightValue],
        ] as const) {
          const stored = snapshot.fields.find(
            (record) =>
              record.tableName === identity.table && record.rowId === identity.row && record.field === PAYLOAD,
          );
          assert.equal(stored?.value, value, `${render(identity)} does not hold its own payload`);
        }
      },
    ),
    { numRuns: SCENARIO_RUNS },
  );
});

function create(world: PropertyWorld, table: TableName, row: RowId, value: string, counter: number): void {
  const txn = txnId(`create-${counter}`);
  const base = { scopeId: propertyScope, tableName: table, rowId: row };
  const ops: WeftOp[] = [
    { ...base, kind: "create", hlc: stamp(world, counter), txnId: txn },
    { ...base, kind: "set", field: PAYLOAD, value, hlc: stamp(world, counter + 1), txnId: txn },
  ];
  world.server.push(world.scopeId, ops);
}

function render(identity: Identity): string {
  return `${JSON.stringify(identity.table)}/${JSON.stringify(identity.row)}`;
}

function stamp(world: PropertyWorld, counter: number): HlcString {
  return encodeHlc({ wallMs: world.now, counter, deviceId: deviceId("bughunt-device") });
}
