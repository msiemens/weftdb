import type { FieldName, Rejection, RowOp, SetOp, WeftOp, WireValue } from "weftdb/core";

/**
 * A queued op, and for a `set` on a diff3 field the version it was written against. `baseHash` is
 * `stableHash` of that value and §5.4 has the relay compare the hash alone, so the ancestor stays on
 * this device and `toWireOp` drops it from every push.
 *
 * `rebase` merges from here because a row's `diff3Base` follows the relay and moves while a write
 * to it is unsent, where the merge base for a refused write is the version that write was authored
 * against (§5.4).
 */
export type OutboxOp = RowOp | (SetOp & { diff3Ancestor?: WireValue });

export type QuarantinedOp = OutboxOp & {
  rejectedAt: number;
  reason: Rejection["reason"];
  serverValue?: WireValue;
  /**
   * The `first_seen_at` of the row this write was made to, which is the only identity a row has
   * (§5.8). `create` and `append` stamp a fresh one and `restore` does not (§5.9), so it tells a
   * later life of a reused id apart from the life this write belongs to. Null while the row has
   * never been acknowledged, which an ack fills in.
   */
  rowIdentity: number | null;
};

/**
 * An op as the relay is given it. A diff3 ancestor is a second full copy of the value beside the
 * one being sent, so a note pushed with one costs twice its length on every keystroke that reaches
 * a sync, and §5.4 has the relay hold no ancestor at all.
 */
export function toWireOp(op: OutboxOp): WeftOp {
  if (op.kind !== "set") return op;
  const { diff3Ancestor: _diff3Ancestor, ...wire } = op;
  return wire;
}

export function opKey(op: WeftOp): string {
  return [op.txnId, op.tableName, op.rowId, op.kind, op.kind === "set" ? op.field : ""].join("\0");
}

/** The value the last write to this field in an ordered run of ops leaves in it (§5.8). */
export function lastValueFor(ops: readonly OutboxOp[], field: FieldName): WireValue | undefined {
  for (let index = ops.length - 1; index >= 0; index -= 1) {
    const op = ops[index];
    if (op?.kind === "set" && op.field === field) return op.value;
  }
  return undefined;
}
