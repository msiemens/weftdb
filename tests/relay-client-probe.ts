/**
 * Child process for `relay-serve.test.ts`. Opens a real `WeftDatabase` over a
 * WebSocket, does one thing, and closes it.
 *
 * Nothing here calls `process.exit`. The exit code is what Node decides once
 * the last handle is released, which is what makes a leaked transport or an
 * unreleased SQLite connection visible from the outside.
 *
 * ```
 * node tests/relay-client-probe.ts <write|read> <relayUrl> <dbFile> <scope> <token> <title> [timeoutMs]
 * ```
 */

import { configureClient, websocket, type WeftDatabase } from "../packages/weftdb/src/client/index.ts";
import { nodeSqlite } from "../packages/weftdb/src/client/storage/node.ts";
import { defineSchema, S } from "../packages/weftdb/src/schema.ts";
import { buildSchemaDescriptor } from "../packages/weftdb/src/codegen/runtime.ts";
import type { FieldName } from "../packages/weftdb/src/core/protocol/index.ts";

const probeSchema = defineSchema({
  notes: S.collection({
    title: S.string(),
  }),
});

type Shape = { readonly notes: { readonly row: { readonly title: string } } };

const TITLE_FIELD = "title" as FieldName;

const [mode, url, file, scopeId, token, title, timeout] = process.argv.slice(2);
const timeoutMs = timeout === undefined ? 20_000 : Number(timeout);

if (
  (mode !== "write" && mode !== "read") ||
  url === undefined ||
  file === undefined ||
  scopeId === undefined ||
  token === undefined ||
  title === undefined
) {
  throw new Error("usage: relay-client-probe.ts <write|read> <relayUrl> <dbFile> <scope> <token> <title>");
}

const client = configureClient<Shape>({
  schema: (scope) => buildSchemaDescriptor(probeSchema, { scopeId: scope }),
  storage: nodeSqlite({ file, definition: probeSchema, relay: websocket({ url }) }),
  namespace: file,
});

const db = await client.open(scopeId, { credential: () => token });
await db.start();
await until(db, () => db.status().sessionEstablished && !db.status().resyncRequired);

if (mode === "write") {
  await db.create("notes", { title });
  await until(db, () => db.status().pendingIntentCount === 0 && db.status().outstandingPhases.length === 0);
} else {
  await until(db, () => holdsTitle(db, title));
}

await db.close();

function holdsTitle(open: WeftDatabase<Shape>, wanted: string): boolean {
  for (const row of open.query.rows.values()) {
    if (row.fields.get(TITLE_FIELD) === wanted) return true;
  }
  return false;
}

async function until(open: WeftDatabase<Shape>, check: () => boolean): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) {
      await open.close();
      throw new Error(`relay-client-probe: ${mode} gave up after ${String(timeoutMs)}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
