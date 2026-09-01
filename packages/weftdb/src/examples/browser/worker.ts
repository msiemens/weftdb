/**
 * SharedWorker entry: call `startWeftWorker` and nothing else.
 * Loaded as `new SharedWorker(new URL("./worker.ts", import.meta.url), {
 * type: "module" })` by `client/connectors/shared-worker.ts`.
 */
import { browserSqlite, startWeftWorker, websocket, type ScopeId } from "../../client/index.ts";
import { buildSchemaDescriptor } from "../../schema.ts";
import { schema } from "./schema.ts";

// Same `VITE_RELAY_URL` override as the page (same Vite config). Default is
// `127.0.0.1`, not `localhost`, so IPv6 `::1` resolution cannot miss it.
const RELAY_URL = import.meta.env["VITE_RELAY_URL"] ?? "ws://127.0.0.1:8787";

startWeftWorker({
  schema: (scopeId: ScopeId) => buildSchemaDescriptor(schema, { scopeId }),
  storage: browserSqlite({ definition: schema, relay: websocket({ url: RELAY_URL }) }),
  // No credential here. The worker has no session; the tab owns the token
  // and sends it (`db.refreshCredential()` → `auth` over the worker
  // transport). Last token from any tab of this origin wins.
  openOptions: {
    onError: (error) => console.error("weft worker", error),
  },
});
