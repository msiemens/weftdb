/**
 * Plain-JSON values and key-order-independent stringification.
 * Used wherever a value is hashed or compared by content: a JSON `FieldCodec`
 * can take `stableStringify` as its canonical bytes.
 */

import { sha256Hex } from "../sha256.ts";

type JsonScalar = string | number | boolean | null;
export type WireValue = JsonScalar | readonly WireValue[] | { readonly [key: string]: WireValue };

export function isWireValue(value: unknown): value is WireValue {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isWireValue);
  if (typeof value !== "object") return false;
  return Object.values(value as Record<string, unknown>).every(isWireValue);
}

/**
 * Rejects non-finite numbers. `JSON.stringify` turns `NaN`/`Infinity` into
 * `null`, which would collide with a real `null` in storage or a diff3 base.
 *
 * Rejects `undefined` too. `JSON.stringify(undefined)` returns `undefined`,
 * and `TextEncoder.encode` treats that as its own omitted argument, so it
 * silently returns zero bytes.
 */
export function assertWireValue(value: WireValue): void {
  if (value === undefined) {
    throw new Error("value is not representable on the wire: undefined");
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(`value is not representable on the wire: ${String(value)}`);
  }
  if (Array.isArray(value)) {
    for (const element of value as readonly WireValue[]) assertWireValue(element);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const element of Object.values(value as { readonly [key: string]: WireValue })) assertWireValue(element);
  }
}

export function stableHash(value: WireValue): string {
  return sha256Hex(stableStringify(value));
}

/**
 * `WireValue` as a string for diff3, `orderBy`, or display.
 * String scalars pass through; everything else uses `stableStringify`.
 */
export function wireText(value: WireValue): string {
  return typeof value === "string" ? value : stableStringify(value);
}

/** Key-order-independent JSON stringification, so equal values hash equally. */
export function stableStringify(value: WireValue): string {
  if (value === null || typeof value !== "object") {
    assertWireValue(value);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const object = value as { readonly [key: string]: WireValue };
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key] ?? null)}`)
    .join(",")}}`;
}
