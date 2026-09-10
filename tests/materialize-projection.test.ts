/**
 * §7.3 defines `buildMaterializationBatch` + `applyMaterializationBatch` as
 * lossless projection. One batch from empty prior state to final durable state
 * lands the same domain tables as replaying every consecutive transition.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import {
  applyMaterializationBatch,
  buildMaterializationBatch,
} from "../packages/weftdb/src/client/persistence/materialize.ts";
import type { ClientDurableState } from "../packages/weftdb/src/core/client/index.ts";
import { buildSchemaDescriptor } from "../packages/weftdb/src/codegen/runtime.ts";
import { defineSchema, S } from "../packages/weftdb/src/schema.ts";
import { generateClientDdl } from "../packages/weftdb/src/codegen/index.ts";
import { splitSql } from "../packages/weftdb/src/shared/sql/ddl.ts";
import {
  asyncSqlExecutor,
  type AsyncSqlExecutor,
  type SqlRow,
  type SqlValue,
} from "../packages/weftdb/src/shared/sql/executor.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import type { CreatorRowSeq, RowUid, WriterId } from "../packages/weftdb/src/core/protocol/index.ts";
import {
  ALL_FIELDS,
  CLIENT_IDS,
  SCOPE_ID,
  TABLE,
  demoAuthoringConfig,
  initialDurableState,
  encodeRowUid,
} from "./world/world.fixtures.ts";
import {
  applyBaseStep,
  baseStepArbitrary,
  hlcAt,
  withShadowFieldCleared,
  type BaseStep,
  type FixtureContext,
} from "./world/durable-state.ts";

const definition = defineSchema({
  notes: S.collection({
    title: S.string(),
    tag: S.string({ nullable: true }),
    body: S.string({ merge: "diff3", default: "" }),
  }),
});
const schema = buildSchemaDescriptor(definition, { scopeId: SCOPE_ID });
const ctx: FixtureContext = { definition, table: TABLE, scopeId: SCOPE_ID };

const REMOTE_WRITER = "w-remote" as WriterId;
const ROW_COUNT = 3;

const base = (): ClientDurableState => initialDurableState(CLIENT_IDS[0]);
const rowUidFor = (n: number): RowUid => encodeRowUid(`w-${String(CLIENT_IDS[0])}` as WriterId, n as CreatorRowSeq);

function emptyOf(state: ClientDurableState): ClientDurableState {
  return { ...state, shadow: { epoch: state.shadow.epoch, fields: {}, rows: {} }, overlay: { fields: {}, rows: {} } };
}

type Step = BaseStep<string> | { readonly kind: "shadowFieldClear"; readonly row: number; readonly field: string };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  baseStepArbitrary({ fields: ALL_FIELDS.map(String), rowCount: ROW_COUNT }),
  fc.record({
    kind: fc.constant("shadowFieldClear" as const),
    row: fc.integer({ min: 0, max: ROW_COUNT - 1 }),
    field: fc.constantFrom(...ALL_FIELDS.map(String)),
  }),
);

const chainArb = fc.array(stepArb, { minLength: 2, maxLength: 8 });

/** `states[0]` gives the same empty initial shape as `reconcileClientSchema`. */
function buildChain(steps: readonly Step[]): readonly ClientDurableState[] {
  const states: ClientDurableState[] = [base()];
  let tick = 0;
  for (const step of steps) {
    tick += 1;
    const current = states[states.length - 1];
    const rowUid = rowUidFor(step.row + 1);
    const hlc = hlcAt(tick, REMOTE_WRITER);
    if (step.kind === "shadowFieldClear") {
      states.push(withShadowFieldCleared(current, ctx, rowUid, step.field));
      continue;
    }
    states.push(applyBaseStep(current, ctx, step, demoAuthoringConfig, rowUid, hlc, 1_000));
  }
  return states;
}

async function freshDb(): Promise<AsyncSqlExecutor> {
  const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
  await executor.transaction(async (tx) => {
    for (const sql of splitSql(generateClientDdl(definition))) await tx.run({ sql, parameters: [] });
  });
  return executor;
}

async function domainRows(executor: AsyncSqlExecutor): Promise<readonly Record<string, SqlValue>[]> {
  return executor.all({
    sql: `SELECT * FROM "notes" ORDER BY _weft_row_uid`,
    parameters: [],
    decode: (row: SqlRow) => {
      const clone: Record<string, SqlValue> = { ...row };
      delete clone["_weft_rev"];
      return clone;
    },
  });
}

describe("materialization is a lossless projection", () => {
  it("stepwise materialization matches one batch from empty straight to the final state", async () => {
    await fc.assert(
      fc.asyncProperty(chainArb, async (steps) => {
        const states = buildChain(steps);
        const finalState = states[states.length - 1];

        const oneShot = await freshDb();
        await oneShot.transaction(async (tx) => {
          const batch = buildMaterializationBatch(schema, emptyOf(finalState), finalState);
          await applyMaterializationBatch(tx, schema, batch);
        });

        const stepwise = await freshDb();
        for (let i = 0; i < states.length - 1; i += 1) {
          const batch = buildMaterializationBatch(schema, states[i], states[i + 1]);
          await stepwise.transaction((tx) => applyMaterializationBatch(tx, schema, batch));
        }

        expect(await domainRows(stepwise)).toEqual(await domainRows(oneShot));
      }),
      { numRuns: 50 },
    );
  });
});
