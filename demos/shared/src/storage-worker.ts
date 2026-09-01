/**
 * The storage worker every demo ships, minus the schema, which is the one
 * thing that differs between them.
 *
 * One `SharedWorker` serves the origin and `startWeftWorker` multiplexes the
 * databases inside it. Each tab of a demo opens under a namespace of its own
 * (`open.ts`), so this worker holds several clients, each of them a device
 * with its own writer, its own cursor and its own outbox.
 *
 * The relay is not at a URL. It runs in a second `SharedWorker` of this
 * browser and is reachable only over a `MessagePort`, and a worker cannot
 * construct a `SharedWorker`. So the page opens the relay and transfers the
 * port in on a connection of its own, which is what `DEMO_RELAY_MESSAGE` is.
 * Every connection brings a fresh port, because a worker the browser restarted
 * holds none of the ports the tabs it lost handed in.
 *
 * Going offline is `db.setOnline(false)` on the page, which reaches this
 * worker through the mirror and stops the device's session where the session
 * actually runs. §1.4 already covers a client that stays offline indefinitely,
 * so the edits keep landing in the outbox and drain when it comes back.
 */

import {
  browserSqlite,
  startWeftWorker,
  type BrowserSqliteOptions,
  type ClientConfig,
  type WeftWorker,
} from "weftdb/client";
import { buildSchemaDescriptor } from "weftdb/schema";
import type { SchemaDefinition } from "weftdb/codegen/dsl";
import type { ScopeId } from "weftdb/core/protocol";
import type { RelayTransport } from "weftdb/client";
import { DemoRelayLine, relayOverLine, type DemoWorkerScope, type RelayEndpoint } from "./relay-port.ts";

type DemoSyncConfig = BrowserSqliteOptions["sync"];

/**
 * How this worker reaches SQLite, given the line to the relay.
 *
 * A page gets wa-sqlite over IndexedDB. A test drives the same assembly under
 * Node, where that build cannot load, so the connector is an argument.
 */
export type DemoStorage = (relay: RelayTransport, sync: DemoSyncConfig) => ClientConfig["storage"];

/** A tab handing this worker its line to the relay, before it opens anything. */
export const DEMO_RELAY_MESSAGE = "weft-demo-relay";

/**
 * The handoff names the database the port belongs to.
 *
 * One line per database, because a line is one port and so one connection at
 * the relay. §5.1 discards a response belonging to another session, but an
 * envelope arriving at all is evidence the connection is alive, so a shared
 * line would put a device back online that its tab had taken offline.
 */
export interface DemoRelayHandoff {
  readonly weft: typeof DEMO_RELAY_MESSAGE;
  readonly namespace: string;
  readonly scopeId: string;
  readonly port: RelayEndpoint;
}

/**
 * §5.6's idle re-poll, which §5.22's notification shortens and never replaces.
 * A peer's write arrives on the notice, so this is what covers a notice that
 * was dropped and a device that was away when one was owed.
 */
const DEMO_SYNC: DemoSyncConfig = {
  requestTimeoutMs: 15_000,
  pollIntervalMs: 5_000,
};

export interface DemoStorageWorkerOptions {
  readonly schema: SchemaDefinition;
  readonly sync?: DemoSyncConfig;
  /** Defaults to wa-sqlite over IndexedDB, which is what a page runs. */
  readonly storage?: DemoStorage;
  readonly onError?: (error: Error) => void;
}

export interface DemoStorageWorker {
  /** Serves one arriving port, whether it brings the demo's handoff or the library's traffic. */
  connect(port: RelayEndpoint): void;
  stop(): Promise<void>;
}

function isRelayHandoff(value: unknown): value is DemoRelayHandoff {
  return (
    typeof value === "object" && value !== null && (value as { readonly weft?: unknown }).weft === DEMO_RELAY_MESSAGE
  );
}

const databaseKey = (namespace: string, scopeId: string): string => `${namespace}\u0000${scopeId}`;

export function serveDemoStorageWorker(options: DemoStorageWorkerOptions): DemoStorageWorker {
  const sync = { ...DEMO_SYNC, ...options.sync };

  /** One line per database, keyed as the handoff and the connector both name it. */
  const lines = new Map<string, DemoRelayLine>();
  const devices = new Map<string, { readonly wake: () => Promise<void> }>();

  const lineFor = (key: string): DemoRelayLine => {
    const existing = lines.get(key);
    if (existing !== undefined) return existing;
    const line = new DemoRelayLine();
    lines.set(key, line);
    // A port arriving turns a first open's failed send into a retry now
    // instead of at the request timeout. §5.22 needs no wake here: the notice
    // is an envelope the client core admits.
    const wake = (): void =>
      void devices
        .get(key)
        ?.wake()
        .catch(() => undefined);
    line.onAdopted(wake);
    return line;
  };

  const build: DemoStorage =
    options.storage ?? ((relay, syncConfig) => browserSqlite({ definition: options.schema, relay, sync: syncConfig }));

  const storage: ClientConfig["storage"] = async (identity, schema, openOptions) => {
    const key = databaseKey(identity.namespace, identity.scopeId);
    const connect = build(relayOverLine(lineFor(key)), sync);
    const connection = await connect(identity, schema, openOptions);
    devices.set(key, { wake: () => connection.host.wake() });
    return {
      ...connection,
      dispose: async () => {
        devices.delete(key);
        lines.get(key)?.close();
        lines.delete(key);
        await connection.dispose();
      },
    };
  };

  // `startWeftWorker` claims `onconnect`, and the demo's handoff arrives on a
  // port of its own. Capturing the assignment leaves this module the one that
  // decides what a connection means.
  const captured: DemoWorkerScope = { onconnect: null };
  const worker: WeftWorker = startWeftWorker({
    schema: (scopeId: ScopeId) => buildSchemaDescriptor(options.schema, { scopeId }),
    storage,
    scope: captured,
    openOptions: {
      // The runtime that owns the session is the one that sees envelopes, so
      // the log has to be enabled here. A tab's `open({ debug: true })` only
      // proxies what this runtime already records.
      debug: true,
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    },
  });
  const serveDatabases = captured.onconnect;

  return {
    connect: (port) => {
      port.addEventListener("message", (event: MessageEvent<unknown>) => {
        const message = event.data;
        if (isRelayHandoff(message)) {
          lineFor(databaseKey(message.namespace, message.scopeId)).adopt(message.port);
        }
      });
      // The library reads its own traffic off this same port and drops what it
      // does not recognise, as this listener drops everything but the handoff.
      serveDatabases?.({ ports: [port] });
    },
    stop: async () => {
      for (const line of lines.values()) line.close();
      lines.clear();
      await worker.stop();
    },
  };
}
