import { describe, expect, it } from "vitest";

import type { ScopeId } from "../core/protocol/index.ts";
import { initialDurableState } from "./bootstrap.ts";

const NUL = String.fromCharCode(0);

describe("initialDurableState", () => {
  it("accepts an ordinary identity", () => {
    const scopeId = "scope-1" as ScopeId;
    expect(() => initialDurableState({ scopeId })).not.toThrow();
  });

  it("rejects a scopeId containing a NUL character, which would break joinKey's injectivity", () => {
    const scopeId = `scope-1${NUL}evil` as ScopeId;
    expect(() => initialDurableState({ scopeId })).toThrow();
  });

  it("rejects an application-supplied writerId containing a NUL character", () => {
    const scopeId = "scope-1" as ScopeId;
    expect(() => initialDurableState({ scopeId, writerId: `w:writer-1${NUL}evil` as never })).toThrow();
  });
});
