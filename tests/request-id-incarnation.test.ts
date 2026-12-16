import { assert, describe, test } from "vitest";
import type { WorldState } from "./world/world.ts";
import { committedInitialWorld, committedModel as model } from "./world/world.harness.ts";

const C1 = "c1" as never;

type Message = WorldState["network"][number];

function added(before: WorldState, after: WorldState): readonly Message[] {
  const seen = new Set(before.network.map((m) => String(m.id)));
  return after.network.filter((m) => !seen.has(String(m.id)));
}

function handshakeSent(before: WorldState, after: WorldState): Message {
  const message = added(before, after).find(
    (m) => m.direction === "client_to_relay" && m.envelope.kind === "handshake_envelope",
  );
  assert.ok(message, "the step sent a handshake");
  return message;
}

function requestIdOf(message: Message): string {
  assert.ok("requestId" in message.envelope);
  return String(message.envelope.requestId);
}

describe("§5.1 request ids across a rollback", () => {
  test("a handshake answer sent before a rollback is not admitted after it", () => {
    const checkpointed = model.step(committedInitialWorld(), {
      kind: "checkpoint_client",
      clientId: C1,
      checkpointId: "ck0" as never,
    }).state;
    const restarted = model.step(checkpointed, { kind: "restart_client", clientId: C1 }).state;
    const before = handshakeSent(checkpointed, restarted);

    const rolledBack = model.step(restarted, {
      kind: "rollback_client",
      clientId: C1,
      checkpointId: "ck0" as never,
    }).state;
    assert.strictEqual(
      rolledBack.clients.c1.durable.revision,
      restarted.clients.c1.durable.revision,
      "the rollback returns to the revision the first handshake was sent at",
    );
    const after = handshakeSent(restarted, rolledBack);
    assert.notStrictEqual(requestIdOf(after), requestIdOf(before));

    const relayed = model.step(rolledBack, { kind: "deliver", messageId: before.id }).state;
    const answer = added(rolledBack, relayed).find((m) => m.direction === "relay_to_client");
    assert.ok(answer, "the relay answered the first handshake");
    const delivered = model.step(relayed, { kind: "deliver", messageId: answer.id }).state;

    const client = delivered.clients.c1;
    assert.strictEqual(client.ephemeral.sessionId, null, "the stale answer opened no session");
    assert.strictEqual(String(client.ephemeral.carriers.handshake?.requestId), requestIdOf(after));
  });
});
