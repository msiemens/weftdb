/**
 * §7.2 provides per-client schema fixtures. One wide client, two narrow,
 * share the deterministic authoring surface but declare different `.tables`,
 * making `inv_visible_converged` non-vacuous.
 */

import { createClientProtocol, type ClientProtocol } from "../../packages/weftdb/src/core/client/index.ts";
import type { ClientId } from "../../packages/weftdb/src/core/protocol/index.ts";
import type { SchemaDescriptor } from "../../packages/weftdb/src/client/schema.ts";
import {
  CLIENT_IDS,
  GENESIS_CLIENT_IDS,
  GROUNDED_CLIENT_IDS,
  NARROW_SCHEMA_DEFINITION,
  schemaDescriptorFor,
  WIDE_SCHEMA_DEFINITION,
} from "./world.fixtures.ts";

/** The one client authoring `extra`/`optional`, a grounded client with no handshake before its first push. */
export const WIDE_CLIENT_ID: ClientId = GROUNDED_CLIENT_IDS[0];

/** Every other client follows the narrow projection. */
export const NARROW_CLIENT_IDS: readonly ClientId[] = [GROUNDED_CLIENT_IDS[1], ...GENESIS_CLIENT_IDS];

export const wideSchemaDescriptor: SchemaDescriptor = schemaDescriptorFor(WIDE_SCHEMA_DEFINITION);
export const narrowSchemaDescriptor: SchemaDescriptor = schemaDescriptorFor(NARROW_SCHEMA_DEFINITION);

const wideCore = createClientProtocol({ authoring: wideSchemaDescriptor });
const narrowCore = createClientProtocol({ authoring: narrowSchemaDescriptor });

function isWideClient(clientId: ClientId): boolean {
  return String(clientId) === String(WIDE_CLIENT_ID);
}

/** For `WorldModelOptions.clientCoreFor`. */
export function clientCoreFor(clientId: ClientId): ClientProtocol {
  return isWideClient(clientId) ? wideCore : narrowCore;
}

/** For `WorldConfig.clientSchemas`. */
export const clientSchemas: ReadonlyMap<string, SchemaDescriptor> = new Map(
  CLIENT_IDS.map((clientId) => [
    String(clientId),
    isWideClient(clientId) ? wideSchemaDescriptor : narrowSchemaDescriptor,
  ]),
);
