import type { LinearizableStore } from "./index.ts";
import type { RelayState } from "../../core/relay/index.ts";

/**
 * Default in-memory `LinearizableStore` when none is injected.
 *
 * Each `fn` runs strictly in call order, including after a rejection:
 * `.then(run, run)` continues the chain either way, and each caller still
 * receives its own outcome.
 */
export class InMemoryLinearizableStore implements LinearizableStore {
  #state: RelayState;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(initial: RelayState) {
    this.#state = initial;
  }

  readSnapshot<T>(fn: (state: Readonly<RelayState>) => T): Promise<T> {
    return this.#enqueue(() => fn(this.#state));
  }

  writeSerialized<T>(
    fn: (state: Readonly<RelayState>) => { readonly nextState: RelayState; readonly result: T },
  ): Promise<T> {
    return this.#enqueue(() => {
      const { nextState, result } = fn(this.#state);
      this.#state = nextState;
      return result;
    });
  }

  #enqueue<T>(run: () => T): Promise<T> {
    const result = this.#chain.then(run, run);
    this.#chain = result.catch(() => undefined);
    return result;
  }
}
