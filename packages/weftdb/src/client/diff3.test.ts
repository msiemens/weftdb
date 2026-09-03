/**
 * Property tests for the production §4.9 diff3 resolver and conflict encoding.
 * The world model uses a stand-in resolver, so it does not exercise these
 * production merge semantics.
 *
 * Identities below hold for any input (empty strings, trailing newlines,
 * marker-like text). Examples pin the wire-visible marker format.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { diff3, diff3MergeResolver, hasConflictMarkers } from "./diff3.ts";
import type { CanonicalBytes, FieldRecord } from "../core/protocol/index.ts";

/**
 * Biased toward shared lines and a small alphabet. Independent random
 * strings almost never share a base line, so the line-by-line merge would
 * go untested.
 */
const lines = fc.array(fc.constantFrom("a", "b", "c", "", "  ", "x y"), {
  minLength: 0,
  maxLength: 6,
});
const text = lines.map((ls) => ls.join("\n"));

/** Two edits of a shared base, so line-level merge is reachable. */
const threeWay = fc
  .tuple(lines, fc.array(fc.nat({ max: 5 }), { maxLength: 3 }), fc.array(fc.nat({ max: 5 }), { maxLength: 3 }))
  .map(([base, localEdits, remoteEdits]) => {
    const edit = (at: readonly number[], mark: string): string =>
      base.map((line, i) => (at.includes(i) ? `${line}${mark}` : line)).join("\n");
    return { base: base.join("\n"), local: edit(localEdits, "L"), remote: edit(remoteEdits, "R") };
  });

describe("diff3 properties", () => {
  it("takes the side that changed, when only one did", () => {
    fc.assert(
      fc.property(text, text, (base, other) => {
        // §4.9: a rebase must not discard the edit it rebases.
        expect(diff3(base, other, base)).toEqual({ value: other, conflicted: false });
        expect(diff3(base, base, other)).toEqual({ value: other, conflicted: false });
      }),
      { numRuns: 300 },
    );
  });

  it("is idempotent on no-ops and identical both-side edits", () => {
    fc.assert(
      fc.property(text, text, (base, both) => {
        expect(diff3(base, base, base)).toEqual({ value: base, conflicted: false });
        // Identical independent edits are not a conflict.
        expect(diff3(base, both, both)).toEqual({ value: both, conflicted: false });
      }),
      { numRuns: 300 },
    );
  });

  it("reports conflicted exactly when it emits markers", () => {
    fc.assert(
      fc.property(threeWay, ({ base, local, remote }) => {
        const result = diff3(base, local, remote);
        // Conflict flag and markers are two channels for one fact.
        // `MergeResolver` returns only the value, so they must agree.
        expect(hasConflictMarkers(result.value)).toBe(result.conflicted);
      }),
      { numRuns: 500 },
    );
  });

  it("swapping local and remote does not change whether they conflict", () => {
    fc.assert(
      fc.property(threeWay, ({ base, local, remote }) => {
        // Swapping local and remote may change marker order, but not whether they conflict.
        expect(diff3(base, local, remote).conflicted).toBe(diff3(base, remote, local).conflicted);
      }),
      { numRuns: 500 },
    );
  });

  it("keeps every non-conflicting line from whichever side changed it", () => {
    fc.assert(
      fc.property(threeWay, ({ base, local, remote }) => {
        const result = diff3(base, local, remote);
        if (result.conflicted) return; // clean merges only; conflicts are checked above
        const baseLines = base.split("\n");
        const localLines = local.split("\n");
        const remoteLines = remote.split("\n");
        result.value.split("\n").forEach((line, i) => {
          const b = baseLines[i] ?? "";
          const l = localLines[i] ?? "";
          const r = remoteLines[i] ?? "";
          // A clean merge invents nothing: every line came from an input.
          expect([b, l, r]).toContain(line);
          // A unilateral edit must not be dropped.
          if (l !== b && r === b) expect(line).toBe(l);
          if (r !== b && l === b) expect(line).toBe(r);
        });
      }),
      { numRuns: 500 },
    );
  });
});

describe("diff3 conflict encoding", () => {
  it("emits the exact marker block an application parses", () => {
    const result = diff3("one", "mine", "theirs");
    expect(result.conflicted).toBe(true);
    // This marker format is wire-visible; changing it is a compatibility break.
    expect(result.value).toBe("<<<<<<< WEFT_LOCAL\nmine\n=======\ntheirs\n>>>>>>> WEFT_REMOTE");
  });

  it("conflicts per line, keeping the agreeing lines around it", () => {
    const result = diff3("a\nb\nc", "a\nMINE\nc", "a\nTHEIRS\nc");
    expect(result.conflicted).toBe(true);
    expect(result.value).toBe("a\n<<<<<<< WEFT_LOCAL\nMINE\n=======\nTHEIRS\n>>>>>>> WEFT_REMOTE\nc");
  });

  it("merges disjoint line edits with no conflict", () => {
    expect(diff3("a\nb\nc", "A\nb\nc", "a\nb\nC")).toEqual({ value: "A\nb\nC", conflicted: false });
  });

  it("keeps a line unchanged by both sides outside the conflict when line counts differ", () => {
    // "a" is untouched by either edit, so it anchors the merge instead of
    // being swept into the conflict along with the rest of the value.
    const result = diff3("a\nb", "a\nb\nc", "a\nB");
    expect(result.conflicted).toBe(true);
    expect(result.value).toBe("a\n<<<<<<< WEFT_LOCAL\nb\nc\n=======\nB\n>>>>>>> WEFT_REMOTE");
  });

  it("merges a disjoint line-count-changing edit with no conflict", () => {
    // local only appends a line; remote only edits an unrelated line. Neither
    // touches what the other changed, so nothing conflicts.
    const result = diff3("a\nb\nc", "a\nb\nc\nd", "a\nB\nc");
    expect(result).toEqual({ value: "a\nB\nc\nd", conflicted: false });
  });

  it("gives two independent conflicting edits their own conflict markers", () => {
    // local edits line 2 and inserts a line near the end; remote edits line 2
    // differently and independently edits line 4. Each conflict stays scoped
    // to its own region instead of collapsing into one block for the value.
    const base = "a\nb\nc\nd\ne";
    const local = "a\nLOCAL_B\nc\nd\nlocal-extra\ne";
    const remote = "a\nREMOTE_B\nc\nREMOTE_D\ne";
    const result = diff3(base, local, remote);
    expect(result.conflicted).toBe(true);
    expect(result.value).toBe(
      "a\n" +
        "<<<<<<< WEFT_LOCAL\nLOCAL_B\n=======\nREMOTE_B\n>>>>>>> WEFT_REMOTE\n" +
        "c\n" +
        "<<<<<<< WEFT_LOCAL\nd\nlocal-extra\n=======\nREMOTE_D\n>>>>>>> WEFT_REMOTE\n" +
        "e",
    );
    expect(result.value.split("<<<<<<< WEFT_LOCAL").length - 1).toBe(2);
  });

  it("does not report a conflict for text that merely resembles a marker", () => {
    // Detection requires both boundary markers.
    expect(hasConflictMarkers("<<<<<<< WEFT_LOCAL\njust writing about merges")).toBe(false);
    expect(hasConflictMarkers("a\nb")).toBe(false);
  });
});

describe("diff3MergeResolver §4.9 wiring", () => {
  const bytes = (text: string): CanonicalBytes => new TextEncoder().encode(text);
  const decode = (value: CanonicalBytes): string => new TextDecoder().decode(value);
  const present = (value: string): { kind: "present"; record: FieldRecord } => ({
    kind: "present",
    record: { value: bytes(value) } as FieldRecord,
  });

  it("treats an absent base and an absent current as empty text (§2.10)", () => {
    // §2.10 absence maps to empty text; a first write against nothing is not a conflict.
    const merged = diff3MergeResolver({
      local: bytes("mine"),
      base: null,
      current: { kind: "absent" },
    } as never);
    expect(decode(merged)).toBe("mine");
  });

  it("takes the local edit when the current value never moved", () => {
    const merged = diff3MergeResolver({
      local: bytes("edited"),
      base: bytes("original"),
      current: present("original"),
    });
    expect(decode(merged)).toBe("edited");
  });

  it("returns the conflict block as the value, since MergeResolver has no other channel", () => {
    const merged = diff3MergeResolver({
      local: bytes("mine"),
      base: bytes("original"),
      current: present("theirs"),
    });
    expect(hasConflictMarkers(decode(merged))).toBe(true);
  });

  it("round-trips non-ASCII text, so the codec is not lossy", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme" }), (value) => {
        // Codegen encodes diff3 field bytes as UTF-8.
        const merged = diff3MergeResolver({
          local: bytes(value),
          base: null,
          current: { kind: "absent" },
        } as never);
        expect(decode(merged)).toBe(value);
      }),
      { numRuns: 200 },
    );
  });
});
