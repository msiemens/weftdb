/**
 * Fixture SharedWorker entry (`?storage=shared-worker`).
 * Calls `startWeftWorker`. The credential is hardcoded because this suite
 * has one static token; a tab can still send a fresh one via `auth`.
 *
 * The retry limit arrives through this worker's own URL: the wire
 * protocol has no field for schema options (see `config.ts`'s `workerUrl`).
 */
import {
  browserSqlite,
  startWeftWorker,
  websocket,
  type ScopeId,
} from "../../../../packages/weftdb/src/client/index.ts";
import { buildSchemaDescriptor } from "../../../../packages/weftdb/src/schema.ts";
import { RELAY_URL, TOKEN, readWorkerConfig } from "./config.ts";
import { schema } from "./schema.ts";

const { retryLimit } = readWorkerConfig(self.location.search);

startWeftWorker({
  schema: (scopeId: ScopeId) =>
    buildSchemaDescriptor(schema, {
      scopeId,
      ...(retryLimit === undefined ? {} : { clientRetryLimit: retryLimit }),
    }),
  // Leave `name` unset so each `(namespace, scopeId)` gets its own
  // database. A worker opens several, and they would otherwise collide
  // on `_weft_client_doc`'s singleton row.
  storage: browserSqlite({ definition: schema, relay: websocket({ url: RELAY_URL }) }),
  openOptions: {
    credential: () => TOKEN,
    debug: true,
    onError: (error) => {
      console.error("weft worker", error);
    },
  },
});
