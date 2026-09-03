/**
 * Runs the shared `Connector` conformance suite against `nodeSqlite` (real
 * SQLite, in-memory) and `inProcess` (a caller-supplied store).
 */
import { defineSchema, S } from "../../packages/weftdb/src/codegen/dsl.ts";
import { buildSchemaDescriptor } from "../../packages/weftdb/src/codegen/runtime.ts";
import type { ScopeId } from "../../packages/weftdb/src/core/protocol/index.ts";
import type { DatabaseIdentity } from "../../packages/weftdb/src/client/storage/database-key.ts";
import { nodeSqlite } from "../../packages/weftdb/src/client/storage/node.ts";
import { inProcess } from "../../packages/weftdb/src/client/connectors/in-process.ts";
import { initialDurableState } from "../../packages/weftdb/src/client/bootstrap.ts";
import type { AtomicStore } from "../../packages/weftdb/src/client/persistence/index.ts";
import type { ClientDurableState } from "../../packages/weftdb/src/core/client/index.ts";
import type { MessageTransport } from "../../packages/weftdb/src/shared/transport.ts";
import type { RelayEnvelope } from "../../packages/weftdb/src/core/protocol/index.ts";
import { runConnectorContract } from "./connector.ts";

const definition = defineSchema({ items: S.collection({ title: S.string() }) });

const identityA: DatabaseIdentity = { namespace: "test", scopeId: "scope-a" };
const identityB: DatabaseIdentity = { namespace: "test", scopeId: "scope-b" };
const schemaOf = (identity: DatabaseIdentity) =>
  buildSchemaDescriptor(definition, { scopeId: identity.scopeId as ScopeId });

function silentTransport(): MessageTransport {
  return {
    send: () => Promise.resolve(),
    subscribe: (_listener: (envelope: RelayEnvelope) => void) => () => undefined,
  };
}

runConnectorContract("nodeSqlite (:memory:)", {
  connector: () => nodeSqlite({ file: ":memory:", definition, relay: silentTransport }),
  identityA,
  identityB,
  schema: schemaOf,
  singleWriterPerIdentity: true,
});

class InertStore implements AtomicStore {
  durable: ClientDurableState | null = null;
  load(): Promise<ClientDurableState> {
    this.durable ??= initialDurableState(schemaOf(identityA), { scopeId: identityA.scopeId as ScopeId });
    return Promise.resolve(this.durable);
  }
  commit(_expected: ClientDurableState["revision"], next: ClientDurableState): Promise<void> {
    this.durable = next;
    return Promise.resolve();
  }
}

runConnectorContract("inProcess", {
  connector: () =>
    inProcess({
      store: new InertStore(),
      transport: silentTransport(),
      query: {
        engine: undefined as never,
        rows: new Map(),
        select: () => undefined,
        watch: () => Promise.resolve(),
        unwatch: () => undefined,
        once: () => Promise.resolve([]),
      },
    }),
  identityA,
  identityB,
  schema: schemaOf,
});
