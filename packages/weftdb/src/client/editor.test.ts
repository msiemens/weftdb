import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { TextFieldBuffer } from "./editor.ts";

type Step =
  { readonly kind: "focus" } | { readonly kind: "blur" } | { readonly kind: "receive"; readonly value: string };

const steps = fc.array(
  fc.oneof(
    fc.constant<Step>({ kind: "focus" }),
    fc.constant<Step>({ kind: "blur" }),
    fc.string({ maxLength: 4 }).map<Step>((value) => ({ kind: "receive", value })),
  ),
  { minLength: 1, maxLength: 40 },
);

describe("TextFieldBuffer", () => {
  it("shows nothing while focused, and on blur the latest value received while focused", () => {
    fc.assert(
      fc.property(steps, (script) => {
        const buffer = new TextFieldBuffer();
        let focused = false;
        let latest: string | undefined;
        for (const step of script) {
          if (step.kind === "focus") {
            buffer.focus();
            focused = true;
          } else if (step.kind === "blur") {
            expect(buffer.blur()).toBe(latest);
            focused = false;
            latest = undefined;
          } else {
            const shown = buffer.receive(step.value);
            if (focused) {
              expect(shown).toBeUndefined();
              latest = step.value;
            } else {
              expect(shown).toBe(step.value);
            }
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  it("releases a held value once", () => {
    const buffer = new TextFieldBuffer();
    buffer.focus();
    buffer.receive("a");
    expect(buffer.blur()).toBe("a");
    expect(buffer.blur()).toBeUndefined();
  });

  it("needs one blur however often it was focused", () => {
    const buffer = new TextFieldBuffer();
    buffer.focus();
    buffer.focus();
    buffer.receive("a");
    expect(buffer.blur()).toBe("a");
    expect(buffer.receive("b")).toBe("b");
  });
});
