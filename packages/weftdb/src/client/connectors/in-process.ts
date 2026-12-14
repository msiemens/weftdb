/**
 * Connector for caller-provided store, transport, and query. For tests or
 * non-SQLite storage; applications normally use `sqlite` or `nodeSqlite`.
 */

import { createClientProtocol } from "../../core/client/index.ts";
import type { MessageTransport } from "../../shared/transport.ts";
import type { AtomicStore } from "../persistence/index.ts";
import type { QueryContext } from "../query/index.ts";
import { ClientRuntime, platformTimers, type TimerScheduler } from "../runtime.ts";
import { localHost } from "../status.ts";
import type { Connector } from "../host.ts";
import { createLocalDebug, prepareDebugTransport } from "../debug.ts";

export interface InProcessOptions {
  readonly store: AtomicStore;
  readonly transport: MessageTransport;
  readonly query: QueryContext;
  readonly timers?: TimerScheduler;
  readonly nowMs?: () => number;
}

/**
 * One `ClientRuntime` over a caller-supplied store. The one-runtime-per-database
 * enforcement in `sqlite()` does not reach here because this connector never
 * owns a physical database and cannot tell one caller's store from another's.
 */
export function inProcess(options: InProcessOptions): Connector {
  return async (_identity, schema, openOptions) => {
    const nowMs = options.nowMs ?? (() => Date.now());
    const prepared = prepareDebugTransport(options.transport, openOptions, nowMs, schema);
    const runtime = new ClientRuntime({
      // §§7.1, 7.2: the descriptor supplies authoring codecs, digest, and ID minting.
      core: createClientProtocol({ authoring: schema }),
      store: options.store,
      transport: prepared.transport,
      ...(openOptions.online === undefined ? {} : { online: openOptions.online }),
      timers: options.timers ?? platformTimers(),
      nowMs,
      ...(openOptions.onError === undefined ? {} : { onError: openOptions.onError }),
    });
    return {
      host: localHost(
        runtime,
        schema,
        prepared.log === null ? undefined : { debug: createLocalDebug(runtime, schema, prepared.log, nowMs) },
      ),
      query: options.query,
      dispose: () => runtime.stop(),
    };
  };
}
