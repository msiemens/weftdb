/**
 * The one text form of an HLC.
 *
 * `wallMs` and `logicalCounter` render as digit runs, so the first two dots
 * end them whatever their width. Everything after the second dot is the
 * writer id, which therefore needs no escaping and no length: a writer id
 * holding a dot decodes back to itself.
 *
 * Positional rather than keyed, so one HLC has one encoding. `JSON.stringify`
 * follows the object's own key order, which makes its output a property of how
 * the value was built rather than of the value.
 *
 * §2.8 permits comparing parsed components, which is what `hlcGt` and `hlcLt`
 * do. This encoding does not sort in that order and is not used for ordering.
 */

import type { Hlc, WriterId } from "../../core/protocol/index.ts";

const DIGITS = /^[0-9]+$/u;

export function encodeHlc(hlc: Hlc): string {
  return `${String(hlc.wallMs)}.${String(hlc.logicalCounter)}.${String(hlc.writerId)}`;
}

export function decodeHlc(text: string): Hlc {
  const firstDot = text.indexOf(".");
  const secondDot = firstDot < 0 ? -1 : text.indexOf(".", firstDot + 1);
  if (firstDot < 0 || secondDot < 0) {
    throw new Error(`an encoded HLC needs two dots: ${JSON.stringify(text)}`);
  }
  const wallMs = text.slice(0, firstDot);
  const logicalCounter = text.slice(firstDot + 1, secondDot);
  if (!DIGITS.test(wallMs) || !DIGITS.test(logicalCounter)) {
    throw new Error(`an encoded HLC starts with two digit runs: ${JSON.stringify(text)}`);
  }
  return {
    wallMs: Number(wallMs),
    logicalCounter: Number(logicalCounter),
    writerId: text.slice(secondDot + 1) as WriterId,
  };
}
