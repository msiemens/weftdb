/** Application schema DSL consumed by code generation. */

import type { FieldMergeMode } from "../client/schema.ts";
import type { WireValue } from "../shared/codec/json-value.ts";

export interface FieldDefinition {
  type: "string" | "number" | "boolean" | "json" | "date" | "enum";
  merge: FieldMergeMode;
  nullable: boolean;
  values?: readonly string[];
  /** Client DDL index. Excluded from the wire schema. */
  index?: boolean;
  /** TypeScript type for a JSON field. Excluded from the wire schema. */
  jsonType?: JsonTypeReference;
  /** Read-time value for an absent field. Never persisted or transmitted. */
  default?: WireValue;
  /** `S.rank()`'s partition field. Excluded from the wire schema. */
  rank?: RankFieldOptions;
  /** §7.3 identity name. Defaults to the field name. */
  wire?: string;
}

/** §7.3 wire codec token appended after `~` by `identityOf`. Enum shares `string`. */
export type IdentityCodec = "string" | "number" | "boolean" | "json" | "date";

export function identityCodec(field: FieldDefinition): IdentityCodec {
  return field.type === "enum" ? "string" : field.type;
}

/** §7.3 wire identity combining `wire ?? localName`, `~`, and the codec token. */
export function identityOf(localName: string, field: FieldDefinition): string {
  return `${field.wire ?? localName}~${identityCodec(field)}`;
}

const IDENTITY_CODECS: readonly IdentityCodec[] = ["string", "number", "boolean", "json", "date"];

/** §7.3 wire identity split by `~` into wire name and codec token. */
export interface IdentityParts {
  readonly wire: string;
  readonly codec: IdentityCodec;
}

/** `undefined` if identity lacks a recognized codec suffix. */
export function parseIdentity(identity: string): IdentityParts | undefined {
  const at = identity.lastIndexOf("~");
  if (at < 0) return undefined;
  const codec = identity.slice(at + 1);
  if (!IDENTITY_CODECS.includes(codec as IdentityCodec)) return undefined;
  return { wire: identity.slice(0, at), codec: codec as IdentityCodec };
}

/** Field in the same collection a rank field's ordering is partitioned by. */
export interface RankFieldOptions {
  readonly scope: string;
}

/** SQLite representation for a domain field. */
export type FieldStorageKind = "number" | "boolean" | "text" | "json";

export function fieldStorage(field: FieldDefinition): FieldStorageKind {
  if (field.type === "number") return "number";
  if (field.type === "boolean") return "boolean";
  if (field.type === "json") return "json";
  return "text";
}

declare const jsonValue: unique symbol;

/** Phantom brand for a JSON field's TypeScript type. */
interface JsonValued<Value> {
  readonly [jsonValue]: (value: Value) => void;
}

/** Type reference emitted for a `json` field. */
export interface JsonTypeReference {
  readonly as: string;
  /** Import path relative to generated output. */
  readonly from?: string;
}

export interface CollectionDefinition {
  kind: "collection" | "log";
  fields: Record<string, FieldDefinition>;
  relationships: Record<string, RelationshipDefinition>;
  /** §7.3 field identities retired from this collection. */
  retired: readonly string[];
}

export interface CollectionOptions {
  readonly retired?: readonly string[];
}

export interface RelationshipDefinition {
  table: string;
  localField: string;
  foreignField: string;
  many: boolean;
}

/**
 * `foreignField` sentinel for a relationship that joins on the target's
 * `rowUid` rather than a declared field. `_weft_` is a reserved column
 * prefix (`assertDistinctSqlNames`), so no declared field name can equal
 * this value.
 */
export const ROW_UID_LINK = "_weft_row_uid" as const;
export type RowUidLink = typeof ROW_UID_LINK;

/** Relationship whose table and field names stay literal for type-checking. */
export type RelationshipTo<
  Table extends string,
  LocalField extends string,
  ForeignField extends string,
  Many extends boolean,
> = RelationshipDefinition & {
  readonly table: Table;
  readonly localField: LocalField;
  readonly foreignField: ForeignField;
  readonly many: Many;
};

export interface SchemaDefinition {
  collections: Record<string, CollectionDefinition>;
  /** §7.3 identities absent from `collections` on this schema. */
  retired: readonly string[];
}

export interface DefineSchemaOptions {
  readonly retired?: readonly string[];
}

/** Field definition with literal `type` and `nullable`. */
export type FieldOf<Type extends FieldDefinition["type"], Nullable extends boolean> = Omit<
  FieldDefinition,
  "type" | "nullable"
> & {
  readonly type: Type;
  readonly nullable: Nullable;
};

type FieldOptions<Nullable extends boolean = boolean> = Partial<
  Pick<FieldDefinition, "merge" | "index" | "default" | "wire">
> & {
  readonly nullable?: Nullable;
};

type JsonFieldOptions<Nullable extends boolean = boolean> = FieldOptions<Nullable> & Partial<JsonTypeReference>;

const TS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

function assertDeclaredJsonType(reference: JsonTypeReference): void {
  if (reference.as.trim().length === 0) throw new Error("a json field's declared type cannot be empty");
  if (reference.from === undefined) return;
  if (reference.from.trim().length === 0) {
    throw new Error(`json type ${reference.as} declares an empty module to import from`);
  }
  if (!TS_IDENTIFIER.test(reference.as)) {
    throw new Error(
      `json type ${JSON.stringify(reference.as)} is imported from ${JSON.stringify(reference.from)}, so it has to be ` +
        "a single identifier; drop `from` to use a type expression that needs no import",
    );
  }
}

function field<Type extends FieldDefinition["type"], const Nullable extends boolean = false>(
  type: Type,
  options: FieldOptions<Nullable> = {},
): FieldOf<Type, Nullable> {
  const definition: FieldDefinition = {
    type,
    merge: options.merge ?? "lww",
    nullable: options.nullable ?? false,
  };
  if (options.index !== undefined) definition.index = options.index;
  if (options.default !== undefined) definition.default = options.default;
  if (options.wire !== undefined) definition.wire = options.wire;
  return definition as FieldOf<Type, Nullable>;
}

function jsonField<Value = WireValue>(
  options: JsonFieldOptions & { readonly nullable: true },
): FieldOf<"json", true> & JsonValued<Value>;
function jsonField<Value = WireValue>(
  options?: JsonFieldOptions & { readonly nullable?: false },
): FieldOf<"json", false> & JsonValued<Value>;
function jsonField<Value = WireValue>(options?: JsonFieldOptions): FieldOf<"json", boolean> & JsonValued<Value>;
function jsonField<Value = WireValue>(options?: JsonFieldOptions): FieldDefinition & JsonValued<Value> {
  const definition = field("json", options);
  if (options?.as === undefined) return definition as FieldDefinition & JsonValued<Value>;
  const reference: JsonTypeReference =
    options.from === undefined ? { as: options.as } : { as: options.as, from: options.from };
  assertDeclaredJsonType(reference);
  return { ...definition, jsonType: reference } as FieldDefinition & JsonValued<Value>;
}

/** Restricts diff3 fields to the shared UTF-8 string codec. */
function assertMergeableType(type: FieldDefinition["type"], merge: FieldMergeMode): void {
  if (merge === "diff3" && type !== "string") {
    throw new Error(`a diff3 field must be declared with S.string(); got S.${type}()`);
  }
}

export const S = {
  string: <const Nullable extends boolean = false>(options?: FieldOptions<Nullable>): FieldOf<"string", Nullable> =>
    field("string", options),
  number: <const Nullable extends boolean = false>(options?: FieldOptions<Nullable>): FieldOf<"number", Nullable> => {
    assertMergeableType("number", options?.merge ?? "lww");
    return field("number", options);
  },
  boolean: <const Nullable extends boolean = false>(options?: FieldOptions<Nullable>): FieldOf<"boolean", Nullable> => {
    assertMergeableType("boolean", options?.merge ?? "lww");
    return field("boolean", options);
  },
  json: jsonField,
  date: <const Nullable extends boolean = false>(options?: FieldOptions<Nullable>): FieldOf<"date", Nullable> => {
    assertMergeableType("date", options?.merge ?? "lww");
    return field("date", options);
  },
  enum: <const Values extends readonly [string, ...string[]], const Nullable extends boolean = false>(
    values: Values,
    options?: FieldOptions<Nullable>,
  ): FieldOf<"enum", Nullable> & { readonly values: Values } => {
    if (new Set(values).size !== values.length) throw new Error(`enum values repeat: ${values.join(", ")}`);
    assertMergeableType("enum", options?.merge ?? "lww");
    return { ...field("enum", options), type: "enum", values };
  },
  /**
   * Fractional-index ordering field: `lww` string, indexed, ordering
   * compared only within one `scope` field's value. No `merge` option:
   * `diff3`'s line-splitting merge would corrupt a rank key.
   */
  rank: (options: RankFieldOptions): FieldOf<"string", false> & { readonly rank: RankFieldOptions } => {
    if (options.scope.trim().length === 0) throw new Error("S.rank requires a non-empty scope field name");
    return { ...field("string", { index: true }), rank: { scope: options.scope } };
  },
  collection: <
    const Fields extends Record<string, FieldDefinition>,
    const Relationships extends Record<string, RelationshipDefinition> = Record<string, never>,
  >(
    fields: Fields,
    relationships: Relationships = {} as Relationships,
    options: CollectionOptions = {},
  ): CollectionDefinition & {
    readonly fields: Fields;
    readonly relationships: Relationships;
  } => ({
    kind: "collection",
    fields,
    relationships,
    retired: options.retired ?? [],
  }),
  log: <
    const Fields extends Record<string, FieldDefinition>,
    const Relationships extends Record<string, RelationshipDefinition> = Record<string, never>,
  >(
    fields: Fields,
    relationships: Relationships = {} as Relationships,
    options: CollectionOptions = {},
  ): CollectionDefinition & {
    readonly fields: Fields;
    readonly relationships: Relationships;
  } => ({
    kind: "log",
    fields,
    relationships,
    retired: options.retired ?? [],
  }),
  hasMany: <const Table extends string, const LocalField extends string, const ForeignField extends string>(
    table: Table,
    localField: LocalField,
    foreignField: ForeignField,
  ): RelationshipTo<Table, LocalField, ForeignField, true> => ({
    table,
    localField,
    foreignField,
    many: true,
  }),
  hasOne: <const Table extends string, const LocalField extends string, const ForeignField extends string>(
    table: Table,
    localField: LocalField,
    foreignField: ForeignField,
  ): RelationshipTo<Table, LocalField, ForeignField, false> => ({
    table,
    localField,
    foreignField,
    many: false,
  }),
  /** Pass as `foreignField` to `hasOne`/`hasMany` to join on the target's protocol identity. */
  rowUid: ROW_UID_LINK,
};

export type ValidRelationships<Collections extends Record<string, CollectionDefinition>> = {
  readonly [Table in keyof Collections]: {
    readonly relationships: {
      readonly [Name in DeclaredKeys<Collections[Table]["relationships"]>]: ValidRelationship<
        Collections,
        Table,
        Collections[Table]["relationships"][Name]
      >;
    };
  };
};

type DeclaredKeys<Type> = keyof {
  [Key in keyof Type as string extends Key ? never : number extends Key ? never : Key]: Key;
} &
  keyof Type;

type ValidRelationship<
  Collections extends Record<string, CollectionDefinition>,
  Table extends keyof Collections,
  Relationship,
> = Relationship extends {
  readonly table: infer Target;
  readonly localField: infer Local;
  readonly foreignField: infer Foreign;
}
  ? {
      readonly table: CheckedName<Target, DeclaredKeys<Collections> & string>;
      readonly localField: CheckedName<Local, DeclaredKeys<Collections[Table]["fields"]> & string>;
      readonly foreignField: CheckedName<
        Foreign,
        RowUidLink | (Target extends keyof Collections ? DeclaredKeys<Collections[Target]["fields"]> & string : string)
      >;
    }
  : Relationship;

type CheckedName<Declared, Allowed extends string> = string extends Declared ? Declared : Allowed;

export function defineSchema<const Collections extends Record<string, CollectionDefinition>>(
  collections: Collections & NoInfer<ValidRelationships<Collections>>,
  options: DefineSchemaOptions = {},
): SchemaDefinition & { readonly collections: Collections } {
  const retired = options.retired ?? [];
  assertSchemaDefinition({ collections, retired });
  for (const [tableName, collection] of Object.entries(collections)) {
    for (const [relationshipName, relationship] of Object.entries(collection.relationships)) {
      assertResolvableRelationship(collections, tableName, relationshipName, relationship);
    }
    assertResolvableRank(tableName, collection);
  }
  return { collections, retired };
}

/**
 * §7.3 identity, wire, and reserved-name validation shared by `defineSchema`
 * and `.json` schema validation. Relationship and rank resolvability are
 * reported as `doctor` warnings, checked separately.
 */
export function assertSchemaDefinition(schema: SchemaDefinition): void {
  for (const [tableName, collection] of Object.entries(schema.collections)) {
    assertUsableName(tableName, tableName);
    for (const [fieldName, field] of Object.entries(collection.fields)) {
      assertUsableName(`${tableName}.${fieldName}`, fieldName);
      if (field.wire !== undefined) assertUsableWire(`${tableName}.${fieldName}`, field.wire);
    }
  }
  assertDistinctSqlNames(schema.collections);
  assertDistinctIdentities(schema.collections);
  for (const tableName of schema.retired) {
    if (Object.hasOwn(schema.collections, tableName)) {
      throw new Error(`retired names ${JSON.stringify(tableName)}, which this schema still declares as a collection`);
    }
  }
}

/**
 * Per §7.3, identities (`wire ?? localName` plus codec token) must be unique
 * within a collection. An identity a collection retires must not also be one
 * it currently declares.
 */
function assertDistinctIdentities(collections: Readonly<Record<string, CollectionDefinition>>): void {
  for (const [tableName, collection] of Object.entries(collections)) {
    const identities = new Map<string, string>();
    for (const [fieldName, field] of Object.entries(collection.fields)) {
      const identity = identityOf(fieldName, field);
      const claimed = identities.get(identity);
      if (claimed !== undefined) {
        throw new Error(
          `${tableName}.${claimed} and ${tableName}.${fieldName} both resolve to the identity ` +
            `${JSON.stringify(identity)}`,
        );
      }
      identities.set(identity, fieldName);
    }
    for (const identity of collection.retired) {
      const claimed = identities.get(identity);
      if (claimed !== undefined) {
        throw new Error(
          `${tableName}.retired names ${JSON.stringify(identity)}, which ${tableName}.${claimed} still declares`,
        );
      }
    }
  }
}

function assertResolvableRank(tableName: string, collection: CollectionDefinition): void {
  for (const [fieldName, definition] of Object.entries(collection.fields)) {
    if (definition.rank === undefined) continue;
    const path = `${tableName}.${fieldName}`;
    if (definition.rank.scope === fieldName) {
      throw new Error(`${path} scopes its rank by itself; name a different field`);
    }
    if (!Object.hasOwn(collection.fields, definition.rank.scope)) {
      throw new Error(
        `${path} scopes its rank by ${JSON.stringify(definition.rank.scope)}, which ${tableName} does not declare`,
      );
    }
  }
}

function assertResolvableRelationship(
  collections: Record<string, CollectionDefinition>,
  tableName: string,
  relationshipName: string,
  relationship: RelationshipDefinition,
): void {
  const path = `${tableName}.${relationshipName}`;
  const target = collections[relationship.table];
  if (target === undefined) {
    throw new Error(`${path} joins to ${JSON.stringify(relationship.table)}, which this schema does not define`);
  }
  const declaring = collections[tableName];
  if (declaring === undefined || !Object.hasOwn(declaring.fields, relationship.localField)) {
    throw new Error(
      `${path} joins on ${tableName}.${JSON.stringify(relationship.localField)}, which ${tableName} does not declare`,
    );
  }
  if (relationship.foreignField === ROW_UID_LINK) return;
  if (!Object.hasOwn(target.fields, relationship.foreignField)) {
    throw new Error(
      `${path} joins on ${relationship.table}.${JSON.stringify(relationship.foreignField)}, which ` +
        `${relationship.table} does not declare`,
    );
  }
}

/** C0 controls and DEL: they cannot survive as a column name. */
function hasControlCharacter(name: string): boolean {
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertUsableName(path: string, name: string): void {
  if (name.length === 0) throw new Error(`${path || "a collection"} has an empty name`);
  if (hasControlCharacter(name)) {
    throw new Error(`${path} contains a control character, which cannot survive as a column name`);
  }
  if (name.includes("~")) {
    throw new Error(`${path} contains "~", which §7.3 reserves as the wire-identity separator`);
  }
}

function assertUsableWire(path: string, wire: string): void {
  if (wire.length === 0) throw new Error(`${path}.wire is empty`);
  if (wire.includes("~")) {
    throw new Error(`${path}.wire contains "~", which §7.3 reserves as the wire-identity separator`);
  }
}

/** Normalizes ASCII letters using SQLite identifier semantics. */
function sqlIdentity(name: string): string {
  return name.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

function isReservedTableName(identity: string): boolean {
  return identity.startsWith("_weft_");
}

/** SQLite folds ASCII case and keeps tables and indexes in one namespace. */
export function assertDistinctSqlNames(collections: Readonly<Record<string, CollectionDefinition>>): void {
  const tables = new Map<string, string>();
  for (const tableName of Object.keys(collections)) {
    const identity = sqlIdentity(tableName);
    if (isReservedTableName(identity)) {
      throw new Error(`collection ${JSON.stringify(tableName)} uses the reserved _weft_ table-name prefix`);
    }
    const claimed = tables.get(identity);
    if (claimed !== undefined) {
      throw new Error(
        `collections ${JSON.stringify(claimed)} and ${JSON.stringify(tableName)} are one table to SQLite, which ` +
          "ignores the case of an ASCII letter in an identifier",
      );
    }
    tables.set(identity, tableName);
  }

  for (const [tableName, collection] of Object.entries(collections)) {
    const columns = new Map<string, string>();
    for (const fieldName of Object.keys(collection.fields)) {
      const identity = sqlIdentity(fieldName);
      if (identity.startsWith("_weft_")) {
        throw new Error(`${tableName}.${fieldName} uses reserved _weft_ prefix`);
      }
      const claimed = columns.get(identity);
      if (claimed !== undefined) {
        throw new Error(
          `${tableName}.${claimed} and ${tableName}.${fieldName} are one column to SQLite, which ignores the case ` +
            "of an ASCII letter in an identifier",
        );
      }
      columns.set(identity, fieldName);
    }
  }

  const indexes = new Map<string, string>();
  const claimIndexName = (path: string, indexName: string): void => {
    const identity = sqlIdentity(indexName);
    const table = tables.get(identity);
    if (table !== undefined || isReservedTableName(identity)) {
      throw new Error(
        `the index on ${path} is named ${JSON.stringify(indexName)}, which is already the table ` +
          `${JSON.stringify(table ?? identity)}; SQLite keeps indexes and tables in one namespace`,
      );
    }
    const claimed = indexes.get(identity);
    if (claimed !== undefined) {
      throw new Error(
        `the indexes on ${claimed} and ${path} are both named ${JSON.stringify(indexName)}, so only the first of ` +
          "the two is ever created",
      );
    }
    indexes.set(identity, path);
  };
  for (const [tableName, collection] of Object.entries(collections)) {
    for (const [fieldName, definition] of Object.entries(collection.fields)) {
      if (definition.rank !== undefined) {
        claimIndexName(`${tableName}.${fieldName}`, `${tableName}_${definition.rank.scope}_${fieldName}`);
        continue;
      }
      if (definition.index !== true) continue;
      claimIndexName(`${tableName}.${fieldName}`, `${tableName}_${fieldName}`);
    }
  }
}
