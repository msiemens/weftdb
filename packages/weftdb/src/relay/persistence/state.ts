import type { RelayState } from "../../core/relay/index.ts";

/** A relay that has served no scope. The seed for any `LinearizableStore`. */
export function emptyRelayState(): RelayState {
  return { scopes: {}, writers: {}, receipts: {}, fields: {}, rows: {}, fieldsByScope: {}, rowsByScope: {} };
}
