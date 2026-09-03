/**
 * §2.4 attempt hashing, for §3.8 exact-attempt identity and §3.10
 * duplicate-vs-conflict. Covers the semantic body only, so a re-stamped clock
 * repair hashes differently and is a new attempt.
 *
 * §2.4 requires different bodies to hash differently. Table, row uid, field,
 * writer and epoch are client-chosen strings that may contain `|`, so every
 * variable-length component is length-prefixed.
 */

import type { AttemptHash, CanonicalBytes, Hlc, MutationOp, SemanticAttemptBody } from "../../core/protocol/index.ts";
import { sha256HexBytes } from "../sha256.ts";
import { encodeHlc } from "./hlc.ts";

const encoder = new TextEncoder();

function part(text: string): string {
  return `${String(text.length)}:${text}`;
}

function renderBytes(value: CanonicalBytes): string {
  let out = "";
  for (const byte of value) out += byte.toString(16).padStart(2, "0");
  return part(out);
}

function renderHlc(hlc: Hlc): string {
  return part(encodeHlc(hlc));
}

function renderOp(op: MutationOp): string {
  switch (op.kind) {
    case "create":
      return `${op.kind}|${part(String(op.table))}|${part(String(op.rowUid))}|${part(String(op.creatorRowSeq))}|${renderHlc(op.hlc)}`;
    case "delete":
    case "restore":
      return `${op.kind}|${part(String(op.table))}|${part(String(op.rowUid))}|${renderHlc(op.hlc)}`;
    case "set":
      return [
        "set",
        op.mode,
        part(String(op.table)),
        part(String(op.rowUid)),
        part(String(op.field)),
        renderBytes(op.value),
        renderHlc(op.hlc),
        op.mode === "exact_base"
          ? op.base.kind === "absent"
            ? "base|absent"
            : `base|present|${renderHlc(op.base.hlc)}|${part(String(op.base.hash))}`
          : "base|none",
      ].join("|");
  }
}

function renderAttemptBody(body: SemanticAttemptBody): string {
  const header = [
    part(String(body.protocolVersion)),
    part(String(body.writerId)),
    part(String(body.deviceTxnSeq)),
    part(String(body.txnId)),
    part(String(body.attemptNo)),
    part(String(body.authoredEpoch)),
    part(String(body.authoredSchemaGeneration)),
  ].join("|");
  const payload =
    body.kind === "abort" ? `abort|${part(body.reason)}` : `mutation|ops|${body.ops.map(renderOp).join(";")}`;
  return `${header}||${payload}`;
}

export function attemptHashOf(body: SemanticAttemptBody): AttemptHash {
  return `sha256:${sha256HexBytes(encoder.encode(renderAttemptBody(body)))}` as AttemptHash;
}
