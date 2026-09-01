/**
 * Spec configuration, entirely through the URL: the only channel a
 * Playwright test has into a page before any of its code runs.
 */

/** Branded in `core/protocol`; the fixture only ever names one. */
type ScopeIdLike = string & { readonly __brand?: unknown };

/**
 * Storage arrangement, no default. A spec must say.
 *
 * - `page`: `browserSqlite` in the page. The page owns the WebSocket, the
 *   only arrangement `page.routeWebSocket` can intercept. Two tabs are then
 *   two runtimes over one IndexedDB, not what an application should run.
 * - `shared-worker`: one runtime per origin; the worker owns the transport.
 */
export type StorageArrangement = "page" | "shared-worker";

export interface FixtureConfig {
  readonly scopeId: ScopeIdLike;
  readonly storage: StorageArrangement;
  /** §3.20's durable client retry budget. Unset leaves codegen's default (5). */
  readonly retryLimit: number | undefined;
}

/**
 * Relay URL from `VITE_RELAY_URL`. Use `127.0.0.1`, not `localhost`: the
 * relay binds literal loopback, and `localhost` resolves to `::1` first on
 * some machines.
 */
export const RELAY_URL: string = import.meta.env["VITE_RELAY_URL"] ?? "ws://127.0.0.1:8787";

/** The one static token `playwright.config.ts`'s `WEFT_TOKENS` holds. */
export const TOKEN = "dev-token";

class FixtureConfigError extends Error {}

function requiredParam(params: URLSearchParams, name: string): string {
  const raw = params.get(name);
  if (raw === null || raw.length === 0) {
    throw new FixtureConfigError(`fixture: ?${name}= is required and was not given`);
  }
  return raw;
}

function optionalRetryLimit(params: URLSearchParams): number | undefined {
  const raw = params.get("retryLimit");
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new FixtureConfigError(`fixture: ?retryLimit= is not a non-negative integer: ${raw}`);
  }
  return value;
}

/**
 * `?scope=` and `?storage=` are both required; an unrecognized `?storage=`
 * is an error. There is no fallback. A defaulted arrangement is how a
 * spec silently tests the wrong one.
 */
export function readConfig(search: string): FixtureConfig {
  const params = new URLSearchParams(search);
  const storage = requiredParam(params, "storage");
  if (storage !== "page" && storage !== "shared-worker") {
    throw new FixtureConfigError(`fixture: ?storage= must be "page" or "shared-worker", got: ${storage}`);
  }
  return {
    scopeId: requiredParam(params, "scope"),
    storage,
    retryLimit: optionalRetryLimit(params),
  };
}

/**
 * Worker script URL, with runtime options the worker cannot otherwise
 * be told. The worker constructs the runtime and the wire protocol has no
 * field for schema options, so `clientRetryLimit` cannot be sent after the
 * fact. `SharedWorker` identity is `(url, name)`, so two retry limits are
 * two workers rather than one keeping whichever tab arrived first.
 */
export function workerUrl(config: FixtureConfig): URL {
  const url = new URL("./worker.ts", import.meta.url);
  if (config.retryLimit !== undefined) url.searchParams.set("retryLimit", String(config.retryLimit));
  return url;
}

/** Worker-side parse: only what the worker itself decides. */
export function readWorkerConfig(search: string): { readonly retryLimit: number | undefined } {
  return { retryLimit: optionalRetryLimit(new URLSearchParams(search)) };
}
