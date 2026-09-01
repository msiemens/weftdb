/**
 * Everything needed to host a relay, excluding the HTTP and socket adapters.
 *
 * A relay hosted in a browser worker assembles itself from these exports.
 * `http/handler.ts` is absent because it imports `node:crypto`, which such a
 * worker cannot resolve.
 */

export * from "./persistence/index.ts";
export * from "./runtime.ts";

export { InMemoryLinearizableStore } from "./persistence/in-memory.ts";
export { emptyRelayState } from "./persistence/state.ts";

export {
  createRelayProtocol,
  scopeKey,
  DEFAULT_RELAY_LIMITS,
  type AuthContext,
  type RelayConfig,
  type RelayProtocol,
  type RelayState,
  type ScopeState,
} from "../core/relay/index.ts";

export { digestCanonicalBytes } from "../shared/codec/digest.ts";
export { parseRowUid } from "../shared/codec/row-uid.ts";
