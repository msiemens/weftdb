/**
 * §5.6's pull gate reads evidence a caught-up client can only refresh by
 * pulling: `knownRelayHead` moves on an admitted handshake or pull, and the
 * client does not handshake periodically. On a transport without §5.22 a
 * peer's write is therefore invisible until the poll interval elapses, so an
 * explicit request to sync marks a pull due.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import { emptyEphemeralState, type ClientState, type EphemeralState } from "../core/client/types.ts";
import { planNextRequest, type ClientSyncConfig } from "../core/client/sync.ts";
import type { ClientId, RelaySeq, RequestId, SessionId } from "../core/protocol/index.ts";
import { demoAuthoringConfig, genesisDurableState, INITIAL_EPOCH, SCOPE_ID } from "./world.fixtures.ts";

const NOW_MS = 100_000;
const POLL_MS = 30_000;

const config: ClientSyncConfig = {
  pollIntervalMs: POLL_MS,
  requestTimeoutMs: 120_000,
  ...demoAuthoringConfig,
} as unknown as ClientSyncConfig;

/**
 * A client level with the head it last learned, holding nothing pending, that
 * pulled one second ago. Every §5.6 evidence clause is false and the poll
 * clause has 29 seconds to run.
 */
function caughtUp(): ClientState {
  const durable = {
    ...genesisDurableState("c1" as ClientId),
    scopeId: SCOPE_ID,
    shadowEpoch: INITIAL_EPOCH,
    writerEpoch: INITIAL_EPOCH,
    lastRelaySeq: 7 as RelaySeq,
    pendingTransactions: {},
  };
  const ephemeral: EphemeralState = {
    ...emptyEphemeralState(),
    online: true,
    sessionId: "s-1" as SessionId,
    knownRelayHead: 7 as RelaySeq,
    lastPullAtMs: NOW_MS - 1_000,
  };
  return { durable, ephemeral };
}

const REQUEST = "r-1" as RequestId;

describe("§5.6 an explicit sync request", () => {
  test("plans no pull while the client believes it is level", () => {
    const decision = planNextRequest(caughtUp(), NOW_MS, REQUEST, config);

    assert.strictEqual(decision.kind, "idle", "the gate's evidence clauses are all false and the poll is not due");
  });

  test("plans a pull once a caller has asked to sync now", () => {
    const state = caughtUp();
    const asked: ClientState = {
      ...state,
      ephemeral: { ...state.ephemeral, pullRequested: true },
    };

    const decision = planNextRequest(asked, NOW_MS, REQUEST, config);

    assert.strictEqual(decision.kind, "request", "an explicit request must reach the relay, not wait for the poll");
    assert.strictEqual(decision.kind === "request" ? decision.carrier.kind : null, "pull");
  });

  test("stays idle when the request has been discharged", () => {
    const state = caughtUp();
    const discharged: ClientState = {
      ...state,
      ephemeral: { ...state.ephemeral, pullRequested: false },
    };

    const decision = planNextRequest(discharged, NOW_MS, REQUEST, config);

    assert.strictEqual(decision.kind, "idle", "the flag is one-shot, so a discharged request plans nothing");
  });
});
