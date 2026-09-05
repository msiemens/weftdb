/**
 * Turns a `SchemaDefinition` into the runtime `SchemaDescriptor`
 * `client/schema.ts` requires. `createClientProtocol` takes it as `authoring`.
 */

import { Temporal } from "@js-temporal/polyfill";

import type { SchemaVersion, ScopeId, WriterId } from "../core/protocol/index.ts";
import type { AuthoredIdentity, ClientDurableState } from "../core/client/index.ts";
import type { FieldCodec, FieldDescriptor, TableDescriptor, SchemaDescriptor } from "../client/schema.ts";
import { diff3MergeResolver } from "../client/diff3.ts";
import { digestCanonicalBytes } from "../shared/codec/digest.ts";
import { encodeRowUid } from "../shared/codec/row-uid.ts";
import { attemptHashOf } from "../shared/codec/attempt-hash.ts";
import { stableStringify, type WireValue } from "../shared/codec/json-value.ts";
import {
  fieldStorage,
  schemaHash as computeSchemaHash,
  type FieldDefinition,
  type FieldStorageKind,
  type SchemaDefinition,
} from "./dsl.ts";

// ===========================================================================
// Field codecs
// ===========================================================================

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Codec for every field except diff3. Canonical bytes are UTF-8 of
 * `stableStringify` JSON, so equal values encode equally even for nested
 * `json` where `JSON.stringify` is unstable under key order. Required of
 * `FieldCodec.encode`.
 */
function jsonFieldCodec(): FieldCodec {
  return {
    encode: (value) => encoder.encode(stableStringify(value as WireValue)),
    decode: (bytes) => JSON.parse(decoder.decode(bytes)) as unknown,
  };
}

/**
 * diff3 codec: the field's raw UTF-8, not JSON-quoted. `resolveMerge` is one
 * function for the whole schema and `MergeInput` has no field identity, so
 * every diff3 field must share this convention. `dsl.ts` requires `S.string()`.
 */
function diff3FieldCodec(): FieldCodec<string> {
  return {
    encode: (value) => encoder.encode(value),
    decode: (bytes) => decoder.decode(bytes),
  };
}

function temporalInstantFieldCodec(): FieldCodec<Temporal.Instant> {
  return {
    encode: (value) => encoder.encode(value.toString()),
    decode: (bytes) => Temporal.Instant.from(decoder.decode(bytes)),
  };
}

function codecFor(field: FieldDefinition): FieldCodec {
  if (field.merge === "diff3") return diff3FieldCodec();
  if (field.type === "date") return temporalInstantFieldCodec();
  return jsonFieldCodec();
}

// ===========================================================================
// Generated descriptor: `SchemaDescriptor` plus per-field SQL storage kind,
// which `FieldDescriptor` does not include.
// ===========================================================================

export interface GeneratedFieldDescriptor extends FieldDescriptor {
  readonly storage: FieldStorageKind;
  readonly nullable: boolean;
  /** §2.10 read-time default for an ABSENT field. Never stored, never authored. */
  readonly fallback?: unknown;
}

export interface GeneratedTableDescriptor extends TableDescriptor {
  readonly fields: readonly GeneratedFieldDescriptor[];
}

export interface GeneratedSchema extends SchemaDescriptor {
  readonly tables: readonly GeneratedTableDescriptor[];
}

export interface BuildSchemaDescriptorOptions {
  readonly scopeId: ScopeId;
  /**
   * §3.20 client retry budget. Default sits far below
   * `RelayLimits.maxRetryableReceiptsPerSlot` (16) so hitting it aborts before
   * the client nears the relay ceiling.
   */
  readonly clientRetryLimit?: number;
  /**
   * §2.12 bound on accepted-but-unauthored intent. A deployment whose values
   * are larger than text, or whose devices have less room than a laptop,
   * should set its own.
   */
  readonly heldIntentLimitBytes?: number;
}

const DEFAULT_CLIENT_RETRY_LIMIT = 5;

/**
 * §2.12's declared bound. Roughly sixty thousand text-sized edits, which is
 * far more than a §7.5 refusal or a §6.3 blocked clock will produce before
 * someone notices the pressure, and small enough to leave room under a
 * mobile storage quota.
 */
const DEFAULT_HELD_INTENT_LIMIT_BYTES = 16 * 1024 * 1024;

/**
 * Runtime `SchemaDescriptor` for a `SchemaDefinition`. `schemaVersion` and
 * `schemaHash` come from `schema`; callers do not pass them. Inventing them
 * at runtime would break an immutable released wire identity.
 */
export function buildSchemaDescriptor(
  schema: SchemaDefinition,
  options: BuildSchemaDescriptorOptions,
): GeneratedSchema {
  const tables: GeneratedTableDescriptor[] = Object.entries(schema.collections).map(([tableName, collection]) => ({
    table: tableName as TableDescriptor["table"],
    kind: collection.kind,
    fields: Object.entries(collection.fields).map(([fieldName, field]) => ({
      field: fieldName as FieldDescriptor["field"],
      merge: field.merge,
      codec: codecFor(field),
      column: fieldName,
      storage: fieldStorage(field),
      nullable: field.nullable,
      ...(field.default === undefined ? {} : { fallback: field.default }),
    })),
  }));

  return {
    scopeId: options.scopeId,
    schemaVersion: schema.schemaVersion as SchemaVersion,
    schemaHash: computeSchemaHash(schema),
    tables,
    clientRetryLimit: options.clientRetryLimit ?? DEFAULT_CLIENT_RETRY_LIMIT,
    heldIntentLimitBytes: options.heldIntentLimitBytes ?? DEFAULT_HELD_INTENT_LIMIT_BYTES,
    resolveMerge: diff3MergeResolver,
    digest: digestCanonicalBytes,
    encodeRowUid,
    mintWriter: mintFreshWriter,
    attemptHash: attemptHashOf,
    mintIds: mintFreshIds,
  };
}

// Identity minting.

/**
 * Writer identity this installation has never used. Random at first boot and
 * at every writer-migration. Not derived from `installationId` (§2.1,
 * diagnostic only): cloning copies that field, so a derived identity would
 * collide with the database it was cloned from.
 */
function mintFreshWriter(_durable: ClientDurableState): WriterId {
  return crypto.randomUUID() as WriterId;
}

/**
 * Durable ids for a newly authored transaction. Random per call: production
 * authoring does not need a deterministic function of `durable`. Trace replay
 * does; the world-model fixture derives ids from `revision` for that.
 */
function mintFreshIds(_durable: ClientDurableState, purpose: string): AuthoredIdentity {
  const unique = crypto.randomUUID();
  return {
    localTxnRecordId: `ltr:${purpose}:${unique}` as AuthoredIdentity["localTxnRecordId"],
    logicalIntentId: `intent:${purpose}:${unique}` as AuthoredIdentity["logicalIntentId"],
    txnId: `txn:${purpose}:${unique}` as AuthoredIdentity["txnId"],
  };
}
