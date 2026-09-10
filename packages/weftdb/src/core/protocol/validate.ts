/** Runtime structural conformance to the wire-protocol op shapes. */

import { hasKeySeparator } from "../shared/keys.ts";
import type { ExactFieldBase, Hlc } from "./types.ts";
import type { MutationOp } from "./messages.ts";

function isHlc(value: unknown): value is Hlc {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { readonly [key: string]: unknown };
  if (typeof v.wallMs !== "number" || !Number.isInteger(v.wallMs) || v.wallMs <= 0) return false;
  return typeof v.logicalCounter === "number" && typeof v.writerId === "string";
}

function isExactFieldBase(value: unknown): value is ExactFieldBase {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { readonly [key: string]: unknown };
  if (v.kind === "absent") return true;
  return v.kind === "present" && isHlc(v.hlc) && typeof v.hash === "string";
}

/** §3.21. Guards the per-op switch against a shell that only looks like `MutationOp`. */
export function isMutationOp(value: unknown): value is MutationOp {
  if (typeof value !== "object" || value === null) return false;
  const op = value as { readonly [key: string]: unknown };
  if (typeof op.table !== "string" || typeof op.rowUid !== "string") return false;
  if (hasKeySeparator(op.table) || hasKeySeparator(op.rowUid)) return false;
  switch (op.kind) {
    case "create":
      return typeof op.creatorRowSeq === "number" && isHlc(op.hlc);
    case "set": {
      if (typeof op.field !== "string" || !(op.value instanceof Uint8Array) || !isHlc(op.hlc)) return false;
      if (hasKeySeparator(op.field) || op.value.length === 0) return false;
      if (op.mode === "lww") return true;
      if (op.mode === "exact_base") return isExactFieldBase(op.base);
      return false;
    }
    case "delete":
    case "restore":
      return isHlc(op.hlc);
    default:
      return false;
  }
}
