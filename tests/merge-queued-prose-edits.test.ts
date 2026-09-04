/**
 * §4.10. Two queued exact-base edits to one field, the first rebased under
 * §4.9 while the second still waits behind it.
 *
 * §4.10 keeps the second edit authored against the version it was written
 * from, so when it meets the rebased version it merges `diff3(B, C, B')`. The
 * whole point is that `B'` is not treated as the version `C` came from. A
 * declared ancestor moved onto `B'` matches at the relay, no merge is raised,
 * and whatever the rebase folded in from another device is overwritten with no
 * conflict reported anywhere.
 *
 * Driven through `authorLocalMutation`, `reconcileRetryables` and the relay's
 * own `evalAttempt`, because the defect lives in how those three compose.
 */

import { describe, expect, it } from "vitest";

import {
  authorLocalMutation,
  currentAttempt,
  fieldKeyOf,
  rowKeyOf,
  type ClientAuthoringConfig,
  type ClientDurableState,
  type LocalMutationIntent,
  type PendingTransaction,
} from "../packages/weftdb/src/core/client/index.ts";
import { reconcileRetryables } from "../packages/weftdb/src/core/client/retry.ts";
import { evalAttempt, fieldKey, rowKey as relayRowKey } from "../packages/weftdb/src/core/relay/index.ts";
import type { RelayState } from "../packages/weftdb/src/core/relay/index.ts";

import type {
  AttemptReceipt,
  CreatorRowSeq,
  Epoch,
  Hlc,
  MutationOp,
  RelaySeq,
  RowUid,
  WriterId,
} from "../packages/weftdb/src/core/protocol/index.ts";

import {
  CLIENT_IDS,
  DEFAULT_WORLD_CONFIG,
  EXACT_FIELDS,
  SCOPE_ID,
  TABLE,
  canonical,
  demoAuthoringConfig,
  initialDurableState,
  initialRelayState,
  initialScopeState,
  encodeRowUid,
  relayConfigFrom,
  scopeOf,
  valueDigest,
} from "./world/world.fixtures.ts";

const DECODER = new TextDecoder();
const text = (value: Uint8Array): string => DECODER.decode(value);

const REMOTE = "w-remote" as WriterId;
const FIELD = EXACT_FIELDS[0];
const ROW_UID: RowUid = encodeRowUid(REMOTE, 1 as CreatorRowSeq);
const ADDRESS = { table: TABLE, rowUid: ROW_UID, field: FIELD };
const NOW_MS = 1_000;
const RELAY_CONFIG = relayConfigFrom(DEFAULT_WORLD_CONFIG);
const SCOPE = initialScopeState(NOW_MS);

const stamp = (wallMs: number, logicalCounter: number): Hlc => ({ wallMs, logicalCounter, writerId: REMOTE });

const HLC_M = stamp(20, 0);
const REMOTE_VALUE = canonical("M-from-remote");

/**
 * A readable stand-in for the application's diff3, so an assertion can name
 * which three inputs the merge actually saw.
 */
const CONFIG: ClientAuthoringConfig = {
  ...demoAuthoringConfig,
  resolveMerge({ local, base, current }) {
    const theirs = current.kind === "absent" ? "ABSENT" : text(current.record.value);
    return canonical(`diff3(base=${base === null ? "null" : text(base)},mine=${text(local)},theirs=${theirs})`);
  },
};

/**
 * The client holds the row but no version of the field, so T1's own ancestor
 * is ABSENT and T2's §2.13 comparison has only one live candidate: T1's set.
 */
function clientWithRowOnly(): ClientDurableState {
  const durable = initialDurableState(CLIENT_IDS[0]);
  return {
    ...durable,
    shadow: {
      ...durable.shadow,
      rows: {
        [rowKeyOf({ table: TABLE, rowUid: ROW_UID })]: {
          scopeId: SCOPE_ID,
          table: TABLE,
          rowUid: ROW_UID,
          liveness: { state: "live", hlc: stamp(10, 0) },
          relaySeq: 1 as RelaySeq,
        } as never,
      },
      fields: {},
    },
  };
}

const HLC_A = stamp(5, 0);
const SYNCED_VALUE = canonical("A");

/**
 * The client holds a synced version of the field (A), so T1's ancestor is
 * RELAY at A. T2's §2.13 comparison then has two live candidates: the
 * unmoved shadow at A and T1's still-unresolved set at B.
 */
function clientWithFieldSynced(): ClientDurableState {
  const durable = clientWithRowOnly();
  return {
    ...durable,
    shadow: {
      ...durable.shadow,
      fields: {
        [fieldKeyOf(ADDRESS)]: {
          scopeId: SCOPE_ID,
          table: TABLE,
          rowUid: ROW_UID,
          field: FIELD,
          value: SYNCED_VALUE,
          hlc: HLC_A,
          relaySeq: 1 as RelaySeq,
        },
      },
    },
  };
}

/** The relay already holds another device's value for the field. */
function relayWithRemoteEdit(): RelayState {
  const relay = initialRelayState(NOW_MS);
  const scope = scopeOf(relay);
  if (scope === null) throw new Error("the seeded relay has no scope");
  return {
    ...relay,
    scopes: {
      ...relay.scopes,
      [String(SCOPE_ID)]: {
        ...scope,
        rows: {
          [relayRowKey(SCOPE_ID, { table: TABLE, rowUid: ROW_UID })]: {
            scopeId: SCOPE_ID,
            table: TABLE,
            rowUid: ROW_UID,
            liveness: { state: "live", hlc: stamp(10, 0) },
            relaySeq: 1 as RelaySeq,
          } as never,
        },
        fields: {
          [fieldKey(SCOPE_ID, ADDRESS)]: {
            scopeId: SCOPE_ID,
            table: TABLE,
            rowUid: ROW_UID,
            field: FIELD,
            value: REMOTE_VALUE,
            hlc: HLC_M,
            relaySeq: 2 as RelaySeq,
          },
        },
      },
    },
  };
}

const editIntent = (value: string): LocalMutationIntent => ({
  ops: [
    {
      kind: "set",
      target: { kind: "row", row: { table: TABLE, rowUid: ROW_UID } },
      field: FIELD,
      value: canonical(value),
      mode: "exact_base",
    },
  ],
});

function opOf(durable: ClientDurableState, id: string): MutationOp {
  const body = currentAttempt(durable.pendingTransactions[id])?.semanticBody;
  if (body === undefined || body.kind !== "mutation") throw new Error("no mutation body");
  return body.ops[0];
}

interface Chain {
  durable: ClientDurableState;
  relay: RelayState;
  readonly t1: string;
  readonly t2: string;
}

/** T1 edits the field, then T2 edits it again on top of T1. */
function twoQueuedEdits(): Chain {
  const first = authorLocalMutation(clientWithRowOnly(), editIntent("B"), CONFIG, NOW_MS);
  if (first === null) throw new Error("T1 authoring refused");
  const second = authorLocalMutation(first.durable, editIntent("C"), CONFIG, NOW_MS + 1);
  if (second === null) throw new Error("T2 authoring refused");
  return {
    durable: second.durable,
    relay: relayWithRemoteEdit(),
    t1: String(first.commit.localTxnRecordId),
    t2: String(second.commit.localTxnRecordId),
  };
}

/** One push through the relay's own evaluator. Returns the retryable outcome. */
function push(chain: Chain, id: string): AttemptReceipt["outcome"] | null {
  const txn = chain.durable.pendingTransactions[id];
  const body = currentAttempt(txn)?.semanticBody;
  if (body === undefined || body.kind !== "mutation") throw new Error("no mutation body");
  const scope = scopeOf(chain.relay) ?? SCOPE;
  const staged = evalAttempt(
    chain.relay,
    scope,
    body.ops,
    txn.writerId,
    0 as CreatorRowSeq,
    RELAY_CONFIG,
    body.protocolVersion,
  );
  if (staged.failure === null) {
    chain.relay = {
      ...chain.relay,
      scopes: {
        ...chain.relay.scopes,
        [String(SCOPE_ID)]: { ...scope, fields: staged.fields, rows: staged.rows },
      },
    };
    return null;
  }
  return staged.failure;
}

/** Deliver a retryable outcome and let §5.6 reconciliation repair the slot. */
function deliver(chain: Chain, id: string, outcome: AttemptReceipt["outcome"]): void {
  const txn = chain.durable.pendingTransactions[id];
  const attempt = currentAttempt(txn);
  if (attempt === null) throw new Error("no attempt");
  if (outcome.kind === "rejected" || outcome.kind === "aborted") throw new Error(`terminal outcome ${outcome.kind}`);
  const receipt: AttemptReceipt = {
    scopeId: SCOPE_ID,
    writerId: txn.writerId,
    deviceTxnSeq: txn.deviceTxnSeq,
    txnId: txn.txnId,
    attemptNo: attempt.attemptNo,
    attemptHash: attempt.attemptHash,
    outcomeEpoch: chain.durable.writerEpoch as Epoch,
    terminal: false,
    outcome,
    outcomeRelaySeq: 2 as RelaySeq,
  };
  chain.durable = {
    ...chain.durable,
    pendingTransactions: {
      ...chain.durable.pendingTransactions,
      [id]: {
        ...txn,
        slotState: { kind: "retryable", latestEvaluatedAttemptNo: attempt.attemptNo, receipt },
      } as PendingTransaction,
    },
  };
  const reconciled = reconcileRetryables(chain.durable, CONFIG, DEFAULT_WORLD_CONFIG.maxClockSkewMs);
  if (reconciled === null) throw new Error("reconcileRetryables did nothing");
  chain.durable = reconciled;
}

/** Push one slot until it applies or runs out of repairs. */
function drain(chain: Chain, id: string): void {
  for (let round = 0; round < 6; round += 1) {
    const outcome = push(chain, id);
    if (outcome === null) return;
    deliver(chain, id, outcome);
  }
  throw new Error(`slot ${id} never settled`);
}

/** T1 pushed once, met the remote value, and was rebased by §4.9. */
function afterT1Rebase(): Chain {
  const chain = twoQueuedEdits();
  const outcome = push(chain, chain.t1);
  expect(outcome?.kind).toBe("merge_required");
  if (outcome === null) throw new Error("unreachable");
  deliver(chain, chain.t1, outcome);
  return chain;
}

describe("§4.10 a queued edit behind a rebased one", () => {
  it("keeps naming the version it was authored from", () => {
    const chain = afterT1Rebase();
    const op = opOf(chain.durable, chain.t2);
    const meta = chain.durable.pendingTransactions[chain.t2].opMetadata[0];

    if (op.kind !== "set" || op.mode !== "exact_base" || op.base.kind !== "present") {
      throw new Error("T2 is not an exact-base set with a present base");
    }
    expect(meta.baseValue).not.toBeNull();
    if (meta.baseValue === null) throw new Error("unreachable");

    expect(text(meta.baseValue)).toBe("B");
    expect(String(op.base.hash)).toBe(
      String(valueDigest(meta.baseValue)),
      // §2.13 authorises the HLC retarget, and only the HLC. Moving the hash
      // onto the rebased bytes says T2 was authored from them, which §4.10
      // exists to deny.
    );
  });

  it("meets the rebase as a conflict and merges against its own ancestor", () => {
    const chain = afterT1Rebase();
    drain(chain, chain.t1);
    drain(chain, chain.t2);

    const scope = scopeOf(chain.relay);
    if (scope === null) throw new Error("the relay has no scope");
    const merged = text(scope.fields[fieldKey(SCOPE_ID, ADDRESS)].value);
    expect(merged).toContain("base=B");
    expect(merged).toContain("mine=C");
  });

  it("does not discard the other device's edit", () => {
    const chain = afterT1Rebase();
    drain(chain, chain.t1);
    drain(chain, chain.t2);

    const scope = scopeOf(chain.relay);
    if (scope === null) throw new Error("the relay has no scope");
    const final = text(scope.fields[fieldKey(SCOPE_ID, ADDRESS)].value);
    expect(final).toContain("M-from-remote");
  });
});

describe("§2.13 the retarget the rebase is entitled to", () => {
  it("moves the declared HLC onto the rebased op", () => {
    const chain = afterT1Rebase();
    const t1 = opOf(chain.durable, chain.t1);
    const t2 = opOf(chain.durable, chain.t2);
    if (t2.kind !== "set" || t2.mode !== "exact_base" || t2.base.kind !== "present") {
      throw new Error("T2 is not an exact-base set with a present base");
    }

    expect(t2.base.hlc).toEqual(t1.hlc);
  });

  it("leaves the overlay key owned and the ancestor bytes retained", () => {
    const chain = afterT1Rebase();
    const meta = chain.durable.pendingTransactions[chain.t2].opMetadata[0];

    expect(meta.baseSource).toEqual({
      kind: "pending",
      localTxnRecordId: chain.t1,
      opIndex: 0,
    });
    expect(chain.durable.overlay.fields[fieldKeyOf(ADDRESS)]).toBeDefined();
  });
});

describe("§2.13 the newest live version wins the comparison, not the shadow by default", () => {
  it("names T1's queued B, not the synced A the shadow still shows", () => {
    const first = authorLocalMutation(clientWithFieldSynced(), editIntent("B"), CONFIG, NOW_MS);
    if (first === null) throw new Error("T1 authoring refused");
    const t1Id = String(first.commit.localTxnRecordId);
    const t1Op = opOf(first.durable, t1Id);
    if (t1Op.kind !== "set" || t1Op.mode !== "exact_base" || t1Op.base.kind !== "present") {
      throw new Error("T1 is not an exact-base set with a present base");
    }
    expect(t1Op.base.hlc).toEqual(HLC_A);

    const second = authorLocalMutation(first.durable, editIntent("C"), CONFIG, NOW_MS + 1);
    if (second === null) throw new Error("T2 authoring refused");
    const t2Id = String(second.commit.localTxnRecordId);
    const t2Op = opOf(second.durable, t2Id);
    const t2Meta = second.durable.pendingTransactions[t2Id].opMetadata[0];
    if (t2Op.kind !== "set" || t2Op.mode !== "exact_base" || t2Op.base.kind !== "present") {
      throw new Error("T2 is not an exact-base set with a present base");
    }

    expect(t2Op.base.hlc).toEqual(t1Op.hlc);
    expect(t2Meta.baseSource).toEqual({
      kind: "pending",
      localTxnRecordId: first.commit.localTxnRecordId,
      opIndex: 0,
    });
    expect(t2Meta.baseValue).not.toBeNull();
    if (t2Meta.baseValue === null) throw new Error("unreachable");
    expect(text(t2Meta.baseValue)).toBe("B");
  });
});
