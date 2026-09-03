/**
 * `diffChanges` memoizes by notice, so two subscribers of one commit reuse
 * one diff.
 */
import { describe, expect, it } from "vitest";

import type { ScopeId } from "../core/protocol/index.ts";
import { S, defineSchema } from "../codegen/dsl.ts";
import { buildSchemaDescriptor } from "../codegen/runtime.ts";
import { diffChanges } from "./change-set.ts";
import type { LocalChangeNotice } from "./runtime.ts";
import { initialDurableState } from "./bootstrap.ts";

const definition = defineSchema({
  items: S.collection({ title: S.string(), projectId: S.string() }),
});

describe("diffChanges", () => {
  it("memoizes by notice, so two subscribers of one commit reuse one diff", () => {
    const scopeId = "scope-diff" as ScopeId;
    const schema = buildSchemaDescriptor(definition, { scopeId });
    const durable = initialDurableState(schema, { scopeId });
    const notice: LocalChangeNotice = {
      revision: durable.revision,
      previous: durable,
      next: durable,
      event: { kind: "pull" } as unknown as LocalChangeNotice["event"],
    };

    const first = diffChanges(notice);
    const second = diffChanges(notice);
    expect(second).toBe(first);

    const otherNotice: LocalChangeNotice = { ...notice };
    const third = diffChanges(otherNotice);
    expect(third).not.toBe(first);
    expect(third).toEqual(first);
  });
});
