/**
 * §7.3 durable-state fixture kit shared by every property test that builds a
 * `ClientDurableState` field by field; row/field record shape, shadow/local
 * mutators, and arbitrary over the mutation kinds common to all. Parameterised
 * by schema definition, table and field-name union so each caller supplies only
 * what is specific to its own fixture.
 */
import fc from "fast-check";

import {
  authorLocalMutation,
  fieldKeyOf,
  holdLocalMutation,
  rowKeyOf,
} from "../../packages/weftdb/src/core/client/index.ts";
import type { ClientAuthoringConfig, ClientDurableState } from "../../packages/weftdb/src/core/client/index.ts";
import { identityOf, type SchemaDefinition } from "../../packages/weftdb/src/codegen/dsl.ts";
import type {
  FieldName,
  FieldRecord,
  Hlc,
  RelaySeq,
  RowRecord,
  RowUid,
  ScopeId,
  TableName,
  TombstoneSeq,
  WriterId,
} from "../../packages/weftdb/src/core/protocol/index.ts";

/** A fixture's schema, table and scope. */
export interface FixtureContext {
  readonly definition: SchemaDefinition;
  readonly table: TableName;
  readonly scopeId: ScopeId;
}

/** Wire identity a declared field name resolves to under `ctx.definition` per §7.3. */
export function identityFor<Fields extends string>(ctx: FixtureContext, field: Fields): FieldName {
  const declared = ctx.definition.collections[String(ctx.table)]?.fields[field];
  if (declared === undefined) throw new Error(`fixture: ${String(ctx.table)}.${field} is not declared`);
  return identityOf(field, declared) as FieldName;
}

export function hlcAt(tick: number, writerId: WriterId): Hlc {
  return { wallMs: tick, logicalCounter: 0, writerId };
}

export function liveRow(ctx: FixtureContext, rowUid: RowUid, relaySeq: number, hlc: Hlc): RowRecord {
  return {
    table: ctx.table,
    rowUid,
    scopeId: ctx.scopeId,
    liveness: { state: "live", hlc },
    relaySeq: relaySeq as RelaySeq,
  };
}

export function deletedRow(
  ctx: FixtureContext,
  rowUid: RowUid,
  relaySeq: number,
  hlc: Hlc,
  tombstoneSeq: number,
): RowRecord {
  return {
    table: ctx.table,
    rowUid,
    scopeId: ctx.scopeId,
    liveness: { state: "deleted", hlc, tombstoneSeq: tombstoneSeq as TombstoneSeq, tombstonedAtRelayMs: hlc.wallMs },
    relaySeq: relaySeq as RelaySeq,
  };
}

export function fieldRecord(
  ctx: FixtureContext,
  rowUid: RowUid,
  field: FieldName,
  value: Uint8Array,
  hlc: Hlc,
  relaySeq = 0,
): FieldRecord {
  return { table: ctx.table, rowUid, field, scopeId: ctx.scopeId, value, hlc, relaySeq: relaySeq as RelaySeq };
}

/** Adds an authoritative, fieldless row per §2.10 if none exists. */
export function ensureRow(
  state: ClientDurableState,
  ctx: FixtureContext,
  rowUid: RowUid,
  hlc: Hlc,
): ClientDurableState {
  const key = rowKeyOf({ table: ctx.table, rowUid });
  if (state.shadow.rows[key] !== undefined) return state;
  return {
    ...state,
    shadow: { ...state.shadow, rows: { ...state.shadow.rows, [key]: liveRow(ctx, rowUid, 0, hlc) } },
  };
}

/** Installs shadow field value under an arbitrary wire identity. */
export function withRawShadowField(
  state: ClientDurableState,
  ctx: FixtureContext,
  rowUid: RowUid,
  identity: FieldName,
  value: Uint8Array,
  hlc: Hlc,
): ClientDurableState {
  const ensured = ensureRow(state, ctx, rowUid, hlc);
  const key = fieldKeyOf({ table: ctx.table, rowUid, field: identity });
  return {
    ...ensured,
    shadow: {
      ...ensured.shadow,
      fields: { ...ensured.shadow.fields, [key]: fieldRecord(ctx, rowUid, identity, value, hlc) },
    },
  };
}

/** Installs field value under a declared field name. */
export function withShadowField<Fields extends string>(
  state: ClientDurableState,
  ctx: FixtureContext,
  rowUid: RowUid,
  field: Fields,
  value: Uint8Array,
  hlc: Hlc,
): ClientDurableState {
  return withRawShadowField(state, ctx, rowUid, identityFor(ctx, field), value, hlc);
}

/** Hard purge of field shadow record per §6.10; no successor written. */
export function withShadowFieldCleared<Fields extends string>(
  state: ClientDurableState,
  ctx: FixtureContext,
  rowUid: RowUid,
  field: Fields,
): ClientDurableState {
  const identity = identityFor(ctx, field);
  const key = fieldKeyOf({ table: ctx.table, rowUid, field: identity });
  if (state.shadow.fields[key] === undefined) return state;
  const fields = { ...state.shadow.fields };
  delete fields[key];
  return { ...state, shadow: { ...state.shadow, fields } };
}

/** Installs row liveness. */
export function withShadowLiveness(
  state: ClientDurableState,
  ctx: FixtureContext,
  rowUid: RowUid,
  deleted: boolean,
  hlc: Hlc,
  tombstoneSeq: number,
): ClientDurableState {
  const ensured = ensureRow(state, ctx, rowUid, hlc);
  const key = rowKeyOf({ table: ctx.table, rowUid });
  const existing = ensured.shadow.rows[key];
  const relaySeq = (existing?.relaySeq ?? 0) as number;
  const record = deleted ? deletedRow(ctx, rowUid, relaySeq, hlc, tombstoneSeq) : liveRow(ctx, rowUid, relaySeq, hlc);
  return { ...ensured, shadow: { ...ensured.shadow, rows: { ...ensured.shadow.rows, [key]: record } } };
}

export type LocalFieldOp<Fields extends string> =
  { readonly kind: "set"; readonly field: Fields; readonly value: string } | { readonly kind: "delete" | "restore" };

export interface LocalOpOutcome {
  readonly durable: ClientDurableState;
  readonly authored: boolean;
}

function intentFor<Fields extends string>(
  ctx: FixtureContext,
  rowUid: RowUid,
  op: LocalFieldOp<Fields>,
): { readonly ops: readonly unknown[] } {
  const target = { kind: "row" as const, row: { table: ctx.table, rowUid } };
  if (op.kind === "set") {
    return {
      ops: [
        {
          kind: "set" as const,
          target,
          field: identityFor(ctx, op.field),
          value: canonicalOf(op.value),
          mode: "lww" as const,
        },
      ],
    };
  }
  return { ops: [{ kind: op.kind, target }] };
}

/** Per §2.10, canonical bytes for a fixture string value matching `world.fixtures.ts`'s `canonical`. */
function canonicalOf(value: string): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

/** Unsettled local intent via `authorLocalMutation`. */
export function withLocalOp<Fields extends string>(
  state: ClientDurableState,
  ctx: FixtureContext,
  rowUid: RowUid,
  op: LocalFieldOp<Fields>,
  config: ClientAuthoringConfig,
  nowMs: number,
  hlc: Hlc,
): LocalOpOutcome {
  const ensured = ensureRow(state, ctx, rowUid, hlc);
  const authored = authorLocalMutation(ensured, intentFor(ctx, rowUid, op) as never, config, nowMs);
  return authored === null ? { durable: ensured, authored: false } : { durable: authored.durable, authored: true };
}

/** Accepted-but-unauthored intent via `holdLocalMutation` per §2.12; never authored. */
export function withHeldSet<Fields extends string>(
  state: ClientDurableState,
  ctx: FixtureContext,
  rowUid: RowUid,
  field: Fields,
  value: string,
  config: ClientAuthoringConfig,
  hlc: Hlc,
): ClientDurableState {
  const ensured = ensureRow(state, ctx, rowUid, hlc);
  const intent = intentFor(ctx, rowUid, { kind: "set", field, value });
  const held = holdLocalMutation(ensured, intent as never, config, true);
  return held === null ? ensured : held.durable;
}

// ---------------------------------------------------------------------------

export type BaseStep<Fields extends string> =
  | { readonly kind: "shadowField"; readonly row: number; readonly field: Fields; readonly value: string }
  | { readonly kind: "shadowLiveness"; readonly row: number; readonly deleted: boolean }
  | { readonly kind: "localSet"; readonly row: number; readonly field: Fields; readonly value: string }
  | { readonly kind: "localDelete"; readonly row: number }
  | { readonly kind: "localRestore"; readonly row: number };

export interface BaseStepConfig<Fields extends string> {
  readonly fields: readonly Fields[];
  readonly rowCount: number;
  /** Defaults to 6. */
  readonly valueLength?: number;
}

export function baseStepArbitrary<Fields extends string>(
  config: BaseStepConfig<Fields>,
): fc.Arbitrary<BaseStep<Fields>> {
  const rowArb = fc.integer({ min: 0, max: config.rowCount - 1 });
  const fieldArb = fc.constantFrom(...config.fields);
  const valueArb = fc.string({ maxLength: config.valueLength ?? 6 });
  return fc.oneof(
    fc.record({ kind: fc.constant("shadowField" as const), row: rowArb, field: fieldArb, value: valueArb }),
    fc.record({ kind: fc.constant("shadowLiveness" as const), row: rowArb, deleted: fc.boolean() }),
    fc.record({ kind: fc.constant("localSet" as const), row: rowArb, field: fieldArb, value: valueArb }),
    fc.record({ kind: fc.constant("localDelete" as const), row: rowArb }),
    fc.record({ kind: fc.constant("localRestore" as const), row: rowArb }),
  );
}

/** Applies one `BaseStep` at `rowUid`/`hlc`/`nowMs`. */
export function applyBaseStep<Fields extends string>(
  state: ClientDurableState,
  ctx: FixtureContext,
  step: BaseStep<Fields>,
  config: ClientAuthoringConfig,
  rowUid: RowUid,
  hlc: Hlc,
  nowMs: number,
): ClientDurableState {
  switch (step.kind) {
    case "shadowField":
      return withShadowField(state, ctx, rowUid, step.field, canonicalOf(step.value), hlc);
    case "shadowLiveness":
      return withShadowLiveness(state, ctx, rowUid, step.deleted, hlc, hlc.wallMs);
    case "localSet":
      return withLocalOp(state, ctx, rowUid, { kind: "set", field: step.field, value: step.value }, config, nowMs, hlc)
        .durable;
    case "localDelete":
      return withLocalOp(state, ctx, rowUid, { kind: "delete" }, config, nowMs, hlc).durable;
    case "localRestore":
      return withLocalOp(state, ctx, rowUid, { kind: "restore" }, config, nowMs, hlc).durable;
  }
}
