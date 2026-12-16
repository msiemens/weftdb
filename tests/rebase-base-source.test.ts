import { assert, describe, test } from "vitest";

import { currentAttempt } from "../packages/weftdb/src/core/client/index.ts";
import type { FieldName } from "../packages/weftdb/src/core/protocol/index.ts";
import { hlcEq, hlcLt } from "../packages/weftdb/src/core/protocol/index.ts";
import type { DemoMutation } from "./world/world.fixtures.ts";
import { committedInitialWorld, committedInvariants, committedModel } from "./world/world.harness.ts";
import { formatCommand, type WorldCommand, type WorldState } from "./world/world.ts";

type Command = WorldCommand<DemoMutation>;
type Direction = "client_to_relay" | "relay_to_client";

const BODY = "body" as FieldName;

function kindOf(world: WorldState, id: string): string {
  const message = world.network.find((m) => String(m.id) === id);
  assert.ok(message !== undefined, `no message ${id}`);
  const envelope = message.envelope;
  return envelope.kind === "advance_envelope" ? envelope.kind : envelope.body.kind;
}

function messages(world: WorldState, direction: Direction, client: string, kind: string): readonly string[] {
  return world.network
    .filter((m) => m.direction === direction && String(m.clientId) === client)
    .map((m) => String(m.id))
    .filter((id) => kindOf(world, id) === kind);
}

function step(world: WorldState, command: Command): WorldState {
  const next = committedModel.step(world, command).state;
  const failures = committedModel.checkInvariants(next, committedInvariants);
  assert.deepEqual(
    failures.map((f) => `${f.name}: ${f.detail}`),
    [],
    `after ${formatCommand(command)}`,
  );
  return next;
}

function drain(world: WorldState, client: string, except: readonly string[] = []): WorldState {
  let current = world;
  for (let guard = 0; guard < 40; guard += 1) {
    const next = current.network.find((m) => String(m.clientId) === client && !except.includes(String(m.id)));
    if (next === undefined) return current;
    current = step(current, { kind: "deliver", messageId: next.id });
  }
  throw new Error("network did not settle");
}

function wake(world: WorldState, client: string): WorldState {
  return step(world, {
    kind: "client_event",
    clientId: client as never,
    event: { kind: "wake_sync", nowMs: world.nowMs },
  });
}

function edit(world: WorldState, client: string, value: string): WorldState {
  return step(world, {
    kind: "local_mutation",
    clientId: client as never,
    mutation: { kind: "exact_edit", targetIndex: 0, field: BODY, value },
  });
}

function openEdit(world: WorldState, client: string, record: string) {
  const txn = world.clients[client].durable.pendingTransactions[record];
  assert.ok(txn !== undefined, `no record ${record}`);
  const body = currentAttempt(txn)?.semanticBody;
  assert.ok(body !== undefined && body.kind === "mutation");
  const op = body.ops[0];
  assert.ok(op.kind === "set" && op.mode === "exact_base" && op.base.kind === "present");
  return { txn, hlc: op.hlc, baseHlc: op.base.hlc, source: txn.opMetadata[0].baseSource };
}

function openRecords(world: WorldState, client: string): readonly string[] {
  return Object.entries(world.clients[client].durable.pendingTransactions)
    .filter(([, txn]) => txn.slotState.kind !== "terminal_finalized")
    .map(([id]) => id)
    .sort();
}

describe("§2.13 base_source follows a rebased same-field predecessor", () => {
  test("an edit authored against RELAY is repointed at the earlier edit once that edit is rebased above RELAY", () => {
    let world = committedInitialWorld();
    world = step(world, {
      kind: "local_mutation",
      clientId: "c1" as never,
      mutation: { kind: "create_row", field: BODY, value: "a" },
    });
    world = drain(world, "c1");
    world = drain(wake(world, "c2"), "c2");
    world = drain(wake(world, "c1"), "c1");

    world = edit(world, "c1", "mine");
    const [first] = openRecords(world, "c1");
    const minePush = messages(world, "client_to_relay", "c1", "push");
    assert.strictEqual(minePush.length, 1, "c1's first edit is in flight as a push");

    world = step(world, { kind: "advance_time", byMs: 1000 });
    world = edit(world, "c2", "theirs");
    world = drain(world, "c2");
    assert.deepEqual(messages(world, "client_to_relay", "c2", "push"), [], "c2's edit reached the relay");

    world = step(world, { kind: "deliver", messageId: minePush[0] as never });
    const receipts = messages(world, "relay_to_client", "c1", "push_receipt");
    assert.strictEqual(receipts.length, 1, "the relay answered c1's first edit");

    world = drain(wake(world, "c1"), "c1", receipts);
    assert.strictEqual(world.clients.c1.durable.pendingTransactions[first].slotState.kind, "unprocessed");

    world = edit(world, "c1", "later");
    const second = openRecords(world, "c1").find((id) => id !== first);
    assert.ok(second !== undefined, "c1 authored a second open edit");
    const before = openEdit(world, "c1", second);
    assert.strictEqual(before.source?.kind, "relay", "the second edit was authored against the shadow");
    assert.ok(
      hlcLt(openEdit(world, "c1", first).hlc, before.baseHlc),
      "the first edit is older than the shadow version the second was authored against",
    );

    world = step(world, { kind: "deliver", messageId: receipts[0] as never });

    const rebased = openEdit(world, "c1", first);
    assert.strictEqual(rebased.txn.rebaseAttempts, 1, "the first edit was rebased by merge_required");
    assert.ok(hlcLt(before.baseHlc, rebased.hlc), "the rebased first edit is above the shadow version");

    const after = openEdit(world, "c1", second);
    assert.deepEqual(after.source, { kind: "pending", localTxnRecordId: first as never, opIndex: 0 });
    assert.ok(hlcEq(after.baseHlc, rebased.hlc));
    assert.ok(hlcLt(rebased.hlc, after.hlc));

    const invariant = committedInvariants.find((i) => i.name.startsWith("inv_relay_base_is_newest"));
    assert.ok(invariant !== undefined);
    assert.strictEqual(invariant.check(world), null);
  });
});
