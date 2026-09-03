/**
 * `SerialQueue`: one task at a time, in call order, with no task poisoned by
 * an earlier one's rejection.
 */
import { describe, expect, it } from "vitest";

import { createSerialQueue } from "./serial-queue.ts";

describe("SerialQueue ordering", () => {
  it("runs tasks one at a time, in the order run() was called", async () => {
    const queue = createSerialQueue();
    const order: number[] = [];
    const task = (id: number, delayMs: number) => async () => {
      order.push(id);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return id;
    };

    const results = await Promise.all([queue.run(task(1, 10)), queue.run(task(2, 0)), queue.run(task(3, 0))]);

    expect(results).toEqual([1, 2, 3]);
    expect(order).toEqual([1, 2, 3]);
  });
});

describe("SerialQueue failure isolation", () => {
  it("still lands the second task when the first rejects", async () => {
    const queue = createSerialQueue();
    const landed: string[] = [];

    const first = queue.run(async () => {
      throw new Error("first fails");
    });
    const second = queue.run(async () => {
      landed.push("second");
      return "ok";
    });

    await expect(first).rejects.toThrow("first fails");
    await expect(second).resolves.toBe("ok");
    expect(landed).toEqual(["second"]);
  });

  it("does not let a rejection anywhere in the chain poison a later task", async () => {
    const queue = createSerialQueue();
    const landed: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const shouldFail = i % 2 === 0;
      void queue.run(async () => {
        if (shouldFail) throw new Error(`task ${String(i)} fails`);
        landed.push(i);
      });
    }
    await queue.idle;
    expect(landed).toEqual([1, 3]);
  });

  it("idle resolves even when the last task rejects", async () => {
    const queue = createSerialQueue();
    const failing = queue.run(async () => {
      throw new Error("boom");
    });
    await expect(failing).rejects.toThrow("boom");
    await expect(queue.idle).resolves.toBeUndefined();
  });
});

describe("SerialQueue.idle", () => {
  it("waits for a task started but not yet awaited by the caller", async () => {
    const queue = createSerialQueue();
    let finished = false;
    void queue.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      finished = true;
    });

    await queue.idle;
    expect(finished).toBe(true);
  });
});
