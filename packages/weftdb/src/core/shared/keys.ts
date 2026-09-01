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
