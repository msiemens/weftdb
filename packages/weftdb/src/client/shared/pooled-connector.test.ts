/**
 * `pooledConnector`: acquires one pool handle per key, connects it, and
 * releases the handle only after the connection's own `dispose`, or at once
 * if `connect` itself fails.
 */
import { describe, expect, it } from "vitest";

import type { Connection, Connector } from "../host.ts";
import { KeyedPool } from "./keyed-pool.ts";
import { pooledConnector } from "./pooled-connector.ts";

function fakeConnection(onDispose: () => void): Connection {
  return {
    host: {} as never,
    query: {} as never,
    dispose: async () => {
      onDispose();
    },
  };
}

describe("pooledConnector release ordering", () => {
  it("releases the pool handle only after the connection's own dispose has run", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    const order: string[] = [];
    const build = async () => {
      order.push("build");
      return { id: 1 };
    };
    const release = async () => {
      order.push("release");
    };
    const connect = (): Connector => async () => fakeConnection(() => order.push("connection.dispose"));

    const connection = await pooledConnector(pool, "k", build, release, connect)({} as never, {} as never, {});
    await connection.dispose();

    expect(order).toEqual(["build", "connection.dispose", "release"]);
  });

  it("shares one pooled resource across two connectors of the same key, and disposes it once", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    let builds = 0;
    let releases = 0;
    const build = async () => {
      builds += 1;
      return { id: builds };
    };
    const release = async () => {
      releases += 1;
    };
    const connect = (): Connector => async () => fakeConnection(() => {});

    const a = await pooledConnector(pool, "k", build, release, connect)({} as never, {} as never, {});
    const b = await pooledConnector(pool, "k", build, release, connect)({} as never, {} as never, {});
    expect(builds).toBe(1);

    await a.dispose();
    expect(releases).toBe(0);
    await b.dispose();
    expect(releases).toBe(1);
  });
});

describe("pooledConnector connect failure", () => {
  it("releases the pool handle and rethrows when connect fails, stranding nothing", async () => {
    const pool = new KeyedPool<{ readonly id: number }>();
    let released = false;
    const build = async () => ({ id: 1 });
    const release = async () => {
      released = true;
    };
    const connect = (): Connector => async () => {
      throw new Error("refused");
    };

    await expect(pooledConnector(pool, "k", build, release, connect)({} as never, {} as never, {})).rejects.toThrow(
      "refused",
    );
    expect(released).toBe(true);

    // The pool entry was released, so a fresh acquisition rebuilds rather
    // than inheriting a handle nobody can use.
    const handle = await pool.acquire(
      "k",
      async () => ({ id: 2 }),
      async () => undefined,
    );
    expect(handle.value).toEqual({ id: 2 });
  });
});
