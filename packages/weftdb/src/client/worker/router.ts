/**
 * Routes tab connections to one `DatabaseHost` per `(namespace, scopeId)`,
 * shared across tabs. OPFS holds only one writer, so N tabs must not open
 * N connections.
 */
import { weftDatabaseKey, type DatabaseIdentity } from "../storage/database-key.ts";
import { RuntimeStoppedError } from "../runtime.ts";
import { shareDatabase, type SharedDatabase, type SharedDatabaseOptions } from "./database.ts";
import type { Endpoint, WorkerRequest } from "./transport.ts";
import { KeyedPool, type PoolHandle } from "../shared/keyed-pool.ts";

/**
 * Assembled host, row source, and optional credential sink for one identity.
 * `openDatabase` is supplied by `startWeftWorker`. `host` must not already
 * be started: this router calls `start()` once when the database is first
 * opened.
 */
export interface OpenedDatabase extends Pick<
  SharedDatabaseOptions,
  "host" | "rows" | "artifactHash" | "setCredential"
> {
  /** Releases whatever `openDatabase` allocated after the host has stopped. */
  close(): Promise<void>;
}

export interface DatabaseRouterOptions {
  readonly openDatabase: (identity: DatabaseIdentity) => Promise<OpenedDatabase>;
}

export function routeDatabases(options: DatabaseRouterOptions): DatabaseRouter {
  return new DatabaseRouter(options);
}

interface Opened {
  readonly shared: SharedDatabase;
  readonly opened: OpenedDatabase;
}

export class DatabaseRouter {
  readonly #options: DatabaseRouterOptions;
  readonly #pool = new KeyedPool<Opened>();
  /** Handles currently held for a key, one per tab, released together once the shared database goes idle. */
  readonly #held = new Map<string, Set<Promise<PoolHandle<Opened>>>>();
  #serving = true;

  constructor(options: DatabaseRouterOptions) {
    this.#options = options;
  }

  /**
   * Attaches a tab connection. Messages queue until `hydrate` names the
   * database; the port and queued messages are then handed to that
   * `SharedDatabase`.
   */
  connect(port: Endpoint): void {
    const queued: WorkerRequest[] = [];
    let routed = false;
    const listener = (event: MessageEvent): void => {
      const request = event.data as WorkerRequest;
      queued.push(request);
      if (routed || request.type !== "hydrate") return;
      routed = true;
      const { scopeId, namespace } = request;
      void this.#serve(port, listener, queued, scopeId, namespace);
    };
    port.addEventListener("message", listener);
    port.start?.();
  }

  /** Database keys currently open or opening. */
  get serving(): readonly string[] {
    return [...this.#held.keys()];
  }

  async stop(): Promise<void> {
    this.#serving = false;
    const pending = [...this.#held.values()].flatMap((set) => [...set]);
    this.#held.clear();
    for (const settled of await Promise.allSettled(pending)) {
      if (settled.status === "fulfilled") await settled.value.release();
    }
  }

  async #serve(
    port: Endpoint,
    listener: (event: MessageEvent) => void,
    queued: readonly WorkerRequest[],
    scopeId: string,
    namespace: string,
  ): Promise<void> {
    const key = weftDatabaseKey(scopeId, namespace);
    const pending = this.#pool.acquire(key, () => this.#open(key, { scopeId, namespace }), teardown);
    const held = this.#held.get(key) ?? new Set<Promise<PoolHandle<Opened>>>();
    held.add(pending);
    this.#held.set(key, held);

    let handle: PoolHandle<Opened>;
    try {
      handle = await pending;
    } catch (error) {
      held.delete(pending);
      if (held.size === 0) this.#held.delete(key);
      port.removeEventListener("message", listener);
      const message = error instanceof Error ? error.message : String(error);
      for (const request of queued) port.postMessage({ id: request.id, ok: false, error: message });
      return;
    }

    if (!this.#serving) {
      held.delete(pending);
      if (held.size === 0) this.#held.delete(key);
      await handle.release();
      port.removeEventListener("message", listener);
      const stopped = new RuntimeStoppedError("the worker is stopping");
      for (const request of queued) {
        port.postMessage({ id: request.id, ok: false, error: stopped.message, errorName: stopped.name });
      }
      return;
    }
    port.removeEventListener("message", listener);
    handle.value.shared.connect(port, queued);
  }

  async #open(key: string, identity: DatabaseIdentity): Promise<Opened> {
    const opened = await this.#options.openDatabase(identity);
    await opened.host.start();
    const shared = shareDatabase({
      host: opened.host,
      rows: opened.rows,
      artifactHash: opened.artifactHash,
      onIdle: () => void this.#releaseAll(key),
      ...(opened.setCredential === undefined ? {} : { setCredential: opened.setCredential }),
    });
    return { shared, opened };
  }

  async #releaseAll(key: string): Promise<void> {
    const held = this.#held.get(key);
    if (held === undefined) return;
    this.#held.delete(key);
    for (const pending of held) await (await pending).release();
  }
}

async function teardown(opening: Opened): Promise<void> {
  opening.shared.stop();
  await opening.opened.host.stop();
  await opening.opened.close();
}
