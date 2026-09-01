/**
 * HTTP adapter: one POST is one `ClientEnvelope`. The response body is
 * whatever `RelayResponseSink.send` collected for this request's `clientId`.
 */

import { randomUUID } from "node:crypto";
import type { AuthContext } from "../../core/relay/index.ts";
import type { ClientEnvelope, ClientId, RelayEnvelope, ScopeId } from "../../core/protocol/index.ts";
import type { Authenticator, RelayResponseSink, RelayRuntime } from "../runtime.ts";
import { AuthenticationError } from "../auth/jwt.ts";
import { fromWireJson, toWireJson } from "../../shared/codec/envelope-json.ts";
import { stderrLogger, type Logger } from "../log.ts";

// Re-exported so the socket hub can use the shared codec without importing `shared/codec`.
export { fromWireJson, toWireJson };

/**
 * Checks `kind` and `requestId` only. The core rejects malformed operation
 * content (`malformed_op`, etc.); this keeps garbage out of `RelayRuntime.handle`.
 */
export function decodeClientEnvelope(body: unknown): ClientEnvelope {
  const decoded = fromWireJson(body);
  if (decoded === null || typeof decoded !== "object") throw new Error("request body is not an envelope object");
  const kind = (decoded as { readonly kind?: unknown }).kind;
  if (kind !== "handshake_envelope" && kind !== "session_envelope") {
    throw new Error(`unknown envelope kind: ${String(kind)}`);
  }
  if (typeof (decoded as { readonly requestId?: unknown }).requestId !== "string") {
    throw new Error("envelope is missing requestId");
  }
  return decoded as ClientEnvelope;
}

export function bearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  return header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
}

export function staticTokenAuthenticator(tokens: ReadonlyMap<string, AuthContext>): Authenticator<string> {
  return {
    async authenticate(token: string): Promise<AuthContext> {
      const context = tokens.get(token);
      if (context === undefined) throw new AuthenticationError("unknown token");
      return context;
    },
  };
}

export function authContext(subject: string, scopes: readonly string[]): AuthContext {
  return { subject, authorizedScopes: new Set(scopes as ScopeId[]) };
}

/**
 * Best-effort scope for diagnostics. `decodeClientEnvelope` only checks
 * `kind`/`requestId`, so this must not throw: it runs before `handle` and
 * outside any `try`/`catch`.
 */
export function envelopeScope(envelope: ClientEnvelope): ScopeId | undefined {
  return envelope.kind === "handshake_envelope" ? envelope.body?.scopeId : envelope.scopeId;
}

/**
 * Safe-to-log outcome for a `RelayEnvelope`: disposition, receipt kind, or
 * status/code. Never field values or canonical bytes.
 */
export function responseOutcome(envelope: RelayEnvelope): string {
  if (envelope.kind === "handshake_envelope") return envelope.body.disposition;
  // §5.22 is relay-initiated, so it is never a response to a request; HTTP has
  // no channel for one at all.
  if (envelope.kind === "advance_envelope") return "advance";
  const body = envelope.body;
  switch (body.kind) {
    case "push_receipt":
      return body.receipt.outcome.kind;
    case "push_protocol_error":
      return body.code;
    case "attempt_identity_conflict":
      return "attempt_identity_conflict";
    case "txn_status":
      return body.status;
    case "pull":
      return body.refusal ?? "ok";
    case "snapshot":
      return "ok";
    case "retire_writer":
      return body.status;
  }
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface RelayHttpHandlerOptions {
  /** Defaults to `stderrLogger`. Never given the bearer token or request/response bodies. */
  readonly logger?: Logger;
}

/**
 * One POST is one envelope. `clientId` is minted per request: HTTP has no
 * connection identity, and the sink only needs it unique for this `handle`
 * call so concurrent responses do not mix.
 */
export function createRelayHttpHandler(
  runtime: RelayRuntime<string>,
  options: RelayHttpHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const logger = options.logger ?? stderrLogger;

  return async (request) => {
    if (request.method !== "POST") {
      logger.debug("request_rejected", { reason: "method_not_allowed", method: request.method });
      return jsonResponse({ error: "method_not_allowed" }, 405);
    }

    const token = bearerToken(request);
    if (token === undefined) {
      logger.warn("request_rejected", { reason: "missing_bearer_token" });
      return jsonResponse({ error: "unauthorized" }, 401);
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch (error) {
      logger.warn("request_rejected", { reason: "invalid_json_body", detail: describeError(error) });
      return jsonResponse({ error: "bad_request", detail: describeError(error) }, 400);
    }

    let envelope: ClientEnvelope;
    try {
      envelope = decodeClientEnvelope(body);
    } catch (error) {
      logger.warn("request_rejected", { reason: "malformed_envelope", detail: describeError(error) });
      return jsonResponse({ error: "malformed_envelope", detail: describeError(error) }, 400);
    }

    const clientId = randomUUID() as ClientId;
    logger.info("envelope_received", {
      clientId,
      kind: envelope.kind,
      scope: envelopeScope(envelope),
      requestId: envelope.requestId,
    });

    const responses: RelayEnvelope[] = [];
    const sink: RelayResponseSink = {
      send: async (id, sent) => {
        if (id === clientId) responses.push(sent);
      },
    };

    try {
      await runtime.handle({ clientId, credential: token, envelope }, sink);
    } catch (error) {
      if (error instanceof AuthenticationError) {
        logger.warn("request_rejected", { reason: "unauthorized_credential", clientId, detail: error.message });
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      logger.error("handler_failed", {
        clientId,
        kind: envelope.kind,
        requestId: envelope.requestId,
        error: describeError(error),
      });
      return jsonResponse({ error: "internal_error", detail: describeError(error) }, 500);
    }

    const [reply] = responses;
    if (reply === undefined) {
      // `handle` produced no effect for this `clientId` (e.g. no scope state).
      // That looks like a dropped request, so it is flagged separately from
      // rejections that return a reason.
      logger.warn("no_response", { clientId, kind: envelope.kind, scope: envelopeScope(envelope) });
      return jsonResponse({ error: "no_response" }, 502);
    }
    logger.info("response_sent", { clientId, kind: reply.kind, outcome: responseOutcome(reply) });
    return jsonResponse(toWireJson(reply));
  };
}
