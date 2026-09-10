/**
 * Schema the protocol layer requires from codegen: a runtime
 * `SchemaDescriptor` and a `SchemaShape` type for the mutation surface.
 *
 * The relay is blind to these declarations (§1.2, §7.1), so they must be
 * handed in. §1.3 puts conformance inside the schema-conformant-client
 * assumption.
 */

import type { CanonicalBytes, FieldName, ScopeId, TableName } from "../core/protocol/index.ts";
import type { ClientAuthoringConfig } from "../core/client/index.ts";
import type { Brand } from "../core/shared/brand.ts";
import { quoteIdent } from "../codegen/shared.ts";

/**
 * Local integrity hash over the full schema definition codegen consumes.
 * Not a wire identity. It has no protocol brand and never reaches the relay.
 */
export type SchemaArtifactHash = Brand<string, "SchemaArtifactHash">;

/**
 * §7.2 merge annotations. The only relay-visible effect is which primitive
 * the client emits (§1.3): `lww` → `LwwSetOp` (§4.6), `diff3` →
 * `ExactBaseSetOp` (§4.7-§4.9), `immutable` → no later set, refused locally.
 * The relay is blind to the annotation (§1.2, §7.1); choosing the wrong
 * primitive silently leaves the convergence theorem.
 */
export type FieldMergeMode = "lww" | "diff3" | "immutable";

/**
 * §2.10 canonical bytes. Codegen owns the value type; the protocol layer
 * round-trips `CanonicalBytes` for §4.8's exact-base hash, §4.9's merge, the
 * domain-column write, and §7.11's conflict rendering.
 *
 * `encode` must produce the same bytes for semantically equal values: §4.6
 * duplicate detection is decided bytewise on the relay.
 */
export interface FieldCodec<Value = unknown> {
  encode(value: Value): CanonicalBytes;
  decode(bytes: CanonicalBytes): Value;
}

/**
 * One synchronized field as the protocol layer sees it.
 *
 * The core consults `merge` while authoring via `ClientAuthoringConfig`.
 * Choosing `LwwSetOp` vs `ExactBaseSetOp` also chooses whether to read a
 * §4.7 exact base and record `baseSource` (§2.13): decisions covered by
 * §8.22 and §8.25, which must stay inside `ClientProtocol.step`.
 */
export interface FieldDescriptor {
  readonly field: FieldName;
  readonly merge: FieldMergeMode;
  readonly codec: FieldCodec;
  /**
   * Domain column this field materializes into (§2.12). Named rather than
   * derived: §7.3 reserves the old wire identity after a rename, so
   * `FieldName` and the column name can differ.
   */
  readonly column: string;
  readonly nullable: boolean;
  /** §2.10 read-time default for an ABSENT field. Never stored, never authored. */
  readonly fallback?: unknown;
  /** §7.3 gives an enum field's declared values, closed at write time regardless of the open read type. */
  readonly values?: readonly string[];
}

/**
 * Log vs ordinary collection. Codegen omits set/delete/restore for
 * `log`; a non-conformant `set` is ordinary LWW at the relay.
 */
export interface TableDescriptor {
  readonly table: TableName;
  readonly kind: "collection" | "log";
  readonly fields: readonly FieldDescriptor[];
  /** §7.3 field identities retired from this collection. */
  readonly retired: readonly string[];
}

/**
 * Everything the protocol layer requires from generated schema.
 *
 * Extends `ClientAuthoringConfig`, which is already the core's schema contract
 * (§2.4 attempt hash, §2.10 digest, §2.6 row-uid codec, §4.9 merge,
 * §2.1 writer mint, §2.12 local-id mint).
 */
export interface SchemaDescriptor extends ClientAuthoringConfig {
  readonly scopeId: ScopeId;
  readonly artifactHash: SchemaArtifactHash;
  readonly tables: readonly TableDescriptor[];
  /** §7.3 retired collection names. */
  readonly retired: readonly string[];
}

/** §7.3 maps (table, wire identity) to field descriptor. */
export function fieldIndex<Table extends TableDescriptor>(
  tables: readonly Table[],
): (table: TableName, identity: FieldName) => Table["fields"][number] | undefined {
  const byTable = new Map<string, Map<string, Table["fields"][number]>>();
  for (const table of tables) {
    const byIdentity = new Map<string, Table["fields"][number]>();
    for (const field of table.fields) byIdentity.set(String(field.field), field);
    byTable.set(String(table.table), byIdentity);
  }
  return (table, identity) => byTable.get(String(table))?.get(String(identity));
}

/**
 * §7.11 describes a column a row-hiding predicate checks and which of the two
 * clauses applies. `hasDefault` selects the read-time default clause when true.
 */
export interface RequiredColumn {
  readonly column: string;
  readonly hasDefault: boolean;
}

/** The subset of a field's shape `requiredColumns` needs, so a caller without a full descriptor can still build it. */
export interface RequiredColumnField {
  readonly column: string;
  readonly nullable: boolean;
  readonly fallback?: unknown;
}

/**
 * §7.11 defines required columns. A non-nullable field with no default has no
 * honest value when absent or null. A field with a default is dishonest only as
 * a stored null, absence being covered by the default. One predicate per table
 * hides such rows on every read path.
 */
export function requiredColumns(table: { readonly fields: readonly RequiredColumnField[] }): readonly RequiredColumn[] {
  return table.fields
    .filter((field) => !field.nullable)
    .map((field) => ({ column: field.column, hasDefault: field.fallback !== undefined }));
}

/**
 * §7.11 generates SQL predicates from required columns. Without a default,
 * `_weft_present_column = 1 AND column IS NOT NULL` hides absence and null.
 * With a default, `(_weft_present_column = 0 OR column IS NOT NULL)` hides only
 * null. One clause per `requiredColumns` entry.
 */
export function requiredColumnsSql(required: readonly RequiredColumn[]): readonly string[] {
  return required.map((column) => {
    const present = quoteIdent(`_weft_present_${column.column}`);
    const notNull = `${quoteIdent(column.column)} IS NOT NULL`;
    return column.hasDefault ? `(${present} = 0 OR ${notNull})` : `${present} = 1 AND ${notNull}`;
  });
}

/**
 * Compile-time schema: table names, field names, and value types. Relations,
 * indexes, and query shapes belong to the query collaborator (§7.1).
 *
 * §7.3 closes `write` where `row` is open (an enum field), preventing values
 * read back from being handed to `create`/`set`/`update` unnarrowed. Optional
 * for a hand-written `SchemaShape` with no such field.
 */
interface TableShape {
  readonly row: Readonly<Record<string, unknown>>;
  readonly write?: Readonly<Record<string, unknown>>;
}

export type SchemaShape = Readonly<Record<string, TableShape>>;

export type TableOf<S extends SchemaShape> = Extract<keyof S, string>;

export type RowOf<S extends SchemaShape, T extends TableOf<S>> = S[T]["row"];

/** §7.3 gives `S[T]`'s declared `write` shape, defaulting to `row`. */
export type WriteRowOf<S extends SchemaShape, T extends TableOf<S>> = S[T] extends { readonly write: infer Write }
  ? Write
  : RowOf<S, T>;

/** Field names from the write shape, which `set` uses and read/write share. */
export type FieldOf<S extends SchemaShape, T extends TableOf<S>> = Extract<keyof WriteRowOf<S, T>, string>;
