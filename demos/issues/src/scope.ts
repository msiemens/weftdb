/**
 * What this demo calls itself on the shared relay.
 *
 * `DEMO` prefixes the visitor's own scope and namespaces the demo's storage
 * keys, so two demos open in two tabs of one browser read neither each other's
 * device record nor each other's rows.
 */

import type { ScopeId } from "weftdb/core/protocol";

export const DEMO = "issues";

/** A fixed scope for tests, and for a local run where a predictable id is easier to find. */
export const ISSUES_SCOPE = "issues-fixed" as ScopeId;
