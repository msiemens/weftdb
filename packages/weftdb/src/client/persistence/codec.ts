/**
 * Serialization for the `_weft_client_doc` JSON row. `CanonicalBytes`
 * (`Uint8Array`) values are nested throughout durable state, so this reuses
 * the transport layer's `toWireJson`/`fromWireJson` walk rather than a second
 * encoding.
 */

import { fromWireJson, toWireJson } from "../../shared/codec/envelope-json.ts";
import type { ClientDurableState } from "../../core/client/index.ts";
import type { Hlc } from "../../core/protocol/index.ts";

export function encodeClientDurableState(state: ClientDurableState): string {
  return JSON.stringify(toWireJson(state));
}

export function decodeClientDurableState(json: string): ClientDurableState {
  return fromWireJson(JSON.parse(json)) as ClientDurableState;
}

/**
 * `Hlc` as text for `_weft_relay_hlc_*` / `_weft_deleted_hlc`. Plain JSON:
 * an `Hlc` has no binary data.
 */
export function encodeHlc(hlc: Hlc): string {
  return JSON.stringify(hlc);
}

export function decodeHlc(text: string): Hlc {
  return JSON.parse(text) as Hlc;
}
