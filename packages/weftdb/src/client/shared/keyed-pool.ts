/**
 * One resource per key, shared by every concurrent acquirer and torn down
 * once the last one releases it.
 *
 * The map is private. A caller only acquires and releases; it never reads or
 * writes an entry directly. `acquire` reserves its entry synchronously, so
 * two concurrent acquisitions of one key never both run `create`. A rejected
 * `create` evicts its own entry before propagating, so the next acquisition
 * retries instead of inheriting a dead promise. `release` is compare-and-
 * delete. It only removes the entry it was handed, so a handle from a
 * superseded entry cannot delete the one that replaced it.
 */

export interface PoolHandle<T> {
  readonly value: T;
  release(): Promise<void>;
}

interface Entry<T> {
  holders: number;
  readonly promise: Promise<T>;
}

export class KeyedPool<T> {
  readonly #entries = new Map<string, Entry<T>>();

  acquire(key: string, create: () => Promise<T>, dispose: (value: T) => Promise<void>): Promise<PoolHandle<T>> {
    let entry = this.#entries.get(key);
    if (entry === undefined) {
      const reserved: Entry<T> = {
        holders: 0,
        promise: attempt(create).catch((error: unknown) => {
          if (this.#entries.get(key) === reserved) this.#entries.delete(key);
          throw error;
        }),
      };
      this.#entries.set(key, reserved);
      entry = reserved;
    }
    const owner = entry;
    owner.holders += 1;

    return owner.promise.then(
      (value): PoolHandle<T> => {
        let released = false;
        return {
          value,
          release: async () => {
            if (released) return;
            released = true;
            owner.holders -= 1;
            if (owner.holders > 0) return;
            if (this.#entries.get(key) !== owner) return;
            this.#entries.delete(key);
            await dispose(value);
          },
        };
      },
      (error: unknown) => {
        owner.holders -= 1;
        throw error;
      },
    );
  }
}

/** Turns a synchronous throw from `create` into a rejected promise as well. */
function attempt<T>(create: () => Promise<T>): Promise<T> {
  try {
    return create();
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}
