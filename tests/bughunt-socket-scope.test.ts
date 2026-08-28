// Bug: the relay's scope-mismatch check lives only on the HTTP handshake route, and the
// socket handshake does not carry a scope for it to check. A client whose local `scopeId`
// disagrees with its token's scope is refused 403 over HTTP and served normally over the
// socket — after which its local store holds rows from two different scopes.
//
// Rule violated: §9.30 — "No local DB file ever contains rows from two scopes." §5.1 also
// specifies the handshake as `{ scope_id, device_id, schema_hash, schema_version,
// last_server_seq }`; the socket sends three of those five.
//
// Origin: `client/socket-transport.ts:270-276` sends only `schemaHash` / `schemaVersion` /
// `lastServerSeq`. `server/relay.ts:93` holds the check —
// `if (body.scopeId !== auth.scopeId) return json({ error: "scope_mismatch" }, 403)` — and
// it is reachable only from the HTTP `/handshake` route. `server/websocket.ts`'s `#carryOut`
// never reads a scope field from the message at all.
//
// What is *not* wrong: authorization itself. Both transports derive the scope they serve
// from the token, never from the client, so neither can be talked into returning another
// scope's data, and a push from the mismatched client is still refused per-op by §5.3 step 1
// and lands in quarantine. Push, pull and snapshot deliberately omit the scope on *both*
// transports — `client/transport.ts:32-35` says so outright. The divergence is the handshake
// alone, and what it costs is the tripwire that would have caught the caller's mistake
// before the client merged another scope's rows into its own store.
//
// Reproduce:
//   pnpm test -- tests/bughunt-socket-scope.test.ts
// Shrunk counterexample: a client built for scope "shared-list" holding a token for scope
// "someone-elses-list" syncs over the socket without error and ends up holding a row whose
// `scope_id` is "someone-elses-list".
import assert from "node:assert/strict";
import { test } from "vitest";
import { deviceId, fieldName, rowId, scopeId, tableName, txnId, type FieldName, type WireValue } from "weftdb/core";
import { connectSocketTransport, httpTransport, WeftClient, type FetchLike } from "weftdb/client";
import { startRelay } from "weftdb/server/serve";
import { authContext } from "weftdb/server/relay";
import { schemaHash } from "weftdb/schema";
import { schema } from "weftdb-demo-todo/schema";

const OWNED = scopeId("someone-elses-list");
const BELIEVED = scopeId("shared-list");
const TODOS = tableName("todos");
const SCOPE_FIELD = fieldName("scope_id");
const HASH = schemaHash(schema);

// An example test rather than a property: the bug is one exact arrangement — a client whose
// local scope disagrees with its token's — and there is nothing to quantify over. Generating
// scope-id strings would vary the labels and not the shape.
test("§9.30 a scope-mismatched client is refused on both transports, and never merges a foreign row", async () => {
  const relay = await startRelay({
    host: "127.0.0.1",
    port: 0,
    tokens: new Map([
      ["token-owner", authContext("someone-elses-list", "owner")],
      ["token-mallory", authContext("someone-elses-list", "mallory")],
    ]),
    keepaliveMs: 0,
  });

  try {
    // The legitimate owner of `someone-elses-list` seeds a row.
    const owner = new WeftClient(OWNED, deviceId("owner"), schema);
    await owner.create(
      TODOS,
      rowId("todo-1"),
      { title: "private", notes: "", done: false, rank: "a0", due_at: null, auto_delete_days: null } as Record<
        FieldName,
        WireValue
      >,
      txnId("create-todo"),
    );
    await owner.syncWith(http(relay.url, "token-owner"), HASH);

    // A client that believes it is in a different scope than its token names — the ordinary
    // shape of a wiring mistake, not an attack: the token is genuine and its own.
    const overHttp = new WeftClient(BELIEVED, deviceId("mallory"), schema);
    await assert.rejects(
      () => overHttp.syncWith(http(relay.url, "token-mallory"), HASH),
      "the HTTP transport accepted a client whose scope disagrees with its token",
    );

    const overSocket = new WeftClient(BELIEVED, deviceId("mallory"), schema);
    const socket = connectSocketTransport({
      url: `${relay.url.replace(/^http/u, "ws")}/sync`,
      token: "token-mallory",
    });
    try {
      await waitFor(() => socket.connected, "the socket never connected");
      await overSocket.syncWith(socket, HASH).catch(() => undefined);

      // The rule, asserted over the outcome rather than over the handshake's shape: whatever
      // the transport did, this client's store holds only its own scope's rows.
      for (const row of overSocket.rows.values()) {
        assert.equal(
          row.scopeId,
          BELIEVED,
          `a row from ${String(row.scopeId)} reached a client whose scope is ${String(BELIEVED)}`,
        );
        assert.equal(row.fields.get(SCOPE_FIELD) ?? BELIEVED, BELIEVED, "a foreign scope_id landed in a local row");
      }
    } finally {
      socket.close();
    }
  } finally {
    await relay.close();
  }
});

async function waitFor(condition: () => boolean, message: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function http(baseUrl: string, token: string) {
  const fetchLike: FetchLike = async (input, init) => fetch(`${baseUrl}${input.replace(/^\/api/u, "")}`, init);
  return httpTransport({ baseUrl: "/api", token, fetch: fetchLike });
}
