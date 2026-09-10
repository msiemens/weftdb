/**
 * Typed wrappers over `db.create`, single-field `db.set`, `db.delete`,
 * `db.restore`, and `update`. Each function is overloaded: a `WeftDatabase`
 * returns a commit; a `ClientTransaction` joins the ambient transaction and
 * `create` returns the tentative uid.
 *
 * Log vs ordinary collection (§7.2):
 * - `log` gets `create` only. Codegen omits set/delete/restore so a
 *   generated client cannot emit them. `Database.set` refuses at runtime as
 *   schema conformance; the relay treats a non-conformant `set` as ordinary
 *   LWW.
 * - ordinary collections get create/delete/restore, `set`/`update` when some
 *   field is not `immutable`. The settable union excludes `immutable` fields
 *   (§7.2: no set op after create's opening fields; including `id` would
 *   offer a call that always fails).
 */

import { type CollectionDefinition, type FieldDefinition, type SchemaDefinition } from "./dsl.ts";
import { assertDistinctGeneratedNames, propertyName, typeName } from "./shared.ts";

export interface MutatorOptions {
  /** Import specifier for the client package, e.g. `"weft/client"`. */
  readonly clientModule: string;
  /** The module exporting `AppSchema`, i.e. `generateClientBinding`'s output. */
  readonly appSchemaModule: string;
}

export function generateMutators(schema: SchemaDefinition, options: MutatorOptions): string {
  assertDistinctGeneratedNames(schema);
  const sections = Object.entries(schema.collections).map(([tableName, collection]) =>
    generateTableMutators(tableName, collection),
  );
  return `import type { ClientTransaction, CreateCommit, MutationCommit, RowUid, WeftDatabase } from ${JSON.stringify(options.clientModule)};
import type { AppSchema } from ${JSON.stringify(options.appSchemaModule)};

${sections.join("\n\n")}
`;
}

function enumFieldsOf(collection: CollectionDefinition): ReadonlyArray<readonly [string, FieldDefinition]> {
  return Object.entries(collection.fields).filter(([, field]) => field.values !== undefined);
}

/** Per §7.3, type guard `isKnown<Table><Field>` over an enum field's declared values. */
function enumGuardName(table: string, name: string): string {
  return `isKnown${table}${typeName(name, "")}`;
}

/** Per §7.3, the closed union type that `isKnown<Table><Field>` narrows to. */
function enumValueType(table: string, name: string): string {
  return `${table}${typeName(name, "")}Value`;
}

function enumGuard(table: string, name: string, field: FieldDefinition): string {
  const values = field.values ?? [];
  const literal = values.map((value) => JSON.stringify(value)).join(" | ");
  const checks = values.map((value) => `value === ${JSON.stringify(value)}`).join(" || ");
  return (
    `export type ${enumValueType(table, name)} = ${literal};\n` +
    `export function ${enumGuardName(table, name)}(value: string): value is ${enumValueType(table, name)} {\n  return ${checks};\n}`
  );
}

function generateTableMutators(tableName: string, collection: CollectionDefinition): string {
  const table = typeName(tableName, "");
  const tableKey = JSON.stringify(tableName);
  const rowType = `AppSchema[${tableKey}]["write"]`;
  const enumFields = enumFieldsOf(collection);

  const parts: string[] = enumFields.map(([name, field]) => enumGuard(table, name, field));

  // Per §2.10 and §7.3, a field omitted from create is ABSENT. The schema
  // answers with nullable or a `default`. A non-nullable field without either
  // becomes required.
  const required = Object.entries(collection.fields)
    .filter(([, field]) => field.nullable !== true && field.default === undefined)
    .map(([name]) => JSON.stringify(propertyName(name)));
  const openingType =
    required.length === 0 ? `Partial<${rowType}>` : `Partial<${rowType}> & Pick<${rowType}, ${required.join(" | ")}>`;

  parts.push(
    overload({
      name: `create${table}`,
      params: `openingFields: ${openingType}`,
      dbReturn: "CreateCommit",
      txReturn: "RowUid",
      body: `return db.create(${tableKey}, openingFields);`,
    }),
  );

  // Log tables are create-only. Generating set/delete/restore would
  // compile then fail locally as schema conformance.
  if (collection.kind !== "log") {
    const settable = Object.entries(collection.fields)
      .filter(([, field]) => field.merge !== "immutable")
      .map(([name]) => name);

    if (settable.length > 0) {
      const settableField = `${table}SettableField`;
      parts.push(
        `export type ${settableField} = ${settable.map((name) => JSON.stringify(name)).join(" | ")};`,
        overload({
          name: `set${table}`,
          generics: `<F extends ${settableField}>`,
          params: `rowUid: RowUid,\n  field: F,\n  value: ${rowType}[F]`,
          dbReturn: "MutationCommit",
          txReturn: "void",
          body: `return db.set(${tableKey}, rowUid, field, value);`,
        }),
        overload({
          name: `update${table}`,
          params: `rowUid: RowUid,\n  fields: Partial<Pick<${rowType}, ${settableField}>>`,
          dbReturn: "MutationCommit",
          txReturn: "void",
          body: `return db.update(${tableKey}, rowUid, fields);`,
        }),
      );
    }

    parts.push(
      overload({
        name: `delete${table}`,
        params: "rowUid: RowUid",
        dbReturn: "MutationCommit",
        txReturn: "void",
        body: `return db.delete(${tableKey}, rowUid);`,
      }),
      overload({
        name: `restore${table}`,
        params: "rowUid: RowUid",
        dbReturn: "MutationCommit",
        txReturn: "void",
        body: `return db.restore(${tableKey}, rowUid);`,
      }),
    );
  }

  return parts.join("\n\n");
}

function overload(spec: {
  readonly name: string;
  readonly generics?: string;
  readonly params: string;
  readonly dbReturn: string;
  readonly txReturn: string;
  readonly body: string;
}): string {
  const generics = spec.generics ?? "";
  const union = spec.dbReturn === spec.txReturn ? spec.dbReturn : `${spec.dbReturn} | ${spec.txReturn}`;
  return (
    `export function ${spec.name}${generics}(\n` +
    `  db: WeftDatabase<AppSchema>,\n` +
    `  ${spec.params},\n` +
    `): Promise<${spec.dbReturn}>;\n` +
    `export function ${spec.name}${generics}(\n` +
    `  tx: ClientTransaction<AppSchema>,\n` +
    `  ${spec.params},\n` +
    `): Promise<${spec.txReturn}>;\n` +
    `export function ${spec.name}${generics}(\n` +
    `  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,\n` +
    `  ${spec.params},\n` +
    `): Promise<${union}> {\n` +
    `  ${spec.body}\n` +
    `}`
  );
}
