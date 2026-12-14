import { afterEach, expect, it } from "vitest";

import { startRelay, type RunningRelay } from "../packages/weftdb/src/relay/http/serve.ts";
import { authContext, staticTokenAuthenticator } from "../packages/weftdb/src/relay/http/handler.ts";
import type { Logger } from "../packages/weftdb/src/relay/log.ts";
import {
  CredentialRejectedError,
  SOCKET_PROTOCOL,
  SocketTransport,
  TOKEN_PROTOCOL_PREFIX,
} from "../packages/weftdb/src/client/transport/socket.ts";
import { setWeftLogger, type WeftLogEvent } from "../packages/weftdb/src/client/log.ts";
import { sqlite, websocket } from "../packages/weftdb/src/client/index.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import { asyncSqlExecutor } from "../packages/weftdb/src/shared/sql/executor.ts";
import { configureClient } from "../packages/weftdb/src/codegen/fixtures/generated/client.ts";
import { schema } from "../packages/weftdb/src/codegen/fixtures/schema.ts";

const GOOD = "laptop-token";
const BAD = "wrong-token";

const silent: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function relay(): Promise<RunningRelay> {
  const running = await startRelay({
    host: "127.0.0.1",
    port: 0,
    authenticator: staticTokenAuthenticator(new Map([[GOOD, authContext("user-1", ["user-1"])]])),
    logger: silent,
    keepaliveMs: 0,
    gcIntervalMs: 0,
  });
  cleanups.push(() => within(running.close(), 3_000, "relay.close()").catch(() => undefined));
  return running;
}

function socketUrl(running: RunningRelay): string {
  return running.url.replace("http://", "ws://");
}

async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${String(ms)}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function until(condition: () => boolean, what: string): Promise<void> {
  await within(
    (async () => {
      while (!condition()) await new Promise((resolve) => setTimeout(resolve, 10));
    })(),
    3_000,
    what,
  );
}

it("the relay closes after refusing a credential, and the socket sees 1008 with the reason", async () => {
  const running = await relay();
  const socket = new WebSocket(socketUrl(running), [SOCKET_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${BAD}`]);
  const close = await within(
    new Promise<CloseEvent>((resolve) => socket.addEventListener("close", resolve)),
    3_000,
    "the refused socket",
  );

  expect(close.code).toBe(1008);
  expect(close.reason).toMatch(/^unauthorized/u);
  await within(running.close(), 3_000, "relay.close()");
});

it("a refused credential is reported once and not dialled again until the credential changes", async () => {
  const running = await relay();
  const events: WeftLogEvent[] = [];
  setWeftLogger((event) => events.push(event));
  cleanups.push(() => setWeftLogger(null));

  let token = BAD;
  let dials = 0;
  const transport = new SocketTransport({
    url: socketUrl(running),
    token: () => token,
    WebSocket: (url, protocols) => {
      dials += 1;
      return new WebSocket(url, [...protocols]);
    },
  });
  cleanups.push(() => transport.close());

  await transport.connect().catch(() => undefined);
  await until(() => events.some((event) => event.topic === "connection"), "the rejection report");

  await expect(transport.connect()).rejects.toBeInstanceOf(CredentialRejectedError);
  await expect(transport.connect()).rejects.toBeInstanceOf(CredentialRejectedError);
  expect(dials).toBe(1);
  expect(events.filter((event) => event.level === "error").map((event) => event.message)).toEqual([
    "relay rejected the credential: code 1008 unauthorized: unknown token",
  ]);

  token = GOOD;
  await transport.connect();
  expect(dials).toBe(2);
});

it("a database opened with a refused credential reports it to onError without waiting out a request", async () => {
  const running = await relay();
  setWeftLogger(() => undefined);
  cleanups.push(() => setWeftLogger(null));

  const errors: Error[] = [];
  const client = configureClient({
    storage: sqlite({
      executor: asyncSqlExecutor(openSqliteExecutor(":memory:")),
      definition: schema,
      relay: websocket({ url: socketUrl(running) }),
    }),
    namespace: `credential-rejection-${crypto.randomUUID()}`,
  });
  const db = await client.open("user-1", { credential: () => BAD, onError: (error) => errors.push(error) });
  cleanups.push(() => db.close());

  await until(() => errors.some((error) => error instanceof CredentialRejectedError), "onError");
});
