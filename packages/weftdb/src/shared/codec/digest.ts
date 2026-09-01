/**
 * Canonical-value hashing used by both `ClientAuthoringConfig.digest` and
 * `RelayConfig.digest`. Both sides must use the same algorithm: the client
 * embeds `digest(value)` in an exact-base hash and the relay recomputes it
 * over stored bytes, so a mismatch would fail every exact-base check.
 */

import type { CanonicalBytes, Digest } from "../../core/protocol/index.ts";
import { sha256HexBytes } from "../sha256.ts";

export function digestCanonicalBytes(value: CanonicalBytes): Digest {
  return `sha256:${sha256HexBytes(value)}` as Digest;
}
