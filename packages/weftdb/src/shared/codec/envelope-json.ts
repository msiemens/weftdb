/**
 * Wire-transport JSON encoding shared by client and relay transports.
 * Both sides must agree bit-for-bit.
 *
 * Envelopes are JSON-safe except for embedded `CanonicalBytes` (`Uint8Array`):
 * those become `{ $bin: <base64> }` on the way out and are restored on the way
 * in. A tagged object cannot collide with protocol data: nothing in
 * `ClientEnvelope`/`RelayEnvelope` is an object with exactly one `$bin` field.
 */

const BYTES_MARKER = "$bin";

export type WireJson = null | boolean | number | string | readonly WireJson[] | { readonly [key: string]: WireJson };

export function toWireJson(value: unknown): WireJson {
  if (value instanceof Uint8Array) return { [BYTES_MARKER]: bytesToBase64(value) };
  if (Array.isArray(value)) return value.map(toWireJson);
  if (value !== null && typeof value === "object") {
    const out: Record<string, WireJson> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) out[key] = toWireJson(entry);
    return out;
  }
  return value as WireJson;
}

export function fromWireJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromWireJson);
  if (value !== null && typeof value === "object") {
    const record = value as { readonly [key: string]: unknown };
    const marker = record[BYTES_MARKER];
    if (typeof marker === "string" && Object.keys(record).length === 1) return base64ToBytes(marker);
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) out[key] = fromWireJson(entry);
    return out;
  }
  return value;
}

/** `btoa`/`atob` (not `Buffer`) so this works unmodified in a browser. */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
