/**
 * Per-table `ExternalStore` (`useSyncExternalStore` in `client/query/source.ts`)
 * with optional relationship includes. No framework import.
 *
 * Built on `useWeftQuerySnapshot` over a compiled statement. SharedWorker
 * requires registration: `RowCache` primes every table on open, `WorkerMirror`
 * holds only watched rows, so a cache-only hook renders empty against the
 * worker. `LivenessTransformer` injects `_weft_liveness_state = 'live'`; a
 * hand-written filter would drift.
 */

import { assertDistinctGeneratedNames } from "./index.ts";
import { decodedTsType, jsonTypeImports, propertyName, typeName, usesTemporalInstant } from "./shared.ts";
import { requiredColumns, type RequiredColumn } from "../client/schema.ts";
import type { CollectionDefinition, SchemaDefinition } from "./dsl.ts";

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
}

export function generateHooks(schema: SchemaDefinition, options: HookOptions): string {
  assertDistinctGeneratedNames(schema);

  const perTable = Object.entries(schema.collections).map(([tableName, collection]) => {
    const fields = Object.entries(collection.fields).map(([column, field]) => ({
      column,
      nullable: field.nullable,
      ...(field.default === undefined ? {} : { fallback: field.default }),
    }));
    return generateTableHook(tableName, collection, requiredColumns({ fields }));
  });

  const imports = jsonTypeImports(schema);
  const query = JSON.stringify(options.queryModule);
  const temporalImport = usesTemporalInstant(schema) ? ", Temporal" : "";
  const header = [
    `import type { RowUid${temporalImport} } from ${JSON.stringify(options.clientModule)};`,
    `import type { Database } from ${JSON.stringify(options.databaseModule)};`,
    `import type { ExternalStore, IncludedRow, IncludeMap, IncludeTables, MaterializedRow, QueryContext, RowUidQuery, WatchOptions } from ${query};`,
    `import { compileOnlyKyselyWithDefaults, watchWithIncludes, weftField } from ${query};`,
    ...imports,
  ].join("\n");

  return `${header}\n\n${[...perTable, generateTableMap(schema)].join("\n\n")}\n`;
}

function generateTableMap(schema: SchemaDefinition): string {
  const types = Object.entries(schema.collections).map(([tableName, collection]) => {
    const relationships = Object.entries(collection.relationships).map(
      ([name, relationship]) =>
        `      ${propertyName(name)}: { readonly many: ${String(relationship.many)}; readonly target: ${JSON.stringify(relationship.table)} };`,
    );
    return [
      `  ${propertyName(tableName)}: {`,
      `    readonly row: ${typeName(tableName, "Row")};`,
      ...(relationships.length === 0
        ? [`    readonly relationships: Record<never, never>;`]
        : [`    readonly relationships: {`, ...relationships, `    };`]),
      `  };`,
    ].join("\n");
  });
  const tables = Object.entries(schema.collections).map(([tableName, collection]) => {
    const relationships = Object.entries(collection.relationships).map(
      ([name, relationship]) =>
        `      ${propertyName(name)}: { table: ${JSON.stringify(relationship.table)}, many: ${String(relationship.many)}, localField: ${JSON.stringify(relationship.localField)}, foreignField: ${JSON.stringify(relationship.foreignField)} },`,
    );
    return [
      `  ${propertyName(tableName)}: {`,
      `    name: ${JSON.stringify(tableName)},`,
      `    decode: decode${typeName(tableName, "Row")},`,
      `    select: select${typeName(tableName, "")},`,
      `    relationships: {`,
      ...relationships,
      `    },`,
      `  },`,
    ].join("\n");
  });
  return [`type WeftTables = {`, ...types, `};`, "", `const weftTables: IncludeTables = {`, ...tables, `};`].join("\n");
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
  const selectFn = `select${table}`;
  const defaultsName = `${queryName}Defaults`;
  const tableLiteral = JSON.stringify(tableName);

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
    `function ${selectFn}(): RowUidQuery<Database, ${tableLiteral}> {`,
    `  return compileOnlyKyselyWithDefaults<Database>(${defaultsName}, ${tableLiteral}, ${requiredColumnsLiteral(required)})`,
    `    .selectFrom(${tableLiteral})`,
    `    .select("_weft_row_uid");`,
    `}`,
    "",
    `/**`,
    ` * Subscribe to live \`${tableName}\` rows.`,
    ` *`,
    ` * \`context\` is \`db.query\`. \`query\` narrows the result with a builder`,
    ` * typed against the schema. \`include\` adds relationships to each row.`,
    ` * The snapshot is \`undefined\` until the rows and every included`,
    ` * relationship have loaded.`,
    ` */`,
    `export function ${watchFn}<const I extends IncludeMap<WeftTables, Database, ${tableLiteral}> = Record<never, never>>(`,
    `  context: QueryContext,`,
    `  options?: WatchOptions<WeftTables, Database, ${tableLiteral}, I>,`,
    `): ExternalStore<readonly IncludedRow<WeftTables, ${tableLiteral}, I>[] | undefined> {`,
    `  return watchWithIncludes(context, weftTables, ${tableLiteral}, options);`,
    `}`,
  ].join("\n");
}
