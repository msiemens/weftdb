/**
 * Row-uid encoding shared by the client's `encodeRowUid` (minted on every
 * local `create`) and the relay's `parseRowUid` (creator-namespace
 * check against `row_uid_collision`). Both sides must agree: the relay
 * recovers `creatorWriterId`/`creatorRowSeq` from the bytes the client sent.
 *
 * The encoding is not protocol-fixed: any injective encoding of
 * `(writerId, creatorRowSeq)` would work. This file is the shared choice.
 */

import type { CreatorRowSeq, RowUid, RowUidParts, WriterId } from "../../core/protocol/index.ts";

const SEPARATOR = "#";
const CANONICAL_DECIMAL_INTEGER = /^(?:0|[1-9][0-9]*)$/;

export function encodeRowUid(writerId: WriterId, creatorRowSeq: CreatorRowSeq): RowUid {
  return `${String(writerId)}${SEPARATOR}${String(creatorRowSeq)}` as RowUid;
}

export function parseRowUid(rowUid: RowUid): RowUidParts | null {
  const raw = String(rowUid);
  const at = raw.lastIndexOf(SEPARATOR);
  if (at <= 0) return null;
  const seqStr = raw.slice(at + 1);
  if (!CANONICAL_DECIMAL_INTEGER.test(seqStr)) return null;
  const seq = Number(seqStr);
  if (!Number.isSafeInteger(seq)) return null;
  return {
    creatorWriterId: raw.slice(0, at) as WriterId,
    creatorRowSeq: seq as CreatorRowSeq,
  };
}
