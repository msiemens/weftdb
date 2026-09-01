/**
 * Typed wrappers over `db.create`, single-field `db.set`, `db.delete`,
 * `db.restore`, and `update`. Each function is overloaded: a `WeftDatabase`
 * returns a commit; a `ClientTransaction` joins the ambient transaction and
 * `create` returns the tentative uid.
 *
 * Event-log vs ordinary collection (§7.2):
 * - `eventLog` gets `create` only. Codegen omits set/delete/restore so a
 *   generated client cannot emit them. `Database.set` refuses at runtime as
 *   schema conformance; the relay treats a non-conformant `set` as ordinary
 *   LWW.
 * - ordinary collections get create/delete/restore, `set`/`update` when some
 *   field is not `immutable`. The settable union excludes `immutable` fields
 *   (§7.2: no set op after create's opening fields; including `id` would
 *   offer a call that always fails).
 */

import { type CollectionDefinition, type SchemaDefinition } from "./dsl.ts";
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

function generateTableMutators(tableName: string, collection: CollectionDefinition): string {
  const table = typeName(tableName, "");
  const tableKey = JSON.stringify(tableName);
  const rowType = `AppSchema[${tableKey}]["row"]`;

  // §2.10: a field omitted from create is ABSENT, not null or zero.
  // The schema answers with nullable (absent reads as null) or a read-time
  // `default`. A non-nullable field with neither has no answer, so `create`
  // requires it rather than accepting `Partial` over every field and failing
  // at read.
  const required = Object.entries(collection.fields)
    .filter(([, field]) => field.nullable !== true && field.default === undefined)
    .map(([name]) => JSON.stringify(propertyName(name)));
  const openingType =
    required.length === 0 ? `Partial<${rowType}>` : `Partial<${rowType}> & Pick<${rowType}, ${required.join(" | ")}>`;

  const parts: string[] = [
    overload({
      name: `create${table}`,
      params: `openingFields: ${openingType}`,
      dbReturn: "CreateCommit",
      txReturn: "RowUid",
      body: `return db.create(${tableKey}, openingFields);`,
    }),
  ];

  // Event-log tables are create-only. Generating set/delete/restore would
  // compile then fail locally as schema conformance.
  if (collection.kind !== "eventLog") {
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
