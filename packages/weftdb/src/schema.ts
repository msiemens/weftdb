/**
 * Build-time schema surface, separate from `client/`.
 * Consumed by applications (table declarations), codegen (types and DDL),
 * and the runtime (`SchemaDescriptor`). Named exports only: the DSL module
 * also holds internal shapes that are not API.
 */

export {
  S,
  defineSchema,
  type CollectionDefinition,
  type DefineSchemaOptions,
  type FieldDefinition,
  type RelationshipDefinition,
  type SchemaDefinition,
} from "./codegen/dsl.ts";

export { buildSchemaDescriptor, codecForToken, type BuildSchemaDescriptorOptions } from "./codegen/runtime.ts";
