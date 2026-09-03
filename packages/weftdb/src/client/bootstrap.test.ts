import { describe, expect, it } from "vitest";

import type { ScopeId } from "../core/protocol/index.ts";
import { S, defineSchema } from "../codegen/dsl.ts";
import { buildSchemaDescriptor } from "../codegen/runtime.ts";
import { initialDurableState } from "./bootstrap.ts";

const NUL = String.fromCharCode(0);
const definition = defineSchema({ items: S.collection({ title: S.string() }) });

describe("initialDurableState", () => {
  it("accepts an ordinary identity", () => {
    const scopeId = "scope-1" as ScopeId;
    const schema = buildSchemaDescriptor(definition, { scopeId });
    expect(() => initialDurableState(schema, { scopeId })).not.toThrow();
  });

  it("rejects a scopeId containing a NUL character, which would break joinKey's injectivity", () => {
    const scopeId = `scope-1${NUL}evil` as ScopeId;
    const schema = buildSchemaDescriptor(definition, { scopeId: "scope-1" as ScopeId });
    expect(() => initialDurableState(schema, { scopeId })).toThrow();
  });

  it("rejects an application-supplied writerId containing a NUL character", () => {
    const scopeId = "scope-1" as ScopeId;
    const schema = buildSchemaDescriptor(definition, { scopeId });
    expect(() => initialDurableState(schema, { scopeId, writerId: `w:writer-1${NUL}evil` as never })).toThrow();
  });
});
