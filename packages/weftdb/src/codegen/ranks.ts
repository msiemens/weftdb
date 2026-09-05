/**
 * Per-table helpers for an `S.rank()` field: append, insert-before,
 * insert-after, and move-before/-after within one `scope` value.
 *
 * Each helper is overloaded like `mutators.ts`'s `create`/`set`/etc: a
 * `WeftDatabase` opens its own `db.transact(...)`; a `ClientTransaction`
 * joins the ambient one. Neighbours are read with `tx.once(...)` inside that
 * transaction, so the read and the write are one atomic step. The key math
 * and its lazy, local-range rebalance live in `client/rank.ts`; this file
 * only wires a table's rows to it.
 */

import {
  type CollectionDefinition,
  type FieldDefinition,
  type RankFieldOptions,
  type SchemaDefinition,
} from "./dsl.ts";
import { assertDistinctGeneratedNames, propertyName, typeName } from "./shared.ts";

export interface RankHelperOptions {
  /** Import specifier for the client package, e.g. `"weft/client"`. */
  readonly clientModule: string;
  /** Import specifier for the query package, e.g. `"weft/client/query"`. */
  readonly queryModule: string;
  /** `generateDatabaseTypes`'s output, relative to this file. */
  readonly databaseModule: string;
  /** The module exporting `AppSchema`, i.e. `generateClientBinding`'s output. */
  readonly appSchemaModule: string;
}

type RankField = [string, FieldDefinition & { rank: RankFieldOptions }];

function rankFields(collection: CollectionDefinition): readonly RankField[] {
  return Object.entries(collection.fields).filter((entry): entry is RankField => entry[1].rank !== undefined);
}

export function hasAnyRank(schema: SchemaDefinition): boolean {
  return Object.values(schema.collections).some((collection) => rankFields(collection).length > 0);
}

export function generateRankHelpers(schema: SchemaDefinition, options: RankHelperOptions): string {
  assertDistinctGeneratedNames(schema);
  const sections = Object.entries(schema.collections).flatMap(([tableName, collection]) =>
    rankFields(collection).map(([fieldName, field]) => generateOneRankHelper(tableName, fieldName, field)),
  );
  if (sections.length === 0) return "export {};\n";

  const header = [
    `import {`,
    `  ranksForInsertion,`,
    `  type ClientTransaction,`,
    `  type RowUid,`,
    `  type TransactionResult,`,
    `  type WeftDatabase,`,
    `} from ${JSON.stringify(options.clientModule)};`,
    `import {`,
    `  compileOnlyKysely,`,
    `  reactiveSqlQuery,`,
    `  weftField,`,
    `  type MaterializedRow,`,
    `  type ReactiveSqlQuery,`,
    `  type TableName,`,
    `} from ${JSON.stringify(options.queryModule)};`,
    `import type { Database } from ${JSON.stringify(options.databaseModule)};`,
    `import type { AppSchema } from ${JSON.stringify(options.appSchemaModule)};`,
    "",
    `function isRankClientTransaction(`,
    `  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,`,
    `): db is ClientTransaction<AppSchema> {`,
    `  return "rollback" in db;`,
    `}`,
  ].join("\n");

  return `${header}\n\n${sections.join("\n\n")}\n`;
}

function generateOneRankHelper(
  tableName: string,
  fieldName: string,
  field: FieldDefinition & { rank: RankFieldOptions },
): string {
  const table = typeName(tableName, "");
  const fieldTitle = typeName(fieldName, "");
  const tableKey = JSON.stringify(tableName);
  const rankKey = propertyName(fieldName);
  const scopeField = field.rank.scope;
  const scopeKey = propertyName(scopeField);
  const rowType = `AppSchema[${tableKey}]["row"]`;
  const scopeValueType = `${rowType}[${JSON.stringify(scopeField)}]`;
  const openingType = `Partial<Omit<${rowType}, ${JSON.stringify(fieldName)} | ${JSON.stringify(scopeField)}>>`;

  const neighbor = `${table}${fieldTitle}Neighbor`;
  const decodeNeighbor = `decode${table}${fieldTitle}Neighbor`;
  const neighborsQuery = `${propertyName(`${tableName}${fieldTitle}NeighborsQuery`)}`;
  const neighborsFn = `${propertyName(`${tableName}${fieldTitle}Neighbors`)}`;

  const appendFn = `append${table}${fieldTitle}`;
  const insertBeforeFn = `insert${table}${fieldTitle}Before`;
  const insertAfterFn = `insert${table}${fieldTitle}After`;
  const moveBeforeFn = `move${table}${fieldTitle}Before`;
  const moveAfterFn = `move${table}${fieldTitle}After`;

  const support = [
    `interface ${neighbor} {`,
    `  readonly rowUid: RowUid;`,
    `  readonly rank: string;`,
    `}`,
    "",
    `function ${decodeNeighbor}(row: MaterializedRow): ${neighbor} {`,
    `  return { rowUid: row.rowUid, rank: weftField(row, ${tableKey}, ${JSON.stringify(fieldName)}, "string", false, null, undefined) as string };`,
    `}`,
    "",
    `function ${neighborsQuery}(scopeValue: ${scopeValueType}): ReactiveSqlQuery {`,
    `  return reactiveSqlQuery({`,
    `    tableName: ${tableKey} as TableName,`,
    `    query: compileOnlyKysely<Database>()`,
    `      .selectFrom(${tableKey})`,
    `      .select("_weft_row_uid")`,
    `      .where(${JSON.stringify(scopeField)}, "=", scopeValue as never)`,
    `      .orderBy(${JSON.stringify(fieldName)})`,
    `      .compile(),`,
    `  });`,
    `}`,
    "",
    `async function ${neighborsFn}(`,
    `  tx: ClientTransaction<AppSchema>,`,
    `  scopeValue: ${scopeValueType},`,
    `): Promise<readonly ${neighbor}[]> {`,
    `  const rows = await tx.once(${neighborsQuery}(scopeValue));`,
    `  return rows.map(${decodeNeighbor});`,
    `}`,
  ].join("\n");

  const append = rankOverload({
    name: appendFn,
    result: "RowUid",
    params: `openingFields: ${openingType},\n  tieBreak: string`,
    body: [
      `const neighbors = await ${neighborsFn}(tx, scopeValue);`,
      `const { rank, changes } = ranksForInsertion(neighbors, neighbors.length, tieBreak);`,
      `for (const change of changes) {`,
      `  const neighbor = neighbors[change.at];`,
      `  if (neighbor !== undefined) await tx.update(${tableKey}, neighbor.rowUid, { ${rankKey}: change.rank });`,
      `}`,
      `return tx.create(${tableKey}, { ...openingFields, ${scopeKey}: scopeValue, ${rankKey}: rank });`,
    ],
    scopeValueType,
  });

  const insertBefore = rankOverload({
    name: insertBeforeFn,
    result: "RowUid",
    params: `beforeRowUid: RowUid,\n  openingFields: ${openingType},\n  tieBreak: string`,
    body: [
      `const neighbors = await ${neighborsFn}(tx, scopeValue);`,
      `const at = neighbors.findIndex((neighbor) => neighbor.rowUid === beforeRowUid);`,
      `if (at < 0) throw new Error("${insertBeforeFn}: beforeRowUid is not in this scope");`,
      `const { rank, changes } = ranksForInsertion(neighbors, at, tieBreak);`,
      `for (const change of changes) {`,
      `  const neighbor = neighbors[change.at];`,
      `  if (neighbor !== undefined) await tx.update(${tableKey}, neighbor.rowUid, { ${rankKey}: change.rank });`,
      `}`,
      `return tx.create(${tableKey}, { ...openingFields, ${scopeKey}: scopeValue, ${rankKey}: rank });`,
    ],
    scopeValueType,
  });

  const insertAfter = rankOverload({
    name: insertAfterFn,
    result: "RowUid",
    params: `afterRowUid: RowUid,\n  openingFields: ${openingType},\n  tieBreak: string`,
    body: [
      `const neighbors = await ${neighborsFn}(tx, scopeValue);`,
      `const found = neighbors.findIndex((neighbor) => neighbor.rowUid === afterRowUid);`,
      `if (found < 0) throw new Error("${insertAfterFn}: afterRowUid is not in this scope");`,
      `const { rank, changes } = ranksForInsertion(neighbors, found + 1, tieBreak);`,
      `for (const change of changes) {`,
      `  const neighbor = neighbors[change.at];`,
      `  if (neighbor !== undefined) await tx.update(${tableKey}, neighbor.rowUid, { ${rankKey}: change.rank });`,
      `}`,
      `return tx.create(${tableKey}, { ...openingFields, ${scopeKey}: scopeValue, ${rankKey}: rank });`,
    ],
    scopeValueType,
  });

  const moveBefore = rankOverload({
    name: moveBeforeFn,
    result: "void",
    params: `rowUid: RowUid,\n  beforeRowUid: RowUid,\n  tieBreak: string`,
    body: [
      `const neighbors = await ${neighborsFn}(tx, scopeValue);`,
      `const reduced = neighbors.filter((neighbor) => neighbor.rowUid !== rowUid);`,
      `const at = reduced.findIndex((neighbor) => neighbor.rowUid === beforeRowUid);`,
      `if (at < 0) throw new Error("${moveBeforeFn}: beforeRowUid is not in this scope");`,
      `const { rank, changes } = ranksForInsertion(reduced, at, tieBreak);`,
      `for (const change of changes) {`,
      `  const neighbor = reduced[change.at];`,
      `  if (neighbor !== undefined) await tx.update(${tableKey}, neighbor.rowUid, { ${rankKey}: change.rank });`,
      `}`,
      `await tx.update(${tableKey}, rowUid, { ${rankKey}: rank });`,
    ],
    scopeValueType,
  });

  const moveAfter = rankOverload({
    name: moveAfterFn,
    result: "void",
    params: `rowUid: RowUid,\n  afterRowUid: RowUid,\n  tieBreak: string`,
    body: [
      `const neighbors = await ${neighborsFn}(tx, scopeValue);`,
      `const reduced = neighbors.filter((neighbor) => neighbor.rowUid !== rowUid);`,
      `const found = reduced.findIndex((neighbor) => neighbor.rowUid === afterRowUid);`,
      `if (found < 0) throw new Error("${moveAfterFn}: afterRowUid is not in this scope");`,
      `const { rank, changes } = ranksForInsertion(reduced, found + 1, tieBreak);`,
      `for (const change of changes) {`,
      `  const neighbor = reduced[change.at];`,
      `  if (neighbor !== undefined) await tx.update(${tableKey}, neighbor.rowUid, { ${rankKey}: change.rank });`,
      `}`,
      `await tx.update(${tableKey}, rowUid, { ${rankKey}: rank });`,
    ],
    scopeValueType,
  });

  return [support, append, insertBefore, insertAfter, moveBefore, moveAfter].join("\n\n");
}

function rankOverload(spec: {
  readonly name: string;
  readonly params: string;
  readonly body: readonly string[];
  readonly scopeValueType: string;
  readonly result: string;
}): string {
  const indentedBody = spec.body.map((line) => `    ${line}`).join("\n");
  return (
    `export function ${spec.name}(\n` +
    `  db: WeftDatabase<AppSchema>,\n` +
    `  scopeValue: ${spec.scopeValueType},\n` +
    `  ${spec.params},\n` +
    `): Promise<TransactionResult<${spec.result}>>;\n` +
    `export function ${spec.name}(\n` +
    `  tx: ClientTransaction<AppSchema>,\n` +
    `  scopeValue: ${spec.scopeValueType},\n` +
    `  ${spec.params},\n` +
    `): Promise<${spec.result}>;\n` +
    `export function ${spec.name}(\n` +
    `  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,\n` +
    `  scopeValue: ${spec.scopeValueType},\n` +
    `  ${spec.params},\n` +
    `): Promise<TransactionResult<${spec.result}> | ${spec.result}> {\n` +
    `  const run = async (tx: ClientTransaction<AppSchema>): Promise<${spec.result}> => {\n` +
    `${indentedBody}\n` +
    `  };\n` +
    `  if (isRankClientTransaction(db)) return run(db);\n` +
    `  return db.transact((tx) => run(tx));\n` +
    `}`
  );
}
