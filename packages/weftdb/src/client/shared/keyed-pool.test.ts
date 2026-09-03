/**
 * `KeyedPool`: one resource per key, synchronous reservation, failure
 * eviction, and compare-and-delete release.
 */
import { describe, expect, it } from "vitest";

import { KeyedPool } from "./keyed-pool.ts";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("KeyedPool concurrent acquisition", () => {
  it("creates once for two concurrent acquisitions of one key, and both share the value", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    let creations = 0;
    const gate = deferred<void>();
    const create = async () => {
      creations += 1;
      await gate.promise;
      return { id: creations };
    };
    const dispose = async () => undefined;

    const first = pool.acquire("k", create, dispose);
    const second = pool.acquire("k", create, dispose);
    gate.resolve();

    const [a, b] = await Promise.all([first, second]);
    expect(creations).toBe(1);
    expect(a.value).toBe(b.value);
  });

  it("interleaves through a setTimeout-backed create and still creates once", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    let creations = 0;
    const create = () =>
      new Promise<{ readonly id: number }>((resolve) => {
        creations += 1;
        const mine = creations;
        setTimeout(() => resolve({ id: mine }), 5);
      });
    const dispose = async () => undefined;

    const [a, b] = await Promise.all([pool.acquire("k", create, dispose), pool.acquire("k", create, dispose)]);
    expect(creations).toBe(1);
    expect(a.value).toBe(b.value);
  });
});

describe("KeyedPool failure eviction", () => {
  it("evicts a rejected creation so the next acquisition retries instead of inheriting a dead promise", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    let attempts = 0;
    const create = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("first attempt fails");
      return { id: attempts };
    };
    const dispose = async () => undefined;

    await expect(pool.acquire("k", create, dispose)).rejects.toThrow("first attempt fails");
    const handle = await pool.acquire("k", create, dispose);
    expect(attempts).toBe(2);
    expect(handle.value).toEqual({ id: 2 });
  });

  it("propagates the same rejection to every concurrent acquirer", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    const create = async () => {
      throw new Error("boom");
    };
    const dispose = async () => undefined;

    const first = pool.acquire("k", create, dispose);
    const second = pool.acquire("k", create, dispose);
    await expect(first).rejects.toThrow("boom");
    await expect(second).rejects.toThrow("boom");
  });

  it("evicts a creation that throws synchronously, not only one that returns a rejected promise", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    let attempts = 0;
    const create = (): Promise<{ readonly id: number }> => {
      attempts += 1;
      if (attempts === 1) throw new Error("synchronous failure");
      return Promise.resolve({ id: attempts });
    };
    const dispose = async () => undefined;

    await expect(pool.acquire("k", create, dispose)).rejects.toThrow("synchronous failure");
    const handle = await pool.acquire("k", create, dispose);
    expect(handle.value).toEqual({ id: 2 });
  });
});

describe("KeyedPool release", () => {
  it("disposes only once the last holder releases", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    const disposed: number[] = [];
    const create = async () => ({ id: 1 });
    const dispose = async (value: { readonly id: number }) => {
      disposed.push(value.id);
    };

    const a = await pool.acquire("k", create, dispose);
    const b = await pool.acquire("k", create, dispose);
    await a.release();
    expect(disposed).toEqual([]);
    await b.release();
    expect(disposed).toEqual([1]);
  });

  it("releasing the same handle twice disposes only once", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    const disposed: number[] = [];
    const create = async () => ({ id: 1 });
    const dispose = async (value: { readonly id: number }) => {
      disposed.push(value.id);
    };

    const handle = await pool.acquire("k", create, dispose);
    await handle.release();
    await handle.release();
    expect(disposed).toEqual([1]);
  });

  it("a stale release after the key has cycled to a new entry does not disturb the live one", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    const disposed: number[] = [];
    let attempts = 0;
    const create = async () => {
      attempts += 1;
      return { id: attempts };
    };
    const dispose = async (value: { readonly id: number }) => {
      disposed.push(value.id);
    };

    // First entry, held by one caller.
    const stale = await pool.acquire("k", create, dispose);
    await stale.release();
    expect(disposed).toEqual([1]);

    // Second entry for the same key, held by a live caller.
    const live = await pool.acquire("k", create, dispose);
    expect(live.value).toEqual({ id: 2 });

    // The stale handle's release already ran and is a no-op the second time,
    // so it cannot touch the entry that replaced it.
    await stale.release();
    expect(disposed).toEqual([1]);
    expect(live.value).toEqual({ id: 2 });
  });

  it("lets a later acquisition create a fresh entry after the key becomes fully released", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    let attempts = 0;
    const create = async () => {
      attempts += 1;
      return { id: attempts };
    };
    const dispose = async () => undefined;

    const first = await pool.acquire("k", create, dispose);
    await first.release();
    const second = await pool.acquire("k", create, dispose);
    expect(second.value).toEqual({ id: 2 });
  });
});
