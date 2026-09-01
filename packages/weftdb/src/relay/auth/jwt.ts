/**
 * JWT verification as an `Authenticator<string>`.
 * Callers supply keys via `keys`; this module does not fetch or cache JWKS.
 */

import { createHmac, createPublicKey, createVerify, KeyObject, timingSafeEqual } from "node:crypto";
import type { AuthContext } from "../../core/relay/index.ts";
import type { ScopeId } from "../../core/protocol/index.ts";
import type { Authenticator } from "../runtime.ts";

interface JwtHeader {
  readonly alg: string;
  readonly kid?: string;
  readonly typ?: string;
}

interface JwtClaims {
  readonly iss?: string;
  readonly aud?: string | readonly string[];
  readonly sub?: string;
  readonly exp?: number;
  readonly nbf?: number;
  readonly iat?: number;
  /** Space-separated scopes (OAuth2 / RFC 8693). */
  readonly scope?: string;
  /** Array alternative for issuers that emit `scopes` instead of `scope`. */
  readonly scopes?: readonly string[];
  readonly [claim: string]: unknown;
}

export type JwtAlgorithm = "HS256" | "HS384" | "HS512" | "RS256" | "RS384" | "RS512" | "ES256" | "ES384";

/** Thrown when a credential fails verification. */
export class AuthenticationError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "AuthenticationError";
  }
}

export interface JwtAuthenticatorOptions {
  /** Verification key for the header. Undefined rejects the token. */
  readonly keys: (header: JwtHeader) => KeyObject | string | Buffer | undefined;
  /** Allowed algorithms. Do not trust `header.alg` alone (algorithm-confusion). */
  readonly algorithms: readonly JwtAlgorithm[];
  /** Maps claims to `AuthContext`. Defaults to `claimsToAuthContext`. Undefined rejects the token. */
  readonly context?: (claims: JwtClaims) => AuthContext | undefined;
  readonly issuer?: string;
  readonly audience?: string;
  readonly clockToleranceSeconds?: number;
  readonly now?: () => number;
}

/**
 * Maps `sub` to `subject` and scopes from space-separated `scope` (OAuth2 /
 * RFC 8693) or, if absent, array `scopes`. A token with no scopes is a valid
 * `AuthContext`; missing `sub` is what rejects.
 */
export function claimsToAuthContext(claims: JwtClaims): AuthContext | undefined {
  const subject = claims.sub;
  if (subject === undefined || subject === "") return undefined;

  const authorizedScopes = new Set<ScopeId>();
  if (typeof claims.scope === "string") {
    for (const scope of claims.scope.split(" ")) if (scope.length > 0) authorizedScopes.add(scope as ScopeId);
  } else if (Array.isArray(claims.scopes)) {
    for (const scope of claims.scopes)
      if (typeof scope === "string" && scope.length > 0) authorizedScopes.add(scope as ScopeId);
  }
  return { subject, authorizedScopes };
}

export function jwtAuthenticator(options: JwtAuthenticatorOptions): Authenticator<string> {
  const now = options.now ?? Date.now;
  const tolerance = (options.clockToleranceSeconds ?? 60) * 1000;
  const toContext = options.context ?? claimsToAuthContext;

  return {
    async authenticate(token: string): Promise<AuthContext> {
      const parts = token.split(".");
      if (parts.length !== 3) throw new AuthenticationError("malformed token");
      const [encodedHeader, encodedPayload, encodedSignature] = parts;
      if (encodedHeader === undefined || encodedPayload === undefined || encodedSignature === undefined) {
        throw new AuthenticationError("malformed token");
      }

      const header = decodeJson<JwtHeader>(encodedHeader);
      const claims = decodeJson<JwtClaims>(encodedPayload);
      if (header === undefined || claims === undefined) throw new AuthenticationError("malformed token");

      const algorithm = options.algorithms.find((candidate) => candidate === header.alg);
      if (algorithm === undefined) throw new AuthenticationError(`algorithm not allowed: ${header.alg}`);

      const key = options.keys(header);
      if (key === undefined) throw new AuthenticationError("no verification key for this token");
      if (!verifySignature(algorithm, key, `${encodedHeader}.${encodedPayload}`, encodedSignature)) {
        throw new AuthenticationError("signature verification failed");
      }

      const expiresAt = numericDate(claims.exp);
      const notBefore = numericDate(claims.nbf);
      if (expiresAt === "invalid" || notBefore === "invalid") throw new AuthenticationError("malformed time claim");

      const at = now();
      if (expiresAt !== undefined && at > expiresAt * 1000 + tolerance) throw new AuthenticationError("token expired");
      if (notBefore !== undefined && at < notBefore * 1000 - tolerance)
        throw new AuthenticationError("token not yet valid");
      if (options.issuer !== undefined && claims.iss !== options.issuer)
        throw new AuthenticationError("issuer mismatch");
      if (options.audience !== undefined && !audienceMatches(claims.aud, options.audience)) {
        throw new AuthenticationError("audience mismatch");
      }

      const context = toContext(claims);
      if (context === undefined) throw new AuthenticationError("claims do not map to an authorization context");
      return context;
    },
  };
}

function numericDate(value: unknown): number | undefined | "invalid" {
  if (value === undefined) return undefined;
  return typeof value === "number" && Number.isFinite(value) ? value : "invalid";
}

function audienceMatches(audience: JwtClaims["aud"], expected: string): boolean {
  if (typeof audience === "string") return audience === expected;
  return Array.isArray(audience) && audience.includes(expected);
}

function verifySignature(
  algorithm: JwtAlgorithm,
  key: KeyObject | string | Buffer,
  signed: string,
  signature: string,
): boolean {
  const digest = `SHA${algorithm.slice(2)}`;
  const provided = Buffer.from(signature, "base64url");
  if (algorithm.startsWith("HS")) {
    const expected = createHmac(digest, key).update(signed).digest();
    // `timingSafeEqual` throws if lengths differ.
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }
  try {
    // `createPublicKey` throws if given an existing public `KeyObject`.
    const publicKey = key instanceof KeyObject && key.type === "public" ? key : createPublicKey(key);
    const verifier = createVerify(digest);
    verifier.update(signed);
    verifier.end();
    // ECDSA uses raw r||s (RFC 7518 §3.4), not DER.
    return verifier.verify(
      { key: publicKey, ...(algorithm.startsWith("ES") ? { dsaEncoding: "ieee-p1363" as const } : {}) },
      provided,
    );
  } catch {
    return false;
  }
}

function decodeJson<T>(segment: string): T | undefined {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as T;
  } catch {
    return undefined;
  }
}
