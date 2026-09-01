/** Persistence contracts for relay linearization. */

import type { RelayState } from "../../core/relay/index.ts";

/**
 * Every mutable re-read, check, and write of a state-changing operation must
 * run inside one `writeSerialized` call. A preflight read is only an
 * optimization.
 *
 * `RelayState` is the abstract contract. A store may project a subset as long
 * as the transition is observationally equivalent.
 */
export interface LinearizableStore {
  readSnapshot<T>(fn: (state: Readonly<RelayState>) => T): Promise<T>;

  writeSerialized<T>(
    fn: (state: Readonly<RelayState>) => {
      readonly nextState: RelayState;
      readonly result: T;
    },
  ): Promise<T>;
}
