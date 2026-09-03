/**
 * `Connector` conformance suite. Given an identity, a connector produces a
 * disposable `Connection`, a keyed resource in its own right, so every
 * implementation must survive concurrent and failing acquisitions of it.
 */
import { describe, expect, it } from "vitest";

import type { Connector, OpenOptions } from "../../packages/weftdb/src/client/database.ts";
import type { DatabaseIdentity } from "../../packages/weftdb/src/client/storage/database-key.ts";
import type { SchemaDescriptor } from "../../packages/weftdb/src/client/schema.ts";

export interface ConnectorContractFixture {
  /** A fresh connector instance, so state from one test never leaks into the next. */
  connector(): Connector;
  /** Two distinct identities this connector can open. */
  identityA: DatabaseIdentity;
  identityB: DatabaseIdentity;
  schema(identity: DatabaseIdentity): SchemaDescriptor;
  options?: OpenOptions;
  /**
   * True when this connector enforces one runtime per identity, so a second
   * concurrent open of the same identity through one connector instance
   * must reject instead of both succeeding.
   */
  singleWriterPerIdentity?: boolean;
}

export function runConnectorContract(label: string, fixture: ConnectorContractFixture): void {
  describe(`Connector contract: ${label}`, () => {
    it("opens a connection whose host can start and stop", async () => {
      const connect = fixture.connector();
      const connection = await connect(fixture.identityA, fixture.schema(fixture.identityA), fixture.options ?? {});
      await connection.host.start();
      await connection.host.stop();
      await connection.dispose();
    });

    it("opens two distinct identities concurrently through one connector instance", async () => {
      const connect = fixture.connector();
      const [a, b] = await Promise.all([
        connect(fixture.identityA, fixture.schema(fixture.identityA), fixture.options ?? {}),
        connect(fixture.identityB, fixture.schema(fixture.identityB), fixture.options ?? {}),
      ]);
      await a.host.start();
      await b.host.start();
      await a.dispose();
      await b.dispose();
    });

    if (fixture.singleWriterPerIdentity === true) {
      it("rejects a second concurrent open of the same identity, and a later open succeeds once the first releases", async () => {
        const connect = fixture.connector();
        const identity = fixture.identityA;
        const schema = fixture.schema(identity);

        const [first, second] = await Promise.allSettled([
          connect(identity, schema, fixture.options ?? {}),
          connect(identity, schema, fixture.options ?? {}),
        ]);
        const settled = [first, second];
        const fulfilled = settled.filter((result) => result.status === "fulfilled");
        const rejected = settled.filter((result) => result.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);

        const connection = fulfilled[0].value;
        await connection.dispose();

        const retried = await connect(identity, schema, fixture.options ?? {});
        await retried.dispose();
      });
    }
  });
}
