/**
 * HTTP `HttpProtocolAdapter`: one POST per `request()`, bearer-authenticated.
 * One relay endpoint decodes a `ClientEnvelope` and returns the matching
 * `RelayEnvelope`.
 */

import type { ClientEnvelope, RelayEnvelope } from "../../core/protocol/index.ts";
import type { HttpProtocolAdapter } from "../../shared/transport.ts";
import { fromWireJson, toWireJson } from "../../shared/codec/envelope-json.ts";

// Wire encoding: envelopes are JSON-safe except for embedded `CanonicalBytes`.
// `toWireJson`/`fromWireJson` is shared with the relay so the two ends cannot
// drift; only the envelope-shaped wrappers live here.

export function encodeClientEnvelope(envelope: ClientEnvelope): string {
  return JSON.stringify(toWireJson(envelope));
}

export function decodeRelayEnvelope(text: string): RelayEnvelope {
  return fromWireJson(JSON.parse(text)) as RelayEnvelope;
}

/** `fetch` signature, injectable for tests. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpTransportOptions {
  /** Relay envelope endpoint (full URL). */
  readonly url: string;
  readonly token: string;
  readonly fetch?: FetchLike;
}

/**
 * Non-2xx HTTP status. Distinct from a protocol rejection, which the relay
 * reports as a 200 body containing a `RelayEnvelope`.
 */
export class RelayHttpError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`relay responded ${status}${body === "" ? "" : `: ${body.slice(0, 200)}`}`);
    this.name = "RelayHttpError";
  }
}

export class HttpTransport implements HttpProtocolAdapter {
  constructor(private readonly options: HttpTransportOptions) {}

  async request(envelope: ClientEnvelope): Promise<RelayEnvelope> {
    const doFetch = this.options.fetch ?? globalThis.fetch;
    const response = await doFetch(this.options.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.options.token}`,
        "content-type": "application/json",
      },
      body: encodeClientEnvelope(envelope),
    });
    if (!response.ok) {
      throw new RelayHttpError(response.status, await response.text().catch(() => ""));
    }
    return decodeRelayEnvelope(await response.text());
  }
}
