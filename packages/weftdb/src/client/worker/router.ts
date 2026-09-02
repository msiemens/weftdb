/**
 * Routes tab connections to one `DatabaseHost` per `(namespace, scopeId)`,
 * shared across tabs. OPFS holds only one writer, so N tabs must not open
 * N connections.
 */
import { weftDatabaseKey, type DatabaseIdentity } from "../storage/database-key.ts";
import { shareDatabase, type SharedDatabase, type SharedDatabaseOptions } from "./database.ts";
import type { Endpoint, WorkerRequest } from "./transport.ts";

/**
 * Assembled host, row source, and optional credential sink for one identity.
 * `openDatabase` is supplied by `startWeftWorker`. `host` must not already
 * be started: this router calls `start()` once when the database is first
 * opened.
 */
export interface OpenedDatabase extends Pick<SharedDatabaseOptions, "host" | "rows" | "schemaHash" | "setCredential"> {
  /** Releases whatever `openDatabase` allocated after the host has stopped. */
  close(): Promise<void>;
}

export interface DatabaseRouterOptions {
  readonly openDatabase: (identity: DatabaseIdentity) => Promise<OpenedDatabase>;
}

export function routeDatabases(options: DatabaseRouterOptions): DatabaseRouter {
  return new DatabaseRouter(options);
}

/** Opening-or-open state for one database. */
interface OpenEntry {
  readonly opening: Promise<{ readonly shared: SharedDatabase; readonly opened: OpenedDatabase }>;
}

export class DatabaseRouter {
  readonly #options: DatabaseRouterOptions;
  readonly #entries = new Map<string, OpenEntry>();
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
    return [...this.#entries.keys()];
  }

  async stop(): Promise<void> {
    this.#serving = false;
    const opening = [...this.#entries.values()].map((entry) => entry.opening);
    this.#entries.clear();
    for (const pending of opening) await teardown(await pending);
  }

  async #serve(
    port: Endpoint,
    listener: (event: MessageEvent) => void,
    queued: readonly WorkerRequest[],
    scopeId: string,
    namespace: string,
  ): Promise<void> {
    const key = weftDatabaseKey(scopeId, namespace);
    const entry = this.#entries.get(key) ?? { opening: this.#open(key, { scopeId, namespace }) };
    this.#entries.set(key, entry);
    const { shared } = await entry.opening;
    if (!this.#serving) return;
    port.removeEventListener("message", listener);
    shared.connect(port, queued);
  }

  async #open(
    key: string,
    identity: DatabaseIdentity,
  ): Promise<{ readonly shared: SharedDatabase; readonly opened: OpenedDatabase }> {
    const opened = await this.#options.openDatabase(identity);
    await opened.host.start();
    const shared = shareDatabase({
      host: opened.host,
      rows: opened.rows,
      schemaHash: opened.schemaHash,
      onIdle: () => void this.#release(key),
      ...(opened.setCredential === undefined ? {} : { setCredential: opened.setCredential }),
    });
    return { shared, opened };
  }

  async #release(key: string): Promise<void> {
    const entry = this.#entries.get(key);
    if (entry === undefined) return;
    this.#entries.delete(key);
    await teardown(await entry.opening);
  }
}

async function teardown(opening: { readonly shared: SharedDatabase; readonly opened: OpenedDatabase }): Promise<void> {
  opening.shared.stop();
  await opening.opened.host.stop();
  await opening.opened.close();
}
