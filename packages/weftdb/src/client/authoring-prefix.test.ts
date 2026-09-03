/**
 * Sequential exact-base authoring: later ops in one intent name the prefix,
 * not the pre-attempt shadow.
 */
import { describe, expect, it } from "vitest";

import { authorLocalMutation, currentAttempt, rowKeyOf } from "../core/client/index.ts";
import type { ClientDurableState } from "../core/client/index.ts";
import type { CreatorRowSeq, Hlc, RowUid, WriterId } from "../core/protocol/index.ts";
import {
  CLIENT_IDS,
  EXACT_FIELDS,
  TABLE,
  canonical,
  demoAuthoringConfig,
  initialDurableState,
  encodeRowUid,
} from "../../../../tests/world/world.fixtures.ts";

const HLC = { wallMs: 1, logicalCounter: 0, writerId: "w-remote" } as unknown as Hlc;

function withRow(state: ClientDurableState, rowUid: RowUid): ClientDurableState {
  return {
    ...state,
    shadow: {
      ...state.shadow,
      rows: {
        ...state.shadow.rows,
        [rowKeyOf({ table: TABLE, rowUid })]: {
          table: TABLE,
          rowUid,
          liveness: { state: "live", hlc: HLC },
        } as never,
      },
    },
  };
}

describe("intra-attempt exact-base prefix", () => {
  it("the second exact-base set names the first op as PENDING base_source", () => {
    const rowUid = encodeRowUid(`w-${String(CLIENT_IDS[0])}` as WriterId, 1 as CreatorRowSeq);
    const field = EXACT_FIELDS[0];
    const authored = authorLocalMutation(
      withRow(initialDurableState(CLIENT_IDS[0]), rowUid),
      {
        ops: [
          {
            kind: "set",
            target: { kind: "row", row: { table: TABLE, rowUid } },
            field,
            value: canonical("B"),
            mode: "exact_base",
          },
          {
            kind: "set",
            target: { kind: "row", row: { table: TABLE, rowUid } },
            field,
            value: canonical("C"),
            mode: "exact_base",
          },
        ],
      },
      demoAuthoringConfig,
      1_000,
    );
    expect(authored).not.toBeNull();
    if (authored === null) throw new Error("unreachable");

    const txn = authored.durable.pendingTransactions[String(authored.commit.localTxnRecordId)];
    expect(txn).toBeDefined();
    const body = currentAttempt(txn)?.semanticBody;
    expect(body?.kind).toBe("mutation");
    if (body === undefined || body.kind !== "mutation") throw new Error("unreachable");

    const first = body.ops[0];
    const second = body.ops[1];
    expect(first.kind).toBe("set");
    expect(second.kind).toBe("set");
    if (first.kind !== "set" || second.kind !== "set" || second.mode !== "exact_base") {
      throw new Error("unreachable");
    }
    expect(second.base).toEqual({
      kind: "present",
      hlc: first.hlc,
      hash: demoAuthoringConfig.digest(canonical("B")),
    });
    expect(txn.opMetadata[1]?.baseSource).toEqual({
      kind: "pending",
      localTxnRecordId: authored.commit.localTxnRecordId,
      opIndex: 0,
    });
  });
});
