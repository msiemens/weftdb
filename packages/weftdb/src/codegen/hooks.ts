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
import { decodedTsType, jsonTypeImports, propertyName, typeName, usesTemporalInstant } from "./shared.ts";
import { requiredColumns, type RequiredColumn } from "../client/schema.ts";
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

  const perTable = Object.entries(schema.collections).map(([tableName, collection]) => {
    const fields = Object.entries(collection.fields).map(([column, field]) => ({
      column,
      nullable: field.nullable,
      ...(field.default === undefined ? {} : { fallback: field.default }),
    }));
    return generateTableHook(tableName, collection, requiredColumns({ fields }));
  });

  const relationshipImports = new Set<string>();
  const joins = Object.entries(schema.collections).flatMap(([tableName, collection]) =>
    Object.entries(collection.relationships).map(([relationshipName, relationship]) => {
      relationshipImports.add(`${tableName}_${relationshipName}Relation`);
      return generateJoinedHook(tableName, relationshipName, relationship);
    }),
  );

  const imports = jsonTypeImports(schema);
  const query = JSON.stringify(options.queryModule);
  const temporalImport = usesTemporalInstant(schema) ? ", Temporal" : "";
  const header = [
    `import type { RowUid${temporalImport} } from ${JSON.stringify(options.clientModule)};`,
    `import type { Database } from ${JSON.stringify(options.databaseModule)};`,
    `import type { ExternalStore, MaterializedRow, QueryContext, ReactiveSqlQuery, RowUidQuery, TableName } from ${query};`,
    // `combineExternalStores` is only used by joined hooks. Importing it for
    // a schema with no relationships is unused, which `noUnusedLocals`
    // rejects in a file the application cannot edit.
    `import { ${[
      ...(relationshipImports.size === 0 ? [] : ["combineExternalStores"]),
      "compileOnlyKyselyWithDefaults",
      "mapExternalStore",
      "reactiveSqlQuery",
      "useWeftQuerySnapshot",
      "weftField",
    ].join(", ")} } from ${query};`,
    "",
    ...(relationshipImports.size === 0
      ? []
      : [
          `import { ${[...relationshipImports].sort().join(", ")} } from ${JSON.stringify(options.relationshipsModule)};`,
        ]),
    ...imports,
  ].join("\n");

  return `${header}\n\n${[...perTable, ...joins].join("\n\n")}\n`;
}

/** Declared type for the decoder. Not the storage kind it translates from. */
function runtimeType(field: CollectionDefinition["fields"][string]): string {
  return field.values !== undefined ? "enum" : field.type;
}

/** An empty map on one line; a populated one with an entry per line. */
function defaultsMap(name: string, entries: readonly string[]): readonly string[] {
  if (entries.length === 0) return [`const ${name} = new Map<string, unknown>([]);`];
  return [`const ${name} = new Map<string, unknown>([`, ...entries.map((entry) => `  ${entry},`), `]);`];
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

/** Literal `RequiredColumn[]` source, baked at generate time like `defaultsMap`. */
function requiredColumnsLiteral(required: readonly RequiredColumn[]): string {
  const entries = required
    .map((column) => `{ column: ${JSON.stringify(column.column)}, hasDefault: ${String(column.hasDefault)} }`)
    .join(", ");
  return `[${entries}]`;
}

function generateTableHook(
  tableName: string,
  collection: CollectionDefinition,
  required: readonly RequiredColumn[],
): string {
  const table = typeName(tableName, "");
  const rowType = typeName(tableName, "Row");
  const decodeFn = `decode${rowType}`;
  const watchFn = `watch${table}`;
  const queryName = `${table.charAt(0).toLowerCase()}${table.slice(1)}Query`;

  const fields = Object.entries(collection.fields);
  const rowFields = fields.map(([name, field]) => `  readonly ${propertyName(name)}: ${decodedTsType(field)};`);
  const decodeFields = fields.map(([name, field]) => {
    const fallback = field.default === undefined ? "undefined" : JSON.stringify(field.default);
    return (
      `    ${propertyName(name)}: weftField(row, ${JSON.stringify(tableName)}, ${JSON.stringify(name)}, ` +
      `${JSON.stringify(runtimeType(field))}, ${fallback}) as ${decodedTsType(field)},`
    );
  });
  const refineType = `(qb: RowUidQuery<Database, ${JSON.stringify(tableName)}>) => RowUidQuery<Database, ${JSON.stringify(tableName)}>`;
  const buildFn = `${queryName}For`;
  const defaultsName = `${queryName}Defaults`;

  return [
    `/** A \`${tableName}\` row. */`,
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
    `// Read-time defaults, so a WHERE on a defaulted column matches the rows`,
    `// the decoder reports it for.`,
    ...defaultsMap(defaultsName, predicateDefaults(tableName, fields)),
    "",
    `// Every \`${tableName}\` row uid in a stable order.`,
    `function ${buildFn}(narrow?: ${refineType}): ReactiveSqlQuery {`,
    `  const base = compileOnlyKyselyWithDefaults<Database>(${defaultsName}, ${JSON.stringify(tableName)}, ${requiredColumnsLiteral(required)})`,
    `    .selectFrom(${JSON.stringify(tableName)})`,
    `    .select("_weft_row_uid") as RowUidQuery<Database, ${JSON.stringify(tableName)}>;`,
    `  const narrowed = narrow === undefined ? base : narrow(base);`,
    `  return reactiveSqlQuery({`,
    `    tableName: ${JSON.stringify(tableName)} as TableName,`,
    `    query: narrowed.orderBy("_weft_row_uid").compile(),`,
    `  });`,
    `}`,
    "",
    `// One statement shared by every unfiltered consumer of \`${watchFn}\`.`,
    `const ${queryName} = ${buildFn}();`,
    "",
    `/**`,
    ` * Subscribe to live \`${tableName}\` rows.`,
    ` *`,
    ` * \`context\` is \`db.query\`. \`query\` narrows the result with a builder`,
    ` * typed against the schema.`,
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
    `/** Subscribe to live \`${tableName}\` rows with their \`${relationshipName}\` (\`${relationship.table}\`). */`,
    `export function ${joinedFn}(context: QueryContext): ExternalStore<readonly (${joinedRow})[]> {`,
    `  return combineExternalStores(${sourceWatch}(context), ${targetWatch}(context), (sources, targets) => {`,
    `    const related = ${relationHelper}(targets);`,
    `    return sources.map((source) => ({ ...source, ${propertyName(relationshipName)}: related(source) }));`,
    `  });`,
    `}`,
  ].join("\n");
}
