import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

describe("nodeSqlite identity isolation", () => {
  it("gives two scopes opened through one connector two separate databases", async () => {
    const directory = mkdtempSync(join(tmpdir(), "weft-node-sqlite-"));
    const file = join(directory, "client.db");
    try {
      const connector = nodeSqlite({ file, definition, relay: () => silentTransport() });

      const scopeA: DatabaseIdentity = { namespace: "test", scopeId: "scope-a" };
      const scopeB: DatabaseIdentity = { namespace: "test", scopeId: "scope-b" };
      const connA = await connector(scopeA, buildSchemaDescriptor(definition, { scopeId: "scope-a" as ScopeId }), {});
      const connB = await connector(scopeB, buildSchemaDescriptor(definition, { scopeId: "scope-b" as ScopeId }), {});

      await connA.host.start();
      await connB.host.start();

      expect(connA.host.status().writerId).not.toBe(connB.host.status().writerId);

      await connA.dispose();
      await connB.dispose();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("gives two namespaces of one scope opened through one connector two separate databases", async () => {
    const directory = mkdtempSync(join(tmpdir(), "weft-node-sqlite-"));
    const file = join(directory, "client.db");
    try {
      const connector = nodeSqlite({ file, definition, relay: () => silentTransport() });
      const schema = buildSchemaDescriptor(definition, { scopeId: "scope-a" as ScopeId });

      const laptop = await connector({ namespace: "laptop", scopeId: "scope-a" }, schema, {});
      const phone = await connector({ namespace: "phone", scopeId: "scope-a" }, schema, {});
      await laptop.host.start();
      await phone.host.start();

      expect(laptop.host.status().writerId).not.toBe(phone.host.status().writerId);

      await laptop.dispose();
      await phone.dispose();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps the same physical file for a single scope reopened through a fresh connector", async () => {
    const directory = mkdtempSync(join(tmpdir(), "weft-node-sqlite-"));
    const file = join(directory, "client.db");
    try {
      const scope: DatabaseIdentity = { namespace: "test", scopeId: "scope-a" };
      const schema = buildSchemaDescriptor(definition, { scopeId: "scope-a" as ScopeId });

      const first = await nodeSqlite({ file, definition, relay: () => silentTransport() })(scope, schema, {});
      await first.host.start();
      const writerId = first.host.status().writerId;
      await first.dispose();

      const second = await nodeSqlite({ file, definition, relay: () => silentTransport() })(scope, schema, {});
      await second.host.start();
      expect(second.host.status().writerId).toBe(writerId);
      await second.dispose();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
