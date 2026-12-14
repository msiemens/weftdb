/**
 * `startRelay` as a process. What it stores, and what a client that talked to
 * it leaves behind.
 *
 * The client runs in a child process (`relay-client-probe.ts`) so its exit is
 * an assertion. A transport nobody released keeps Node alive, which no
 * in-process test can see.
 */

import { afterEach, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { startRelay, type RunningRelay, type ServeOptions } from "../packages/weftdb/src/relay/http/serve.ts";
import { authContext, staticTokenAuthenticator } from "../packages/weftdb/src/relay/http/handler.ts";
import type { AuthContext } from "../packages/weftdb/src/core/relay/index.ts";
import type { Logger } from "../packages/weftdb/src/relay/log.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROBE = join(ROOT, "tests", "relay-client-probe.ts");
// Node 26 strips types and does not transform them, and this source uses
// parameter properties.
const TSX = fileURLToPath(import.meta.resolve("tsx/cli"));

const TOKEN = "dev-token";
const SCOPE = "scope-a";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const silent: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

async function relay(options: { readonly databasePath?: string } = {}): Promise<RunningRelay> {
  const tokens = new Map<string, AuthContext>([[TOKEN, authContext("dev-user", [SCOPE])]]);
  const serve: ServeOptions = {
    host: "127.0.0.1",
    port: 0,
    authenticator: staticTokenAuthenticator(tokens),
    logger: silent,
    keepaliveMs: 0,
    gcIntervalMs: 0,
    ...(options.databasePath === undefined ? {} : { databasePath: options.databasePath }),
  };
  const running = await startRelay(serve);
  cleanups.push(() => running.close().catch(() => undefined));
  return running;
}

function workDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "weftdb-relay-serve-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function socketUrl(running: RunningRelay): string {
  return running.url.replace("http://", "ws://");
}

interface ProbeRun {
  readonly code: number | null;
  readonly stderr: string;
}

/** Runs the probe and resolves when the process ends by itself. */
function probe(args: readonly string[], timeoutMs = 60_000): Promise<ProbeRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TSX, PROBE, ...args], { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the probe was still running after ${String(timeoutMs)}ms: ${stderr}`));
    }, timeoutMs);
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

it("a client that closes its database leaves nothing holding the process open", async () => {
  const running = await relay();
  const directory = workDirectory();

  const run = await probe(["write", socketUrl(running), join(directory, "client.db"), SCOPE, TOKEN, "exits"]);

  expect(run.stderr).toBe("");
  expect(run.code).toBe(0);
});

it("a relay given a database file still serves a client", async () => {
  const directory = workDirectory();
  const running = await relay({ databasePath: join(directory, "relay.sqlite") });

  const written = await probe(["write", socketUrl(running), join(directory, "author.db"), SCOPE, TOKEN, "kept"]);
  expect(written.code, written.stderr).toBe(0);

  const read = await probe(["read", socketUrl(running), join(directory, "reader.db"), SCOPE, TOKEN, "kept"]);
  expect(read.code, read.stderr).toBe(0);
});

it("a relay with a database file hands a scope back after a restart", async () => {
  const directory = workDirectory();
  const databasePath = join(directory, "relay.sqlite");

  const first = await relay({ databasePath });
  expect(first.storage).toBe(databasePath);
  const written = await probe(["write", socketUrl(first), join(directory, "author.db"), SCOPE, TOKEN, "kept"]);
  expect(written.code, written.stderr).toBe(0);
  await first.close();

  const second = await relay({ databasePath });
  const read = await probe(["read", socketUrl(second), join(directory, "reader.db"), SCOPE, TOKEN, "kept"]);
  expect(read.code, read.stderr).toBe(0);
});

it("a relay with no database file reports an in-memory store and forgets it on restart", async () => {
  const directory = workDirectory();

  const first = await relay();
  expect(first.storage).toBe("in-memory (nothing is persisted)");
  const written = await probe(["write", socketUrl(first), join(directory, "author.db"), SCOPE, TOKEN, "kept"]);
  expect(written.code, written.stderr).toBe(0);
  await first.close();

  const second = await relay();
  const read = await probe(["read", socketUrl(second), join(directory, "reader.db"), SCOPE, TOKEN, "kept", "4000"]);
  expect(read.code).not.toBe(0);
});

it("a relay bound to every interface reports that address, and a URL a client on this machine can reach", async () => {
  const running = await startRelay({
    host: "0.0.0.0",
    port: 0,
    authenticator: staticTokenAuthenticator(new Map()),
    logger: silent,
    keepaliveMs: 0,
    gcIntervalMs: 0,
  });
  cleanups.push(() => running.close().catch(() => undefined));
  const port = new URL(running.url).port;

  expect(running.address).toBe(`0.0.0.0:${port}`);
  expect((await fetch(`${running.url}/health`)).ok).toBe(true);
});
