// Bug: a sync socket is authorized once, at upgrade, and never re-checked. It keeps serving
// pushes and pulls indefinitely after its token has expired, while the HTTP surface refuses
// the identical token with 401.
//
// Rule violated: unlisted, and the design is silent on it — which is itself the finding.
// §10 rejects long-lived refresh tokens as "merely moving the cliff", i.e. token lifetimes
// are meant to actually bound access; `TESTING.md` frames the JWT suite as covering "the
// deployment's access control boundary", including validity windows. Stated as a rule and
// proposed as a new number:
//
//   §9.50  A credential's validity window bounds access on every transport. An expired token
//          buys nothing further on a connection opened while it was valid.
//
// Origin: `server/websocket.ts` calls `verify` exactly once, in `upgrade()` (~line 218), and
// `#serve` / `#carryOut` (~lines 387-471) reuse the `AuthContext` captured at attach time
// forever. `sweep()` (~lines 164-177) is ping/pong liveness only — a socket that answers
// pings stays attached, which is a different axis from whether its credential is still good.
// `server/relay.ts:130-135` re-runs `authenticate()` on every HTTP request by contrast, and
// `server/jwt.ts` checks `exp` only inside `verify`, at call time.
//
// Honest caveat, recorded because it bears on whether this is a defect or a design: the
// comment at `server/websocket.ts:382-386` states the choice deliberately — "The connection
// was authenticated once, at the upgrade, and its `AuthContext` decides the scope for
// everything that follows". Connection-scoped authorization is a defensible pattern. What
// makes it worth reporting anyway is that nothing documents the trade-off, no test pins it
// either way, and the two transports visibly disagree for identical credentials.
//
// An example test rather than a property: there is one arrangement — a connection opened
// before expiry, used after it — and nothing to quantify over. The verifier's clock is
// injected rather than slept through, so the test does not wait in real time.
//
// Reproduce:
//   pnpm test -- tests/bughunt-socket-expiry.test.ts
// Observed: after the clock passes `exp`, the HTTP handshake answers 401 while the socket
// answers a successful push on the same token.
import assert from "node:assert/strict";
import { test } from "vitest";
import { createHmac } from "node:crypto";
import { deviceId, fieldName, rowId, tableName, txnId, scopeId, type FieldName, type WireValue } from "weftdb/core";
import { connectSocketTransport, httpTransport, WeftClient, type FetchLike } from "weftdb/client";
import { startRelay } from "weftdb/server/serve";
import { claimsToContext, jwtVerifier, type JwtClaims } from "weftdb/server/jwt";
import { schemaHash } from "weftdb/schema";
import { schema } from "weftdb-demo-todo/schema";

const SECRET = "a-shared-secret-that-is-long-enough";
const SCOPE = scopeId("shared-list");
const TODOS = tableName("todos");
const HASH = schemaHash(schema);
const ISSUED = Date.parse("2026-03-01T09:00:00.000Z");
const LIFETIME_MS = 60_000;

test("§9.50 an expired token stops working on the socket, as it already does over HTTP", async () => {
  // The relay's clock, moved by hand so the test never sleeps.
  const clock = { now: ISSUED };
  const relay = await startRelay({
    host: "127.0.0.1",
    port: 0,
    tokens: new Map(),
    verifier: jwtVerifier({
      keys: () => SECRET,
      algorithms: ["HS256"],
      context: claimsToContext,
      clockToleranceSeconds: 0,
      now: () => clock.now,
    }),
    keepaliveMs: 0,
  });

  const token = hs256({
    scope: "shared-list",
    device: "laptop",
    exp: Math.floor((ISSUED + LIFETIME_MS) / 1000),
  });

  const socket = connectSocketTransport({ url: `${relay.url.replace(/^http/u, "ws")}/sync`, token });
  try {
    // Opened while the token is still good.
    await waitFor(() => socket.connected, "the socket never connected");
    const client = new WeftClient(SCOPE, deviceId("laptop"), schema);
    await client.syncWith(socket, HASH);

    // The token expires while the connection stays up.
    clock.now = ISSUED + LIFETIME_MS * 2;

    // HTTP refuses it, which establishes what this deployment means by expiry.
    const overHttp = new WeftClient(SCOPE, deviceId("laptop"), schema);
    await assert.rejects(
      () => overHttp.syncWith(http(relay.url, token), HASH),
      "the HTTP surface accepted an expired token, so this test is not measuring what it claims",
    );

    // The socket must agree. A write is the strong form: not merely reading on a dead
    // credential but changing the scope with one.
    await client.create(
      TODOS,
      rowId("todo-after-expiry"),
      {
        title: "written after expiry",
        notes: "",
        done: false,
        rank: "a0",
        due_at: null,
        auto_delete_days: null,
      } as Record<FieldName, WireValue>,
      txnId("create-after-expiry"),
    );
    await client.syncWith(socket, HASH).catch(() => undefined);

    const landed = relay.server
      .snapshot(SCOPE)
      .fields.some((record) => record.rowId === rowId("todo-after-expiry") && record.field === fieldName("title"));
    assert.equal(landed, false, "a push on an expired token was accepted over the socket");
  } finally {
    socket.close();
    await relay.close();
  }
});

function hs256(claims: JwtClaims): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const signed = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}`;
  return `${signed}.${createHmac("sha256", SECRET).update(signed).digest("base64url")}`;
}

function http(baseUrl: string, token: string) {
  const fetchLike: FetchLike = async (input, init) => fetch(`${baseUrl}${input.replace(/^\/api/u, "")}`, init);
  return httpTransport({ baseUrl: "/api", token, fetch: fetchLike });
}

async function waitFor(condition: () => boolean, message: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
