import type { WeftClient } from "./weft-client.ts";

/**
 * Somewhere durable for the client to write itself to. §4.1 makes local storage the client's
 * state instead of a cache of it, and §10 depends on that. Unsent ops have to sit on disk
 * across a restart, with no session present, until sign-in lets them push.
 *
 * `save` resolves when the write has committed and rejects when it has not, and that promise is
 * what every mutator hands back, so a caller that awaits a write is told which of the two
 * happened, and the state a caller sees is one the database holds.
 */
export interface ClientPersistence {
  save(client: WeftClient): Promise<void>;
}
