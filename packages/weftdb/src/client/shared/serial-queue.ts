/**
 * Runs async tasks one at a time, in the order `run` was called. A task that
 * rejects still lets the next one start: `idle` and the chain that feeds it
 * settle on every task regardless of outcome, so one failure cannot leave
 * the queue permanently rejected.
 */

export interface SerialQueue {
  run<T>(task: () => Promise<T>): Promise<T>;
  /** Resolves once every task run so far has settled. Never rejects. */
  readonly idle: Promise<void>;
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve();

  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      const started = tail.then(task, task);
      tail = started.then(
        () => undefined,
        () => undefined,
      );
      return started;
    },
    get idle(): Promise<void> {
      return tail;
    },
  };
}
