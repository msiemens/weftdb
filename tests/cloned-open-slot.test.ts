/**
 * §2.3 / §3.9 / §3.13 / §3.19. A clone whose writer slot another copy carried
 * to an attempt the clone never prepared.
 */

import assert from "node:assert/strict";
import { describe, test } from "vitest";

import type { ClientId, FieldName, WriterId } from "../packages/weftdb/src/core/protocol/index.ts";
import { INVARIANTS_FOR_TESTING } from "./world/world.invariants.ts";
import { committedInitialWorld, committedModel } from "./world/world.harness.ts";
import type { WorldCommand, WorldState } from "./world/world.ts";
import type { DemoMutation } from "./world/world.fixtures.ts";

const C1 = "c1" as ClientId;
const C2 = "c2" as ClientId;
const CLONE = "c2x" as ClientId;
const W2 = "w-c2" as WriterId;
const BODY = "body" as FieldName;
const TAG = "tag" as FieldName;

type Command = WorldCommand<DemoMutation>;

class Scenario {
  world: WorldState = committedInitialWorld();

  step(command: Command): void {
    this.world = committedModel.step(this.world, command).state;
    const failure = INVARIANTS_FOR_TESTING.inv_no_writer_sequence_hole.check(this.world);
    assert.strictEqual(failure, null, failure?.detail);
  }

  mutate(clientId: ClientId, mutation: DemoMutation): void {
    this.step({ kind: "local_mutation", clientId, mutation });
  }

  deliverPush(clientId: ClientId): void {
    const found = this.world.network.filter(
      (m) =>
        m.clientId === clientId &&
        m.direction === "client_to_relay" &&
        m.envelope.kind === "session_envelope" &&
        m.envelope.body.kind === "push",
    );
    assert.strictEqual(found.length, 1, `exactly one push in flight from ${clientId}`);
    this.step({ kind: "deliver", messageId: found[0].id });
  }

  deliverReceipt(clientId: ClientId): void {
    const found = this.world.network.filter(
      (m) =>
        m.clientId === clientId &&
        m.direction === "relay_to_client" &&
        m.envelope.kind === "session_envelope" &&
        m.envelope.body.kind === "push_receipt",
    );
    assert.strictEqual(found.length, 1, `exactly one push receipt in flight to ${clientId}`);
    this.step({ kind: "deliver", messageId: found[0].id });
  }

  settle(clientId: ClientId): void {
    for (let i = 0; i < 200; i += 1) {
      const next = this.world.network.find((m) => m.clientId === clientId);
      if (next === undefined) return;
      this.step({ kind: "deliver", messageId: next.id });
    }
    assert.fail(`${clientId} did not go quiet`);
  }

  relayWriter(writerId: WriterId) {
    const writer = Object.values(this.world.relay.writers).find((w) => w.writerId === writerId);
    assert.ok(writer !== undefined, `relay holds ${writerId}`);
    return writer;
  }

  slotOne(clientId: ClientId) {
    return Object.values(this.world.clients[clientId].durable.pendingTransactions).find(
      (t) => t.writerId === W2 && Number(t.deviceTxnSeq) === 1,
    );
  }
}

describe("a clone behind a writer slot another copy carried further", () => {
  test("the clone keeps the slot for its abort instead of dropping it", () => {
    const s = new Scenario();

    s.mutate(C1, { kind: "create_row", field: TAG, value: "alpha" });
    s.settle(C1);
    s.step({ kind: "client_event", clientId: C2, event: { kind: "wake_sync", nowMs: s.world.nowMs } });
    s.settle(C2);

    s.mutate(C2, { kind: "exact_edit", targetIndex: 0, field: BODY, value: "beta" });
    s.step({ kind: "clone_client", sourceClientId: C2, newClientId: CLONE });
    const cloned = s.slotOne(CLONE);
    assert.ok(cloned !== undefined);
    assert.deepEqual(
      cloned.attempts.map((a) => a.attemptNo),
      [0],
    );

    s.mutate(C1, { kind: "exact_edit", targetIndex: 0, field: BODY, value: "one" });
    s.settle(C1);
    s.deliverPush(C2);
    s.deliverReceipt(C2);
    s.mutate(C1, { kind: "exact_edit", targetIndex: 0, field: BODY, value: "two" });
    s.settle(C1);
    s.deliverPush(C2);
    assert.strictEqual(s.relayWriter(W2).openSlot?.attemptNo, 1, "the original carried slot 1 to attempt 1");
    assert.strictEqual(Number(s.relayWriter(W2).processedTxnSeq), 0);
    assert.strictEqual(s.slotOne(CLONE)?.txnId, cloned.txnId, "the clone holds the same slot 1 at attempt 0");

    s.mutate(CLONE, { kind: "set_field", targetIndex: 0, field: TAG, value: "later" });
    s.step({ kind: "restart_client", clientId: CLONE });
    s.settle(CLONE);

    assert.ok(Number(s.relayWriter(W2).processedTxnSeq) >= 1, "slot 1 was terminalized");
    assert.notStrictEqual(s.relayWriter(W2).openSlot?.txnId, cloned.txnId, "slot 1 is no longer open");
  });
});
