/**
 * Tab-side SharedWorker connector: joins a worker running `startWeftWorker`
 * and returns a `Connection` over `WorkerMirror`.
 *
 * Owns no database: `Connection.rows` is undefined because a tab has no
 * executor. `worker/index.ts` exports only `startWeftWorker`, so this file
 * imports `WorkerMirror` from `worker/mirror.ts` directly.
 *
 * The browser routes tabs that name the same `url` (and `name`) to one
 * worker; `DatabaseRouter` then multiplexes `(namespace, scopeId)`.
 */
import type { Connector } from "../database.ts";
import { WorkerMirror, type WorkerMirrorOptions } from "../worker/mirror.ts";
import type { Endpoint } from "../worker/transport.ts";

export interface SharedWorkerConnectorOptions {
  /** The worker script, typically `new URL("./worker.ts", import.meta.url)`. */
  readonly url: string | URL;
  /**
   * `SharedWorker` identity alongside `url`. Tabs that name the same `url`
   * but a different `name` get two workers. Omit unless running more than
   * one worker from one script.
   */
  readonly name?: string;
  /**
   * Defaults to `"module"`: `startWeftWorker` is an ES module, and
   * `SharedWorker`'s platform default is `"classic"`.
   */
  readonly workerType?: "module" | "classic";
  readonly deadlineMs?: WorkerMirrorOptions["deadlineMs"];
}

/**
 * ```ts
 * export const client = configureClient({
 *   storage: sharedWorker({ url: new URL("./worker.ts", import.meta.url) }),
 * });
 * ```
 */
export function sharedWorker(options: SharedWorkerConnectorOptions): Connector {
  return (identity, schema, openOptions) => {
    const worker = new SharedWorker(options.url, {
      type: options.workerType ?? "module",
      ...(options.name === undefined ? {} : { name: options.name }),
    });
    return workerEndpoint({
      endpoint: worker.port,
      ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
    })(identity, schema, openOptions);
  };
}

/** One end of the tab-to-worker connection. A browser `MessagePort` is one. */
export type WorkerEndpoint = Endpoint;

export interface WorkerEndpointConnectorOptions {
  /**
   * A port already connected to a worker running `startWeftWorker`.
   *
   * `sharedWorker` constructs the worker and takes its port. This takes the
   * port instead, for a deployment that owns its own worker lifetime and for a
   * test driving the assembly where `SharedWorker` does not exist.
   */
  readonly endpoint: WorkerEndpoint;
  readonly deadlineMs?: WorkerMirrorOptions["deadlineMs"];
}

/**
 * ```ts
 * const client = configureClient({
 *   storage: workerEndpoint({ endpoint: myWorker.port }),
 * });
 * ```
 */
export function workerEndpoint(options: WorkerEndpointConnectorOptions): Connector {
  // `onError` is per `open()`, matching `sqlite()`: a construction-time
  // option here would silently drop the caller's handler.
  return (identity, schema, openOptions) => {
    const mirror = new WorkerMirror({
      endpoint: options.endpoint,
      namespace: identity.namespace,
      scopeId: identity.scopeId,
      schemaHash: schema.schemaHash,
      ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
      ...(openOptions.onError === undefined ? {} : { onError: openOptions.onError }),
    });
    return Promise.resolve({
      host: mirror,
      query: mirror,
      rows: undefined,
      dispose: async () => {
        mirror.dispose();
        options.endpoint.close?.();
      },
    });
  };
}
