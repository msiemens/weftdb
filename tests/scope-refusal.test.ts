import { afterEach, expect, it } from "vitest";

import { startRelay, type RunningRelay } from "../packages/weftdb/src/relay/http/serve.ts";
import { authContext, staticTokenAuthenticator } from "../packages/weftdb/src/relay/http/handler.ts";
import type { LogFields, Logger } from "../packages/weftdb/src/relay/log.ts";
import { http, ScopeForbiddenError, sqlite } from "../packages/weftdb/src/client/index.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import { asyncSqlExecutor } from "../packages/weftdb/src/shared/sql/executor.ts";
import { configureClient } from "../packages/weftdb/src/codegen/fixtures/generated/client.ts";
import { schema } from "../packages/weftdb/src/codegen/fixtures/schema.ts";

const TOKEN = "laptop-token";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function relay(warnings: LogFields[]): Promise<RunningRelay> {
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (event, fields) => {
      if (event === "scope_forbidden" && fields !== undefined) warnings.push(fields);
    },
    error: () => undefined,
  };
  const running = await startRelay({
    host: "127.0.0.1",
    port: 0,
    authenticator: staticTokenAuthenticator(new Map([[TOKEN, authContext("user-1", ["user-1"])]])),
    logger,
    keepaliveMs: 0,
    gcIntervalMs: 0,
  });
  cleanups.push(() => running.close().catch(() => undefined));
  return running;
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within 3s`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function open(running: RunningRelay, pollIntervalMs: number, handshakes: { count: number }) {
  const errors: Error[] = [];
  const client = configureClient({
    storage: sqlite({
      executor: asyncSqlExecutor(openSqliteExecutor(":memory:")),
      definition: schema,
      relay: http({
        url: running.url,
        fetch: (input, init) => {
          if (typeof init?.body === "string" && init.body.includes('"handshake_envelope"')) handshakes.count += 1;
          return fetch(input, init);
        },
      }),
      sync: { pollIntervalMs },
    }),
    namespace: `scope-refusal-${crypto.randomUUID()}`,
  });
  const db = await client.open("someone-else", { credential: () => TOKEN, onError: (error) => errors.push(error) });
  cleanups.push(() => db.close());
  return { db, errors };
}

it("a handshake for a scope the credential does not cover is refused, reported once, and logged by the relay", async () => {
  const warnings: LogFields[] = [];
  const running = await relay(warnings);
  const handshakes = { count: 0 };
  const { db, errors } = await open(running, 30_000, handshakes);

  await until(() => errors.length > 0, "the refusal reaching onError");
  expect(errors).toHaveLength(1);
  expect(errors[0]).toBeInstanceOf(ScopeForbiddenError);
  expect(errors[0]?.message).toContain("user-1 is not authorized for scope someone-else");
  expect(db.status().scopeForbidden).toBe(true);
  expect(db.status().sessionEstablished).toBe(false);
  expect(warnings).toEqual([expect.objectContaining({ detail: "user-1 is not authorized for scope someone-else" })]);

  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(handshakes.count).toBe(1);
});

it("a refused scope is asked for again once per poll interval, and reported only the first time", async () => {
  const running = await relay([]);
  const handshakes = { count: 0 };
  const { errors } = await open(running, 50, handshakes);

  await until(() => handshakes.count >= 3, "three handshakes");
  expect(errors.filter((error) => error instanceof ScopeForbiddenError)).toHaveLength(1);
});
