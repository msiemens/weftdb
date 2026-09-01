/**
 * Device-database identity: namespace isolates apps within an origin, scope
 * isolates user data. A length prefix on the namespace lets both parts
 * contain colons without parsing ambiguity.
 */

/** Default namespace when none is given. */
export const DEFAULT_NAMESPACE = "weft";

export interface DatabaseIdentity {
  readonly namespace: string;
  readonly scopeId: string;
}

/** Storage key: `<namespaceLength>:<namespace>:<scopeId>`. */
export function weftDatabaseKey(scopeId: string, namespace: string = DEFAULT_NAMESPACE): string {
  return `${String(namespace.length)}:${namespace}:${scopeId}`;
}
