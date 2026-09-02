/**
 * Worker-script entry: `startWeftWorker({ schema, storage })`.
 *
 * Router/host internals and wire types are not exported: an application
 * should not name `Endpoint` or `RowSource` to run a worker.
 *
 * `storage` is the same `Connector` passed to `configureClient`. It must
 * offer `Connection.rows`; a proxy to a worker cannot be shared and is
 * refused here.
 */
import type { Connector, OpenOptions } from "../database.ts";
import type { SchemaDescriptor } from "../schema.ts";
import type { ScopeId } from "../../core/protocol/index.ts";
import { routeDatabases } from "./router.ts";
import type { Endpoint } from "./transport.ts";

/**
 * `SharedWorkerGlobalScope` surface needed to receive connections.
 * Parameterized so tests can fake `self`.
 */
export interface WeftWorkerScope {
  onconnect: ((event: { readonly ports: readonly Endpoint[] }) => void) | null;
}

export interface StartWeftWorkerOptions {
  /**
   * Built per scope, matching `ClientConfig.schema`: `SchemaDescriptor.scopeId`
   * is part of the descriptor.
   */
  readonly schema: (scopeId: ScopeId) => SchemaDescriptor;
  /** Must offer `Connection.rows` (e.g. the SQLite connector). */
  readonly storage: Connector;
  /**
   * Applied to every database this worker opens (one `Connection` per
   * identity, shared by every tab). `credential` is the starting value; a
   * tab replaces it with `auth` (`WorkerMirror.setCredential`) because the
   * worker cannot read `localStorage`.
   */
  readonly openOptions?: OpenOptions;
  /** Defaults to the ambient `SharedWorkerGlobalScope`. Pass one from a test. */
  readonly scope?: WeftWorkerScope;
}

export interface WeftWorker {
  /** Stop every open database and detach `onconnect`. */
  stop(): Promise<void>;
}

/**
 * Wires `scope.onconnect` to a `DatabaseRouter` over `storage`. Nothing else
 * in this directory assigns `onconnect`.
 */
export function startWeftWorker(options: StartWeftWorkerOptions): WeftWorker {
  const scope = options.scope ?? (globalThis as unknown as { self?: WeftWorkerScope }).self;
  if (scope === undefined) {
    throw new Error(
      "startWeftWorker: no SharedWorkerGlobalScope is available; pass `scope` explicitly (e.g. in a test)",
    );
  }

  const configured = options.openOptions ?? {};
  const router = routeDatabases({
    openDatabase: async (identity) => {
      const schema = options.schema(identity.scopeId as ScopeId);

      // Credential owned here, not baked into `openOptions`: `database.ts`
      // re-reads `credential()` on every connect and stores no copy, so
      // replacing this accessor is a rotation. Until an `auth` arrives it
      // falls back to `startWeftWorker`'s configured token.
      let rotated: { readonly token: string | null } | null = null;
      const openOptions: OpenOptions = {
        ...configured,
        credential: () => (rotated === null ? (configured.credential?.() ?? null) : rotated.token),
      };

      const connection = await options.storage(identity, schema, openOptions);
      if (connection.rows === undefined) {
        throw new Error(
          "startWeftWorker: the connector passed as `storage` did not provide `rows`; only a connector that " +
            "owns the database directly (e.g. the SQLite connector) can be shared across tabs",
        );
      }
      return {
        host: connection.host,
        rows: connection.rows,
        schemaHash: schema.schemaHash,
        close: () => connection.dispose(),
        setCredential: async (token) => {
          const current = rotated === null ? (configured.credential?.() ?? null) : rotated.token;
          rotated = { token };
          // Reconnect only when the token actually moved. Every tab sends its
          // credential on start, so most arrivals already match; reconnecting
          // would drop the other tabs' session.
          if (token === current) return;
          // Re-reading alone does not rotate an open socket. Dropping and
          // restoring the connection forces a new one that presents the new token.
          await connection.host.setOnline(false);
          await connection.host.setOnline(true);
        },
      };
    },
  });

  scope.onconnect = (event) => {
    for (const port of event.ports) router.connect(port);
  };

  return {
    stop: async () => {
      scope.onconnect = null;
      await router.stop();
    },
  };
}
