/**
 * §7.3 accepts that `reconcileClientSchema` reconciles a live database to the
 * state that materializing the same durable state from scratch would produce,
 * without disturbing columns the earlier schema declared.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { installFrameworkSchema, reconcileClientSchema } from "../packages/weftdb/src/client/persistence/sqlite.ts";
import { fieldKeyOf } from "../packages/weftdb/src/core/client/index.ts";
import type { ClientDurableState } from "../packages/weftdb/src/core/client/index.ts";
import { buildSchemaDescriptor } from "../packages/weftdb/src/codegen/runtime.ts";
import { identityOf } from "../packages/weftdb/src/codegen/dsl.ts";
import { defineSchema, S } from "../packages/weftdb/src/schema.ts";
import {
  asyncSqlExecutor,
  type AsyncSqlExecutor,
  type SqlRow,
  type SqlValue,
} from "../packages/weftdb/src/shared/sql/executor.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import type { CreatorRowSeq, FieldName, RowUid, WriterId } from "../packages/weftdb/src/core/protocol/index.ts";
import {
  CLIENT_IDS,
  SCOPE_ID,
  TABLE,
  canonical,
  demoAuthoringConfig,
  initialDurableState,
  encodeRowUid,
} from "./world/world.fixtures.ts";
import {
  applyBaseStep,
  baseStepArbitrary,
  ensureRow,
  fieldRecord,
  hlcAt,
  identityFor,
  withHeldSet,
  type BaseStep,
  type FixtureContext,
} from "./world/durable-state.ts";

const s1Definition = defineSchema({
  notes: S.collection({ title: S.string(), tag: S.string({ nullable: true }) }),
});
const s1Schema = buildSchemaDescriptor(s1Definition, { scopeId: SCOPE_ID });

const s2Definition = defineSchema({
  notes: S.collection({ title: S.string(), tag: S.string({ nullable: true }), note: S.string({ nullable: true }) }),
});
const s2Schema = buildSchemaDescriptor(s2Definition, { scopeId: SCOPE_ID });

/** Per §7.3, a codec change (`string` → `number`) produces a different identity under the same column name. */
const codecChangeDefinition = defineSchema({
  notes: S.collection({ title: S.string(), tag: S.number({ nullable: true }) }),
});
const codecChangeSchema = buildSchemaDescriptor(codecChangeDefinition, { scopeId: SCOPE_ID });
const CHANGED_TAG_COLUMNS = ["tag", "_weft_present_tag", "_weft_relay_tag", "_weft_relay_hlc_tag"] as const;

const FIELDS = ["title", "tag"] as const;
type Field = (typeof FIELDS)[number];

const s1Ctx: FixtureContext = { definition: s1Definition, table: TABLE, scopeId: SCOPE_ID };

/** Per §7.3, the identity S2's new field will be tracked under even before S1 declares it. */
const NEW_FIELD_IDENTITY = identityOf("note", s2Definition.collections.notes.fields.note) as FieldName;

const REMOTE_WRITER = "w-remote" as WriterId;
const ROW_COUNT = 3;

const base = (): ClientDurableState => initialDurableState(CLIENT_IDS[0]);
const rowUidFor = (n: number): RowUid => encodeRowUid(`w-${String(CLIENT_IDS[0])}` as WriterId, n as CreatorRowSeq);

/**
 * Per §7.3, a peer can write under S2's not-yet-declared identity because
 * the relay is schema-blind. The durable state holds this before S1 declares it.
 */
function withUndeclaredField(
  state: ClientDurableState,
  rowUid: RowUid,
  value: string,
  hlc: ReturnType<typeof hlcAt>,
): ClientDurableState {
  const withRowState = ensureRow(state, s1Ctx, rowUid, hlc);
  const key = fieldKeyOf({ table: TABLE, rowUid, field: NEW_FIELD_IDENTITY });
  return {
    ...withRowState,
    shadow: {
      ...withRowState.shadow,
      fields: {
        ...withRowState.shadow.fields,
        [key]: fieldRecord(s1Ctx, rowUid, NEW_FIELD_IDENTITY, canonical(value), hlc),
      },
    },
  };
}

/** Per §5.5, a settled overlay entry mirrors the shadow value. */
function withSettledOverlay(state: ClientDurableState, rowUid: RowUid, field: Field): ClientDurableState {
  const identity = identityFor(s1Ctx, field);
  const key = fieldKeyOf({ table: TABLE, rowUid, field: identity });
  const shadowEntry = state.shadow.fields[key];
  if (shadowEntry === undefined) return state;
  return {
    ...state,
    overlay: {
      ...state.overlay,
      fields: { ...state.overlay.fields, [key]: { table: TABLE, rowUid, field: identity, value: shadowEntry.value } },
    },
  };
}

type Step =
  | BaseStep<Field>
  | { readonly kind: "undeclaredField"; readonly row: number; readonly value: string }
  | { readonly kind: "settledOverlay"; readonly row: number; readonly field: Field }
  | { readonly kind: "heldSet"; readonly row: number; readonly field: Field; readonly value: string };

const rowArb = fc.integer({ min: 0, max: ROW_COUNT - 1 });
const valueArb = fc.string({ maxLength: 6 });

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  baseStepArbitrary({ fields: FIELDS, rowCount: ROW_COUNT }),
  fc.record({ kind: fc.constant("undeclaredField" as const), row: rowArb, value: valueArb }),
  fc.record({ kind: fc.constant("settledOverlay" as const), row: rowArb, field: fc.constantFrom(...FIELDS) }),
  fc.record({ kind: fc.constant("heldSet" as const), row: rowArb, field: fc.constantFrom(...FIELDS), value: valueArb }),
);

const stepsArb = fc.array(stepArb, { minLength: 1, maxLength: 6 });

function buildDurable(steps: readonly Step[]): ClientDurableState {
  let state = base();
  let tick = 0;
  for (const step of steps) {
    tick += 1;
    const rowUid = rowUidFor(step.row + 1);
    const hlc = hlcAt(tick, REMOTE_WRITER);
    switch (step.kind) {
      case "undeclaredField":
        state = withUndeclaredField(state, rowUid, step.value, hlc);
        break;
      case "settledOverlay":
        state = withSettledOverlay(state, rowUid, step.field);
        break;
      case "heldSet":
        state = withHeldSet(state, s1Ctx, rowUid, step.field, step.value, demoAuthoringConfig, hlc);
        break;
      default:
        state = applyBaseStep(state, s1Ctx, step, demoAuthoringConfig, rowUid, hlc, 1_000);
    }
  }
  return state;
}

async function freshExecutor(): Promise<AsyncSqlExecutor> {
  const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
  await installFrameworkSchema(executor);
  return executor;
}

async function allRows(executor: AsyncSqlExecutor): Promise<readonly SqlRow[]> {
  return executor.all({
    sql: `SELECT * FROM "notes" ORDER BY _weft_row_uid`,
    parameters: [],
    decode: (row: SqlRow) => row,
  });
}

function withoutRev(row: SqlRow): Record<string, SqlValue> {
  const clone: Record<string, SqlValue> = { ...row };
  delete clone["_weft_rev"];
  return clone;
}

describe("reconcileClientSchema commutation", () => {
  it("reconciling S1 to S2 matches a from-scratch S2 materialization, and leaves S1 columns' values alone", async () => {
    await fc.assert(
      fc.asyncProperty(stepsArb, async (steps) => {
        const durable = buildDurable(steps);

        const shared = await freshExecutor();
        await reconcileClientSchema(shared, s1Definition, s1Schema, durable);
        const beforeS1 = await allRows(shared);

        await reconcileClientSchema(shared, s2Definition, s2Schema, durable);
        const afterS1ThenS2 = await allRows(shared);

        expect(afterS1ThenS2.length).toBe(beforeS1.length);
        for (let i = 0; i < beforeS1.length; i += 1) {
          for (const column of Object.keys(beforeS1[i])) {
            if (column === "_weft_rev") continue;
            expect(afterS1ThenS2[i][column]).toEqual(beforeS1[i][column]);
          }
        }

        const fresh = await freshExecutor();
        await reconcileClientSchema(fresh, s2Definition, s2Schema, durable);
        const freshS2 = await allRows(fresh);

        expect(afterS1ThenS2.map(withoutRev)).toEqual(freshS2.map(withoutRev));
      }),
      { numRuns: 50 },
    );
  });

  it("reconciling a field's changed codec matches a from-scratch materialization, and touches no other column", async () => {
    await fc.assert(
      fc.asyncProperty(stepsArb, async (steps) => {
        const durable = buildDurable(steps);

        const shared = await freshExecutor();
        await reconcileClientSchema(shared, s1Definition, s1Schema, durable);
        const beforeS1 = await allRows(shared);

        await reconcileClientSchema(shared, codecChangeDefinition, codecChangeSchema, durable);
        const afterChange = await allRows(shared);

        expect(afterChange.length).toBe(beforeS1.length);
        for (let i = 0; i < beforeS1.length; i += 1) {
          for (const column of Object.keys(beforeS1[i])) {
            if (column === "_weft_rev" || (CHANGED_TAG_COLUMNS as readonly string[]).includes(column)) continue;
            expect(afterChange[i][column]).toEqual(beforeS1[i][column]);
          }
        }

        const fresh = await freshExecutor();
        await reconcileClientSchema(fresh, codecChangeDefinition, codecChangeSchema, durable);
        const freshChange = await allRows(fresh);

        expect(afterChange.map(withoutRev)).toEqual(freshChange.map(withoutRev));
      }),
      { numRuns: 50 },
    );
  });
});
