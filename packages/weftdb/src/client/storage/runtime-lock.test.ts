/**
 * `acquireRuntimeLock` against Node's own `navigator.locks`. Node implements
 * the Web Locks API within one process, so these assertions exercise the
 * real lock manager the code path uses in a browser.
 *
 * A browser partitions `navigator.locks` per origin, shared by every tab and
 * worker of that origin. Two separate `node` processes each get their own
 * lock manager, so this suite covers the refusal mechanism and its release
 * paths within one process. Whether two real `SharedWorker` realms in one
 * browser origin see each other's lock needs a browser to answer.
 */
import { describe, expect, it } from "vitest";

import { acquireRuntimeLock, SecondRuntimeError } from "./runtime-lock.ts";
import type { DatabaseIdentity } from "./database-key.ts";
import { sqlite } from "../connectors/sqlite.ts";
import { asyncSqlExecutor } from "../../shared/sql/executor.ts";
import { openSqliteExecutor } from "../../relay/storage/node-sqlite.ts";
import { defineSchema, S } from "../../codegen/dsl.ts";
import { buildSchemaDescriptor } from "../../codegen/runtime.ts";
import type { ScopeId } from "../../core/protocol/index.ts";
import type { MessageTransport } from "../../shared/transport.ts";
import type { RelayTransport } from "../transport/relay.ts";

const definition = defineSchema({
  notes: S.collection({ title: S.string() }),
});

/** A fresh identity per test, because the underlying lock manager is process-wide. */
let scopeCounter = 0;
function freshIdentity(): DatabaseIdentity {
  scopeCounter += 1;
  return { namespace: "test", scopeId: `scope-${String(scopeCounter)}` };
}

function schemaFor(id: DatabaseIdentity) {
  return buildSchemaDescriptor(definition, { scopeId: id.scopeId as ScopeId });
}

function silentTransport(): MessageTransport {
  return {
    send: () => Promise.resolve(),
    subscribe: () => () => {},
  };
}

function silentRelay(): RelayTransport {
  return () => silentTransport();
}

function throwingRelay(): RelayTransport {
  return () => {
    throw new Error("relay dial refused");
  };
}

function memoryExecutor() {
  return asyncSqlExecutor(openSqliteExecutor(":memory:"));
}

describe("acquireRuntimeLock", () => {
  it("refuses a second acquisition for the same identity", async () => {
    const id = freshIdentity();
    const first = await acquireRuntimeLock(id);
    await expect(acquireRuntimeLock(id)).rejects.toThrow(SecondRuntimeError);
    first.release();
  });

  it("grants a fresh acquisition once the holder releases", async () => {
    const id = freshIdentity();
    const first = await acquireRuntimeLock(id);
    first.release();
    const second = await acquireRuntimeLock(id);
    second.release();
  });

  it("does not let one identity block another", async () => {
    const a = await acquireRuntimeLock(freshIdentity());
    const b = await acquireRuntimeLock(freshIdentity());
    a.release();
    b.release();
  });

  it("names the identity that lost", async () => {
    const id = freshIdentity();
    const first = await acquireRuntimeLock(id);
    try {
      await acquireRuntimeLock(id);
      expect.unreachable("a second acquisition must be refused");
    } catch (error) {
      expect(error).toBeInstanceOf(SecondRuntimeError);
      expect((error as SecondRuntimeError).identity).toEqual(id);
    } finally {
      first.release();
    }
  });
});

describe("sqlite() one runtime per device database", () => {
  it("refuses a second runtime opened for the same identity", async () => {
    const id = freshIdentity();
    const schema = schemaFor(id);
    const first = sqlite({ executor: memoryExecutor(), definition, relay: silentRelay() });
    const second = sqlite({ executor: memoryExecutor(), definition, relay: silentRelay() });

    const opened = await first(id, schema, {});
    await expect(second(id, schema, {})).rejects.toThrow(SecondRuntimeError);

    await opened.dispose();
  });

  it("admits a new runtime once the first is disposed", async () => {
    const id = freshIdentity();
    const schema = schemaFor(id);
    const first = sqlite({ executor: memoryExecutor(), definition, relay: silentRelay() });
    const second = sqlite({ executor: memoryExecutor(), definition, relay: silentRelay() });

    const opened = await first(id, schema, {});
    await opened.dispose();

    const reopened = await second(id, schema, {});
    await reopened.dispose();
  });

  it("releases the lock when construction fails after acquiring it", async () => {
    const id = freshIdentity();
    const schema = schemaFor(id);
    const failing = sqlite({ executor: memoryExecutor(), definition, relay: throwingRelay() });
    await expect(failing(id, schema, {})).rejects.toThrow("relay dial refused");

    const following = sqlite({ executor: memoryExecutor(), definition, relay: silentRelay() });
    const opened = await following(id, schema, {});
    await opened.dispose();
  });
});
