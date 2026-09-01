/**
 * Persistence contracts: the durable-state boundary, column-level writes,
 * and the commit/notification timing the runtime must honour.
 *
 * No read path. §7.11 keeps ordinary reads local through generated queries.
 * Domain columns and `_weft_relay_*` land on the same SQLite rows those
 * queries read.
 */

import type {
  CanonicalBytes,
  FieldAddress,
  Hlc,
  LivenessState,
  RelaySeq,
  Revision,
  RowAddress,
  TombstoneSeq,
} from "../../core/protocol/index.ts";
import type { ClientDurableState } from "../../core/client/index.ts";

// ===========================================================================
// 1. The durable-state boundary
// ===========================================================================

/**
 * Durable protocol state, committed atomically. May map onto many SQLite
 * rows; need not serialize one object.
 */
export interface AtomicStore {
  load(): Promise<ClientDurableState>;

  /**
   * Throws `RevisionConflictError` (or anything `isRevisionConflict` accepts)
   * when `expectedRevision` no longer matches. Any other throw is not retryable.
   */
  commit(expectedRevision: ClientDurableState["revision"], next: ClientDurableState): Promise<void>;
}

/**
 * Lost optimistic-concurrency race. Retryable because the event was never
 * consumed and no effect escaped. An IO failure must not be retried: a
 * partial write may already be durable. Stores may throw this class or
 * `{ code: "revision_conflict" }`.
 */
export class RevisionConflictError extends Error {
  readonly code = "revision_conflict";

  constructor(
    readonly expectedRevision: ClientDurableState["revision"],
    message = "durable revision changed under this commit",
  ) {
    super(message);
    this.name = "RevisionConflictError";
  }
}

/** Structural match so a store from another module or realm still qualifies. */
export function isRevisionConflict(error: unknown): boolean {
  if (error instanceof RevisionConflictError) return true;
  if (typeof error !== "object" || error === null) return false;
  const code: unknown = (error as { readonly code?: unknown }).code;
  return code === "revision_conflict";
}

/**
 * Stronger boundary so a typed domain change and its protocol intent commit
 * together.
 */
export interface DomainTransaction<DomainTx = unknown> {
  run<T>(fn: (tx: DomainTx) => Promise<T> | T): Promise<T>;
}

// ===========================================================================
// 2. Storage write contract
// ===========================================================================
//
// §2.12 puts the domain column and `_weft_relay_<field>` in one row:
//
//     domain column           currently visible value, including unsettled local writes
//                             == `ApplicationOverlay`
//     _weft_relay_<field>     authoritative state as last admitted (§5.4)
//     _weft_relay_hlc_<field> == `ShadowState`
//
// In production the domain columns ARE the overlay. They must map onto the
// same rows the application reads and writes. A side table would violate
// §7.13: the core would reconcile a structure nobody reads.
//
// Optimistic local visibility spans the whole pending lifetime until §5.5
// finalization. It is not transaction-scoped and not §2.13 intra-transaction
// visibility.

/**
 * §2.12 shadow columns. Nothing outside the protocol layer may write them:
 * a write from elsewhere breaks §8.21 with no type error.
 *
 * `livenessState` is `_weft_relay_liveness_state`. §7.11 filters on the
 * unprefixed visible `_weft_liveness_state`. Conflating them leaves a
 * locally deleted row on screen.
 */
export interface ShadowColumnWrite {
  readonly row: RowAddress;
  readonly rowServerSeq: RelaySeq;
  readonly tombstoneSeq: TombstoneSeq | null;
  readonly livenessState: LivenessState;
  readonly livenessHlc: Hlc;
  /** `_weft_relay_<field>` + `_weft_relay_hlc_<field>`, keyed by column. */
  readonly fields: Readonly<Record<string, { readonly value: CanonicalBytes; readonly hlc: Hlc } | null>>;
}

/**
 * One field's currently visible domain value.
 *
 * `source` is required by §5.5 finalization: `local` means unsettled intent
 * owns the key; `authoritative` means the shadow value is installed. A null
 * `value` is §2.10 absence.
 */
export interface DomainColumnWrite {
  readonly address: FieldAddress;
  readonly column: string;
  readonly value: CanonicalBytes | null;
  readonly source: "local" | "authoritative";
}

/**
 * §7.11 `_weft_liveness_state` and derived `_weft_deleted_hlc` (null when
 * live). `_weft_deleted_hlc` is derived; nothing may write it directly.
 *
 * Overlay `rows` make a locally authored §4.11 `delete` visible before any
 * relay outcome; `finalizeTerminals` reconciles it by the same §5.5 rule.
 */
export interface VisibleLivenessWrite {
  readonly row: RowAddress;
  /** §7.11 `_weft_liveness_state`: overlay if locally owned, else shadow. */
  readonly visible: LivenessState;
  /**
   * §7.11 `_weft_deleted_hlc`: null when live. Derived from liveness, so
   * the two cannot disagree.
   */
  readonly deletedHlc: Hlc | null;
  /**
   * §2.12 `_weft_dirty`. True while unsettled local intent owns any key of
   * this row. Derived; not an input to a decision.
   */
  readonly dirty: boolean;
}

/**
 * §5.9 materialize-visible-state, as data. Applied inside one transaction
 * and never split: no observer may see an intermediate state.
 */
export interface MaterializationBatch {
  readonly revision: Revision;
  readonly shadow: readonly ShadowColumnWrite[];
  readonly domain: readonly DomainColumnWrite[];
  readonly liveness: readonly VisibleLivenessWrite[];
  /**
   * §5.14 set replacement. Rows the snapshot omits are gone (§5.15) and
   * must be deleted; merging would keep purged rows.
   */
  readonly replacesAll: boolean;
  /** §5.9. `last_server_seq = through_seq`, set in the same transaction. */
  readonly cursor: RelaySeq;
}

/**
 * §5.5 finalization. Getting it wrong is silent data loss. Implemented in
 * `finalizeTerminals`. §2.12, §5.5 and §8.21 require the overlay to match
 * the shadow on every key no unsettled intent owns.
 *
 * When a transaction is terminal AND the cursor has reached
 * `outcomeRelaySeq`, every field key it held takes the shadow value,
 * unless another still-unsettled transaction owns that key. Without the
 * exception, settling A overwrites still-pending B; §1.6 keeps no history
 * of superseded values, so B's edit is gone.
 *
 * Finalization waits for the cursor. `changedCurrentState` is insufficient
 * because §5.4 completeness is relative to the cursor, so dropping the
 * overlay early can expose a stale shadow value.
 */

// Four commit boundaries, each one SQLite transaction. The runtime satisfies
// all four by committing each whole transition in a single boundary.
//
//   local_mutation  §7.13. Domain change, row-uid/HLC/sequence allocation,
//                   sync transaction, §2.13 metadata, and revision increment
//                   together. "No durable application mutation exists without
//                   durable synchronization intent."
//   pull            §5.9 / §8.15. Revalidation, field/row application, §6.10
//                   floor processing against post-pull row state (§5.10, §8.16),
//                   §5.19 reconciliation, materialization, then cursor advance.
//   snapshot        §5.13/§5.14. Authoritative set replacement.
//   finalization    §5.5. Finalization plus its materialization.
//
// Pull ordering is checked against §6.9 / §8.27 (tombstone floor) and
// §5.7 / §8.19 (cursor bound). Atomicity is checked by `atomicity.test.ts`.

// ===========================================================================
// 3. Notification, relative to the commit
// ===========================================================================
//
// §5.9: materialize, COMMIT, then emit. An observer that re-queries SQLite
// must never see unpersisted state. The core returns effects and cannot
// observe when they run; the runtime maps them 1:1 with no coalescing.
//
// A notification never rides a transition that committed nothing
// (`world.test.ts`). `continueWith` suppresses a second post-authoring
// notification so a `step` emits at most one `notify_local_observers`.
// A commit may emit none: handshake admission moves no materialized column.
