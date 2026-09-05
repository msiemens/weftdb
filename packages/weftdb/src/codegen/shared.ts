/**
 * Naming and JSON-type helpers shared by the emitters. One set of rules so
 * two emitters cannot disagree about a type name. Not a public entry: import
 * `quoteIdent` / `assertDistinctGeneratedNames` from `index.ts`.
 */

import type { FieldDefinition, JsonTypeReference, SchemaDefinition } from "./dsl.ts";

// ===========================================================================
// Naming
// ===========================================================================

const TS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

/** A field name is a valid column whether or not it is a valid identifier; quote when it is not one. */
export function propertyName(value: string): string {
  return TS_IDENTIFIER.test(value) ? value : JSON.stringify(value);
}

export function quoteIdent(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function typeName(input: string, suffix: string): string {
  return `${input
    .split(/[^A-Za-z0-9]/u)
    .filter((part) => part.length > 0)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join("")}${suffix}`;
}

/**
 * Punctuation-only collection names collapse to one type name; the second
 * silently overwrites the first. Every table-derived emitter calls this.
 */
export function assertDistinctGeneratedNames(schema: SchemaDefinition): void {
  const claimed = new Map<string, string>();
  for (const table of Object.keys(schema.collections)) {
    const generated = typeName(table, "");
    const existing = claimed.get(generated);
    if (existing !== undefined) {
      throw new Error(
        `collections ${JSON.stringify(existing)} and ${JSON.stringify(table)} generate the same name ` +
          `(${generated}); rename one of them so the generated code can tell them apart`,
      );
    }
    claimed.set(generated, table);
  }
}

// ===========================================================================
// Field TypeScript types
// ===========================================================================

/** The domain SQL column always stores `date` as TEXT; `Temporal.Instant` is a decode-time type. */
function storedTsType(field: FieldDefinition): string {
  return field.values !== undefined
    ? field.values.map((value) => JSON.stringify(value)).join(" | ")
    : field.type === "number"
      ? "number"
      : field.type === "boolean"
        ? "boolean"
        : field.type === "json"
          ? (field.jsonType?.as ?? "unknown")
          : "string";
}

export function tsType(field: FieldDefinition): string {
  const base = storedTsType(field);
  return field.nullable ? `${base} | null` : base;
}

/**
 * §2.10: a nullable field with no read-time default decodes to `undefined`
 * when ABSENT, which a stored null is not. Only the decoded row shape admits
 * that third state; the SQL column type (`tsType`) stays `T | null`.
 *
 * `date` decodes to `Temporal.Instant` (`codegen/runtime.ts`'s
 * `temporalInstantFieldCodec`); the domain SQL column still stores TEXT.
 */
export function decodedTsType(field: FieldDefinition): string {
  const base = field.type === "date" ? "Temporal.Instant" : storedTsType(field);
  const withNullability = field.nullable ? `${base} | null` : base;
  return field.nullable === true && field.default === undefined ? `${withNullability} | undefined` : withNullability;
}

/** Whether any field in `schema` needs `Temporal.Instant` in the decoded row shape. */
export function usesTemporalInstant(schema: SchemaDefinition): boolean {
  return Object.values(schema.collections).some((collection) =>
    Object.values(collection.fields).some((field) => field.type === "date"),
  );
}

// ===========================================================================
// JSON type plumbing
// ===========================================================================

export function declaredJsonTypes(schema: SchemaDefinition): readonly JsonTypeReference[] {
  const claimed = new Map<string, { readonly reference: JsonTypeReference; readonly path: string }>();
  for (const [tableName, collection] of Object.entries(schema.collections)) {
    for (const [fieldName, field] of Object.entries(collection.fields)) {
      if (field.type !== "json" || field.jsonType === undefined) continue;
      const path = `${tableName}.${fieldName}`;
      const existing = claimed.get(field.jsonType.as);
      if (existing === undefined) {
        claimed.set(field.jsonType.as, { reference: field.jsonType, path });
        continue;
      }
      if (existing.reference.from !== field.jsonType.from) {
        throw new Error(
          `json types on ${existing.path} and ${path} are both named ${JSON.stringify(field.jsonType.as)} but come ` +
            "from different modules; rename one of them so the generated code can tell them apart",
        );
      }
    }
  }
  return [...claimed.values()].map((entry) => entry.reference);
}

export function jsonTypeImports(schema: SchemaDefinition): readonly string[] {
  const byModule = new Map<string, string[]>();
  for (const reference of declaredJsonTypes(schema)) {
    if (reference.from === undefined) continue;
    const names = byModule.get(reference.from);
    if (names === undefined) byModule.set(reference.from, [reference.as]);
    else names.push(reference.as);
  }
  return [...byModule].map(([from, names]) => `import type { ${names.join(", ")} } from ${JSON.stringify(from)};`);
}

/**
 * Compile error in the generated file if a declared JSON type cannot
 * round-trip, rather than a runtime encode failure. Emits nothing when the
 * schema declares no JSON types.
 *
 * `WeftJsonCarriable` is spelled out instead of importing `WireValue`:
 * generated files live in an arbitrary directory with no fixed path back
 * here, and every other generated import is a caller-supplied specifier.
 */
export function jsonTypeGuard(schema: SchemaDefinition): readonly string[] {
  const declared = declaredJsonTypes(schema);
  if (declared.length === 0) return [];
  return [
    "/** Ensures declared JSON types contain only values representable as JSON. */",
    "type WeftJsonPrimitive = string | number | boolean | null;",
    "type WeftJsonCarriable<Value> = Value extends WeftJsonPrimitive",
    "  ? Value",
    "  : Value extends (...args: never[]) => unknown",
    "    ? never",
    "    : Value extends readonly (infer Element)[]",
    "      ? readonly WeftJsonCarriable<Element>[]",
    "      : Value extends object",
    "        ? { readonly [Key in keyof Value]: WeftJsonCarriable<Value[Key]> }",
    "        : never;",
    "type WeftDeclaredJson<Value extends Carriable, Carriable> = Value;",
    ...declared.map(
      (reference, index) =>
        `export type WeftJsonCheck${index + 1} = WeftDeclaredJson<${reference.as}, WeftJsonCarriable<${reference.as}>>;`,
    ),
    "",
  ];
}
