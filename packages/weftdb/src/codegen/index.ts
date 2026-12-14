/**
 * Schema emitters: client DDL, Kysely `Database` types, relationship join
 * helpers, the client binding, and additive-evolution lint. `runtime.ts`
 * builds the `SchemaDescriptor`; `mutators.ts`/`hooks.ts` emit the mutation
 * and read surfaces; `generate.ts` writes one file set. Relay DDL is protocol
 * structure (`relay/persistence/ddl.ts`); it takes no application schema.
 *
 * Internal columns per table (§2.12):
 *   _weft_row_uid              TEXT PK. Physical identity (`RowAddress.rowUid`),
 *                              not a domain `id` (no protocol uniqueness).
 *   <domain columns>           one per declared field
 *   _weft_present_<field>      INTEGER NOT NULL DEFAULT 0. §2.10 ABSENT (0) vs
 *                              PRESENT (1) for the domain column: SQL NULL
 *                              alone cannot tell "never set" from "set to null".
 *   _weft_relay_<field>        BLOB shadow value (`CanonicalBytes`)
 *   _weft_relay_hlc_<field>    TEXT
 *   _weft_relay_liveness_state TEXT ('live'|'deleted'), null until the shadow
 *                              has a row record
 *   _weft_relay_liveness_hlc   TEXT
 *   _weft_row_server_seq       INTEGER. Shadow row's relaySeq
 *   _weft_tombstone_seq        INTEGER
 *   _weft_rev                  INTEGER NOT NULL DEFAULT 0. Bumped on every write;
 *                              drives `RowIdentityCache`
 *   _weft_dirty                INTEGER NOT NULL DEFAULT 0. Derived at
 *                              materialization from `pendingTransactions`
 *   _weft_liveness_state       TEXT NOT NULL DEFAULT 'live'. Overlay-or-shadow
 *                              liveness; §7.11 filters this unprefixed column
 *   _weft_deleted_hlc          TEXT. Materialization only; never a mutator
 *
 * No `_weft_hlc_<field>`: the client's stamp lives in `PendingTransaction`.
 * Durable protocol state is `AtomicStore`, not per-schema outbox tables.
 */

import {
  fieldStorage,
  identityOf,
  ROW_UID_LINK,
  type CollectionDefinition,
  type FieldDefinition,
  type RankFieldOptions,
  type RelationshipDefinition,
  type SchemaDefinition,
} from "./dsl.ts";
import { stableStringify, type WireValue } from "../shared/codec/json-value.ts";
import {
  assertDistinctGeneratedNames,
  decodedTsType,
  jsonTypeGuard,
  jsonTypeImports,
  propertyName,
  quoteIdent,
  tsType,
  typeName,
  usesTemporalInstant,
  writeTsType,
} from "./shared.ts";

export { assertDistinctGeneratedNames, quoteIdent };

// ===========================================================================
// Client DDL
// ===========================================================================

/**
 * One internal column repeated per declared field: name, DDL suffix (applied
 * to the quoted column name), and Kysely TS type. `internalColumnNames`,
 * `internalColumnDdl`, and `typeFields` all derive from this and
 * `FIXED_INTERNAL_COLUMNS` so the column set is declared once.
 */
interface PerFieldInternalColumn {
  readonly nameFor: (fieldName: string) => string;
  readonly matches: (columnName: string) => boolean;
  readonly ddl: (quotedName: string) => string;
  readonly tsType: string;
}

const PER_FIELD_INTERNAL_COLUMNS: readonly PerFieldInternalColumn[] = [
  {
    nameFor: (field) => `_weft_present_${field}`,
    matches: (name) => name.startsWith("_weft_present_"),
    ddl: (q) => `${q} INTEGER NOT NULL DEFAULT 0 CHECK (${q} IN (0,1))`,
    tsType: "0 | 1",
  },
  {
    nameFor: (field) => `_weft_relay_${field}`,
    matches: (name) => name.startsWith("_weft_relay_") && !name.startsWith("_weft_relay_hlc_"),
    ddl: (q) => `${q} BLOB`,
    tsType: "Uint8Array | null",
  },
  {
    nameFor: (field) => `_weft_relay_hlc_${field}`,
    matches: (name) => name.startsWith("_weft_relay_hlc_"),
    ddl: (q) => `${q} TEXT`,
    tsType: "string | null",
  },
];

/** One internal column common to every table, independent of declared fields. */
interface FixedInternalColumn {
  readonly name: string;
  readonly ddl: (quotedName: string) => string;
  readonly tsType: string;
}

const FIXED_INTERNAL_COLUMNS: readonly FixedInternalColumn[] = [
  {
    name: "_weft_relay_liveness_state",
    ddl: (q) => `${q} TEXT CHECK (${q} IS NULL OR ${q} IN ('live','deleted'))`,
    tsType: `"live" | "deleted" | null`,
  },
  { name: "_weft_relay_liveness_hlc", ddl: (q) => `${q} TEXT`, tsType: "string | null" },
  { name: "_weft_row_server_seq", ddl: (q) => `${q} INTEGER`, tsType: "number | null" },
  { name: "_weft_tombstone_seq", ddl: (q) => `${q} INTEGER`, tsType: "number | null" },
  { name: "_weft_rev", ddl: (q) => `${q} INTEGER NOT NULL DEFAULT 0`, tsType: "number" },
  { name: "_weft_dirty", ddl: (q) => `${q} INTEGER NOT NULL DEFAULT 0`, tsType: "number" },
  {
    name: "_weft_liveness_state",
    ddl: (q) => `${q} TEXT NOT NULL DEFAULT 'live' CHECK (${q} IN ('live','deleted'))`,
    tsType: `"live" | "deleted"`,
  },
  { name: "_weft_deleted_hlc", ddl: (q) => `${q} TEXT`, tsType: "string | null" },
];

/** Internal (non-domain) column names common to every table, in DDL order. */
function internalColumnNames(fieldNames: readonly string[]): readonly string[] {
  return [
    ...fieldNames.flatMap((name) => PER_FIELD_INTERNAL_COLUMNS.map((column) => column.nameFor(name))),
    ...FIXED_INTERNAL_COLUMNS.map((column) => column.name),
  ];
}

function internalColumnDdl(name: string): string {
  const quoted = quoteIdent(name);
  const fixed = FIXED_INTERNAL_COLUMNS.find((column) => column.name === name);
  if (fixed !== undefined) return fixed.ddl(quoted);
  const perField = PER_FIELD_INTERNAL_COLUMNS.find((column) => column.matches(name));
  if (perField === undefined) throw new Error(`unknown internal column: ${name}`);
  return perField.ddl(quoted);
}

export function generateClientDdl(schema: SchemaDefinition): string {
  const statements = Object.entries(schema.collections).map(([tableName, collection]) =>
    generateTableDdl(tableName, collection),
  );
  return `${statements.join("\n\n")}\n`;
}

function generateTableDdl(tableName: string, collection: CollectionDefinition): string {
  const fields = Object.entries(collection.fields);
  const fieldNames = fields.map(([name]) => name);
  const columns = fields.map(([name, field]) => `  ${domainColumnDdl(name, field)}`);
  const internals = internalColumnNames(fieldNames).map((name) => `  ${internalColumnDdl(name)}`);
  return `CREATE TABLE IF NOT EXISTS ${quoteIdent(tableName)} (
  ${quoteIdent("_weft_row_uid")} TEXT NOT NULL,
${[...columns, ...internals, `  PRIMARY KEY (${quoteIdent("_weft_row_uid")})`].join(",\n")}
);`;
}

/**
 * Every index a table's columns warrant: the fixed `_weft_liveness_state`
 * index, plus one per `index: true` field. `CREATE INDEX IF NOT EXISTS`
 * throughout, so this runs unconditionally after both `generateClientDdl`
 * and `generateClientAddMissingColumnDdl`. A column an ADD COLUMN just added
 * is there by the time its index is created, on a fresh table or an existing
 * one alike. Declared `id` is an ordinary field: no index unless requested.
 */
export function generateClientIndexDdl(schema: SchemaDefinition): string {
  const statements = Object.entries(schema.collections).flatMap(([tableName, collection]) => {
    const fields = Object.entries(collection.fields);
    return [
      `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${tableName}__weft_liveness_state`)} ON ${quoteIdent(tableName)} (${quoteIdent("_weft_liveness_state")});`,
      ...fields
        .filter(([, field]) => field.index === true && field.rank === undefined)
        .map(
          ([name]) =>
            `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${tableName}_${name}`)} ON ${quoteIdent(tableName)} (${quoteIdent(name)});`,
        ),
      ...fields
        .filter((entry): entry is [string, FieldDefinition & { rank: RankFieldOptions }] => entry[1].rank !== undefined)
        .map(
          ([name, field]) =>
            `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${tableName}_${field.rank.scope}_${name}`)} ON ${quoteIdent(tableName)} (${quoteIdent(field.rank.scope)}, ${quoteIdent(name)});`,
        ),
    ];
  });
  return `${statements.join("\n\n")}\n`;
}

/**
 * `ALTER TABLE ADD COLUMN` for additive schema changes against an existing
 * local database. `existingColumns` is `PRAGMA table_info`.
 */
export function generateClientAddMissingColumnDdl(
  tableName: string,
  collection: CollectionDefinition,
  existingColumns: ReadonlySet<string>,
): readonly string[] {
  const statements: string[] = [];
  const addColumn = (name: string, definition: string): void => {
    if (!existingColumns.has(name)) statements.push(`ALTER TABLE ${quoteIdent(tableName)} ADD COLUMN ${definition};`);
  };
  const fieldNames = Object.keys(collection.fields);
  for (const [name, field] of Object.entries(collection.fields)) {
    addColumn(name, domainColumnDdl(name, field));
  }
  for (const name of internalColumnNames(fieldNames)) addColumn(name, internalColumnDdl(name));
  return statements;
}

/**
 * Domain columns are always nullable. §2.10: omitted create fields are
 * ABSENT (§4.6 first-present). `NOT NULL` would reject a protocol-legal row.
 * `nullable` governs the decoded present value. SQL cannot express "absent,
 * or present and non-null" in one column.
 *
 * No enum CHECK, per §7.3. Identity excludes enum values, so the DDL admits a
 * value outside the declared set.
 */
function domainColumnDdl(name: string, field: FieldDefinition): string {
  return `${quoteIdent(name)} ${sqliteType(field)}`;
}

function sqliteType(field: FieldDefinition): string {
  const storage = fieldStorage(field);
  return storage === "number" || storage === "boolean" ? "INTEGER" : "TEXT";
}

// A later schema version's new column is empty for existing rows: §2.10
// absence, which is correct for a field those rows never had.

// Kysely `Database` types, including internal columns, for compiled
// statements and the `LivenessTransformer` plugin.

export function generateDatabaseTypes(schema: SchemaDefinition): string {
  assertDistinctGeneratedNames(schema);
  const tables = Object.entries(schema.collections)
    .map(([tableName, collection]) => `  ${propertyName(tableName)}: {\n${typeFields(collection)}\n  };`)
    .join("\n");
  const imports = jsonTypeImports(schema);
  const header = imports.length === 0 ? "" : `${imports.join("\n")}\n\n`;
  // Compile error if a declared JSON type cannot round-trip, rather than a
  // runtime encode failure.
  const guard = jsonTypeGuard(schema);
  const trailer = guard.length === 0 ? "" : `\n${guard.join("\n")}`;
  return `${header}export interface Database {\n${tables}\n}\n${trailer}`;
}

function typeFields(collection: CollectionDefinition): string {
  const fields = Object.entries(collection.fields);
  // Row uid first, matching `generateClientDdl`. The two describe one table,
  // so a reader comparing them should not have to check whether a difference
  // in order is a difference in columns.
  const domain = [
    `    ${propertyName("_weft_row_uid")}: string;`,
    ...fields.map(([name, field]) => `    ${propertyName(name)}: ${tsType(field)};`),
  ];
  const internal = [
    ...fields.flatMap(([name]) =>
      PER_FIELD_INTERNAL_COLUMNS.map((column) => `    ${propertyName(column.nameFor(name))}: ${column.tsType};`),
    ),
    ...FIXED_INTERNAL_COLUMNS.map((column) => `    ${propertyName(column.name)}: ${column.tsType};`),
  ];
  return [...domain, ...internal].join("\n");
}

// Relationship helpers: schema-structural, no protocol coupling.

/**
 * Exported because `hooks.ts` generates a joined hook per relationship and
 * must refuse the same name collisions `generateRelationshipHelpers` would.
 */
export function assertDistinctRelationshipNames(schema: SchemaDefinition): void {
  const claimed = new Map<string, string>();
  for (const [tableName, collection] of Object.entries(schema.collections)) {
    for (const relationshipName of Object.keys(collection.relationships)) {
      const path = `${tableName}.${relationshipName}`;
      for (const generated of [
        `${tableName}_${relationshipName}Relation`,
        typeName(`${tableName}_${relationshipName}`, "Result"),
      ]) {
        const existing = claimed.get(generated);
        if (existing !== undefined && existing !== path) {
          throw new Error(
            `relationships ${JSON.stringify(existing)} and ${JSON.stringify(path)} generate the same name ` +
              `(${generated}); rename one of them so the generated code can tell them apart`,
          );
        }
        claimed.set(generated, path);
      }
    }
  }
}

function joinedFieldType(schema: SchemaDefinition, table: string, field: string): string {
  if (field === ROW_UID_LINK) return "{ readonly rowUid: RowUid }";
  const collection = schema.collections[table];
  if (collection === undefined || !Object.hasOwn(collection.fields, field)) {
    return "Readonly<Record<string, unknown>>";
  }
  return `Pick<Database[${JSON.stringify(table)}], ${JSON.stringify(field)}>`;
}

/**
 * Application entry bound to this schema. Emitted so `SchemaShape` stays in
 * `WeftClient`'s return type: a hand-written `configureClient` would
 * silently widen and `create("notes", …)` would accept any string. The
 * descriptor is a build artifact; passing it by hand lets the page and
 * storage worker disagree about which schema they were built from.
 *
 * `AppSchema` is domain fields only. `_weft_*` columns live on `Database`
 * for query typing; a mutation must not name one.
 */
export function generateClientBinding(schema: SchemaDefinition, options: ClientBindingOptions): string {
  assertDistinctGeneratedNames(schema);
  const tables = Object.entries(schema.collections)
    .map(([tableName, collection]) => {
      const fields = Object.entries(collection.fields)
        .map(([name, field]) => `      ${propertyName(name)}: ${decodedTsType(field)};`)
        .join("\n");
      // §7.3 closes `write` for an enum field.
      const writeFields = Object.entries(collection.fields)
        .map(([name, field]) => `      ${propertyName(name)}: ${writeTsType(field)};`)
        .join("\n");
      return `  ${propertyName(tableName)}: {\n    row: {\n${fields}\n    };\n    write: {\n${writeFields}\n    };\n  };`;
    })
    .join("\n");

  const imports = jsonTypeImports(schema);
  const header = imports.length === 0 ? "" : `${imports.join("\n")}\n`;
  const temporalImport = usesTemporalInstant(schema) ? ",\n  type Temporal" : "";

  return `${header}import {
  configureClient as configureWeftClient,
  type ClientConfig,
  type ScopeId,
  type WeftClient${temporalImport},
} from ${JSON.stringify(options.clientModule)};
import { buildSchemaDescriptor } from ${JSON.stringify(options.runtimeModule)};
import { schema } from ${JSON.stringify(options.schemaModule)};

/**
 * A type alias. An interface has no implicit index signature, so it does
 * not satisfy \`SchemaShape\`'s \`Record<string, TableShape>\`.
 */
export type AppSchema = {
${tables}
};

/** Everything except the schema, which this file supplies. */
export type AppClientConfig = Omit<ClientConfig, "schema">;

export function configureClient(options: AppClientConfig): WeftClient<AppSchema> {
  return configureWeftClient<AppSchema>({
    ...options,
    // Per scope: the descriptor includes \`scopeId\`; \`open\` is what names it.
    schema: (scopeId: ScopeId) => buildSchemaDescriptor(schema, { scopeId }),
  });
}
`;
}

export interface ClientBindingOptions {
  /** Import specifier for the client package, e.g. `"weft/client"`. */
  readonly clientModule: string;
  /** Where `buildSchemaDescriptor` lives. */
  readonly runtimeModule: string;
  /** The module exporting the `SchemaDefinition` as `schema`. */
  readonly schemaModule: string;
}

export interface RelationshipHelperOptions {
  /**
   * Import specifier for the client package, e.g. `"weft/client"` (for
   * `RowUid`). Required only when a relationship links on `S.rowUid`.
   */
  readonly clientModule?: string;
}

/** In-memory join index builders: `O(1)` lookup per source row once built. */
export function generateRelationshipHelpers(schema: SchemaDefinition, options: RelationshipHelperOptions = {}): string {
  assertDistinctRelationshipNames(schema);
  let joinsMany = false;
  let joinsRowUid = false;
  const helpers = Object.entries(schema.collections)
    .flatMap(([tableName, collection]) =>
      Object.entries(collection.relationships).map(([relationshipName, relationship]) =>
        generateOneRelationshipHelper(schema, tableName, relationshipName, relationship, (many) => {
          joinsMany = joinsMany || many;
          joinsRowUid = joinsRowUid || relationship.foreignField === ROW_UID_LINK;
        }),
      ),
    )
    .join("\n\n");
  if (helpers.length === 0) return "export {};\n";
  const header: string[] = [];
  if (joinsRowUid) {
    if (options.clientModule === undefined) {
      throw new Error("a relationship links on S.rowUid; generateRelationshipHelpers needs options.clientModule");
    }
    header.push(`import type { RowUid } from ${JSON.stringify(options.clientModule)};`, "");
  }
  // `generate.ts` writes `generateDatabaseTypes` to `database.ts`, an ordinary
  // source file, so the specifier names it with its extension the way
  // NodeNext resolution requires.
  if (helpers.includes("Database[")) header.push('import type { Database } from "./database.ts";', "");
  if (joinsMany) {
    header.push(
      "// Shared empty array so unmatched source rows keep referential equality.",
      "const weftNoRows: readonly never[] = [];",
      "",
    );
  }
  return `${header.join("\n")}${header.length === 0 ? "" : "\n"}${helpers}\n`;
}

function generateOneRelationshipHelper(
  schema: SchemaDefinition,
  tableName: string,
  relationshipName: string,
  relationship: RelationshipDefinition,
  noteMany: (many: boolean) => void,
): string {
  const target = schema.collections[relationship.table];
  const row = target === undefined ? "unknown" : `Database[${JSON.stringify(relationship.table)}]`;
  const helper = `${tableName}_${relationshipName}Relation`;
  const result = typeName(`${tableName}_${relationshipName}`, "Result");
  const targetBound = joinedFieldType(schema, relationship.table, relationship.foreignField);
  const sourceBound = joinedFieldType(schema, tableName, relationship.localField);
  // §2.6 protocol identity: the decoded row exposes it as `rowUid`, not the
  // raw `_weft_row_uid` column `joinedFieldType`'s bound types against.
  const foreign = JSON.stringify(relationship.foreignField === ROW_UID_LINK ? "rowUid" : relationship.foreignField);
  const local = JSON.stringify(relationship.localField);
  const signature = [
    `export function ${helper}<Target extends ${targetBound}>(`,
    "  targets: readonly Target[],",
    `): (source: ${sourceBound}) => ${result}<Target> {`,
  ];
  if (!relationship.many) {
    noteMany(false);
    return [
      `/** The \`${relationship.table}\` row \`${tableName}.${relationshipName}\` joins to. */`,
      `export type ${result}<Target = ${row}> = Target | undefined;`,
      "",
      `/** Build the lookup for the \`${tableName}.${relationshipName}\` relation. */`,
      ...signature,
      "  const index = new Map<string, Target>();",
      "  for (const target of targets) {",
      `    const key = String(target[${foreign}]);`,
      "    if (!index.has(key)) index.set(key, target);",
      "  }",
      `  return (source) => index.get(String(source[${local}]));`,
      "}",
    ].join("\n");
  }
  noteMany(true);
  return [
    `/** The \`${relationship.table}\` rows \`${tableName}.${relationshipName}\` joins to. */`,
    `export type ${result}<Target = ${row}> = readonly Target[];`,
    "",
    `/** Build the lookup for the \`${tableName}.${relationshipName}\` relation. */`,
    ...signature,
    "  const index = new Map<string, Target[]>();",
    "  for (const target of targets) {",
    `    const key = String(target[${foreign}]);`,
    "    const bucket = index.get(key);",
    "    if (bucket === undefined) index.set(key, [target]);",
    "    else bucket.push(target);",
    "  }",
    `  return (source) => index.get(String(source[${local}])) ?? weftNoRows;`,
    "}",
  ].join("\n");
}

// ===========================================================================
// Additive-evolution lint
// ===========================================================================

/**
 * §7.3 compares fields by identity. A `wire` rename preserves the field; a
 * codec change creates a new identity (enum <-> string excepted, both using
 * `string` token). Gates nothing. The lint is stateless.
 */
export function lintAdditiveEvolution(baseline: SchemaDefinition, current: SchemaDefinition): readonly string[] {
  const findings: string[] = [];
  const tableNames = new Set([...Object.keys(baseline.collections), ...Object.keys(current.collections)]);
  for (const tableName of [...tableNames].sort()) {
    const before = baseline.collections[tableName];
    const after = current.collections[tableName];
    if (before === undefined || after === undefined) continue;
    findings.push(...lintTableEvolution(tableName, before, after));
  }
  return findings;
}

function lintTableEvolution(tableName: string, before: CollectionDefinition, after: CollectionDefinition): string[] {
  const findings: string[] = [];
  if (before.kind !== after.kind) {
    findings.push(
      `${tableName}: changed from ${before.kind} to ${after.kind}; older versions still treat it as a ${before.kind}`,
    );
  }
  const beforeByIdentity = identityMap(before);
  const afterByIdentity = identityMap(after);
  const afterByWireName = new Map([...afterByIdentity.values()].map((entry) => [wireNameOf(entry), entry]));

  for (const [identity, beforeEntry] of beforeByIdentity) {
    const beforeField = beforeEntry.field;
    const afterEntry = afterByIdentity.get(identity);
    if (afterEntry === undefined) {
      const retyped = afterByWireName.get(wireNameOf(beforeEntry));
      if (retyped !== undefined) {
        findings.push(
          `${tableName}.${retyped.name}: type changed from ${beforeField.type} to ${retyped.field.type}; ` +
            "it is a new field, and values written under the old type are not converted",
        );
      }
      continue;
    }
    const path = `${tableName}.${afterEntry.name}`;
    const afterField = afterEntry.field;
    if (beforeField.merge !== afterField.merge) {
      findings.push(
        `${path}: merge changed from ${beforeField.merge} to ${afterField.merge}; older versions still merge it as ${beforeField.merge}`,
      );
    }
    if (beforeField.nullable && !afterField.nullable) {
      findings.push(`${path}: became required; rows where it is null are hidden`);
    }
    if (!beforeField.nullable && afterField.nullable) {
      findings.push(`${path}: became nullable; older versions hide rows where it is null`);
    }
    if (!sameDefault(beforeField.default, afterField.default)) {
      findings.push(
        `${path}: default changed from ${describeDefault(beforeField.default)} to ${describeDefault(afterField.default)}; ` +
          "older versions still show the old default for rows without a value",
      );
    }
    if (beforeField.type === "string" && afterField.type === "enum") {
      findings.push(`${path}: changed from string to enum; older versions can still write any string`);
    }
    const beforeValues = beforeField.type === "enum" ? (beforeField.values ?? []) : [];
    const afterValues = afterField.type === "enum" ? (afterField.values ?? []) : [];
    const removedValues = beforeValues.filter((value) => !afterValues.includes(value));
    if (afterField.type === "enum" && removedValues.length > 0) {
      findings.push(`${path}: enum values removed (${removedValues.join(", ")}); older versions can still write them`);
    }
  }

  for (const [identity, afterEntry] of afterByIdentity) {
    if (beforeByIdentity.has(identity)) continue;
    if (afterEntry.field.nullable || afterEntry.field.default !== undefined) continue;
    findings.push(
      `${tableName}.${afterEntry.name}: new field is non-nullable with no default; existing rows are hidden until they get a value for it`,
    );
  }
  return findings;
}

interface NamedField {
  readonly name: string;
  readonly field: FieldDefinition;
}

function identityMap(collection: CollectionDefinition): Map<string, NamedField> {
  const map = new Map<string, NamedField>();
  for (const [name, field] of Object.entries(collection.fields)) map.set(identityOf(name, field), { name, field });
  return map;
}

function wireNameOf(entry: NamedField): string {
  return entry.field.wire ?? entry.name;
}

function describeDefault(value: WireValue | undefined): string {
  return value === undefined ? "none" : stableStringify(value);
}

function sameDefault(before: WireValue | undefined, after: WireValue | undefined): boolean {
  return describeDefault(before) === describeDefault(after);
}
