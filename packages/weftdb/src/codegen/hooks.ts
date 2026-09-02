/**
 * Per-table `ExternalStore` (`useSyncExternalStore` in `client/query/source.ts`)
 * plus a joined store per relationship. No framework import.
 *
 * Built on `useWeftQuerySnapshot` over a compiled statement. SharedWorker
 * requires registration: `RowCache` primes every table on open, `WorkerMirror`
 * holds only watched rows, so a cache-only hook renders empty against the
 * worker. `LivenessTransformer` injects `_weft_liveness_state = 'live'`; a
 * hand-written filter would drift. Unfiltered statements compile once at
 * module load. Joined stores exist so apps do not hand-wire
 * `combineExternalStores`.
 */

import { assertDistinctGeneratedNames, assertDistinctRelationshipNames } from "./index.ts";
import { decodedTsType, jsonTypeImports, propertyName, typeName } from "./shared.ts";
import type { CollectionDefinition, RelationshipDefinition, SchemaDefinition } from "./dsl.ts";

export interface HookOptions {
  /** Import specifier for the client package, e.g. `"weft/client"` (for the `RowUid` type). */
  readonly clientModule: string;
  /** Import specifier for the query package, e.g. `"weft/client/query"`. */
  readonly queryModule: string;
  /**
   * Generated `Database` module, relative to this file. Emitted statements
   * go through Kysely against it, so a caller's `WHERE` is checked against
   * real column types.
   */
  readonly databaseModule: string;
  /**
   * `generateRelationshipHelpers` output, relative to this file. Required even
   * when the schema declares no relationship: every other option is required
   * the same way, so callers never guess which matter.
   */
  readonly relationshipsModule: string;
}

export function generateHooks(schema: SchemaDefinition, options: HookOptions): string {
  assertDistinctGeneratedNames(schema);
  assertDistinctRelationshipNames(schema);

  const perTable = Object.entries(schema.collections).map(([tableName, collection]) =>
    generateTableHook(tableName, collection),
  );

  const relationshipImports = new Set<string>();
  const joins = Object.entries(schema.collections).flatMap(([tableName, collection]) =>
    Object.entries(collection.relationships).map(([relationshipName, relationship]) => {
      relationshipImports.add(`${tableName}_${relationshipName}Relation`);
      return generateJoinedHook(tableName, relationshipName, relationship);
    }),
  );

  const imports = jsonTypeImports(schema);
  const query = JSON.stringify(options.queryModule);
  const header = [
    `import type { RowUid } from ${JSON.stringify(options.clientModule)};`,
    `import type { Database } from ${JSON.stringify(options.databaseModule)};`,
    `import type { ExternalStore, FieldName, MaterializedRow, QueryContext, ReactiveSqlQuery, RowUidQuery, TableName } from ${query};`,
    // `combineExternalStores` is only used by joined hooks. Importing it for
    // a schema with no relationships is unused, which `noUnusedLocals`
    // rejects in a file the application cannot edit.
    `import { ${[
      ...(relationshipImports.size === 0 ? [] : ["combineExternalStores"]),
      "compileOnlyKyselyWithDefaults",
      "mapExternalStore",
      "reactiveSqlQuery",
      "useWeftQuerySnapshot",
    ].join(", ")} } from ${query};`,
    "",
    ...decoderRuntime(),
    ...(relationshipImports.size === 0
      ? []
      : [
          `import { ${[...relationshipImports].sort().join(", ")} } from ${JSON.stringify(options.relationshipsModule)};`,
        ]),
    ...imports,
  ].join("\n");

  return `${header}\n\n${[...perTable, ...joins].join("\n\n")}\n`;
}

/**
 * Shared decoder. `MaterializedRow.fields` is `ReadonlyMap<FieldName, unknown>`;
 * casting those entries to the generated `Row` type would assert what nothing
 * checked. The schema knows the declared type, so generated code checks it
 * and names table, field, and value on failure.
 */
function decoderRuntime(): readonly string[] {
  return [
    "function weftDecodeError(table: string, field: string, expected: string, value: unknown): never {",
    "  const got = value === null ? `null` : typeof value;",
    "  throw new TypeError(",
    "    `${table}.${field}: schema declares ${expected}, stored value is ${got} (${String(value)})`,",
    "  );",
    "}",
    "",
    "/**",
    " * Stored column value to declared type. SQLite has no boolean (stored",
    " * 0/1) and stores `json` as text; casting would hand back a number for a",
    " * boolean and a string for a parsed object.",
    " */",
    "function weftField(",
    "  row: MaterializedRow,",
    "  table: string,",
    "  field: string,",
    '  kind: "string" | "number" | "boolean" | "json" | "date" | "enum",',
    "  nullable: boolean,",
    "  allowed: readonly unknown[] | null,",
    "  fallback: unknown,",
    "): unknown {",
    "  const present = row.fields.has(field as FieldName);",
    "  const value = row.fields.get(field as FieldName) ?? null;",
    "  if (!present) {",
    "    // §2.10 absence: the read-time default, else undefined when nullable.",
    "    // Neither is written back; the shadow stays authoritative and the",
    "    // overlay is untouched.",
    "    if (fallback !== undefined) return fallback;",
    "    if (nullable) return undefined;",
    "    weftDecodeError(table, field, kind, value);",
    "  }",
    "  if (value === null) {",
    "    // §2.10 a stored null is a value rather than absence, so the",
    "    // read-time default does not apply to it.",
    "    if (nullable) return null;",
    "    weftDecodeError(table, field, kind, value);",
    "  }",
    '  if (kind === "boolean") {',
    "    // Stored INTEGER 0/1; a driver that already hands back a boolean is fine.",
    '    if (typeof value === "boolean") return value;',
    "    if (value === 0 || value === 1) return value === 1;",
    '    weftDecodeError(table, field, "boolean (0/1)", value);',
    "  }",
    '  if (kind === "json") {',
    '    if (typeof value !== "string") weftDecodeError(table, field, "json text", value);',
    "    try {",
    "      return JSON.parse(value);",
    "    } catch {",
    '      weftDecodeError(table, field, "parseable json text", value);',
    "    }",
    "  }",
    '  const expected = kind === "number" ? "number" : "string";',
    "  if (typeof value !== expected) weftDecodeError(table, field, expected, value);",
    "  if (allowed !== null && !allowed.includes(value)) {",
    "    weftDecodeError(table, field, `one of ${JSON.stringify(allowed)}`, value);",
    "  }",
    "  return value;",
    "}",
    "",
  ];
}

/** Declared type for the decoder. Not the storage kind it translates from. */
function runtimeType(field: CollectionDefinition["fields"][string]): string {
  return field.values !== undefined ? "enum" : field.type;
}

/**
 * Defaults a SQL predicate can compare against. A `json` default decodes to an
 * object, which no `WHERE` can usefully match, so it is left out rather than
 * inlined. `boolean` becomes the 0/1 the column stores.
 */
function predicateDefaults(
  tableName: string,
  fields: readonly (readonly [string, CollectionDefinition["fields"][string]])[],
): readonly string[] {
  const entries: string[] = [];
  for (const [name, field] of fields) {
    if (field.default === undefined || field.type === "json") continue;
    const value = typeof field.default === "boolean" ? (field.default ? 1 : 0) : field.default;
    const literal = JSON.stringify(value);
    entries.push(`[${JSON.stringify(`${tableName}.${name}`)}, ${literal}]`);
    entries.push(`[${JSON.stringify(name)}, ${literal}]`);
  }
  return entries;
}

function generateTableHook(tableName: string, collection: CollectionDefinition): string {
  const table = typeName(tableName, "");
  const rowType = typeName(tableName, "Row");
  const decodeFn = `decode${rowType}`;
  const watchFn = `watch${table}`;
  const queryName = `${table.charAt(0).toLowerCase()}${table.slice(1)}Query`;

  const fields = Object.entries(collection.fields);
  const rowFields = fields.map(([name, field]) => `  readonly ${propertyName(name)}: ${decodedTsType(field)};`);
  const decodeFields = fields.map(([name, field]) => {
    const allowed = field.values === undefined ? "null" : JSON.stringify(field.values);
    const fallback = field.default === undefined ? "undefined" : JSON.stringify(field.default);
    return (
      `    ${propertyName(name)}: weftField(row, ${JSON.stringify(tableName)}, ${JSON.stringify(name)}, ` +
      `${JSON.stringify(runtimeType(field))}, ${String(field.nullable === true)}, ${allowed}, ${fallback}) as ${decodedTsType(field)},`
    );
  });
  const refineType = `(qb: RowUidQuery<Database, ${JSON.stringify(tableName)}>) => RowUidQuery<Database, ${JSON.stringify(tableName)}>`;
  const buildFn = `${queryName}For`;
  const defaultsName = `${queryName}Defaults`;

  return [
    `/** One live \`${tableName}\` row, decoded from \`MaterializedRow\`. */`,
    `export interface ${rowType} {`,
    `  readonly rowUid: RowUid;`,
    ...rowFields,
    `}`,
    "",
    `function ${decodeFn}(row: MaterializedRow): ${rowType} {`,
    `  return {`,
    `    rowUid: row.rowUid,`,
    ...decodeFields,
    `  };`,
    `}`,
    "",
    `/**`,
    ` * Every \`${tableName}\` row uid, stable order across runs and storage.`,
    ` * Liveness is omitted: \`LivenessTransformer\` injects it into every`,
    ` * selected table, so a hand-written filter would drift.`,
    ` *`,
    ` * The row uid orders last, after whatever the caller asked for, so it`,
    ` * breaks ties without deciding the order.`,
    ` */`,
    `/**`,
    ` * §2.10 read-time defaults, so a \`WHERE\` on a defaulted column matches the`,
    ` * rows \`${decodeFn}\` reports it for. Both key forms: a predicate may or may`,
    ` * not carry a table reference.`,
    ` */`,
    `const ${defaultsName} = new Map<string, unknown>([`,
    ...predicateDefaults(tableName, fields).map((entry) => `  ${entry},`),
    `]);`,
    "",
    `function ${buildFn}(narrow?: ${refineType}): ReactiveSqlQuery {`,
    `  const base = compileOnlyKyselyWithDefaults<Database>(${defaultsName})`,
    `    .selectFrom(${JSON.stringify(tableName)})`,
    `    .select("_weft_row_uid") as RowUidQuery<Database, ${JSON.stringify(tableName)}>;`,
    `  const narrowed = narrow === undefined ? base : narrow(base);`,
    `  return reactiveSqlQuery({`,
    `    tableName: ${JSON.stringify(tableName)} as TableName,`,
    `    query: narrowed.orderBy("_weft_row_uid").compile(),`,
    `  });`,
    `}`,
    "",
    `/** Shared by every unfiltered consumer of \`${watchFn}\`, so they watch one statement. */`,
    `const ${queryName} = ${buildFn}();`,
    "",
    `/**`,
    ` * Every live \`${tableName}\` row, optionally narrowed.`,
    ` *`,
    ` * \`context\` is the row source (\`db.query\`); \`query\` narrows. Narrowing`,
    ` * is the Kysely builder typed against generated \`Database\`, so`,
    ` * \`.where("field", "=", value)\` is checked against the column type. It`,
    ` * must keep \`_weft_row_uid\` selected: the row cache is keyed on it, and`,
    ` * the return type enforces that.`,
    ` */`,
    `export function ${watchFn}(`,
    `  context: QueryContext,`,
    `  query?: ${refineType},`,
    `): ExternalStore<readonly ${rowType}[]> {`,
    `  const statement = query === undefined ? ${queryName} : ${buildFn}(query);`,
    `  return mapExternalStore(useWeftQuerySnapshot(context, statement), ${decodeFn});`,
    `}`,
  ].join("\n");
}

function generateJoinedHook(tableName: string, relationshipName: string, relationship: RelationshipDefinition): string {
  const sourceWatch = `watch${typeName(tableName, "")}`;
  const sourceRow = typeName(tableName, "Row");
  const targetWatch = `watch${typeName(relationship.table, "")}`;
  const targetRow = typeName(relationship.table, "Row");
  const relationHelper = `${tableName}_${relationshipName}Relation`;
  const joinedFn = `watch${typeName(tableName, "")}With${typeName(relationshipName, "")}`;
  const propertyType = relationship.many ? `readonly ${targetRow}[]` : `${targetRow} | undefined`;
  const joinedRow = `${sourceRow} & { readonly ${propertyName(relationshipName)}: ${propertyType} }`;

  return [
    `/** Every live \`${tableName}\` row, joined to its \`${relationshipName}\` (\`${relationship.table}\`) relation. */`,
    `export function ${joinedFn}(context: QueryContext): ExternalStore<readonly (${joinedRow})[]> {`,
    `  return combineExternalStores(${sourceWatch}(context), ${targetWatch}(context), (sources, targets) => {`,
    `    const related = ${relationHelper}(targets);`,
    `    return sources.map((source) => ({ ...source, ${propertyName(relationshipName)}: related(source) }));`,
    `  });`,
    `}`,
  ].join("\n");
}
