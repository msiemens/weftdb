/**
 * Per §7.3, materializing arbitrary bytes under an already-admitted identity
 * must never leave `applyMaterializationBatch`'s transaction half-applied,
 * regardless of what those bytes decode to under the identity's codec.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import {
  applyMaterializationBatch,
  buildMaterializationBatch,
} from "../packages/weftdb/src/client/persistence/materialize.ts";
import { installFrameworkSchema, reconcileClientSchema } from "../packages/weftdb/src/client/persistence/sqlite.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import { asyncSqlExecutor, type AsyncSqlExecutor } from "../packages/weftdb/src/shared/sql/executor.ts";
import { buildSchemaDescriptor } from "../packages/weftdb/src/codegen/runtime.ts";
import { defineSchema, S } from "../packages/weftdb/src/codegen/dsl.ts";
import type { ClientDurableState } from "../packages/weftdb/src/core/client/index.ts";
import { encodeRowUid } from "../packages/weftdb/src/shared/codec/row-uid.ts";
import type {
  CreatorRowSeq,
  RelaySeq,
  RowUid,
  TableName,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";
import { CLIENT_IDS, SCOPE_ID, initialDurableState } from "./world/world.fixtures.ts";
import { hlcAt, identityFor, withRawShadowField, type FixtureContext } from "./world/durable-state.ts";

const TABLE = "items" as TableName;
const WRITER = "w-1" as WriterId;
const REMOTE_WRITER = "w-remote" as WriterId;

const FIELD_NAMES = ["str", "num", "flag", "payload", "when"] as const;
type FuzzedField = (typeof FIELD_NAMES)[number];

const definition = defineSchema({
  items: S.collection({
    str: S.string(),
    num: S.number(),
    flag: S.boolean(),
    payload: S.json(),
    when: S.date(),
  }),
});
const schema = buildSchemaDescriptor(definition, { scopeId: SCOPE_ID });
const ctx: FixtureContext = { definition, table: TABLE, scopeId: SCOPE_ID };

function baseDurable(): ClientDurableState {
  return initialDurableState(CLIENT_IDS[0]);
}

function withCursor(state: ClientDurableState, lastRelaySeq: number): ClientDurableState {
  return { ...state, lastRelaySeq: lastRelaySeq as RelaySeq };
}

let rowSeq = 0;
function freshRowUid(): RowUid {
  rowSeq += 1;
  return encodeRowUid(WRITER, rowSeq as CreatorRowSeq);
}

async function freshExecutor(): Promise<AsyncSqlExecutor> {
  const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
  await installFrameworkSchema(executor);
  await reconcileClientSchema(executor, definition, schema, baseDurable());
  return executor;
}

/**
 * Applies one fuzzed pull with a shadow field in `next` under `field`'s
 * identity, advancing the cursor to `nextRelaySeq`.
 */
async function runFuzzedPull(
  executor: AsyncSqlExecutor,
  field: FuzzedField,
  bytes: Uint8Array,
  nextRelaySeq: number,
): Promise<{ readonly batch: ReturnType<typeof buildMaterializationBatch> }> {
  const rowUid = freshRowUid();
  const previous = baseDurable();
  const identity = identityFor(ctx, field);
  const next = withCursor(
    withRawShadowField(baseDurable(), ctx, rowUid, identity, bytes, hlcAt(1, REMOTE_WRITER)),
    nextRelaySeq,
  );

  const batch = buildMaterializationBatch(schema, previous, next);
  await executor.transaction(async (tx) => {
    await applyMaterializationBatch(tx, schema, batch);
  });
  return { batch };
}

describe("applyMaterializationBatch never wedges on fuzzed pull bytes", () => {
  it("commits and advances the cursor for arbitrary bytes under any declared identity, including zero-length", async () => {
    const executor = await freshExecutor();
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...FIELD_NAMES),
        fc.uint8Array({ minLength: 0, maxLength: 256 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (field, bytes, nextRelaySeq) => {
          const { batch } = await runFuzzedPull(executor, field, bytes, nextRelaySeq);
          expect(batch.cursor).toBe(nextRelaySeq);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("commits and advances the cursor for a zero-length value, for every declared codec token", async () => {
    const executor = await freshExecutor();
    for (const field of FIELD_NAMES) {
      const { batch } = await runFuzzedPull(executor, field, new Uint8Array(0), 42);
      expect(batch.cursor).toBe(42);
    }
  });
});
