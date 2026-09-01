/**
 * Who the demo relay lets in.
 *
 * A deployment issues tokens after sign-in. The goal here is a second tab
 * without a sign-up flow, so any tab may name itself, and the relay believes
 * it. Every device it serves is a tab of one person's browser reading data
 * that never leaves the machine. Anything modelled on this needs the scope
 * taken out of the caller's hands before a second person can reach it.
 *
 * A visitor's rows are separated from another visitor's only by their scope
 * id being long and random, which is obscurity and not authorization. See
 * `visitorScope` in `identity.ts`.
 */

import type { ScopeId } from "weftdb/core/protocol";
import type { AuthContext, Authenticator } from "weftdb/relay";

const PREFIX = "demo";
const SEPARATOR = ".";

export function demoToken(scope: string, device: string): string {
  return [PREFIX, scope, device].join(SEPARATOR);
}

export class DemoTokenRefused extends Error {
  constructor(token: string) {
    super(`the demo relay does not recognise the token ${JSON.stringify(token)}`);
    this.name = "DemoTokenRefused";
  }
}

/** A `demo.<scope>.<device>` token names that device inside that scope, and nothing else. */
export const demoAuthenticator: Authenticator<string> = {
  authenticate(token: string): Promise<AuthContext> {
    const parts = token.split(SEPARATOR);
    const [prefix, scope, device] = parts;
    if (
      parts.length !== 3 ||
      prefix !== PREFIX ||
      scope === undefined ||
      scope === "" ||
      device === undefined ||
      device === ""
    ) {
      return Promise.reject(new DemoTokenRefused(token));
    }
    return Promise.resolve({ subject: device, authorizedScopes: new Set([scope as ScopeId]) });
  },
};
