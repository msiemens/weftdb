/**
 * This origin's databases, and the sync sessions beside them. One
 * `SharedWorker` serves every tab, and each tab reaches it by constructing one
 * at this module's URL.
 */

import { serveDemoStorageWorker } from "weftdb-demo-shared/storage-worker";
import type { DemoWorkerScope } from "weftdb-demo-shared/relay-port";
import { schema } from "./schema.ts";

const worker = serveDemoStorageWorker({ schema });

(globalThis as unknown as DemoWorkerScope).onconnect = (event) => {
  for (const port of event.ports) worker.connect(port);
};
