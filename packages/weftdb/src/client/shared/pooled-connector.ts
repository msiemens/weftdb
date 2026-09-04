/**
 * `Connector` built over one `KeyedPool`-shared resource per key: acquire the
 * pooled resource, connect it, and release the pool handle after the
 * connection's own `dispose` (or immediately, if `connect` itself fails).
 */
import type { Connection, Connector, OpenOptions } from "../host.ts";
import type { DatabaseIdentity } from "../storage/database-key.ts";
import type { SchemaDescriptor } from "../schema.ts";
import { KeyedPool } from "./keyed-pool.ts";

export function pooledConnector<T>(
  pool: KeyedPool<T>,
  key: string,
  build: () => Promise<T>,
  release: (resource: T) => Promise<void>,
  connect: (resource: T) => Connector,
): Connector {
  return async (identity: DatabaseIdentity, schema: SchemaDescriptor, openOptions: OpenOptions) => {
    const handle = await pool.acquire(key, build, release);

    let connection: Connection;
    try {
      connection = await connect(handle.value)(identity, schema, openOptions);
    } catch (error) {
      // A refused runtime (or any other open failure) must not strand a
      // freshly acquired pooled resource nobody else holds.
      await handle.release();
      throw error;
    }

    return {
      ...connection,
      dispose: async () => {
        await connection.dispose();
        await handle.release();
      },
    };
  };
}
