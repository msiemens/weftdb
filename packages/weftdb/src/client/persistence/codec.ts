/**
 * Serialization for the `_weft_client_doc` JSON row. `CanonicalBytes`
 * (`Uint8Array`) values are nested throughout durable state, so this reuses
 * the transport layer's `toWireJson`/`fromWireJson` walk rather than a second
 * encoding.
 */

import { fromWireJson, toWireJson } from "../../shared/codec/envelope-json.ts";
import type { ClientDurableState } from "../../core/client/index.ts";

export function encodeClientDurableState(state: ClientDurableState): string {
  return JSON.stringify(toWireJson(state));
}

export function decodeClientDurableState(json: string): ClientDurableState {
  return fromWireJson(JSON.parse(json)) as ClientDurableState;
}

export { decodeHlc, encodeHlc } from "../../shared/codec/hlc.ts";
