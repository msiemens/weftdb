/**
 * `Diff3EditorBuffer` holds remote edits while the user is focused so a
 * relay-confirmed write cannot clobber a keystroke.
 *
 * Property-tested over all interleavings of focus/blur/receive: never apply
 * while focused, never lose, reorder, or double-release an edit. The model
 * is a boolean and a list, independent of the implementation.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { Diff3EditorBuffer, type BufferedRemoteEdit } from "./editor.ts";
import type { FieldName, RowUid, TableName } from "../core/protocol/index.ts";

const edit = (n: number): BufferedRemoteEdit => ({
  tableName: "notes" as TableName,
  rowUid: `row-${String(n)}` as RowUid,
  fieldName: "body" as FieldName,
  value: `v${String(n)}`,
});

type Step =
  | { readonly kind: "focus" }
  | { readonly kind: "blur" }
  | { readonly kind: "receive"; readonly n: number }
  | { readonly kind: "flush" };

const steps = fc.array(
  fc.oneof(
    fc.constant<Step>({ kind: "focus" }),
    fc.constant<Step>({ kind: "blur" }),
    fc.constant<Step>({ kind: "flush" }),
    fc.nat({ max: 20 }).map<Step>((n) => ({ kind: "receive", n })),
  ),
  { minLength: 1, maxLength: 40 },
);

describe("Diff3EditorBuffer interleaving properties", () => {
  it("never releases an edit while focused, and never loses one", () => {
    fc.assert(
      fc.property(steps, (script) => {
        const buffer = new Diff3EditorBuffer();
        let focused = false;
        const received: number[] = [];
        const released: number[] = [];

        for (const step of script) {
          switch (step.kind) {
            case "focus":
              buffer.focus();
              focused = true;
              break;
            case "blur": {
              const out = buffer.blur();
              focused = false;
              released.push(...out.map((e) => Number(e.value.slice(1))));
              break;
            }
            case "receive": {
              received.push(step.n);
              const out = buffer.receiveRemote(edit(step.n));
              // Nothing reaches the editor while focused; a violation is a lost keystroke.
              if (focused) expect(out).toEqual([]);
              else expect(out.map((e) => Number(e.value.slice(1)))).toEqual([step.n]);
              released.push(...out.map((e) => Number(e.value.slice(1))));
              break;
            }
            case "flush":
              released.push(...buffer.flush().map((e) => Number(e.value.slice(1))));
              break;
          }
        }
        // Flush must account for every received edit; nothing dropped or invented.
        released.push(...buffer.flush().map((e) => Number(e.value.slice(1))));
        expect(released).toEqual(received);
      }),
      { numRuns: 500 },
    );
  });

  it("preserves arrival order so a later value does not lose to an earlier one", () => {
    fc.assert(
      fc.property(fc.array(fc.nat({ max: 50 }), { minLength: 1, maxLength: 12 }), (ns) => {
        const buffer = new Diff3EditorBuffer();
        buffer.focus();
        for (const n of ns) buffer.receiveRemote(edit(n));
        // Arrival order is which value wins: out-of-order release applies a stale last.
        expect(buffer.blur().map((e) => e.value)).toEqual(ns.map((n) => `v${String(n)}`));
      }),
      { numRuns: 300 },
    );
  });

  it("releases nothing twice, however often it is drained", () => {
    fc.assert(
      fc.property(steps, (script) => {
        const buffer = new Diff3EditorBuffer();
        const seen: string[] = [];
        for (const step of script) {
          if (step.kind === "focus") buffer.focus();
          else if (step.kind === "blur") seen.push(...buffer.blur().map((e) => e.value));
          else if (step.kind === "flush") seen.push(...buffer.flush().map((e) => e.value));
          else seen.push(...buffer.receiveRemote(edit(step.n)).map((e) => e.value));
        }
        seen.push(...buffer.flush().map((e) => e.value));
        // A duplicate release would re-apply a remote edit the user has typed over.
        const counts = new Map<string, number>();
        for (const value of seen) counts.set(value, (counts.get(value) ?? 0) + 1);
        const scriptCounts = new Map<string, number>();
        for (const step of script) {
          if (step.kind !== "receive") continue;
          const key = `v${String(step.n)}`;
          scriptCounts.set(key, (scriptCounts.get(key) ?? 0) + 1);
        }
        expect([...counts.entries()].sort()).toEqual([...scriptCounts.entries()].sort());
      }),
      { numRuns: 500 },
    );
  });
});

describe("Diff3EditorBuffer buffering", () => {
  it("passes an edit straight through when nothing is focused", () => {
    const buffer = new Diff3EditorBuffer();
    expect(buffer.receiveRemote(edit(1))).toEqual([edit(1)]);
  });

  it("holds while focused and releases the whole backlog on blur", () => {
    const buffer = new Diff3EditorBuffer();
    buffer.focus();
    expect(buffer.receiveRemote(edit(1))).toEqual([]);
    expect(buffer.receiveRemote(edit(2))).toEqual([]);
    expect(buffer.blur()).toEqual([edit(1), edit(2)]);
  });

  it("blurring twice releases nothing the second time", () => {
    const buffer = new Diff3EditorBuffer();
    buffer.focus();
    buffer.receiveRemote(edit(1));
    expect(buffer.blur()).toEqual([edit(1)]);
    expect(buffer.blur()).toEqual([]);
  });

  it("re-focusing after a blur holds again rather than staying open", () => {
    const buffer = new Diff3EditorBuffer();
    buffer.focus();
    buffer.blur();
    buffer.focus();
    expect(buffer.receiveRemote(edit(3))).toEqual([]);
    expect(buffer.blur()).toEqual([edit(3)]);
  });

  it("focusing twice does not double-count: one blur still releases", () => {
    // Focus is not a depth counter: a render that calls focus() again must
    // not need a matching number of blurs.
    const buffer = new Diff3EditorBuffer();
    buffer.focus();
    buffer.focus();
    buffer.receiveRemote(edit(4));
    expect(buffer.blur()).toEqual([edit(4)]);
    expect(buffer.receiveRemote(edit(5))).toEqual([edit(5)]);
  });
});
