/**
 * `diffChanges` memoizes by notice, so two subscribers of one commit reuse
 * one diff.
 */
import { describe, expect, it } from "vitest";

import type { ScopeId } from "../core/protocol/index.ts";
import { diffChanges } from "./change-set.ts";
import type { LocalChangeNotice } from "./runtime.ts";
import { initialDurableState } from "./bootstrap.ts";
import { defineSchema } from "../codegen/dsl.ts";
import { buildSchemaDescriptor } from "../codegen/runtime.ts";

describe("diffChanges", () => {
  it("memoizes by notice, so two subscribers of one commit reuse one diff", () => {
    const scopeId = "scope-diff" as ScopeId;
    const durable = initialDurableState({ scopeId });
    const schema = buildSchemaDescriptor(defineSchema({}), { scopeId });
    const notice: LocalChangeNotice = {
      revision: durable.revision,
      previous: durable,
      next: durable,
      event: { kind: "pull" } as unknown as LocalChangeNotice["event"],
    };

    const first = diffChanges(notice, schema);
    const second = diffChanges(notice, schema);
    expect(second).toBe(first);

    const otherNotice: LocalChangeNotice = { ...notice };
    const third = diffChanges(otherNotice, schema);
    expect(third).not.toBe(first);
    expect(third).toEqual(first);
  });
});
