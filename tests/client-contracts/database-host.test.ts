/**
 * Runs the shared `DatabaseHost` conformance suite against every
 * implementation: `localHost` over a real `ClientRuntime`, `WorkerMirror`
 * over a real `MessageChannel`, and the fake double itself.
 */
import type { AtomicStore } from "../../packages/weftdb/src/client/persistence/index.ts";
import type { MessageTransport } from "../../packages/weftdb/src/shared/transport.ts";
import {
  DEFAULT_CLIENT_SYNC_CONFIG,
  emptyEphemeralState,
  type ClientDurableState,
  type ClientEvent,
  type ClientProtocol,
  type ClientState,
  type ClientSyncConfig,
  type ClientTransition,
} from "../../packages/weftdb/src/core/client/index.ts";
import type { RelayEnvelope, TimerId } from "../../packages/weftdb/src/core/protocol/index.ts";
import type { SchemaArtifactHash } from "../../packages/weftdb/src/client/schema.ts";
import { CLIENT_IDS, SCOPE_ID, initialDurableState } from "../world/world.fixtures.ts";
import { ClientRuntime, type TimerScheduler } from "../../packages/weftdb/src/client/runtime.ts";
import { localHost } from "../../packages/weftdb/src/client/status.ts";
import type { DatabaseHost } from "../../packages/weftdb/src/client/host.ts";
import { defineSchema, S } from "../../packages/weftdb/src/codegen/dsl.ts";
import { buildSchemaDescriptor } from "../../packages/weftdb/src/codegen/runtime.ts";
import { DatabaseRouter, type OpenedDatabase } from "../../packages/weftdb/src/client/worker/router.ts";
import { WorkerMirror } from "../../packages/weftdb/src/client/worker/mirror.ts";
import type { RowUid, TableName } from "../../packages/weftdb/src/core/protocol/index.ts";
import type { LocalRow } from "../../packages/weftdb/src/client/query/index.ts";
import type { RowSource } from "../../packages/weftdb/src/client/query/index.ts";
import { FakeDatabaseHost, runDatabaseHostContract } from "./database-host.ts";

class InertStore implements AtomicStore {
  load(): Promise<ClientDurableState> {
    return Promise.resolve(initialDurableState(CLIENT_IDS[0]));
  }
  commit(): Promise<void> {
    return Promise.resolve();
  }
}

class InertTransport implements MessageTransport {
  send(): Promise<void> {
    return Promise.resolve();
  }
  subscribe(_listener: (envelope: RelayEnvelope) => void): () => void {
    return () => undefined;
  }
}

class InertTimers implements TimerScheduler {
  schedule(_timerId: TimerId, _delayMs: number, _fire: () => void): void {}
  cancel(_timerId: TimerId): void {}
}

class InertCore implements ClientProtocol {
  config: ClientSyncConfig = DEFAULT_CLIENT_SYNC_CONFIG;
  hydrate(durable: ClientDurableState): ClientState {
    return { durable, ephemeral: emptyEphemeralState() };
  }
  step(state: ClientState, _event: ClientEvent): ClientTransition {
    return { state, effects: [], durableChanged: false };
  }
}

const definition = defineSchema({ items: S.collection({ title: S.string() }) });
const schema = buildSchemaDescriptor(definition, { scopeId: SCOPE_ID });

function buildLocalHost(): DatabaseHost {
  const runtime = new ClientRuntime({
    core: new InertCore(),
    store: new InertStore(),
    transport: new InertTransport(),
    timers: new InertTimers(),
    nowMs: () => 1_000,
  });
  return localHost(runtime, schema);
}

class FakeRowSource implements RowSource {
  select(): Promise<readonly RowUid[]> {
    return Promise.resolve([]);
  }
  fetch(_table: TableName, _rowUids: readonly RowUid[]): Promise<ReadonlyMap<RowUid, LocalRow>> {
    return Promise.resolve(new Map());
  }
}

async function buildWorkerMirrorHost(): Promise<DatabaseHost> {
  const router = new DatabaseRouter({
    openDatabase: (): Promise<OpenedDatabase> =>
      Promise.resolve({
        host: new FakeDatabaseHost(),
        rows: new FakeRowSource(),
        artifactHash: "hash-1" as SchemaArtifactHash,
        close: () => Promise.resolve(),
      }),
  });
  const { port1, port2 } = new MessageChannel();
  router.connect(port1);
  const mirror = new WorkerMirror({
    endpoint: port2,
    namespace: "weft",
    scopeId: "scope-1",
    artifactHash: "hash-1" as SchemaArtifactHash,
  });
  await mirror.hydrate();
  return mirror;
}

runDatabaseHostContract("localHost", { create: async () => buildLocalHost() });
runDatabaseHostContract("WorkerMirror", { create: buildWorkerMirrorHost });
runDatabaseHostContract("FakeDatabaseHost", {
  create: async () => new FakeDatabaseHost(),
  createFailingOnce: async () => {
    const host = new FakeDatabaseHost();
    host.failNextStart = new Error("injected start failure");
    await host.start();
    return host;
  },
});
