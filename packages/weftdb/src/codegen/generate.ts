/**
 * Emits this schema's files as in-memory data. The caller writes them to
 * disk (a `generated/` script, or a test asserting on content).
 *
 * Cross-file imports use a fixed layout: `client.ts` does not import
 * mutators/hooks; those import `AppSchema` from `client.ts`; `hooks.ts`
 * imports `relationships.ts` when any relationship exists. Relocate the
 * files only if you keep those filenames or override the specifiers.
 * Nothing here re-derives a path from on-disk location.
 */

import {
  generateClientBinding,
  generateDatabaseTypes,
  generateRelationshipHelpers,
  type ClientBindingOptions,
} from "./index.ts";
import { generateMutators } from "./mutators.ts";
import { generateHooks } from "./hooks.ts";
import { generateRankHelpers, hasAnyRank } from "./ranks.ts";
import type { SchemaDefinition } from "./dsl.ts";

export interface GenerateOptions extends ClientBindingOptions {
  /** Import specifier for the query package, e.g. `"weft/client/query"`. */
  readonly queryModule: string;
}

/** The fixed, flat filenames every generated file is cross-referenced by. */
const DATABASE_FILE = "database.ts";
const CLIENT_FILE = "client.ts";
const MUTATORS_FILE = "mutators.ts";
const HOOKS_FILE = "hooks.ts";
const RELATIONSHIPS_FILE = "relationships.ts";
const RANKS_FILE = "ranks.ts";

function hasAnyRelationship(schema: SchemaDefinition): boolean {
  return Object.values(schema.collections).some((collection) => Object.keys(collection.relationships).length > 0);
}

/**
 * Emits each generated file keyed by the filename `mutators.ts`/`hooks.ts`
 * import. Omits `relationships.ts` when the schema declares no relationship,
 * rather than emitting an empty file.
 */
export function generate(schema: SchemaDefinition, options: GenerateOptions): Readonly<Record<string, string>> {
  const files: Record<string, string> = {
    [DATABASE_FILE]: generateDatabaseTypes(schema),
    [CLIENT_FILE]: generateClientBinding(schema, options),
    // Specifiers keep their extension, because NodeNext resolution requires
    // one and a bundler accepts it either way. Generated files land in the
    // consumer's tree, so the stricter of the two is what has to be emitted.
    [MUTATORS_FILE]: generateMutators(schema, {
      clientModule: options.clientModule,
      appSchemaModule: `./${CLIENT_FILE}`,
    }),
    [HOOKS_FILE]: generateHooks(schema, {
      clientModule: options.clientModule,
      queryModule: options.queryModule,
      databaseModule: `./${DATABASE_FILE}`,
      relationshipsModule: `./${RELATIONSHIPS_FILE}`,
    }),
  };

  if (hasAnyRelationship(schema)) {
    files[RELATIONSHIPS_FILE] = generateRelationshipHelpers(schema, { clientModule: options.clientModule });
  }

  if (hasAnyRank(schema)) {
    files[RANKS_FILE] = generateRankHelpers(schema, {
      clientModule: options.clientModule,
      queryModule: options.queryModule,
      databaseModule: `./${DATABASE_FILE}`,
      appSchemaModule: `./${CLIENT_FILE}`,
    });
  }

  return files;
}
