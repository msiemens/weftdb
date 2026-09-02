/**
 * One runtime per device database. `IDBBatchAtomicVFS`'s Web Locks protect
 * the SQLite file from a torn write; they say nothing about writer identity,
 * so two runtimes against one `_weft_client_doc` mint the same writer id and
 * race `device_txn_seq`, which the relay refuses (`attempt_identity_conflict`)
 * after the first attempt lands.
 *
 * `navigator.locks.request` with `ifAvailable: true` reports a loss
 * immediately instead of queuing behind the holder. The lock is held by
 * never resolving the callback's promise until `release()` is called, so it
 * also comes free when the holding tab or worker is torn down without
 * calling `release()`.
 *
 * A lock manager needs a microtask after `release()` to act on it, so an
 * `ifAvailable` request issued in the same turn as a holder's release can
 * still see the name as taken. `acquireRuntimeLock` retries a few times a
 * microtask apart before it reports a second runtime, so a disposing and a
 * reopening runtime a few `await`s apart do not race each other.
 */

import { weftDatabaseKey, type DatabaseIdentity } from "./database-key.ts";

const LOCK_NAME_PREFIX = "weft-runtime-writer:";

export class SecondRuntimeError extends Error {
  constructor(readonly identity: DatabaseIdentity) {
    super(
      `a runtime for ${weftDatabaseKey(identity.scopeId, identity.namespace)} is already open; ` +
        "only one runtime may hold the write lock for one device database at a time",
    );
    this.name = "SecondRuntimeError";
  }
}

export interface RuntimeLock {
  release(): void;
}

interface WebLockManager {
  request(
    name: string,
    options: { readonly mode: "exclusive"; readonly ifAvailable: true },
    callback: (lock: unknown) => Promise<void> | void,
  ): Promise<void>;
}

function webLockManager(): WebLockManager | null {
  const nav = (globalThis as { navigator?: { locks?: WebLockManager } }).navigator;
  return nav?.locks ?? null;
}

const ACQUIRE_ATTEMPTS = 5;

/**
 * Node 26 implements `navigator.locks` per process, so the claim is real
 * there too. A runtime without it acquires nothing and releases nothing.
 */
export async function acquireRuntimeLock(identity: DatabaseIdentity): Promise<RuntimeLock> {
  const manager = webLockManager();
  if (manager === null) return { release: () => {} };

  const name = LOCK_NAME_PREFIX + weftDatabaseKey(identity.scopeId, identity.namespace);
  for (let attempt = 1; ; attempt += 1) {
    const lock = await tryAcquire(manager, name);
    if (lock !== null) return lock;
    if (attempt >= ACQUIRE_ATTEMPTS) throw new SecondRuntimeError(identity);
    await Promise.resolve();
  }
}

function tryAcquire(manager: WebLockManager, name: string): Promise<RuntimeLock | null> {
  return new Promise((resolve, reject) => {
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    void manager
      .request(name, { mode: "exclusive", ifAvailable: true }, (lock) => {
        if (lock === null) {
          resolve(null);
          return undefined;
        }
        resolve({ release });
        return held;
      })
      .catch(reject);
  });
}
