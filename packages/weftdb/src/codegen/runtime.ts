/**
 * Turns a `SchemaDefinition` into the runtime `SchemaDescriptor`
 * `client/schema.ts` requires. `createClientProtocol` takes it as `authoring`.
 */

import { Temporal } from "@js-temporal/polyfill";

import type { CanonicalBytes, ScopeId, WriterId } from "../core/protocol/index.ts";
import type { AuthoredIdentity, ClientDurableState, MergeResolver } from "../core/client/index.ts";
import type {
  FieldCodec,
  FieldDescriptor,
  TableDescriptor,
  SchemaArtifactHash,
  SchemaDescriptor,
} from "../client/schema.ts";
import { diff3 } from "../client/diff3.ts";
import { digestCanonicalBytes } from "../shared/codec/digest.ts";
import { encodeRowUid } from "../shared/codec/row-uid.ts";
import { attemptHashOf } from "../shared/codec/attempt-hash.ts";
import { stableHash, stableStringify, type WireValue } from "../shared/codec/json-value.ts";
import {
  fieldStorage,
  identityCodec,
  identityOf,
  type FieldDefinition,
  type FieldStorageKind,
  type IdentityCodec,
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

function temporalInstantFieldCodec(): FieldCodec<Temporal.Instant> {
  return {
    encode: (value) => encoder.encode(value.toString()),
    decode: (bytes) => Temporal.Instant.from(decoder.decode(bytes)),
  };
}

/** §7.3 codec for a wire identity's codec token, per token type. */
export function codecForToken(codec: IdentityCodec): FieldCodec {
  if (codec === "date") return temporalInstantFieldCodec();
  return jsonFieldCodec();
}

function codecFor(field: FieldDefinition): FieldCodec {
  return codecForToken(identityCodec(field));
}

/**
 * §7.3 diff3 wraps the JSON string codec through decode, diff3, encode.
 * A `current` that does not decode (non-conformant peer bytes) merges against empty text.
 * Per §4.9 step 1, `baseFromCurrent` still names the relay's actual bytes and hash,
 * so the retry's exact-base condition matches regardless.
 */
function diff3JsonMergeResolver(): MergeResolver {
  const codec = jsonFieldCodec();
  const textOf = (bytes: CanonicalBytes): string => {
    try {
      const decoded = codec.decode(bytes);
      return typeof decoded === "string" ? decoded : "";
    } catch {
      return "";
    }
  };
  return ({ local, base, current }) => {
    const localText = textOf(local);
    const baseText = base === null ? "" : textOf(base);
    const currentText = current.kind === "absent" ? "" : textOf(current.record.value);
    const { value } = diff3(baseText, localText, currentText);
    return codec.encode(value);
  };
}

// ===========================================================================
// Generated descriptor: `SchemaDescriptor` plus per-field SQL storage kind,
// which `FieldDescriptor` does not include.
// ===========================================================================

export interface GeneratedFieldDescriptor extends FieldDescriptor {
  readonly storage: FieldStorageKind;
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
 * §2.12 declared bound for accepted-but-unauthored intent.
 * Roughly sixty thousand text-sized edits, far exceeding what a §6.3 blocked clock
 * produces before pressure is noticed, yet small enough for mobile storage quota.
 */
const DEFAULT_HELD_INTENT_LIMIT_BYTES = 16 * 1024 * 1024;

/** Local integrity hash over the whole definition codegen consumes. */
function artifactHashOf(schema: SchemaDefinition): SchemaArtifactHash {
  return stableHash(schema as unknown as WireValue) as SchemaArtifactHash;
}

/** Runtime `SchemaDescriptor` for a `SchemaDefinition`. */
export function buildSchemaDescriptor(
  schema: SchemaDefinition,
  options: BuildSchemaDescriptorOptions,
): GeneratedSchema {
  const tables: GeneratedTableDescriptor[] = Object.entries(schema.collections).map(([tableName, collection]) => ({
    table: tableName as TableDescriptor["table"],
    kind: collection.kind,
    retired: collection.retired,
    fields: Object.entries(collection.fields).map(([fieldName, field]) => ({
      field: identityOf(fieldName, field) as FieldDescriptor["field"],
      merge: field.merge,
      codec: codecFor(field),
      column: fieldName,
      storage: fieldStorage(field),
      nullable: field.nullable,
      ...(field.default === undefined ? {} : { fallback: field.default }),
      ...(field.values === undefined ? {} : { values: field.values }),
    })),
  }));

  return {
    scopeId: options.scopeId,
    artifactHash: artifactHashOf(schema),
    tables,
    retired: schema.retired,
    clientRetryLimit: options.clientRetryLimit ?? DEFAULT_CLIENT_RETRY_LIMIT,
    heldIntentLimitBytes: options.heldIntentLimitBytes ?? DEFAULT_HELD_INTENT_LIMIT_BYTES,
    resolveMerge: diff3JsonMergeResolver(),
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
