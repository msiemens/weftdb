import { describe, expect, it } from "vitest";

import { isMutationOp } from "./validate.ts";
import type { MutationOp } from "./messages.ts";

const NUL = String.fromCharCode(0);
const hlc = { wallMs: 1, logicalCounter: 0, writerId: "w:writer-1" };

function createOp(table: string, rowUid: string, opHlc: unknown = hlc): unknown {
  return { kind: "create", table, rowUid, creatorRowSeq: 1, hlc: opHlc };
}

describe("isMutationOp", () => {
  it("accepts a well-formed create op", () => {
    expect(isMutationOp(createOp("items", "w:writer-1#1") as MutationOp)).toBe(true);
  });

  it("rejects a table name containing a NUL character, which would break joinKey's injectivity", () => {
    expect(isMutationOp(createOp(`items${NUL}evil`, "w:writer-1#1") as MutationOp)).toBe(false);
  });

  it("rejects a rowUid containing a NUL character", () => {
    expect(isMutationOp(createOp("items", `w:writer-1${NUL}evil#1`) as MutationOp)).toBe(false);
  });

  it("rejects a set op's field name containing a NUL character", () => {
    const op = {
      kind: "set",
      table: "items",
      rowUid: "w:writer-1#1",
      field: `title${NUL}evil`,
      value: new Uint8Array([1]),
      mode: "lww",
      hlc,
    };
    expect(isMutationOp(op as unknown as MutationOp)).toBe(false);
  });

  it("rejects an hlc whose wallMs is zero or negative (§3.21: not a valid clock triple)", () => {
    expect(isMutationOp(createOp("items", "w:writer-1#1", { ...hlc, wallMs: 0 }) as MutationOp)).toBe(false);
    expect(isMutationOp(createOp("items", "w:writer-1#1", { ...hlc, wallMs: -1 }) as MutationOp)).toBe(false);
  });

  it("rejects an hlc whose wallMs is not an integer", () => {
    expect(isMutationOp(createOp("items", "w:writer-1#1", { ...hlc, wallMs: 1.5 }) as MutationOp)).toBe(false);
  });
});
