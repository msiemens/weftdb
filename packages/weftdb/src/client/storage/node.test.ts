import { describe, expect, it } from "vitest";

import { nodeSqlite } from "./node.ts";
import type { DatabaseIdentity } from "./database-key.ts";
import { defineSchema, S } from "../../codegen/dsl.ts";
import { buildSchemaDescriptor } from "../../codegen/runtime.ts";
import type { ScopeId, TimerId } from "../../core/protocol/index.ts";
import type { MessageTransport } from "../../shared/transport.ts";
import type { TimerScheduler } from "../runtime.ts";

const definition = defineSchema({
  notes: S.collection({ title: S.string() }),
});

const schema = buildSchemaDescriptor(definition, { scopeId: "scope-1" as ScopeId });
const identity: DatabaseIdentity = { namespace: "test", scopeId: "scope-1" };

class RecordingTimers implements TimerScheduler {
  readonly delays: number[] = [];

  schedule(_timerId: TimerId, delayMs: number): void {
    this.delays.push(delayMs);
  }

  cancel(): void {}
}

function silentTransport(): MessageTransport {
  return {
    send: () => Promise.resolve(),
    subscribe: () => () => {},
  };
}

describe("nodeSqlite", () => {
  it("carries a configured requestTimeoutMs into the client's first scheduled wake", async () => {
    const timers = new RecordingTimers();
    const connector = nodeSqlite({
      file: ":memory:",
      definition,
      relay: () => silentTransport(),
      sync: { requestTimeoutMs: 7_000 },
      timers,
    });

    const connection = await connector(identity, schema, {});
    await connection.host.start();
    await connection.dispose();

    expect(timers.delays).toContain(7_000);
    expect(timers.delays).not.toContain(120_000);
  });
});
