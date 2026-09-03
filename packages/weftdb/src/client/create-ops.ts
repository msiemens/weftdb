/**
 * §7.13 op construction for a row's opening fields.
 */

import type { LocalFieldMergeMode, LocalMutationOp } from "../core/client/index.ts";
import type { CanonicalBytes, FieldName, TableName } from "../core/protocol/index.ts";

export interface OpeningField {
  readonly field: FieldName;
  readonly value: CanonicalBytes;
  readonly mode: LocalFieldMergeMode;
}

/**
 * §7.13. A `create` op followed by a `set` for each opening field, every set
 * targeting the row the create makes (`{ kind: "created", opIndex: 0 }`).
 */
export function buildCreateRowOps(table: TableName, fields: readonly OpeningField[]): LocalMutationOp[] {
  const ops: LocalMutationOp[] = [{ kind: "create", table }];
  for (const opening of fields) {
    ops.push({
      kind: "set",
      target: { kind: "created", opIndex: 0 },
      field: opening.field,
      value: opening.value,
      mode: opening.mode,
    });
  }
  return ops;
}
