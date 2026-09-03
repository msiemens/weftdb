import { describe, expect, it } from "vitest";

import type { CreatorRowSeq, RowUid, WriterId } from "../../core/protocol/index.ts";
import { encodeRowUid, parseRowUid } from "./row-uid.ts";

const WRITER = "w:writer-1" as WriterId;

describe("parseRowUid", () => {
  it("round-trips a uid minted by encodeRowUid", () => {
    const uid = encodeRowUid(WRITER, 42 as CreatorRowSeq);
    expect(parseRowUid(uid)).toEqual({
      creatorWriterId: WRITER,
      creatorRowSeq: 42,
    });
  });

  it("accepts zero as a canonical sequence", () => {
    expect(parseRowUid("w:writer-1#0" as RowUid)).toEqual({
      creatorWriterId: WRITER,
      creatorRowSeq: 0,
    });
  });

  it.each(["0x10", "1e1", "  10", "10  ", "+10", "-10", "10.0", "1_0", "Infinity", "NaN", "010"])(
    "rejects the non-canonical sequence %j",
    (seq) => {
      expect(parseRowUid(`w:writer-1#${seq}` as RowUid)).toBeNull();
    },
  );

  it("rejects a uid with no separator", () => {
    expect(parseRowUid("writer-1" as RowUid)).toBeNull();
  });
});
