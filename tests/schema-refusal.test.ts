/**
 * §2.12 / §7.5. A device whose build the relay refuses after having granted it
 * a generation.
 *
 * The genesis case, where no generation was ever granted, is covered by the
 * world model's `c3`. This is the deployment case. A rollout moves the scope's
 * selection, or §7.7 pins a rollback, and every device still on the old build
 * is refused while holding the generation an earlier handshake gave it. §7.6
 * refuses every attempt naming that generation, `schema_generation_changed`
 * creates no receipt, and §2.3 holds every later slot behind it.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  createClientProtocol,
  type ClientDurableState,
  type ClientState,
} from "../packages/weftdb/src/core/client/index.ts";
import { relayHandshake, type RelayState } from "../packages/weftdb/src/core/relay/index.ts";

import type {
  ClientEnvelope,
  ClientId,
  HandshakeRequest,
  HandshakeResponse,
  SchemaHash,
  SchemaVersion,
  SessionId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  canonical,
  demoAuthoringConfig,
  initialDurableState,
  initialRelayState,
  INITIAL_SCHEMA_GENERATION,
  LWW_FIELDS,
  scopeOf,
  TABLE,
  UPGRADE_SCHEMA_HASH,
  UPGRADE_SCHEMA_VERSION,
} from "./world/world.fixtures.ts";

import type { LocalMutationIntent } from "../packages/weftdb/src/core/client/index.ts";

const CLIENT = "c1" as ClientId;
const NOW_MS = 5_000;

const clientCore = createClientProtocol({ authoring: demoAuthoringConfig });

function scopeIn(relay: RelayState) {
  const scope = scopeOf(relay);
  assert.ok(scope !== null && scope !== undefined, "the fixture built no scope");
  return scope;
}

/** The one handshake a wake puts on the wire, with its request id. */
function handshakeOut(state: ClientState): {
  readonly state: ClientState;
  readonly requestId: ClientEnvelope["requestId"];
  readonly body: HandshakeRequest;
} {
  const transition = clientCore.step(state, { kind: "wake_sync", nowMs: NOW_MS });
  const sends = transition.effects.filter((e) => e.kind === "send");
  assert.strictEqual(sends.length, 1, "a wake with no session should issue exactly one handshake");
  const envelope = sends[0].kind === "send" ? sends[0].envelope : null;
  assert.ok(envelope !== null && envelope.kind === "handshake_envelope");
  return { state: transition.state, requestId: envelope.requestId, body: envelope.body };
}

/** One full handshake round trip against the real relay. */
function handshake(
  relay: RelayState,
  client: ClientState,
  sessionId: string,
): { readonly relay: RelayState; readonly client: ClientState; readonly response: HandshakeResponse } {
  const out = handshakeOut(client);
  const answered = relayHandshake(relay, scopeIn(relay), out.body, sessionId as SessionId, NOW_MS);
  const admitted = clientCore.step(out.state, {
    kind: "receive",
    nowMs: NOW_MS,
    envelope: { kind: "handshake_envelope", requestId: out.requestId, body: answered.response },
  });
  return { relay: answered.state, client: admitted.state, response: answered.response };
}

/**
 * Another device ships the next build. §7.5 adopts it and increments the
 * generation, which is what leaves every device still on v1 refused.
 */
function rolloutTo(relay: RelayState, version: SchemaVersion, hash: SchemaHash): RelayState {
  const request: HandshakeRequest = {
    kind: "handshake",
    scopeId: scopeIn(relay).scopeId,
    installationId: "inst-upgraded" as never,
    schemaVersion: version,
    schemaHash: hash,
    cursorEpoch: null,
    lastRelaySeq: null,
    acquireWriterFence: false,
    writer: null,
    retiredWriter: null,
  };
  const answered = relayHandshake(relay, scopeIn(relay), request, "s-rollout" as SessionId, NOW_MS);
  assert.strictEqual(answered.response.disposition, "normal", "the rollout handshake was itself refused");
  return answered.state;
}

const intent: LocalMutationIntent = {
  ops: [
    { kind: "create", table: TABLE },
    {
      kind: "set",
      target: { kind: "created", opIndex: 0 },
      field: LWW_FIELDS[0],
      value: canonical("held-under-refusal"),
      mode: "lww",
    },
  ],
};

/** A grounded device, its build refused by the handshake it just completed. */
function refused(): { readonly relay: RelayState; readonly client: ClientState } {
  const durable: ClientDurableState = initialDurableState(CLIENT);
  const rolled = rolloutTo(initialRelayState(NOW_MS), UPGRADE_SCHEMA_VERSION, UPGRADE_SCHEMA_HASH);
  const round = handshake(rolled, clientCore.hydrate(durable), "s-refused");
  assert.strictEqual(round.response.disposition, "schema_mismatch");
  return { relay: round.relay, client: round.client };
}

function mutate(client: ClientState): ClientState {
  return clientCore.step(client, { kind: "local_mutation", intent, nowMs: NOW_MS }).state;
}

describe("§7.5 a refused build after a generation was granted", () => {
  test("the refusal is recorded and the granted generation is not unlearned", () => {
    const d = refused().client.durable;

    assert.strictEqual(d.schemaRefusal, "schema_mismatch", "§2.12 requires the refusal it is held behind on record");
    assert.strictEqual(
      d.schemaGeneration,
      INITIAL_SCHEMA_GENERATION,
      "§7.7 forbids a generation moving backward, so a client told one may not unlearn it (§2.12)",
    );
  });

  test("a local mutation is held, not authored", () => {
    const after = mutate(refused().client).durable;

    assert.deepEqual(
      Object.keys(after.pendingTransactions),
      [],
      "the relay's selection has moved past this build's generation, so §7.6 refuses every attempt naming it and §2.3 blocks every later slot of this writer",
    );
    assert.strictEqual(Object.keys(after.heldIntents).length, 1, "§2.12 accepts the write and holds it unauthored");
  });

  test("the write is still accepted, and the row it creates is visible", () => {
    const before = refused().client;
    const transition = clientCore.step(before, { kind: "local_mutation", intent, nowMs: NOW_MS });

    assert.ok(transition.mutationCommit !== undefined, "§2.12 accepts the write, never refuses it");
    assert.strictEqual(transition.mutationCommit.incarnation, null, "a held record has no protocol incarnation");
    assert.strictEqual(transition.mutationCommit.createdRowUids.length, 1, "§2.12 allocates row identity at hold time");
    const uid = String(transition.mutationCommit.createdRowUids[0]);
    assert.ok(
      Object.values(transition.state.durable.overlay.rows).some(
        (row) => String(row.rowUid) === uid && row.liveness === "live",
      ),
      "§1.4: the row the user created must be visible while the build is held",
    );
  });

  test("accumulation is bounded and the pressure is reported", () => {
    let client = refused().client;
    let refusals = 0;
    for (let i = 0; i < 40; i += 1) {
      const transition = clientCore.step(client, { kind: "local_mutation", intent, nowMs: NOW_MS });
      if (transition.heldIntentRefusal !== undefined) {
        refusals += 1;
        assert.ok(transition.heldIntentRefusal.atLimit, "the queue refused a write without reporting itself full");
        break;
      }
      client = transition.state;
    }

    assert.strictEqual(refusals, 1, "§2.12's bound on held intent never bound");
    assert.deepEqual(
      Object.keys(client.durable.pendingTransactions),
      [],
      "authored work accumulated behind a refusal instead, and nothing bounds that",
    );
    assert.ok(
      client.durable.heldIntents !== undefined &&
        Object.keys(client.durable.heldIntents).length < 40 &&
        Object.keys(client.durable.heldIntents).length > 0,
    );
  });

  test("the hold releases when the build is accepted again, and the queue drains", () => {
    const held = refused();
    const withIntent = mutate(held.client);
    assert.strictEqual(Object.keys(withIntent.durable.heldIntents).length, 1, "nothing was held to drain");

    // The application is upgraded to the build the scope already selected and
    // restarted, which is what an upgrade is. Held intent is durable and
    // survives it.
    const upgraded: ClientState = clientCore.hydrate({
      ...withIntent.durable,
      schemaVersion: UPGRADE_SCHEMA_VERSION,
      schemaHash: UPGRADE_SCHEMA_HASH,
    });
    const round = handshake(held.relay, upgraded, "s-accepted");

    assert.strictEqual(round.response.disposition, "normal");
    assert.strictEqual(round.client.durable.schemaRefusal, null);
    assert.deepEqual(Object.keys(round.client.durable.heldIntents), [], "§2.12 drains the queue when the pause clears");
    assert.strictEqual(
      Object.keys(round.client.durable.pendingTransactions).length,
      1,
      "the held intent was not authored once authoring resumed",
    );
    const authored = Object.values(round.client.durable.pendingTransactions)[0];
    assert.strictEqual(
      authored.attempts[0].semanticBody.authoredSchemaGeneration,
      round.response.schemaGeneration,
      "§2.4 fixes the generation into the attempt, so it must be the one this handshake granted",
    );
  });
});
