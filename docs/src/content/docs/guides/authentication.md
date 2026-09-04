---
title: Authenticating devices
description: Presenting a bearer token, static token lists, signed tokens, writing an authenticator, and what expiry costs.
sidebar:
  order: 8
---

A device presents a bearer token, and the relay resolves it to an `AuthContext`: a subject naming
who the token belongs to, and the set of scopes it may act in. Authorisation is membership of that
set, checked before any protocol state is read or written, and nothing finer is checked.

## Presenting a credential

Over HTTP the token travels in `Authorization: Bearer <token>` and is resolved on every request. A
request with no bearer token, or with one the relay refuses, answers 401.

Over a WebSocket it travels as a subprotocol, `weft.token.<token>`, offered alongside
`weft.sync.v1` at the upgrade. It is resolved at the upgrade and again on every message, so a
token that expires mid-connection is caught rather than trusted until the socket closes.
[Syncing over a WebSocket](/guides/sync-over-websocket/) covers what that costs a token's format.

On the device, `credential` is the accessor passed to `open`:

```ts
const db = await client.open("user-1", {
  credential: () => localStorage.getItem("weft-token"),
});
```

It is re-read whenever a transport is built. Call `refreshCredential()` after signing in again;
the session is rebuilt around the new token rather than patched, because a transport carries its
own credential.

## Listing static tokens

`--tokens` (`WEFT_TOKENS`) is a comma-separated list of `token:subject:scope1|scope2` entries.
Scopes are separated by pipes, because commas already separate entries. `--tokens-file`
(`WEFT_TOKENS_FILE`) reads the same list from a mounted path, treating any run of whitespace as an
entry separator:

```sh
weft serve --tokens laptop-token:user-1:user-1,phone-token:user-1:user-1
```

A static token has no expiry, no rotation, and no revocation. It authenticates until its entry
leaves the list and the relay is restarted, because the table is read once at startup. That suits
a self-hosted relay with a short, known list of devices.

## Verifying a signed token

Setting `--jwt-algorithms` together with a key switches the relay to verifying signed JSON Web
Tokens. Setting a token list and any `--jwt-*` flag together is refused at startup:

| Flag                                         | Meaning                                                        |
| -------------------------------------------- | -------------------------------------------------------------- |
| `--jwt-algorithms`                           | Algorithms this deployment accepts, as a comma-separated list  |
| `--jwt-secret` / `--jwt-secret-file`         | Shared secret, for `HS256`, `HS384`, or `HS512`                |
| `--jwt-public-key` / `--jwt-public-key-file` | Public key, for `RS256`, `RS384`, `RS512`, `ES256`, or `ES384` |
| `--jwt-issuer`                               | Required `iss` claim, where set                                |
| `--jwt-audience`                             | Required `aud` claim, where set                                |

Each flag has an environment variable of the same name, such as `WEFT_JWT_ALGORITHMS`. The relay
refuses a configuration it cannot honour, and names what is wrong before it starts:

- A list mixing HMAC and public-key algorithms, which one key cannot verify.
- A secret and a public key both set.
- An `HS*` algorithm given a public key, or an `RS*` or `ES*` algorithm given a secret.
- An algorithm outside the eight above.
- A secret shorter than the algorithm needs: 32 bytes for `HS256`, 48 for `HS384`, 64 for
  `HS512`.

Verification takes the algorithm from the configured list and never from the token's own header.
A token naming `none`, or naming `HS256` where a public key is configured, is therefore refused
before its signature is checked. The relay then verifies the signature, checks `exp` and `nbf`
against the current time with a 60 second tolerance, and checks `iss` and `aud` where those flags
are set.

The claims become the `AuthContext`. `sub` is the subject, and the scopes come from a
space-separated `scope` claim or, where that is absent, an array `scopes` claim. A token with no
`sub` is refused. A token with no scopes resolves, and every request it makes is then refused for
naming a scope it does not hold.

## Writing an authenticator

`startRelay` takes an `authenticator`, so a deployment whose sessions live in its own database
supplies one instead of using either form above:

```ts title="src/authenticator.ts"
import type { AuthContext, Authenticator } from "weftdb/relay";
import type { ScopeId } from "weftdb/core/protocol";

// The application's own session store.
declare function lookUpSession(token: string): Promise<{ readonly user: string; readonly scope: string } | null>;

export const authenticator: Authenticator<string> = {
  async authenticate(token: string): Promise<AuthContext> {
    const session = await lookUpSession(token);
    if (session === null) throw new Error("no session for this token");
    return { subject: session.user, authorizedScopes: new Set([session.scope as ScopeId]) };
  },
};
```

Throwing rejects the credential. `authenticate` runs outside the store's write transaction, so a
lookup reaching a database of its own does not serialise other devices. It runs once per HTTP
request and once per WebSocket message, so cache what a per-request lookup would otherwise cost.

## Authorising a scope

Every request names the scope it acts in, and the relay refuses one whose resolved
`authorizedScopes` does not hold that scope. A session request is answered `scope_forbidden`; a
handshake for a scope the subject does not hold is answered with nothing at all, which the HTTP
surface reports as a 502.

The scope an operation acts on always comes from the request and is checked against the context,
so a token can never widen what it reaches by what it sends. [Scopes](/concepts/scopes/) covers
what a scope is and how to choose one.

## Handling expiry on the device

A token expiring costs the session and nothing durable. Unsent work belongs to the device rather
than to the session that would have pushed it, and it stays on disk while the token is unusable.
Obtaining a token for the same scope and calling `refreshCredential()` pushes whatever was
waiting.

The relay applies no rate limiting to authentication, so nothing bounds how often a token can be
tried. [Running the relay](/guides/running-the-relay/) covers the proxy that has to supply it.
