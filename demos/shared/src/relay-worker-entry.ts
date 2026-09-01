/**
 * The relay worker's front door, and the whole of what its `SharedWorker`
 * script has to say.
 *
 * A module of its own because a `SharedWorker` is identified by its script
 * URL. Every tab constructing one from this URL reaches the same worker, which
 * is what lets the relay be one server for the origin. A blob URL would be a
 * different URL per tab and so a different relay per tab, which is no relay.
 *
 * A demo ships it as its own module:
 *
 * ```ts title="src/relay-worker.ts"
 * import "weftdb-demo-shared/relay-worker-entry";
 * ```
 */

import { serveDemoRelay } from "./relay-worker.ts";
import type { DemoWorkerScope } from "./relay-port.ts";

const relay = serveDemoRelay();

(globalThis as unknown as DemoWorkerScope).onconnect = (event) => {
  for (const port of event.ports) relay.connect(port);
};

export { relay };
