/**
 * Schema the protocol layer requires from codegen: a runtime
 * `SchemaDescriptor` and a `SchemaShape` type for the mutation surface.
 *
 * The relay is blind to these declarations (§1.2, §7.1), so they must be
 * handed in. §1.3 puts conformance inside the schema-conformant-client
 * assumption.
 */

import type {
  CanonicalBytes,
  FieldName,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  TableName,
} from "../core/protocol/index.ts";
import type { ClientAuthoringConfig } from "../core/client/index.ts";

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
}

/**
 * Event-log vs ordinary collection. Codegen omits set/delete/restore for
 * `eventLog`; a non-conformant `set` is ordinary LWW at the relay.
 */
export interface TableDescriptor {
  readonly table: TableName;
  readonly kind: "collection" | "eventLog";
  readonly fields: readonly FieldDescriptor[];
}

/**
 * Everything the protocol layer requires from generated schema.
 *
 * Extends `ClientAuthoringConfig` rather than paralleling it: that is already
 * the core's schema contract (§2.4 attempt hash, §2.10 digest, §2.6 row-uid codec,
 * §4.9 merge, §2.1 writer mint, §2.12 local-id mint). `schemaVersion` /
 * `schemaHash` are build artifacts the §7.5 handshake presents; inventing
 * them at runtime would defeat §7.3's immutable wire identities.
 */
export interface SchemaDescriptor extends ClientAuthoringConfig {
  readonly scopeId: ScopeId;
  readonly schemaVersion: SchemaVersion;
  readonly schemaHash: SchemaHash;
  readonly tables: readonly TableDescriptor[];
}

/**
 * Compile-time schema: table names, field names, and value types. Relations,
 * indexes, and query shapes belong to the query collaborator (§7.1).
 */
interface TableShape {
  readonly row: Readonly<Record<string, unknown>>;
}

export type SchemaShape = Readonly<Record<string, TableShape>>;

export type TableOf<S extends SchemaShape> = Extract<keyof S, string>;

export type RowOf<S extends SchemaShape, T extends TableOf<S>> = S[T]["row"];

export type FieldOf<S extends SchemaShape, T extends TableOf<S>> = Extract<keyof RowOf<S, T>, string>;
