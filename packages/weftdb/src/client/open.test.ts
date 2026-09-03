import { describe, expect, it } from "vitest";

import { S, defineSchema } from "../codegen/dsl.ts";
import { buildSchemaDescriptor } from "../codegen/runtime.ts";
import { configureClient } from "./open.ts";
import type { Connector } from "./host.ts";
import type { SchemaShape } from "./schema.ts";
import { FakeDatabaseHost } from "../../../../tests/client-contracts/database-host.ts";

interface AppSchema extends SchemaShape {
  items: { row: { readonly title: string; readonly projectId: string } };
}

const definition = defineSchema({
  items: S.collection({ title: S.string(), projectId: S.string() }),
});

describe("configureClient.open concurrency", () => {
  it("builds one connection for two concurrent opens of the same scope, even through a slow storage", async () => {
    let calls = 0;
    let disposeCalls = 0;
    const storage: Connector = () =>
      new Promise((resolve) => {
        calls += 1;
        setTimeout(() => {
          resolve({
            host: new FakeDatabaseHost(),
            query: {
              engine: undefined as never,
              rows: new Map(),
              select: () => undefined,
              watch: () => Promise.resolve(),
              unwatch: () => undefined,
              once: () => Promise.resolve([]),
            },
            dispose: () => {
              disposeCalls += 1;
              return Promise.resolve();
            },
          });
        }, 10);
      });

    const client = configureClient<AppSchema>({
      schema: (scopeId) => buildSchemaDescriptor(definition, { scopeId }),
      storage,
      namespace: `test-${crypto.randomUUID()}`,
    });

    const [dbA, dbB] = await Promise.all([client.open("scope-1"), client.open("scope-1")]);
    expect(calls).toBe(1);

    await dbA.close();
    expect(disposeCalls).toBe(0);
    await dbB.close();
    expect(disposeCalls).toBe(1);
  });
});
