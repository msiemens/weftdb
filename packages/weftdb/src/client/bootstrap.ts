/**
 * Durable state for an empty store. A connector calls this once so
 * `AtomicStore.load()` has a row to return.
 *
 * No protocol decision is taken here. The epoch is a placeholder until the
 * §7.5 handshake installs the relay's epoch, schema generation, and writer
 * fence. `schemaVersion` and `schemaHash` are this build's wire identity from
 * the descriptor, not placeholders.
 */

import type { ClientDurableState } from "../core/client/index.ts";
import { assertNoKeySeparator } from "../core/shared/keys.ts";
import type {
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  Epoch,
  InstallationId,
  RelaySeq,
  Revision,
  ScopeId,
  TombstoneSeq,
  WriterId,
} from "../core/protocol/index.ts";
import type { SchemaDescriptor } from "./schema.ts";

/** Replaced by the relay epoch during the §7.5 handshake. */
export const UNNEGOTIATED_EPOCH = "epoch:unnegotiated" as Epoch;

export interface BootstrapIdentity {
  readonly scopeId: ScopeId;
  /**
   * §2.1 diagnostic metadata. Must not serve as identity: a cloned database
   * copies it. Minted when the store is empty: a lost database is a new
   * installation.
   */
  readonly installationId?: InstallationId;
  /**
   * Random writer id. §2.7 forbids reuse; §3.17 rotates it independently of
   * the installation id.
   */
  readonly writerId?: WriterId;
  readonly clientId?: ClientId;
}

export function initialDurableState(schema: SchemaDescriptor, identity: BootstrapIdentity): ClientDurableState {
  const mint = () => globalThis.crypto.randomUUID();
  assertNoKeySeparator(identity.scopeId, "identity.scopeId");
  if (identity.writerId !== undefined) assertNoKeySeparator(identity.writerId, "identity.writerId");
  if (identity.installationId !== undefined) assertNoKeySeparator(identity.installationId, "identity.installationId");
  if (identity.clientId !== undefined) assertNoKeySeparator(identity.clientId, "identity.clientId");
  return {
    revision: 0 as Revision,
    clientId: identity.clientId ?? (mint() as ClientId),
    scopeId: identity.scopeId,
    installationId: identity.installationId ?? (`inst:${mint()}` as InstallationId),
    writerId: identity.writerId ?? (`w:${mint()}` as WriterId),

    // Epoch and fence come from a fenced handshake (§§2.1, 2.2, 3.6). Authoring
    // is held until then (§2.12). Device sequences begin at 1 (§2.1).
    writerEpoch: null,
    writerFence: null,
    nextDeviceTxnSeq: 1 as DeviceTxnSeq,
    nextCreatorRowSeq: 1 as CreatorRowSeq,
    // §3.11's map. Empty acknowledges nothing, for this writer or any other.
    receiptAckSeqs: {},

    // Sequence zero: the first pull starts from the beginning.
    shadowEpoch: UNNEGOTIATED_EPOCH,
    lastRelaySeq: 0 as RelaySeq,
    tombstoneFloorSeq: 0 as TombstoneSeq,
    shadow: { epoch: UNNEGOTIATED_EPOCH, fields: {}, rows: {} },
    overlay: { fields: {}, rows: {} },

    // §7.5 grants a schema generation only after accepting this build's schema
    // identity. Authoring stays held until then (§2.12).
    schemaGeneration: null,
    schemaRefusal: null,
    schemaVersion: schema.schemaVersion,
    schemaHash: schema.schemaHash,

    observedHlcFloor: null,
    lastEmittedHlc: null,
    blockedClock: false,

    pendingTransactions: {},
    heldIntents: {},
    quarantine: {},
    resyncRequired: false,
  };
}
