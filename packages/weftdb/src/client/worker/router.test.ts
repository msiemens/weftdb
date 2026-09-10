/**
 * `DatabaseRouter` open failure. A rejected `openDatabase` must answer the
 * waiting tab instead of leaving it to time out, and must leave no dead
 * key behind for a later tab to inherit.
 */
import { describe, expect, it } from "vitest";

import type { SchemaArtifactHash } from "../schema.ts";
import { DatabaseRouter, type OpenedDatabase } from "./router.ts";
import type { WorkerRequest, WorkerResponse } from "./transport.ts";
import { FakeDatabaseHost } from "../../../../../tests/client-contracts/database-host.ts";
import type { RowSource } from "../query/index.ts";
import type { RowUid, TableName } from "../../core/protocol/index.ts";
import type { LocalRow } from "../query/index.ts";

class FakeRowSource implements RowSource {
  select(): Promise<readonly RowUid[]> {
    return Promise.resolve([]);
  }
  fetch(_table: TableName, _rowUids: readonly RowUid[]): Promise<ReadonlyMap<RowUid, LocalRow>> {
    return Promise.resolve(new Map());
  }
}

const SCHEMA_HASH = "hash-1" as SchemaArtifactHash;

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (condition()) return;
    if (Date.now() - start > timeoutMs) throw new Error("condition never became true");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function connectRawTab(router: DatabaseRouter): {
  readonly replies: WorkerResponse[];
  readonly send: (id: number) => void;
} {
  const { port1, port2 } = new MessageChannel();
  router.connect(port1);
  const replies: WorkerResponse[] = [];
  port2.addEventListener("message", (event) => replies.push(event.data as WorkerResponse));
  port2.start?.();
  return {
    replies,
    send: (id: number) => {
      port2.postMessage({
        id,
        type: "hydrate",
        namespace: "weft",
        scopeId: "scope-1",
        artifactHash: SCHEMA_HASH,
      } satisfies WorkerRequest);
    },
  };
}

describe("DatabaseRouter open failure", () => {
  it("answers a rejected open with an error, and a later tab gets a fresh attempt instead of hanging", async () => {
    let attempts = 0;
    const router = new DatabaseRouter({
      openDatabase: async (): Promise<OpenedDatabase> => {
        attempts += 1;
        if (attempts === 1) throw new Error("open failed");
        return {
          host: new FakeDatabaseHost(),
          rows: new FakeRowSource(),
          artifactHash: SCHEMA_HASH,
          close: () => Promise.resolve(),
        };
      },
    });

    const tabA = connectRawTab(router);
    tabA.send(1);
    await waitFor(() => tabA.replies.length === 1);
    expect(tabA.replies[0]).toMatchObject({ id: 1, ok: false });
    expect(router.serving).toEqual([]);

    const tabB = connectRawTab(router);
    tabB.send(1);
    await waitFor(() => tabB.replies.length === 1);
    expect(tabB.replies[0]).toMatchObject({ id: 1, ok: true });
    expect(attempts).toBe(2);
  });
});

describe("DatabaseRouter.stop() racing an in-flight open", () => {
  it("answers a tab whose hydrate raced a shutdown, instead of leaving it to hang forever", async () => {
    let resolveOpen!: (value: OpenedDatabase) => void;
    const gate = new Promise<OpenedDatabase>((resolve) => {
      resolveOpen = resolve;
    });
    const router = new DatabaseRouter({
      openDatabase: (): Promise<OpenedDatabase> => gate,
    });

    const tab = connectRawTab(router);
    tab.send(1);
    await waitFor(() => router.serving.length > 0);

    const stopPromise = router.stop();
    resolveOpen({
      host: new FakeDatabaseHost(),
      rows: new FakeRowSource(),
      artifactHash: SCHEMA_HASH,
      close: () => Promise.resolve(),
    });
    await stopPromise;

    await waitFor(() => tab.replies.length === 1);
    expect(tab.replies[0]).toMatchObject({ id: 1, ok: false, errorName: "RuntimeStoppedError" });
  });
});
