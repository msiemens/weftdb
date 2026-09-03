import { describe, expect, it } from "vitest";
import { MAX_FRAGMENT_FRAMES, MAX_PAYLOAD_BYTES, OPCODE } from "./frames.ts";
import { FragmentAccumulator } from "./fragment.ts";

describe("FragmentAccumulator", () => {
  it("concatenates accepted chunks in order", () => {
    const accumulator = new FragmentAccumulator(OPCODE.text, Buffer.from("a"));
    expect(accumulator.append(Buffer.from("b"))).toBe(true);
    expect(accumulator.append(Buffer.from("c"))).toBe(true);
    expect(accumulator.concat().toString("utf8")).toBe("abc");
  });

  it("refuses a continuation that would cross the byte cap", () => {
    const accumulator = new FragmentAccumulator(OPCODE.binary, Buffer.alloc(MAX_PAYLOAD_BYTES - 1));
    expect(accumulator.append(Buffer.alloc(2))).toBe(false);
  });

  it("accepts a continuation landing exactly on the byte cap", () => {
    const accumulator = new FragmentAccumulator(OPCODE.binary, Buffer.alloc(MAX_PAYLOAD_BYTES - 1));
    expect(accumulator.append(Buffer.alloc(1))).toBe(true);
    expect(accumulator.concat().length).toBe(MAX_PAYLOAD_BYTES);
  });

  it("refuses a continuation once the frame-count cap is reached, independent of payload size", () => {
    const accumulator = new FragmentAccumulator(OPCODE.text, Buffer.alloc(0));
    for (let frame = 1; frame < MAX_FRAGMENT_FRAMES; frame += 1) {
      expect(accumulator.append(Buffer.alloc(0))).toBe(true);
    }
    expect(accumulator.append(Buffer.alloc(0))).toBe(false);
  });

  it("does not grow its buffered bytes once a continuation is refused", () => {
    const accumulator = new FragmentAccumulator(OPCODE.text, Buffer.from("x"));
    for (let frame = 1; frame < MAX_FRAGMENT_FRAMES; frame += 1) {
      accumulator.append(Buffer.alloc(0));
    }
    accumulator.append(Buffer.alloc(0));
    accumulator.append(Buffer.alloc(0));
    expect(accumulator.concat().length).toBe(1);
  });
});
