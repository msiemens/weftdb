/**
 * A browser, as much of one as these demos need, under Node.
 *
 * The demos assemble a page, a storage `SharedWorker` and a relay
 * `SharedWorker` over `MessagePort`s. Node has ports, so what the tests swap
 * is only how the three find each other, and the client, the relay and the
 * envelopes between them are the ones that ship.
 *
 * Node's `MessagePort` starts delivering when a listener is attached and a
 * browser's needs `start()`. Both sides call `start?.()`, so a missing call
 * would be invisible here. `PortEndpoint` therefore withholds delivery until
 * `start()` arrives, which is the browser's weaker guarantee.
 */

import { MessageChannel, type MessagePort } from "node:worker_threads";
import { openSqliteExecutor } from "weftdb/relay/storage/node-sqlite";
import { asyncSqlExecutor } from "weftdb/shared/sql/executor";
import { sqlite } from "weftdb/client";
import type { ClientConfig } from "weftdb/client";
import type { SchemaDefinition } from "weftdb/codegen/dsl";
import type { KeyValueStorage } from "weftdb-demo-shared/identity";
import type { DemoOpenOverrides } from "weftdb-demo-shared/open";
import type { RelayEndpoint } from "weftdb-demo-shared/relay-port";
import { serveDemoRelay, type DemoRelay } from "weftdb-demo-shared/relay-worker";
import { serveDemoStorageWorker, type DemoStorage, type DemoStorageWorker } from "weftdb-demo-shared/storage-worker";

export function memoryStorage(): KeyValueStorage {
  const entries = new Map<string, string>();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => void entries.set(key, String(value)),
    removeItem: (key) => void entries.delete(key),
  };
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Waits for `condition`, polling, and fails with `message` rather than a
 * timeout nobody can read.
 */
export async function eventually(
  condition: () => boolean | Promise<boolean>,
  /** A function is evaluated only on failure, so it may read live state. */
  message: string | (() => string),
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error(typeof message === "string" ? message : message());
    await delay(10);
  }
}

/**
 * Waits until a device has a session and an epoch.
 *
 * `openDemoDatabase` resolves before either, because §1.4 lets a client run
 * indefinitely without reaching a relay, and the first sends go out before the
 * tab's credential has crossed to the worker. A test that takes a device
 * offline before this is toggling something already off.
 */
export function ready(app: {
  readonly db: { status(): { readonly online: boolean; readonly epoch: unknown } };
}): Promise<void> {
  return eventually(
    () => app.db.status().epoch !== null && app.db.status().online,
    "the device never established a session",
  );
}

/**
 * A `MessagePort` that delivers nothing before `start()`, the way a browser's
 * does. Node's own port would deliver on the first listener and hide a missing
 * `start()` from every test that ran here.
 */
export class PortEndpoint implements RelayEndpoint {
  readonly #port: MessagePort;
  readonly #listeners = new Set<(event: MessageEvent<unknown>) => void>();
  readonly #queued: unknown[] = [];
  #started = false;

  constructor(port: MessagePort) {
    this.#port = port;
    this.#port.on("message", (data: unknown) => {
      if (!this.#started) {
        this.#queued.push(data);
        return;
      }
      this.#deliver(data);
    });
  }

  /**
   * A browser transfers a `MessagePort`, and what travels here is this wrapper
   * around one. Both directions swap it for the port underneath, so the demo's
   * relay handoff transfers something Node will actually accept, and the far
   * end still receives an endpoint that withholds delivery until `start()`.
   */
  postMessage(message: unknown, transfer: readonly unknown[] = []): void {
    const unwrapped = unwrapPorts(message);
    this.#port.postMessage(
      unwrapped,
      transfer.map((entry) => (entry instanceof PortEndpoint ? entry.raw : entry)) as never,
    );
  }

  get raw(): MessagePort {
    return this.#port;
  }

  addEventListener(_type: "message", listener: (event: MessageEvent<unknown>) => void): void {
    this.#listeners.add(listener);
  }

  removeEventListener(_type: "message", listener: (event: MessageEvent<unknown>) => void): void {
    this.#listeners.delete(listener);
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    const queued = this.#queued.splice(0);
    for (const data of queued) this.#deliver(data);
  }

  close(): void {
    this.#port.close();
  }

  #deliver(data: unknown): void {
    const wrapped = wrapPorts(data);
    for (const listener of [...this.#listeners]) {
      listener({ data: wrapped } as MessageEvent<unknown>);
    }
  }
}

/** The demo's relay handoff is the one message holding a port. */
function unwrapPorts(message: unknown): unknown {
  if (typeof message !== "object" || message === null) return message;
  const port = (message as { readonly port?: unknown }).port;
  if (!(port instanceof PortEndpoint)) return message;
  return { ...(message as Record<string, unknown>), port: port.raw };
}

function wrapPorts(message: unknown): unknown {
  if (typeof message !== "object" || message === null) return message;
  const port = (message as { readonly port?: unknown }).port;
  if (port === null || port === undefined || port instanceof PortEndpoint) return message;
  if (typeof (port as { postMessage?: unknown }).postMessage !== "function") return message;
  return { ...(message as Record<string, unknown>), port: new PortEndpoint(port as MessagePort) };
}

/**
 * In-memory SQLite, one database per identity.
 *
 * Distinct identities must not share an executor: `_weft_client_doc` holds
 * one row, so a second scope would overwrite the first's protocol state.
 */
function memoryConnector(definition: SchemaDefinition): DemoStorage {
  const executors = new Map<string, ReturnType<typeof asyncSqlExecutor>>();
  return (relay, sync) => {
    const connect: ClientConfig["storage"] = (identity, schema, openOptions) => {
      const key = `${identity.namespace} ${identity.scopeId}`;
      let executor = executors.get(key);
      if (executor === undefined) {
        executor = asyncSqlExecutor(openSqliteExecutor(":memory:"));
        executors.set(key, executor);
      }
      return sqlite({
        executor,
        definition,
        relay,
        ...(sync === undefined ? {} : { sync }),
      })(identity, schema, openOptions);
    };
    return connect;
  };
}

export interface DemoBrowserOptions {
  readonly schema: SchemaDefinition;
  /** Slug this demo namespaces its storage under. */
  readonly demo: string;
  /** Faster than the page's, because a test should not wait out a poll. */
  readonly pollIntervalMs?: number;
}

/**
 * One origin: local storage every tab shares, one relay worker, and one
 * storage worker holding a database per tab.
 */
export class DemoBrowser {
  readonly local = memoryStorage();
  readonly relay: DemoRelay = serveDemoRelay();
  storage: DemoStorageWorker;

  readonly #schema: SchemaDefinition;
  readonly #pollIntervalMs: number;
  readonly #sessions = new Map<string, KeyValueStorage>();
  readonly #ports: MessagePort[] = [];

  constructor(options: DemoBrowserOptions) {
    this.#schema = options.schema;
    this.#pollIntervalMs = options.pollIntervalMs ?? 50;
    this.storage = this.#serveStorage();
  }

  /** Session storage for one tab, which is what makes it its own device. */
  session(name: string): KeyValueStorage {
    const existing = this.#sessions.get(name);
    if (existing !== undefined) return existing;
    const created = memoryStorage();
    this.#sessions.set(name, created);
    return created;
  }

  window(name: string): { readonly sessionStorage: KeyValueStorage; readonly localStorage: KeyValueStorage } {
    return { sessionStorage: this.session(name), localStorage: this.local };
  }

  /** `relay: false` opens a device with no line to the relay at all. */
  overrides(options: { readonly relay?: boolean } = {}): DemoOpenOverrides {
    return {
      connect: () => this.#connect(),
      relayPort: options.relay === false ? null : () => this.#relayPort(),
    };
  }

  async close(): Promise<void> {
    await this.storage.stop();
    this.relay.stop();
    for (const port of this.#ports) {
      try {
        port.close();
      } catch {
        // A transferred port may already belong to a stopped worker.
        continue;
      }
    }
    this.#ports.length = 0;
  }

  #relayPort(): RelayEndpoint {
    const channel = new MessageChannel();
    this.#ports.push(channel.port2);
    this.relay.connect(new PortEndpoint(channel.port2));
    return new PortEndpoint(channel.port1);
  }

  #connect(): RelayEndpoint {
    const channel = new MessageChannel();
    this.#ports.push(channel.port1, channel.port2);
    this.storage.connect(new PortEndpoint(channel.port2));
    const page = new PortEndpoint(channel.port1);
    page.start();
    return page;
  }

  #serveStorage(): DemoStorageWorker {
    return serveDemoStorageWorker({
      schema: this.#schema,
      storage: memoryConnector(this.#schema),
      sync: { pollIntervalMs: this.#pollIntervalMs, requestTimeoutMs: 5_000 },
    });
  }
}
