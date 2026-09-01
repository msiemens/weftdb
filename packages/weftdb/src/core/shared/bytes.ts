/**
 * Canonical-byte equality for the PRESENT side of §2.10's
 * ABSENT / PRESENT(NULL) / PRESENT("") distinction.
 * Shared by the relay `hlc_reuse` check (§4.6) and the client §5.11 tie.
 */

import type { CanonicalBytes } from "../protocol/index.ts";

export function bytesEqual(a: CanonicalBytes, b: CanonicalBytes): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}
