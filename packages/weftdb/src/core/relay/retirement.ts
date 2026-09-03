import type { RetireWriterRequest, RetireWriterResponse } from "../protocol/index.ts";

import { writerKey } from "./keys.ts";
import type { RelayState, ScopeState } from "./types.ts";

// §3.7 Writer retirement.

export function relayRetireWriter(
  state: RelayState,
  scope: ScopeState,
  req: RetireWriterRequest,
  nowMs: number,
): { readonly state: RelayState; readonly response: RetireWriterResponse } {
  const wk = writerKey(scope.scopeId, req.writerId);
  const w = state.writers[wk];
  // Requires current authentication and the current writer fence. A newer
  // fence from another clone fails this; recovery must restart from the new
  // authoritative writer (§3.7).
  if (w === undefined || w.fence !== req.writerFence || w.epoch !== scope.epoch) {
    return {
      state,
      response: { kind: "retire_writer", disposition: "stale_writer_fence", writerId: req.writerId },
    };
  }
  if (w.status === "retired") {
    return {
      state,
      response: { kind: "retire_writer", disposition: "already_retired", writerId: req.writerId },
    };
  }
  return {
    state: {
      ...state,
      writers: { ...state.writers, [wk]: { ...w, status: "retired", lastSeenRelayMs: nowMs } },
    },
    response: { kind: "retire_writer", disposition: "retired", writerId: req.writerId },
  };
}
