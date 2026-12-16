/**
 * Relay process entry: Node ↔ `Request`/`Response` adaptation, CLI/env
 * configuration, and a `RelayRuntime` composed with the HTTP handler and
 * socket hub.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  createRelayProtocol,
  DEFAULT_RELAY_LIMITS,
  type AuthContext,
  type RelayConfig,
} from "../../core/relay/index.ts";
import type { Epoch, ScopeId, SessionId } from "../../core/protocol/index.ts";
import { digestCanonicalBytes } from "../../shared/codec/digest.ts";
import { parseRowUid } from "../../shared/codec/row-uid.ts";
import type { LinearizableStore } from "../persistence/index.ts";
import { RelayRuntime, type Authenticator, type SessionIdMinter } from "../runtime.ts";
import { authContext, createRelayHttpHandler, staticTokenAuthenticator } from "./handler.ts";
import { RelaySocketHub } from "../socket/hub.ts";
import { claimsToAuthContext, jwtAuthenticator, type JwtAlgorithm, type JwtAuthenticatorOptions } from "../auth/jwt.ts";
import { emptyRelayState } from "../persistence/state.ts";
import { InMemoryLinearizableStore } from "../persistence/in-memory.ts";
import { installRelaySchema, SqliteRelayStore } from "../persistence/sqlite.ts";
import { describeError, stderrLogger, type Logger } from "../log.ts";

// ===========================================================================
// Node ↔ Request/Response adaptation
// ===========================================================================

export function createRequestListener(
  handler: (request: Request) => Promise<Response>,
  logger: Logger = stderrLogger,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (incoming, outgoing) => {
    void (async () => {
      try {
        const response = await handler(await toRequest(incoming));
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) {
        const tooLarge = error instanceof BodyTooLarge;
        logger.warn("request_rejected", {
          reason: tooLarge ? "payload_too_large" : "bad_request",
          detail: describeError(error),
        });
        outgoing.writeHead(tooLarge ? 413 : 400, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ error: tooLarge ? "payload_too_large" : "bad_request" }));
      }
    })();
  };
}

export type { Logger } from "../log.ts";
export { RelaySocketHub } from "../socket/hub.ts";

/** Matches `relay/socket/frames.ts` `MAX_PAYLOAD_BYTES`. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

class BodyTooLarge extends Error {
  constructor() {
    super(`request body exceeds ${MAX_BODY_BYTES} bytes`);
  }
}

async function toRequest(incoming: IncomingMessage): Promise<Request> {
  const url = new URL(incoming.url ?? "/", `http://${incoming.headers.host ?? "localhost"}`);
  const method = incoming.method ?? "GET";
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
  }
  if (method === "GET" || method === "HEAD") return new Request(url, { method, headers });
  const declared = Number(headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new BodyTooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming) {
    const buffer = Buffer.from(chunk as Buffer);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(buffer);
  }
  return new Request(url, { method, headers, body: Buffer.concat(chunks) });
}

/** Answers `/health` before authentication. */
export function withHealthCheck(
  handler: (request: Request) => Promise<Response>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (new URL(request.url).pathname === "/health") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return handler(request);
  };
}

function boundAddressOf(http: Server, host: string): string {
  const address = http.address();
  const shown = host.includes(":") ? `[${host}]` : host;
  if (address === null || typeof address === "string") return shown;
  return `${shown}:${address.port}`;
}

function addressOf(http: Server, host: string): string {
  const address = http.address();
  if (address === null || typeof address === "string") return `http://${host}`;
  return `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${address.port}`;
}

// ===========================================================================
// Composing and starting the relay
// ===========================================================================

export interface ServeOptions {
  readonly host: string;
  readonly port: number;
  readonly authenticator: Authenticator<string>;
  /** Wins over `databasePath`. Defaults to a process-local in-memory store. */
  readonly store?: LinearizableStore;
  /**
   * SQLite file backing the store. Unset or empty keeps the in-memory store,
   * which loses every scope on restart.
   */
  readonly databasePath?: string;
  /** Socket keepalive interval in ms; 0 disables. */
  readonly keepaliveMs?: number;
  /** Tombstone-GC offer interval in ms; 0 disables. */
  readonly gcIntervalMs?: number;
  /** Startup-log label. `serveOptionsFromEnv` sets it; omitted logs as "custom". */
  readonly authMode?: string;
  /** Defaults to `stderrLogger`. Never given a token, credential, or field value. */
  readonly logger?: Logger;
  readonly nowMs?: () => number;
}

export interface RunningRelay {
  readonly url: string;
  readonly address: string;
  /** What the startup line reports as this relay's storage. */
  readonly storage: string;
  readonly runtime: RelayRuntime<string>;
  readonly sockets: RelaySocketHub;
  close(): Promise<void>;
}

const relayConfig: RelayConfig = {
  limits: DEFAULT_RELAY_LIMITS,
  digest: digestCanonicalBytes,
  parseRowUid,
  // Fresh UUID. Deriving from the scope id would reuse an old
  // incarnation. §5.16 makes an epoch an incarnation claim, so a
  // purged-then-recreated scope must not present its old epoch.
  mintEpoch: () => `epoch:${randomUUID()}` as Epoch,
};

/** Default interval for the tombstone-GC sweep (24 hours). */
export const DEFAULT_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Storage description in the startup line when nothing is written to disk. */
export const IN_MEMORY_STORAGE = "in-memory (nothing is persisted)";

interface OpenedStore {
  readonly store: LinearizableStore;
  readonly storage: string;
  readonly close: () => void;
}

async function openStore(options: ServeOptions): Promise<OpenedStore> {
  const noop = (): void => undefined;
  if (options.store !== undefined) {
    return { store: options.store, storage: "external", close: noop };
  }
  const path = options.databasePath?.trim() ?? "";
  if (path.length === 0) {
    return { store: new InMemoryLinearizableStore(emptyRelayState()), storage: IN_MEMORY_STORAGE, close: noop };
  }
  const { openSqliteExecutor } = await import("../storage/node-sqlite.ts");
  const executor = openSqliteExecutor(path);
  try {
    installRelaySchema(executor);
    return { store: new SqliteRelayStore(executor), storage: path, close: () => executor.close() };
  } catch (error) {
    executor.close();
    throw error;
  }
}

export async function startRelay(options: ServeOptions): Promise<RunningRelay> {
  const logger = options.logger ?? stderrLogger;
  const opened = await openStore(options);
  const store = opened.store;
  const nowMs = options.nowMs ?? Date.now;
  const sessions: SessionIdMinter = { mint: () => randomUUID() as SessionId };

  // The hub is what holds connections, and it needs the runtime to build, so
  // §5.22 is bound late rather than by constructing either one twice.
  const runtime = new RelayRuntime<string>({
    core: createRelayProtocol(relayConfig),
    store,
    authenticator: options.authenticator,
    sessions,
    nowMs,
    onAdvance: (scopeId, mover) => sockets.notifyAdvance(scopeId, mover),
  });

  const sockets = new RelaySocketHub({
    runtime,
    authenticator: options.authenticator,
    logger,
    ...(options.keepaliveMs === undefined ? {} : { keepaliveMs: options.keepaliveMs }),
  });

  const gcTimer = startGcTimer(runtime, store, options.gcIntervalMs, logger);

  const http = createServer(
    createRequestListener(withHealthCheck(createRelayHttpHandler(runtime, { logger })), logger),
  );
  http.on("upgrade", (request, socket, head) => {
    void sockets.upgrade(request, socket, head);
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error): void => {
        http.close();
        reject(error);
      };
      http.once("error", failed);
      http.listen(options.port, options.host, () => {
        http.removeListener("error", failed);
        resolve();
      });
    });
  } catch (error) {
    if (gcTimer !== undefined) clearInterval(gcTimer);
    opened.close();
    throw error;
  }

  const url = addressOf(http, options.host);
  const address = boundAddressOf(http, options.host);
  logger.info("relay_started", {
    address,
    storage: opened.storage,
    authMode: options.authMode ?? "custom",
  });

  return {
    url,
    address,
    storage: opened.storage,
    runtime,
    sockets,
    close: async () => {
      if (gcTimer !== undefined) clearInterval(gcTimer);
      sockets.close();
      await new Promise<void>((resolve, reject) => http.close((error) => (error ? reject(error) : resolve())));
      opened.close();
      logger.info("relay_stopped", { address });
    },
  };
}

/**
 * Offers every known scope a §6.8 GC sweep. The core decides eligibility;
 * this only decides how often to ask.
 */
function startGcTimer(
  runtime: RelayRuntime<string>,
  store: LinearizableStore,
  intervalMs: number | undefined,
  logger: Logger,
): ReturnType<typeof setInterval> | undefined {
  const interval = intervalMs ?? DEFAULT_GC_INTERVAL_MS;
  if (interval <= 0) return undefined;
  const timer = setInterval(() => {
    void store
      .readSnapshot((state) => Object.keys(state.scopes) as ScopeId[])
      .then((scopeIds) =>
        Promise.all(
          scopeIds.map((scopeId) =>
            runtime.gc(scopeId).catch((error: unknown) => {
              // Log per-scope failures; swallowing them hid a permanently broken sweep.
              logger.error("gc_sweep_failed", { scopeId, error: describeError(error) });
            }),
          ),
        ),
      )
      .catch((error: unknown) => {
        logger.error("gc_sweep_failed", { error: describeError(error) });
      });
  }, interval);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

// ===========================================================================
// CLI / environment configuration
// ===========================================================================

type ConfigResult =
  { readonly ok: true; readonly options: ServeOptions } | { readonly ok: false; readonly errors: readonly string[] };

function splitLimited(value: string, separator: string, limit: number): string[] {
  const parts: string[] = [];
  let rest = value;
  while (parts.length < limit - 1) {
    const at = rest.indexOf(separator);
    if (at === -1) break;
    parts.push(rest.slice(0, at));
    rest = rest.slice(at + separator.length);
  }
  parts.push(rest);
  return parts;
}

/**
 * Static-token format: `token:subject:scope1|scope2|...`. Pipes separate
 * scopes because commas already separate table entries. The scope segment
 * runs to the end of the entry, so it may itself contain a colon; only the
 * first two colons are treated as field separators.
 */
export function serveOptionsFromEnv(env: Readonly<Record<string, string | undefined>>): ConfigResult {
  const errors: string[] = [];
  const port = Number(env["WEFT_PORT"] ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) errors.push(`WEFT_PORT is not a port: ${env["WEFT_PORT"]}`);

  const keepaliveMs = numberFromEnv(env, "WEFT_KEEPALIVE_MS", errors);
  const gcIntervalMs = numberFromEnv(env, "WEFT_GC_INTERVAL_MS", errors);

  const jwt = jwtConfigFromEnv(env, errors);
  const tokens = new Map<string, AuthContext>();
  const raw = env["WEFT_TOKENS"]?.trim() ?? "";
  if (jwt.kind !== "absent" && raw.length > 0) {
    errors.push("WEFT_TOKENS and WEFT_JWT_* are both set; use one or the other");
  } else if (jwt.kind !== "absent") {
    // JWT configured; static token table is optional.
  } else if (raw.length === 0) {
    errors.push("WEFT_TOKENS is required, as `token:subject:scope1|scope2` entries separated by commas");
    errors.push("or configure WEFT_JWT_ALGORITHMS with WEFT_JWT_SECRET or WEFT_JWT_PUBLIC_KEY");
  } else {
    for (const entry of raw
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0)) {
      const [token, subject, scopeList] = splitLimited(entry, ":", 3);
      if (!token || !subject) {
        errors.push(`WEFT_TOKENS entry is not token:subject:scope1|scope2: ${entry}`);
        continue;
      }
      const scopes = (scopeList ?? "").split("|").filter((value) => value.length > 0);
      tokens.set(token, authContext(subject, scopes));
    }
    if (tokens.size === 0 && errors.length === 0) errors.push("WEFT_TOKENS held no usable entries");
  }

  if (errors.length > 0) return { ok: false, errors };
  const databasePath = env["WEFT_DB"]?.trim() ?? "";
  return {
    ok: true,
    options: {
      host: env["WEFT_HOST"]?.trim() || "127.0.0.1",
      port,
      authenticator: jwt.kind === "configured" ? jwtAuthenticator(jwt.options) : staticTokenAuthenticator(tokens),
      authMode: jwt.kind === "configured" ? "jwt" : "static-token",
      ...(databasePath.length === 0 ? {} : { databasePath }),
      ...(keepaliveMs === undefined ? {} : { keepaliveMs }),
      ...(gcIntervalMs === undefined ? {} : { gcIntervalMs }),
    },
  };
}

function numberFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  errors: string[],
): number | undefined {
  const raw = env[name]?.trim();
  if (raw === undefined || raw.length === 0) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    errors.push(`${name} is not a duration in milliseconds: ${raw}`);
    return undefined;
  }
  return value;
}

type JwtConfig =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "configured"; readonly options: JwtAuthenticatorOptions };

function jwtConfigFromEnv(env: Readonly<Record<string, string | undefined>>, errors: string[]): JwtConfig {
  const algorithms = (env["WEFT_JWT_ALGORITHMS"]?.trim() ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  const secret = emptyToUndefined(env["WEFT_JWT_SECRET"]?.trim());
  const publicKey = emptyToUndefined(env["WEFT_JWT_PUBLIC_KEY"]?.trim());
  const subjectScopesRaw = env["WEFT_JWT_SUBJECT_SCOPES"]?.trim() ?? "";
  if (algorithms.length === 0 && secret === undefined && publicKey === undefined && subjectScopesRaw.length === 0) {
    return { kind: "absent" };
  }
  const errorsBefore = errors.length;
  const subjectScopes = subjectScopesFromEnv(subjectScopesRaw, errors);

  if (algorithms.length === 0) {
    errors.push("WEFT_JWT_ALGORITHMS is required when a JWT key is set, e.g. RS256 or HS256");
  }
  for (const algorithm of algorithms) {
    if (!ALLOWED_JWT_ALGORITHMS.includes(algorithm as JwtAlgorithm)) {
      errors.push(`WEFT_JWT_ALGORITHMS names an algorithm this server cannot verify: ${algorithm}`);
    }
  }
  if (secret === undefined && publicKey === undefined) {
    errors.push("set WEFT_JWT_SECRET for HMAC algorithms, or WEFT_JWT_PUBLIC_KEY for the rest");
  }
  if (secret !== undefined && publicKey !== undefined) {
    errors.push("WEFT_JWT_SECRET and WEFT_JWT_PUBLIC_KEY are both set; use one or the other");
  }
  const symmetric = algorithms.some((algorithm) => algorithm.startsWith("HS"));
  if (symmetric && algorithms.some((algorithm) => !algorithm.startsWith("HS"))) {
    errors.push("WEFT_JWT_ALGORITHMS mixes HMAC and public-key algorithms; one key cannot verify both");
  }
  if (symmetric && publicKey !== undefined) {
    errors.push("an HMAC algorithm needs WEFT_JWT_SECRET, not WEFT_JWT_PUBLIC_KEY");
  }
  if (!symmetric && algorithms.length > 0 && secret !== undefined) {
    errors.push("a public-key algorithm needs WEFT_JWT_PUBLIC_KEY, not WEFT_JWT_SECRET");
  }
  const requiredSecretBytes = Math.max(
    0,
    ...algorithms.filter((algorithm) => algorithm.startsWith("HS")).map(hmacKeyBytes),
  );
  if (secret !== undefined && Buffer.byteLength(secret, "utf8") < requiredSecretBytes) {
    errors.push(`WEFT_JWT_SECRET must be at least ${requiredSecretBytes} bytes for ${algorithms.join(", ")}`);
  }
  if (errors.length > errorsBefore) return { kind: "invalid" };

  const key = secret ?? publicKey ?? "";
  const issuer = env["WEFT_JWT_ISSUER"]?.trim();
  const audience = env["WEFT_JWT_AUDIENCE"]?.trim();
  return {
    kind: "configured",
    options: {
      keys: () => key,
      algorithms: algorithms as JwtAlgorithm[],
      ...(issuer === undefined || issuer.length === 0 ? {} : { issuer }),
      ...(audience === undefined || audience.length === 0 ? {} : { audience }),
      ...(subjectScopes.size === 0
        ? {}
        : {
            context: (claims) =>
              (claims.sub === undefined ? undefined : subjectScopes.get(claims.sub)) ?? claimsToAuthContext(claims),
          }),
    },
  };
}

/** `subject:scope1|scope2` entries separated by commas, the subject half of `WEFT_TOKENS`. */
function subjectScopesFromEnv(raw: string, errors: string[]): ReadonlyMap<string, AuthContext> {
  const contexts = new Map<string, AuthContext>();
  for (const entry of raw
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0)) {
    const [subject, scopeList] = splitLimited(entry, ":", 2);
    if (!subject || scopeList === undefined) {
      errors.push(`WEFT_JWT_SUBJECT_SCOPES entry is not subject:scope1|scope2: ${entry}`);
      continue;
    }
    contexts.set(
      subject,
      authContext(
        subject,
        scopeList.split("|").filter((value) => value.length > 0),
      ),
    );
  }
  return contexts;
}

const ALLOWED_JWT_ALGORITHMS: readonly JwtAlgorithm[] = [
  "HS256",
  "HS384",
  "HS512",
  "RS256",
  "RS384",
  "RS512",
  "ES256",
  "ES384",
];

function hmacKeyBytes(algorithm: string): number {
  return algorithm === "HS512" ? 64 : algorithm === "HS384" ? 48 : 32;
}

function emptyToUndefined(value: string | undefined): string | undefined {
  return value === undefined || value.length === 0 ? undefined : value;
}

/** File-mounted tokens/keys override the environment. */
export async function resolveTokenSource(
  env: Readonly<Record<string, string | undefined>>,
  readTokenFile: (path: string) => Promise<string>,
): Promise<Readonly<Record<string, string | undefined>>> {
  let resolved = env;
  const tokensPath = env["WEFT_TOKENS_FILE"]?.trim();
  if (tokensPath !== undefined && tokensPath.length > 0) {
    resolved = { ...resolved, WEFT_TOKENS: (await readTokenFile(tokensPath)).replaceAll(/\s+/gu, ",") };
  }
  const keyPath = env["WEFT_JWT_PUBLIC_KEY_FILE"]?.trim();
  if (keyPath !== undefined && keyPath.length > 0) {
    resolved = { ...resolved, WEFT_JWT_PUBLIC_KEY: await readTokenFile(keyPath) };
  }
  const secretPath = env["WEFT_JWT_SECRET_FILE"]?.trim();
  if (secretPath !== undefined && secretPath.length > 0) {
    resolved = { ...resolved, WEFT_JWT_SECRET: (await readTokenFile(secretPath)).trim() };
  }
  const subjectScopesPath = env["WEFT_JWT_SUBJECT_SCOPES_FILE"]?.trim();
  if (subjectScopesPath !== undefined && subjectScopesPath.length > 0) {
    resolved = {
      ...resolved,
      WEFT_JWT_SUBJECT_SCOPES: (await readTokenFile(subjectScopesPath)).replaceAll(/\s+/gu, ","),
    };
  }
  return resolved;
}

/** CLI flags override the corresponding environment variables. */
export function envFromArgv(argv: readonly string[]): Readonly<Record<string, string>> {
  const overrides: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (!argument.startsWith("--")) continue;
    const separator = argument.indexOf("=");
    const name = separator < 0 ? argument.slice(2) : argument.slice(2, separator);
    const variable = FLAGS[name];
    if (variable === undefined) continue;
    const value = separator < 0 ? argv[index + 1] : argument.slice(separator + 1);
    if (value === undefined || value.startsWith("--")) continue;
    if (separator < 0) index += 1;
    overrides[variable] = value;
  }
  return overrides;
}

const FLAGS: Readonly<Record<string, string>> = {
  host: "WEFT_HOST",
  port: "WEFT_PORT",
  db: "WEFT_DB",
  tokens: "WEFT_TOKENS",
  "tokens-file": "WEFT_TOKENS_FILE",
  "jwt-algorithms": "WEFT_JWT_ALGORITHMS",
  "jwt-secret": "WEFT_JWT_SECRET",
  "jwt-secret-file": "WEFT_JWT_SECRET_FILE",
  "jwt-public-key": "WEFT_JWT_PUBLIC_KEY",
  "jwt-public-key-file": "WEFT_JWT_PUBLIC_KEY_FILE",
  "jwt-issuer": "WEFT_JWT_ISSUER",
  "jwt-audience": "WEFT_JWT_AUDIENCE",
  "jwt-subject-scopes": "WEFT_JWT_SUBJECT_SCOPES",
  "jwt-subject-scopes-file": "WEFT_JWT_SUBJECT_SCOPES_FILE",
  "keepalive-ms": "WEFT_KEEPALIVE_MS",
  "gc-interval-ms": "WEFT_GC_INTERVAL_MS",
};

export const USAGE = `weft relay - the Weft sync relay

  --host <address>              default 127.0.0.1
  --port <number>                default 8787
  --db <path>                   SQLite file holding relay state
  --keepalive-ms <number>       socket ping interval; default 30s, 0 disables it

Authentication accepts listed tokens or verified signed tokens, not both.

  --tokens <entries>            token:subject:scope1|scope2, separated by commas
  --tokens-file <path>          the same, read from a mounted secret
  --jwt-algorithms <list>       e.g. RS256; the token never chooses
  --jwt-secret <value>          for HS*, or --jwt-secret-file <path>
  --jwt-public-key <pem>        for RS*/ES*, or --jwt-public-key-file <path>
  --jwt-issuer <value>          required 'iss', if set
  --jwt-audience <value>        required 'aud', if set
  --jwt-subject-scopes <list>   subject:scope1|scope2, separated by commas; a listed
                                subject gets these scopes, any other the token's own
  --jwt-subject-scopes-file <path>  the same, read from a mounted file

Tombstone GC runs periodically for every scope the store currently knows about.

  --gc-interval-ms <number>     default 24 hours, 0 turns it off

Without --db the store is in memory, and every scope is gone on restart.
Every flag has an environment variable of the same name (WEFT_PORT, WEFT_JWT_ISSUER, …), which
is what a container image would be configured with. A flag wins over the environment.
`;

export async function main(
  env: Readonly<Record<string, string | undefined>> = process.env,
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return;
  }
  const configured = { ...env, ...envFromArgv(argv) };
  const source = await resolveTokenSource(configured, async (path) =>
    (await import("node:fs/promises")).readFile(path, "utf8"),
  ).catch((error: unknown) => {
    process.stderr.write(
      `weft relay: could not read a configured file: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return configured;
  });
  const config = serveOptionsFromEnv(source);
  if (!config.ok) {
    for (const error of config.errors) process.stderr.write(`weft relay: ${error}\n`);
    process.exitCode = 1;
    return;
  }
  const running = await startRelay(config.options).catch((error: unknown) => {
    process.stderr.write(`weft relay: could not start: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return undefined;
  });
  if (running === undefined) return;
  process.stdout.write(`weft relay: listening on ${running.address}, storage ${running.storage}\n`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void running.close().then(() => process.exit(0));
    });
  }
}
