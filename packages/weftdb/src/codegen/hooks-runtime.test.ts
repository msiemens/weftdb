/**
 * Executes the `weftField` decoder `generateHooks` emits, rather than only
 * checking its source text (`hooks.test.ts`). §2.10: ABSENT and PRESENT(NULL)
 * must decode differently, and only running the function proves it.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { S, defineSchema } from "./dsl.ts";
import { generateHooks } from "./hooks.ts";

type WeftField = (
  row: { readonly fields: ReadonlyMap<string, unknown> },
  table: string,
  field: string,
  kind: "string" | "number" | "boolean" | "json" | "date" | "enum",
  nullable: boolean,
  allowed: readonly unknown[] | null,
  fallback: unknown,
) => unknown;

/**
 * `generateHooks` emits TypeScript; this strips exactly the annotations its
 * `weftField`/`weftDecodeError` signatures carry so the extracted body can be
 * imported and run as a module, unchanged otherwise.
 */
async function loadWeftField(): Promise<WeftField> {
  const output = generateHooks(defineSchema({ notes: S.collection({ body: S.string() }) }), {
    clientModule: "weft/client",
    queryModule: "weft/client/query",
    databaseModule: "./database",
    relationshipsModule: "./relationships",
  });
  const start = output.indexOf("function weftDecodeError");
  const end = output.indexOf("/** One live");
  const runtime = output
    .slice(start, end)
    .replaceAll(" as FieldName", "")
    .replace(
      "function weftDecodeError(table: string, field: string, expected: string, value: unknown): never {",
      "function weftDecodeError(table, field, expected, value) {",
    )
    .replace("  row: MaterializedRow,", "  row,")
    .replace("  table: string,", "  table,")
    .replace("  field: string,", "  field,")
    .replace('  kind: "string" | "number" | "boolean" | "json" | "date" | "enum",', "  kind,")
    .replace("  nullable: boolean,", "  nullable,")
    .replace("  allowed: readonly unknown[] | null,", "  allowed,")
    .replace("  fallback: unknown,", "  fallback,")
    .replace("): unknown {", ") {");

  const dir = mkdtempSync(join(tmpdir(), "weft-hooks-runtime-"));
  const file = join(dir, "weft-field.mjs");
  writeFileSync(file, `${runtime}\nexport { weftField };\n`);
  try {
    const loaded = (await import(pathToFileURL(file).href)) as { readonly weftField: WeftField };
    return loaded.weftField;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let weftField: WeftField;

beforeAll(async () => {
  weftField = await loadWeftField();
});

function rowWith(entries: readonly (readonly [string, unknown])[]): { readonly fields: ReadonlyMap<string, unknown> } {
  return { fields: new Map(entries) };
}

describe("the generated weftField decoder, executed", () => {
  it("returns the fallback for an ABSENT field with a declared default", () => {
    expect(weftField(rowWith([]), "t", "f", "string", true, null, "default")).toBe("default");
  });

  it("returns undefined for an ABSENT nullable field with no default", () => {
    expect(weftField(rowWith([]), "t", "f", "string", true, null, undefined)).toBeUndefined();
  });

  it("throws for an ABSENT non-nullable field with no default", () => {
    expect(() => weftField(rowWith([]), "t", "f", "string", false, null, undefined)).toThrow(TypeError);
  });

  it("returns null for a PRESENT(null) nullable field, ignoring any declared default", () => {
    expect(weftField(rowWith([["f", null]]), "t", "f", "string", true, null, "default")).toBeNull();
  });

  it("throws for a PRESENT(null) non-nullable field rather than applying a default", () => {
    expect(() => weftField(rowWith([["f", null]]), "t", "f", "string", false, null, "default")).toThrow(TypeError);
  });

  it("returns the stored value for a PRESENT field, not the default", () => {
    expect(weftField(rowWith([["f", "stored"]]), "t", "f", "string", true, null, "default")).toBe("stored");
  });
});
