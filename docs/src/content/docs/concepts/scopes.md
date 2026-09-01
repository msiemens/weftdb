---
title: Scopes
description: The unit of sync and authorisation, how a credential names one, when a scope comes into existence, and what the model does not bound.
sidebar:
  order: 7
---

A scope is the unit of sync and the unit of authorisation. Every record the relay stores carries a
scope, every envelope a device sends names exactly one, and deciding whether a request may touch a
scope is a set membership test against the credential.

## Where a scope is enforced

An authenticator turns a credential into a context: the subject it belongs to, and the complete set
of scopes it may reach.

```ts
import type { AuthContext } from "weftdb/relay";
import type { ScopeId } from "weftdb/core/protocol";

const context: AuthContext = {
  subject: "user-1",
  authorizedScopes: new Set(["user-1" as ScopeId]),
};
```

That test runs before any protocol state is read, so the relay neither discloses nor mutates a scope
the subject does not hold. A session request naming a scope outside the set is answered
`scope_forbidden` and changes nothing. A handshake naming one is answered with no envelope at all,
which the HTTP adapter reports as a `502` carrying `no_response`.

The relay ships a static token table and a JSON Web Token authenticator. The static table maps a
literal token to a subject and a list of scopes. The token authenticator verifies a signature
against configured algorithms and reads scopes from the `scope` claim, or from `scopes` where the
issuer emits an array. [Authenticating devices](/guides/authentication/) covers configuring either.

## How a scope comes into existence

A scope is created by the first authorised handshake that names it, and by nothing else. A
handshake is where a schema identity is presented, so it is the only request carrying enough to
establish a scope's schema selection. Any other request against a scope no handshake has opened is
dropped.

A token naming a scope is therefore sufficient to bring that scope into being. Which scopes a token
names is a decision taken when the token is issued.

## Scope and stored identity

Relay records are keyed by scope together with table name and row identity, so nothing is addressed
by row identity alone. A field register, a row record, a writer, and a receipt all live inside one
scope and are reachable by one indexed range over it.

The device side keys a database file by namespace and scope together, and a schema descriptor is
built for one scope. Opening names the scope, and nothing moves a database or a row from one scope
to another. [Storing data on the device](/guides/device-storage/) covers opening one.

## Limits of the model

Scope is the only boundary weftdb enforces. There is no per-row permission, no field-level access
control, and no sharing of a row between scopes. A request either names a scope its credential
holds, and is permitted in full, or it does not, and is refused in full.

One credential may name several scopes, and one relay deployment holds many scopes side by side. A
device's database belongs to one of them for its lifetime.

A deployment that hands out tokens for any scope a caller asks for is open to anyone who guesses a
scope identifier. The demo applications mint one from `crypto.getRandomValues` output for that
reason, and an unguessable identifier is the whole of their isolation.
