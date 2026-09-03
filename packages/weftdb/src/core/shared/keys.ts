/**
 * Composite storage-key encoding for in-memory `StringKeyed` maps. Not
 * protocol content.
 *
 * Shared so relay and client cannot diverge on escaping. Key builders stay
 * separate: the relay prefixes every key with its scope id; the client
 * shadow is single-scope and does not.
 */

/**
 * NUL cannot appear in a table name, field name, row uid, scope id, or
 * writer id, so `joinKey` is injective and a prefix scan for
 * `scopeId + KEY_SEP` cannot match another scope whose id shares a prefix.
 */
export const KEY_SEP = "\u0000";

export function joinKey(...parts: readonly (string | number)[]): string {
  return parts.join(KEY_SEP);
}

/** True if `value` contains the separator `joinKey`'s injectivity depends on. */
export function hasKeySeparator(value: string): boolean {
  return value.includes(KEY_SEP);
}

/** Throws if `value` contains the separator `joinKey`'s injectivity depends on. */
export function assertNoKeySeparator(value: string, context: string): void {
  if (hasKeySeparator(value)) {
    throw new Error(`${context} contains a NUL character: ${JSON.stringify(value)}`);
  }
}
