/**
 * Who a tab is, and whose data it is looking at.
 *
 * The scope lives in local storage, one per visitor, shared by every tab of
 * that browser and kept across reloads, so a second tab opens the same list
 * and another visitor opens their own.
 *
 * The device key lives in session storage, one per tab. Reloading keeps your
 * unsent work and a new tab is a new device, with its own writer (§2.1), its
 * own clock and its own cursor, merging through the relay as a laptop and a
 * phone would.
 *
 * Scope equality is the whole of the authorization model here, so this is also
 * what keeps one visitor out of another's rows and the todo demo out of the
 * chat demo. `auth.ts` says why that is acceptable only for these demos.
 */

import type { ScopeId } from "weftdb/core/protocol";
import { demoToken } from "./auth.ts";

/** The part of `Storage` these demos read and write. */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const NAMESPACE = "weftdb-demo";

/**
 * What every key a demo writes begins with. `reset.ts` clears a demo by this
 * prefix and names its databases from it, so a key written outside it survives
 * a reset the visitor asked for.
 */
export function demoKeyPrefix(demo: string): string {
  return `${NAMESPACE}/${demo}/`;
}

export interface TabIdentity {
  readonly scopeId: ScopeId;
  /** Names this tab's database within the origin, which is what makes it a device. */
  readonly namespace: string;
  /** What the tab calls itself in the UI, such as `tab 2 · k3n1`. */
  readonly label: string;
  /** Tie-break for a fractional index, so two tabs inserting at one slot pick different keys. */
  readonly deviceId: string;
  /** The relay's bearer token. A deployment issues these after sign-in. */
  readonly token: string;
}

export interface TabIdentityOptions {
  /** Slug of the demo. Namespaces its storage and prefixes the visitor's scope. */
  readonly demo: string;
  /** Pins the scope instead of deriving one per visitor, for tests and for a local run. */
  readonly scope?: ScopeId | undefined;
}

export async function tabIdentity(
  session: KeyValueStorage,
  local: KeyValueStorage,
  options: TabIdentityOptions,
): Promise<TabIdentity> {
  const scope = options.scope ?? (await visitorScope(local, options.demo));
  const deviceKey = `${demoKeyPrefix(options.demo)}device`;
  const counterKey = `${demoKeyPrefix(options.demo)}tab-counter`;

  const existing = session.getItem(deviceKey);
  if (existing !== null) {
    const parsed = JSON.parse(existing) as { readonly id: string; readonly label: string };
    return identityFor(options.demo, scope, parsed.id, parsed.label);
  }
  // Two tabs opened at once read the same counter and both claim the next
  // number, because local storage has no atomic increment. The ordinal is a
  // convenience and the random suffix is what actually tells them apart. Both
  // go in the label, because a device you cannot name is one you cannot reason
  // about when its edits turn up somewhere unexpected.
  const ordinal = Number(local.getItem(counterKey) ?? "0") + 1;
  local.setItem(counterKey, String(ordinal));
  const suffix = randomToken(1);
  const id = `tab-${String(ordinal)}-${suffix}`;
  const label = `tab ${String(ordinal)} · ${suffix}`;
  session.setItem(deviceKey, JSON.stringify({ id, label }));
  return identityFor(options.demo, scope, id, label);
}

/**
 * The visitor's own scope, minted once and kept.
 *
 * It is long because it is the only thing separating one visitor's rows from
 * another's. The relay believes whatever scope a token names, so a guessable
 * id would be a readable one.
 */
async function visitorScope(local: KeyValueStorage, demo: string): Promise<ScopeId> {
  const key = `${demoKeyPrefix(demo)}scope`;
  const settled = local.getItem(key);
  if (settled !== null && settled !== "") return settled as ScopeId;
  // Held across the read and the write, because local storage has no
  // compare-and-set. Two tabs opened together both find nothing and both mint,
  // and the one whose write lands second leaves the other running under a scope
  // no storage names. The two tabs are then in separate worlds for as long as
  // they stay open, since scope equality decides which rows a tab can see.
  return await withTabLock(key, async () => {
    const won = local.getItem(key);
    if (won !== null && won !== "") return won as ScopeId;
    const id = `${demo}-${randomToken(4)}`;
    local.setItem(key, id);
    return id as ScopeId;
  });
}

/**
 * Runs `body` alone across this origin, where the browser has Web Locks. Node
 * has them from 26, so a test drives the path a tab does.
 */
export async function withTabLock<T>(name: string, body: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (locks === undefined) return await body();
  return await locks.request(name, body);
}

interface LockManager {
  request<T>(name: string, body: () => Promise<T>): Promise<T>;
}

function identityFor(demo: string, scope: ScopeId, id: string, label: string): TabIdentity {
  return {
    scopeId: scope,
    namespace: `${demoKeyPrefix(demo)}${id}`,
    label,
    deviceId: id,
    token: demoToken(scope, id),
  };
}

/** `words` × 32 bits of randomness, base36. Distinct across profiles and private windows. */
function randomToken(words: number): string {
  const values = crypto.getRandomValues(new Uint32Array(words));
  return [...values]
    .map((value) => value.toString(36).padStart(7, "0"))
    .join("")
    .slice(0, words * 4);
}
