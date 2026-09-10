/**
 * Per §7.11, the row-hiding predicate must be identical everywhere it emits.
 * Verified in the raw SQL clause (`requiredColumnsSql`), the Kysely
 * `RequiredFieldsTransformer` (`compileOnlyKyselyWithDefaults`), and the
 * decode path in `readRows` (`RowCache`). Per §7.3 open-enum-read, enum values
 * outside the declared set are still readable and not hidden by this predicate.
 */
import { beforeAll, describe, expect, it } from "vitest";

import { asyncSqlExecutor, type AsyncSqlExecutor } from "../packages/weftdb/src/shared/sql/executor.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import { buildSchemaDescriptor, type GeneratedSchema } from "../packages/weftdb/src/codegen/runtime.ts";
import { defineSchema, S } from "../packages/weftdb/src/codegen/dsl.ts";
import { installFrameworkSchema, reconcileClientSchema } from "../packages/weftdb/src/client/persistence/sqlite.ts";
import { initialDurableState } from "../packages/weftdb/src/client/bootstrap.ts";
import { requiredColumns, requiredColumnsSql } from "../packages/weftdb/src/client/schema.ts";
import { compileOnlyKyselyWithDefaults } from "../packages/weftdb/src/client/query/kysely.ts";
import { RowCache } from "../packages/weftdb/src/client/connectors/sqlite.ts";
import type { ScopeId } from "../packages/weftdb/src/core/protocol/index.ts";
import type { FieldName } from "../packages/weftdb/src/core/protocol/index.ts";

const SCOPE_ID = "scope-1" as ScopeId;
const STR_DEFAULT = "str-default";
const ENUM_VALUES = ["red", "green", "blue"] as const;
const ENUM_DEFAULT = "green";

interface FieldConfig {
  readonly nullable: boolean;
  readonly hasDefault: boolean;
}

const FIELD_CONFIGS: readonly FieldConfig[] = [
  { nullable: false, hasDefault: false },
  { nullable: false, hasDefault: true },
  { nullable: true, hasDefault: false },
  { nullable: true, hasDefault: true },
];

type Cell =
  | { readonly state: "absent" }
  | { readonly state: "present-null" }
  | { readonly state: "present-valid"; readonly value: string }
  | { readonly state: "present-outside"; readonly value: string };

const STRING_CELLS: readonly Cell[] = [
  { state: "absent" },
  { state: "present-null" },
  { state: "present-valid", value: "alpha" },
  { state: "present-valid", value: "beta" },
];

const ENUM_CELLS: readonly Cell[] = [
  { state: "absent" },
  { state: "present-null" },
  { state: "present-valid", value: "red" },
  { state: "present-valid", value: "blue" },
  { state: "present-outside", value: "purple" },
  { state: "present-outside", value: "not-a-color" },
];

function cellLabel(cell: Cell): string {
  return cell.state === "absent" || cell.state === "present-null" ? cell.state : `${cell.state}:${cell.value}`;
}

function fieldVisible(config: FieldConfig, cell: Cell): boolean {
  if (config.nullable) return true;
  if (cell.state === "absent") return config.hasDefault;
  return cell.state === "present-valid" || cell.state === "present-outside";
}

function expectedDecoded(config: FieldConfig, cell: Cell, defaultValue: string): unknown {
  if (cell.state === "absent") return config.hasDefault ? defaultValue : undefined;
  if (cell.state === "present-null") return null;
  return cell.value;
}

interface SchemaConfig {
  readonly label: string;
  readonly str: FieldConfig;
  readonly enumField: FieldConfig;
}

function configTag(config: FieldConfig): string {
  return `n=${String(config.nullable)},d=${String(config.hasDefault)}`;
}

const SCHEMA_CONFIGS: readonly SchemaConfig[] = FIELD_CONFIGS.flatMap((str) =>
  FIELD_CONFIGS.map((enumField) => ({
    label: `str(${configTag(str)}) enum(${configTag(enumField)})`,
    str,
    enumField,
  })),
);

interface RowCase {
  readonly label: string;
  readonly rowUid: string;
  readonly strCell: Cell;
  readonly enumCell: Cell;
}

function rowCasesFor(): readonly RowCase[] {
  const cases: RowCase[] = [];
  for (const strCell of STRING_CELLS) {
    for (const enumCell of ENUM_CELLS) {
      const label = `str:${cellLabel(strCell)} enum:${cellLabel(enumCell)}`;
      cases.push({
        label,
        rowUid: label.replace(/[^a-zA-Z0-9]+/gu, "_"),
        strCell,
        enumCell,
      });
    }
  }
  return cases;
}

const ROW_CASES = rowCasesFor();

interface SurfaceResult {
  readonly sqlVisible: boolean;
  readonly kyselyVisible: boolean;
  readonly decodeVisible: boolean;
  readonly decodedStr: unknown;
  readonly decodedEnum: unknown;
}

interface Fixture {
  readonly schema: GeneratedSchema;
  readonly executor: AsyncSqlExecutor;
}

async function buildFixture(config: SchemaConfig): Promise<Fixture> {
  const definition = defineSchema({
    items: S.collection({
      str: S.string({
        nullable: config.str.nullable,
        ...(config.str.hasDefault ? { default: STR_DEFAULT } : {}),
      }),
      enumField: S.enum(ENUM_VALUES, {
        nullable: config.enumField.nullable,
        ...(config.enumField.hasDefault ? { default: ENUM_DEFAULT } : {}),
      }),
    }),
  });
  const schema = buildSchemaDescriptor(definition, { scopeId: SCOPE_ID });
  const executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
  await installFrameworkSchema(executor);
  await reconcileClientSchema(executor, definition, schema, initialDurableState({ scopeId: SCOPE_ID }));
  return { schema, executor };
}

function cellColumnValues(cell: Cell): { readonly value: string | null; readonly present: 0 | 1 } {
  if (cell.state === "absent") return { value: null, present: 0 };
  if (cell.state === "present-null") return { value: null, present: 1 };
  return { value: cell.value, present: 1 };
}

async function insertRows(executor: AsyncSqlExecutor, rowCases: readonly RowCase[]): Promise<void> {
  for (const rowCase of rowCases) {
    const str = cellColumnValues(rowCase.strCell);
    const enumField = cellColumnValues(rowCase.enumCell);
    await executor.run({
      sql:
        `INSERT INTO "items" ` +
        `(_weft_row_uid, "str", _weft_present_str, "enumField", _weft_present_enumField) ` +
        `VALUES (?, ?, ?, ?, ?)`,
      parameters: [rowCase.rowUid, str.value, str.present, enumField.value, enumField.present],
    });
  }
}

interface ItemsRow {
  readonly _weft_row_uid: string;
  readonly str: string | null;
  readonly _weft_present_str: 0 | 1;
  readonly enumField: string | null;
  readonly _weft_present_enumField: 0 | 1;
  readonly _weft_liveness_state: "live" | "deleted";
}
interface ItemsDb {
  readonly items: ItemsRow;
}

async function computeResults(
  schema: GeneratedSchema,
  executor: AsyncSqlExecutor,
  rowCases: readonly RowCase[],
): Promise<ReadonlyMap<string, SurfaceResult>> {
  const table = schema.tables[0];
  if (table === undefined) throw new Error("expected the fixture to declare exactly one table");
  const required = requiredColumns(table);

  const sqlClauses = requiredColumnsSql(required);
  const sqlWhere = sqlClauses.length === 0 ? "" : ` WHERE ${sqlClauses.join(" AND ")}`;
  const sqlVisibleIds = new Set(
    await executor.all({
      sql: `SELECT _weft_row_uid AS id FROM "items"${sqlWhere}`,
      parameters: [],
      decode: (row) => String(row["id"]),
    }),
  );

  const kysely = compileOnlyKyselyWithDefaults<ItemsDb>(new Map(), "items", required);
  const compiled = kysely.selectFrom("items").select("_weft_row_uid").compile();
  const kyselyVisibleIds = new Set(
    await executor.all({
      sql: compiled.sql,
      parameters: compiled.parameters as readonly (string | number | null)[],
      decode: (row) => String(row["_weft_row_uid"]),
    }),
  );

  const cache = new RowCache(executor, schema);
  await cache.prime();
  const decoded = [...cache.context().rows.values()];

  const results = new Map<string, SurfaceResult>();
  for (const rowCase of rowCases) {
    const row = decoded.find((candidate) => String(candidate.rowUid) === rowCase.rowUid);
    results.set(rowCase.rowUid, {
      sqlVisible: sqlVisibleIds.has(rowCase.rowUid),
      kyselyVisible: kyselyVisibleIds.has(rowCase.rowUid),
      decodeVisible: row !== undefined,
      decodedStr: row?.fields.get("str" as FieldName),
      decodedEnum: row?.fields.get("enumField" as FieldName),
    });
  }
  return results;
}

describe.each(SCHEMA_CONFIGS)("$label", (schemaConfig) => {
  let results: ReadonlyMap<string, SurfaceResult>;

  beforeAll(async () => {
    const { schema, executor } = await buildFixture(schemaConfig);
    await insertRows(executor, ROW_CASES);
    results = await computeResults(schema, executor, ROW_CASES);
  });

  it.each(ROW_CASES)("$label", (rowCase) => {
    const result = results.get(rowCase.rowUid);
    if (result === undefined) throw new Error(`no computed result for ${rowCase.rowUid}`);

    const expectedVisible =
      fieldVisible(schemaConfig.str, rowCase.strCell) && fieldVisible(schemaConfig.enumField, rowCase.enumCell);

    expect(result.sqlVisible).toBe(expectedVisible);
    expect(result.kyselyVisible).toBe(expectedVisible);
    expect(result.decodeVisible).toBe(expectedVisible);

    if (!expectedVisible) return;

    expect(result.decodedStr).toEqual(expectedDecoded(schemaConfig.str, rowCase.strCell, STR_DEFAULT));
    expect(result.decodedEnum).toEqual(expectedDecoded(schemaConfig.enumField, rowCase.enumCell, ENUM_DEFAULT));

    if (!schemaConfig.str.nullable) {
      expect(result.decodedStr).not.toBeNull();
      expect(result.decodedStr).not.toBeUndefined();
    }
    if (!schemaConfig.enumField.nullable) {
      expect(result.decodedEnum).not.toBeNull();
      expect(result.decodedEnum).not.toBeUndefined();
    }
  });
});
