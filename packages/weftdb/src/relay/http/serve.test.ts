import { createHmac } from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";

import { createRequestListener, envFromArgv, resolveTokenSource, serveOptionsFromEnv } from "./serve.ts";
import type { LogFields, LogLevel, Logger } from "../log.ts";

function envWithTokens(tokens: string): Record<string, string | undefined> {
  return { WEFT_TOKENS: tokens };
}

interface LogCall {
  readonly level: LogLevel;
  readonly event: string;
  readonly fields: LogFields | undefined;
}

function captureLogger(): { readonly logger: Logger; readonly calls: LogCall[] } {
  const calls: LogCall[] = [];
  const record = (level: LogLevel) => (event: string, fields?: LogFields) => calls.push({ level, event, fields });
  return {
    logger: { error: record("error"), warn: record("warn"), info: record("info"), debug: record("debug") },
    calls,
  };
}

function fakeIncoming(headers: Record<string, string>, body: readonly Buffer[] = []): IncomingMessage {
  const readable = Readable.from(body);
  return Object.assign(readable, { method: "POST", url: "/", headers }) as unknown as IncomingMessage;
}

function fakeOutgoing(): { readonly response: ServerResponse; status(): number; body(): string } {
  let status = 0;
  let text = "";
  const response = {
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: string | Buffer) => {
      if (chunk !== undefined) text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
    },
  } as unknown as ServerResponse;
  return { response, status: () => status, body: () => text };
}

describe("createRequestListener error responses", () => {
  it("never echoes a handler exception's message in the 400 response body", async () => {
    const { logger, calls } = captureLogger();
    const listener = createRequestListener(async () => {
      throw new Error("a secret internal detail");
    }, logger);
    const outgoing = fakeOutgoing();

    listener(fakeIncoming({ "content-length": "0" }), outgoing.response);
    await new Promise((resolve) => setImmediate(resolve));

    expect(outgoing.status()).toBe(400);
    expect(outgoing.body()).not.toContain("a secret internal detail");
    expect(JSON.parse(outgoing.body())).toEqual({ error: "bad_request" });
    expect(calls.some((call) => call.fields?.["detail"] !== undefined)).toBe(true);
  });

  it("never echoes the body-too-large message in the 413 response body", async () => {
    const { logger, calls } = captureLogger();
    const listener = createRequestListener(async () => new Response("unreachable"), logger);
    const outgoing = fakeOutgoing();

    listener(fakeIncoming({ "content-length": "999999999" }), outgoing.response);
    await new Promise((resolve) => setImmediate(resolve));

    expect(outgoing.status()).toBe(413);
    expect(JSON.parse(outgoing.body())).toEqual({ error: "payload_too_large" });
    expect(calls.some((call) => call.fields?.["detail"] !== undefined)).toBe(true);
  });
});

describe("serveOptionsFromEnv WEFT_TOKENS parsing", () => {
  it("preserves a colon inside the scope segment instead of truncating it", async () => {
    const result = serveOptionsFromEnv(envWithTokens("secret:alice:read:orders|write"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const auth = await result.options.authenticator.authenticate("secret");
    expect(auth.subject).toBe("alice");
    expect(auth.authorizedScopes).toEqual(new Set(["read:orders", "write"]));
  });

  it("rejects an entry with no subject rather than misparsing it", () => {
    const result = serveOptionsFromEnv(envWithTokens("justtoken"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((error) => error.includes("justtoken"))).toBe(true);
  });

  it("parses a plain token:subject:scope1|scope2 entry unchanged", async () => {
    const result = serveOptionsFromEnv(envWithTokens("tok:bob:scope1|scope2"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const auth = await result.options.authenticator.authenticate("tok");
    expect(auth.subject).toBe("bob");
    expect(auth.authorizedScopes).toEqual(new Set(["scope1", "scope2"]));
  });
});

describe("serveOptionsFromEnv JWT errors", () => {
  it("reports only what is wrong with a JWT configuration, not that tokens are missing", () => {
    const result = serveOptionsFromEnv({ WEFT_JWT_ALGORITHMS: "HS256", WEFT_JWT_SECRET: "short" });
    expect(result.ok ? [] : result.errors).toEqual(["WEFT_JWT_SECRET must be at least 32 bytes for HS256"]);
  });

  it("keeps a valid JWT configuration when another setting is wrong", () => {
    const result = serveOptionsFromEnv({
      WEFT_JWT_ALGORITHMS: "HS256",
      WEFT_JWT_SECRET: "x".repeat(32),
      WEFT_PORT: "not-a-port",
    });
    expect(result.ok ? [] : result.errors).toEqual(["WEFT_PORT is not a port: not-a-port"]);
  });
});

describe("serveOptionsFromEnv WEFT_JWT_SUBJECT_SCOPES", () => {
  const secret = "s".repeat(32);

  function token(claims: Readonly<Record<string, unknown>>): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}`;
    return `${unsigned}.${createHmac("sha256", secret).update(unsigned).digest("base64url")}`;
  }

  async function scopesOf(env: Record<string, string>, claims: Readonly<Record<string, unknown>>) {
    const result = serveOptionsFromEnv({ WEFT_JWT_ALGORITHMS: "HS256", WEFT_JWT_SECRET: secret, ...env });
    if (!result.ok) throw new Error(result.errors.join("; "));
    const auth = await result.options.authenticator.authenticate(token(claims));
    return [...auth.authorizedScopes].sort();
  }

  const exp = Math.floor(Date.now() / 1000) + 600;

  it("gives a listed subject its listed scopes, whatever the token claims", async () => {
    const env = { WEFT_JWT_SUBJECT_SCOPES: "user-1:quirl|shared, user-2:other" };
    expect(await scopesOf(env, { sub: "user-1", exp })).toEqual(["quirl", "shared"]);
    expect(await scopesOf(env, { sub: "user-1", exp, scope: "elsewhere" })).toEqual(["quirl", "shared"]);
  });

  it("gives an unlisted subject the scopes its token claims", async () => {
    const env = { WEFT_JWT_SUBJECT_SCOPES: "user-1:quirl" };
    expect(await scopesOf(env, { sub: "user-3", exp, scope: "mine" })).toEqual(["mine"]);
    expect(await scopesOf(env, { sub: "user-3", exp })).toEqual([]);
  });

  it("refuses an entry without a subject or scope list", () => {
    const result = serveOptionsFromEnv({
      WEFT_JWT_ALGORITHMS: "HS256",
      WEFT_JWT_SECRET: secret,
      WEFT_JWT_SUBJECT_SCOPES: "user-1",
    });
    expect(result.ok ? [] : result.errors).toEqual([
      "WEFT_JWT_SUBJECT_SCOPES entry is not subject:scope1|scope2: user-1",
    ]);
  });

  it("is read from --jwt-subject-scopes and from a file, one entry per line", async () => {
    expect(envFromArgv(["--jwt-subject-scopes", "user-1:quirl"])).toEqual({ WEFT_JWT_SUBJECT_SCOPES: "user-1:quirl" });
    const resolved = await resolveTokenSource(
      { WEFT_JWT_SUBJECT_SCOPES_FILE: "/mounted" },
      async () => "user-1:quirl\nuser-2:other\n",
    );
    expect(
      await scopesOf({ WEFT_JWT_SUBJECT_SCOPES: resolved["WEFT_JWT_SUBJECT_SCOPES"] ?? "" }, { sub: "user-2", exp }),
    ).toEqual(["other"]);
  });
});

describe("serveOptionsFromEnv WEFT_HOST", () => {
  it("listens on this machine only unless a host is given", () => {
    const result = serveOptionsFromEnv(envWithTokens("tok:bob:scope1"));
    expect(result.ok && result.options.host).toBe("127.0.0.1");
  });

  it("listens where WEFT_HOST says", () => {
    const result = serveOptionsFromEnv({ ...envWithTokens("tok:bob:scope1"), WEFT_HOST: "0.0.0.0" });
    expect(result.ok && result.options.host).toBe("0.0.0.0");
  });
});
