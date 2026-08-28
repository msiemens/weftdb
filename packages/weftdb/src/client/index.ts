import {
  BASE_FIELDS,
  compareHlc,
  diff3,
  HlcClock,
  fieldName,
  parseHlc,
  stableHash,
  wireText,
  type DeviceId,
  type FieldName,
  type HlcString,
  type Rejection,
  type RowId,
  type RowOp,
  type SchemaHash,
  type ScopeId,
  type SetOp,
  type TableName,
  type TxnId,
  type WeftOp,
  type WireValue,
} from "weftdb/core";
import type {
  FieldRecord,
  HandshakeRequest,
  HandshakeResponse,
  PullBatch,
  PushAck,
  RowRecord,
  Snapshot,
} from "weftdb/server";
import type { SchemaDefinition } from "weftdb/schema";
import type { AsyncSyncTransport, PushResult } from "./transport.ts";

/**
 * A write addressed a row this device does not hold.
 *
 * Separate from an ordinary `Error` because it is the one failure a mutator has that an application
 * can be expected to meet in normal use. An edit debounced behind a keystroke reaches the client
 * after the row was deleted, here or on another device, and there is nothing left to write to. A
 * caller that can tell this apart can drop the edit and carry on, where anything else is a fault.
 *
 * It crosses the worker boundary as a message, so a page holding a mirror sees an `Error` with this
 * `name` and matches on that.
 */
export class WeftMissingRowError extends Error {
  readonly tableName: TableName;
  readonly rowId: RowId;

  constructor(tableName: TableName, rowId: RowId) {
    super(`missing local row: ${tableName}/${rowId}`);
    this.name = "WeftMissingRowError";
    this.tableName = tableName;
    this.rowId = rowId;
  }
}

/** Whether a failure is a write to a row the device no longer holds, however it reached the caller. */
export function isMissingRowError(error: unknown): boolean {
  return error instanceof Error && error.name === "WeftMissingRowError";
}

/**
 * What the relay last said about a row, and nothing else. Written only where a relay record is
 * applied (`applyBatch`, `applySnapshot`, `applyAcks`), so it says nothing about any write this
 * device has queued or had set aside.
 *
 * A reader wanting the row the person is looking at wants `LocalRow` itself. Reading the relay's
 * copy where the visible one was meant is how a device came to set a delete of its own aside as
 * `row_absent` against a row the scope was holding live (§5.5).
 */
export interface RelayRow {
  fields: Map<FieldName, WireValue>;
  hlc: Map<FieldName, HlcString>;
  /**
   * The row-level liveness register (§5.9). Null is live, an HLC is the stamp of the delete that
   * holds it.
   */
  deletedHlc: HlcString | null;
  /**
   * The highest stamp the relay's register has taken, from a delete or from a restore. A register
   * op this device authors has to outrank it for the relay to carry it out, and the relay carries
   * out a losing one by doing nothing (§5.9). A restore leaves `deletedHlc` null while moving the
   * register, so the stamp cannot be read back off `deletedHlc`.
   */
  registerHlc: HlcString | null;
  /**
   * The sequence the relay's row record carried when this device last read it, and null for a row
   * the relay has never named. It is what the tombstone floor is compared against to decide the
   * relay has purged this row (§5.9), so a row without one is local work the floor says nothing
   * about.
   */
  serverSeq: number | null;
  firstSeenAt: number | null;
}

export interface LocalRowInternals {
  _weft_rev: number;
  _weft_dirty: number;
}

/**
 * A row as this device shows it. Every member outside `relay` is the relay's record with this
 * device's unacknowledged work replayed over it, which is the equivalence §9.5 states, and
 * `replayRow` is what recomputes them.
 */
export interface LocalRow {
  id: RowId;
  scopeId: ScopeId;
  /**
   * The collection this row belongs to. A row id is unique within its table and nowhere else,
   * so anything that keys rows by id alone (a query's result set, an identity cache) conflates
   * two collections that happen to share one.
   */
  tableName: TableName;
  created: string;
  fields: Map<FieldName, WireValue>;
  hlc: Map<FieldName, HlcString>;
  /** The liveness register this device shows (§5.9), which every read has to filter on (§4.1). */
  deletedHlc: HlcString | null;
  relay: RelayRow;
  internals: LocalRowInternals;
}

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
 * Somewhere durable for the client to write itself to. §4.1 makes local storage the client's
 * state instead of a cache of it, and §10 depends on that. Unsent ops have to sit on disk
 * across a restart, with no session present, until sign-in lets them push.
 *
 * `save` resolves when the write has committed and rejects when it has not, and that promise is
 * what every mutator hands back, so a caller that awaits a write is told which of the two
 * happened, and the state a caller sees is one the database holds.
 */
export interface ClientPersistence {
  save(client: WeftClient): Promise<void>;
}

export class WeftClient {
  readonly scopeId: ScopeId;
  readonly deviceId: DeviceId;
  readonly schema: SchemaDefinition;
  /**
   * Every row this device holds, deleted or not. Deletion is a register on the row (§5.9), so a
   * deleted row stays here with everything it was holding, and `internals.deletedHlc` is what says
   * it is gone. A key leaves only where the row itself has (a purge, or a discarded creation).
   */
  readonly rows = new Map<string, LocalRow>();
  readonly outbox: OutboxOp[] = [];
  readonly outboxAttempts = new Map<string, number>();
  readonly quarantine: QuarantinedOp[] = [];
  lastServerSeq = 0;
  /**
   * Which run of the scope's history `lastServerSeq` was counted in, as the server named it.
   * Undefined until the first handshake answers.
   */
  serverEpoch: string | undefined;
  /** Set when an incremental pull could not cover the gap; cleared by a snapshot. */
  resyncRequired = false;
  /** Attached by a store; every state change is written through to it. */
  persistence: ClientPersistence | undefined;
  readonly clock: HlcClock;
  private readonly now: () => number;
  /**
   * Rows whose stored copy may be out of date, as `table\0row` keys. A store writes these and
   * leaves the rest alone. Without them the only way to persist a keystroke is to write every
   * row the device holds, which on a long list is a fifth of a second of blocked typing.
   *
   * A key is recorded whether the row was written, deleted or brought back. What the client
   * holds under it now decides which of those the store performs.
   */
  readonly touchedRows = new Set<string>();
  /**
   * The highest `_weft_rev` each `table\0row` key has held, over every life of that key this client
   * has seen. `RowIdentityCache` decides a row's identity by its revision alone (§8.2) and keeps
   * its entry after the row leaves, so a life that restarted the count would be handed back as the
   * frozen object from the life before as soon as an edit walked the revision up to a number the
   * key had already used.
   */
  private readonly revCeiling = new Map<string, number>();
  /** Unsent ops per row, unsent creations per row, and the length those were indexed at. */
  private readonly queuedByRow = new Map<string, OutboxOp[]>();
  private readonly queuedCreatesByRow = new Map<string, number>();
  private queuedIndexedLength = -1;

  constructor(scopeId: ScopeId, deviceId: DeviceId, schema: SchemaDefinition, now: () => number = Date.now) {
    this.scopeId = scopeId;
    this.deviceId = deviceId;
    this.schema = schema;
    this.now = now;
    this.clock = new HlcClock(deviceId, now);
  }

  async create(
    tableName: TableName,
    rowId: RowId,
    values: Record<FieldName, WireValue>,
    txnId = randomTxnId(),
  ): Promise<void> {
    await this.insertRow(tableName, rowId, values, "create", txnId);
  }

  /**
   * Opens an append-class row (§9.23). The relay stamps `rows.class` from the kind of the op that
   * opened the row (§5.3), so the class rides on that op and a device that crashes between the
   * queue and the push still opens the row as an event log.
   */
  async append(
    tableName: TableName,
    rowId: RowId,
    values: Record<FieldName, WireValue>,
    txnId = randomTxnId(),
  ): Promise<void> {
    await this.insertRow(tableName, rowId, values, "append", txnId);
  }

  private async insertRow(
    tableName: TableName,
    rowId: RowId,
    values: Record<FieldName, WireValue>,
    kind: "create" | "append",
    txnId: TxnId,
  ): Promise<void> {
    const key = localKey(tableName, rowId);
    // A deleted row is still here, and the relay refuses a `create` against a row it holds
    // whether that row is live or tombstoned (§5.9), so both answer the same way.
    if (this.rows.has(key)) throw new Error(`local row already exists: ${tableName}/${rowId}`);
    const created = new Date(this.now()).toISOString();
    this.rows.set(key, emptyRow(rowId, this.scopeId, tableName, this.beginRev(key)));
    this.pushOutbox(this.rowOp(tableName, rowId, kind, txnId));
    const initialValues: Array<[FieldName, WireValue]> = [
      [fieldName("id"), rowId],
      [fieldName("scope_id"), this.scopeId],
      [fieldName("created"), created],
      ...typedEntries(values),
    ];
    for (const [field, value] of initialValues) {
      this.pushOutbox(this.setOp(tableName, rowId, field, value, txnId));
    }
    // The row has nothing but its queued opening writes, so the replay is the whole of what makes
    // it visible. A query selecting a base field cannot match a row that lacks one, and a decoder
    // reads a missing one as blank, so a new row is invisible to the application until this runs
    // (§4.1).
    this.replayRow(tableName, rowId);
    this.recomputeDirty(tableName, rowId);
    await this.persist();
  }

  async update(
    tableName: TableName,
    rowId: RowId,
    values: Record<FieldName, WireValue>,
    txnId = randomTxnId(),
  ): Promise<void> {
    // Append-class rows accept no `set` after the transaction that created them, from any
    // client (§9.23). Queuing one locally would show a value that is never going to be real
    // and put the edit in quarantine when the server refuses it. Delete and restore are
    // refused here for the same reason, instead of being sent.
    this.rejectAppendClassLifecycle(tableName, "edited");
    const row = this.requireRow(tableName, rowId);
    for (const [field, value] of typedEntries(values)) {
      const merge = this.schema.collections[tableName]?.fields[field]?.merge ?? "lww";
      // A field holds one value, so an unsent write to it replaces the one already queued
      // instead of following it. Sending both would be pointless under last-writer-wins and
      // actively wrong under diff3, where the second edit's ancestor is a version only this
      // device ever held.
      this.supersedeQueuedSet(tableName, rowId, field);
      const op = this.setOp(tableName, rowId, field, value, txnId);
      if (merge === "diff3") {
        const ancestor = this.ancestorFor(row, tableName, rowId, field);
        op.diff3Ancestor = ancestor;
        op.baseHash = stableHash(ancestor);
      }
      this.pushOutbox(op);
    }
    this.replayRow(tableName, rowId);
    this.recomputeDirty(tableName, rowId);
    await this.persist();
  }

  async delete(tableName: TableName, rowId: RowId, txnId = randomTxnId()): Promise<void> {
    // Append-class rows are neither deletable nor restorable, and the server would reject
    // the op anyway; refusing locally keeps the event log intact instead of removing a row
    // the push can never take back.
    this.rejectAppendClassLifecycle(tableName, "deleted");
    this.requireRow(tableName, rowId);
    const hlc = this.clock.next();
    // The queue, and nothing else. §5.9 has a delete leave every field value in place, and the
    // relay's record is where this device holds them, so a restore has them without anything
    // having carried them anywhere (§9.23c). What the person sees is the replay below, which is
    // also what makes discarding the delete put the row back without repairing anything.
    this.pushOutbox({ scopeId: this.scopeId, tableName, rowId, kind: "delete", hlc, txnId });
    this.replayRow(tableName, rowId);
    this.recomputeDirty(tableName, rowId);
    await this.persist();
  }

  async restore(
    tableName: TableName,
    rowId: RowId,
    values: Record<FieldName, WireValue>,
    txnId = randomTxnId(),
  ): Promise<void> {
    this.rejectAppendClassLifecycle(tableName, "restored");
    this.requireBuriedRow(tableName, rowId);
    for (const [field, value] of typedEntries(values)) {
      if (BASE_FIELDS.has(field)) continue;
      this.pushOutbox(this.setOp(tableName, rowId, field, value, txnId));
    }
    this.pushOutbox(this.rowOp(tableName, rowId, "restore", txnId));
    this.replayRow(tableName, rowId);
    this.recomputeDirty(tableName, rowId);
    await this.persist();
  }

  getRow(tableName: TableName, rowId: RowId): MaterializedRow | undefined {
    const row = this.rows.get(localKey(tableName, rowId));
    return row !== undefined && isShownLive(row) ? materializeRow(row) : undefined;
  }

  listRows(tableName: TableName): MaterializedRow[] {
    const prefix = `${tableName}\0`;
    return [...this.rows.entries()]
      .filter(([key, row]) => key.startsWith(prefix) && isShownLive(row))
      .map(([, row]) => materializeRow(row));
  }

  /** Whether this device holds the row and shows its liveness register clear (§5.9). */
  isRowLive(tableName: TableName, rowId: RowId): boolean {
    const row = this.rows.get(localKey(tableName, rowId));
    return row !== undefined && isShownLive(row);
  }

  isRowDirty(tableName: TableName, rowId: RowId): boolean {
    return this.isDirty(tableName, rowId);
  }

  listQuarantine(): readonly QuarantinedOp[] {
    return [...this.quarantine];
  }

  exportQuarantinedTxn(txnId: TxnId): readonly QuarantinedOp[] {
    return this.quarantine.filter((op) => op.txnId === txnId);
  }

  async discardQuarantinedTxn(txnId: TxnId): Promise<void> {
    const discarded = this.quarantine.filter((op) => op.txnId === txnId);
    if (discarded.length === 0) return;
    this.quarantine.splice(0, this.quarantine.length, ...this.quarantine.filter((op) => op.txnId !== txnId));
    // A row a discarded transaction opened goes with it, whichever kind of op opened it. That
    // transaction is the whole of this device's claim that the row is there, so leaving it shows
    // the person work they have just discarded, and what the scope holds under the id comes back
    // through the re-pull below.
    for (const op of discarded) {
      if (op.kind !== "create" && op.kind !== "append" && op.kind !== "restore") continue;
      if (this.isNamedEventRow(op.tableName, op.rowId)) continue;
      const key = localKey(op.tableName, op.rowId);
      this.retireRev(key);
      this.rows.delete(key);
      this.touch(key);
    }
    // Everything else the discard did is the entries leaving the replay. A delete set aside is
    // gone from it, so the row it buried is back without anything having been repaired.
    this.settleRows(new Set(discarded.map((op) => localKey(op.tableName, op.rowId))));
    // Discarding is "drop the local change and re-pull" (§5.5), and the re-pull is what says
    // what the scope holds under an id this device has just stopped claiming.
    this.resyncRequired = true;
    await this.persist();
  }

  /**
   * Sends a set-aside transaction again (§5.5), and answers with the writes it could not send.
   * A caller that shows quarantine has to say what happened to each one, because a repair the
   * person asked for that reached nothing is the silent failure §5.5 forbids.
   */
  async retryQuarantinedTxn(txnId: TxnId): Promise<readonly QuarantinedOp[]> {
    const retrying = this.quarantine.filter((op) => op.txnId === txnId);
    this.quarantine.splice(0, this.quarantine.length, ...this.quarantine.filter((op) => op.txnId !== txnId));
    // A transaction that makes the row keeps its opening writes however long it has been set
    // aside, because the server takes a new row's base fields there and nowhere else (§9.24).
    const opening = new Set(
      retrying
        .filter((op) => op.kind === "create" || op.kind === "append")
        .map((op) => localKey(op.tableName, op.rowId)),
    );
    const undeliverable: QuarantinedOp[] = [];
    for (const op of retrying) {
      const {
        rejectedAt: _rejectedAt,
        reason: _reason,
        serverValue: _serverValue,
        rowIdentity: _rowIdentity,
        ...wireOp
      } = op;
      if (wireOp.kind === "set" && !opening.has(localKey(wireOp.tableName, wireOp.rowId))) {
        // The write speaks for the row it was made to and for no other (§5.8). A `create` that
        // reused the id since made a row this write never saw, and sending it there is refused
        // nowhere, because the rebase behind a `merge_required` certifies whatever it produces
        // and the text lands on every device holding a row that never had it (§5.4).
        const held = this.rows.get(localKey(op.tableName, op.rowId));
        if (held !== undefined && op.rowIdentity !== held.relay.firstSeenAt) {
          undeliverable.push(op);
          this.quarantine.push(op);
          continue;
        }
        if (this.hasLaterWrite(wireOp)) continue;
        this.supersedeQueuedSet(wireOp.tableName, wireOp.rowId, wireOp.field);
      }
      this.pushOutbox(wireOp);
    }
    this.settleRows(new Set(retrying.map((op) => localKey(op.tableName, op.rowId))));
    await this.persist();
    return undeliverable;
  }

  /**
   * Whether a write of this device's outranks the one being retried. Both queues hold writes the
   * scope has not been given, so a write the person made after the one they are retrying is
   * still the last thing they said about the field, and re-queueing the older one behind it would
   * send the text they typed over.
   */
  private hasLaterWrite(op: SetOp): boolean {
    const later = (candidate: WeftOp): boolean =>
      candidate.kind === "set" &&
      candidate.tableName === op.tableName &&
      candidate.rowId === op.rowId &&
      candidate.field === op.field &&
      compareHlc(candidate.hlc, op.hlc) > 0;
    return this.outbox.some(later) || this.quarantine.some(later);
  }

  /**
   * One sync: handshake, push what is queued, pull what is new, and re-derive from a snapshot
   * where an incremental batch cannot describe what was missed. A relay on this thread reaches it
   * through `inProcessTransport(server)`.
   */
  async syncWith(transport: AsyncSyncTransport, schemaHash: SchemaHash): Promise<void> {
    const outcome = this.handshakeOutcome(await transport.handshake(this.handshakeRequest(schemaHash)));
    if (outcome === "abort") return;
    if (outcome === "resync") await this.applySnapshot(await transport.snapshot(this.scopeId));
    await this.flushWith(transport);
    await this.applyPull(await transport.pull(this.scopeId, this.lastServerSeq));
    // The floor can advance between the handshake and the pull, so the incremental path
    // reports when it cannot cover the gap and the session falls back to a snapshot.
    if (this.resyncRequired) await this.applySnapshot(await transport.snapshot(this.scopeId));
  }

  /**
   * Sends the outbox. Every exit from the push loop changes durable state (drained, re-stamped,
   * rebased or quarantined), so the write-through happens once, whichever way it ends.
   */
  async flushWith(transport: AsyncSyncTransport): Promise<void> {
    try {
      let attempts = 0;
      while (this.outbox.length > 0 && attempts < MAX_PUSH_ATTEMPTS) {
        attempts += 1;
        const sent = [...this.outbox];
        if (this.applyPushResult(await transport.push(this.scopeId, sent.map(toWireOp)), sent) === "stop") return;
      }
    } finally {
      await this.persist();
    }
  }

  handshakeRequest(schemaHash: SchemaHash): HandshakeRequest {
    return {
      scopeId: this.scopeId,
      deviceId: this.deviceId,
      schemaHash,
      schemaVersion: this.schema.schemaVersion,
      lastServerSeq: this.lastServerSeq,
      ...(this.serverEpoch === undefined ? {} : { epoch: this.serverEpoch }),
    };
  }

  private handshakeOutcome(response: HandshakeResponse): "abort" | "resync" | "continue" {
    if (response.ok) {
      this.serverEpoch = response.epoch;
      return "continue";
    }
    // A schema the server will not accept is not something syncing harder can fix; pushing
    // anyway would only collect rejections.
    if (response.reason === "schema_mismatch") return "abort";
    // Falling below the tombstone floor means absence in the snapshot is authoritative.
    return "resync";
  }

  private applyPushResult(result: PushResult, sent: readonly WeftOp[]): "retry" | "stop" {
    if (result.ok) {
      // Draining first matters, because the dirty predicate is recomputed from the outbox, so
      // acknowledged rows would stay dirty forever if their entries were still in it. Only
      // what was actually sent is drained. Over a network an edit made while the push was in
      // flight is sitting in the outbox, acknowledged by nobody.
      const acknowledged = new Set<WeftOp>(sent);
      this.retainQueued((op) => !acknowledged.has(op));
      for (const op of sent) this.outboxAttempts.delete(opKey(op));
      this.applyAcks(result.acks, sent);
      // Whatever was typed while this push was on the wire is still queued, and the loop's own
      // condition decides whether there is anything left to send.
      return "retry";
    }
    // A push can fail partway. The transactions before the rejected one were applied and are
    // acknowledged. Draining them here is what stops the retry from re-sending work the server
    // already has and colliding with itself.
    this.drainAcked(result.acks ?? [], sent);
    if (result.rejection.reason === "merge_required" && this.incrementAttempt(result.rejection.op) <= 3) {
      // The server never stores diff3 ancestors; the client rebases from its local base.
      if (this.rebase(result.rejection)) return "retry";
      // Nothing local to rebase against, because the row was deleted here after the edit was
      // queued. The edit has diverged, so it is surfaced instead of looped on.
      this.moveTxnToQuarantine({ ...result.rejection, reason: "rebase_exhausted" });
      return "stop";
    }
    if (result.rejection.reason === "clock_skew" && this.incrementAttempt(result.rejection.op) <= 3) {
      this.restampTxn(result.rejection);
      return "retry";
    }
    if (result.rejection.reason === "merge_required") {
      this.moveTxnToQuarantine({ ...result.rejection, reason: "rebase_exhausted" });
      return "stop";
    }
    this.moveTxnToQuarantine(result.rejection);
    return "stop";
  }

  async applyPull(batch: PullBatch): Promise<void> {
    // A batch counted in another epoch describes a history this device has never held, and its
    // sequence numbers name records that have nothing to do with the ones behind this cursor.
    // The socket delivers batches without a handshake in front of them, so this is where that is
    // caught on the path the handshake does not cover.
    if (this.serverEpoch !== undefined && batch.epoch !== this.serverEpoch) {
      this.resyncRequired = true;
      await this.persist();
      return;
    }
    if (batch.tombstoneFloorSeq > this.lastServerSeq) {
      // Whatever this client missed below the floor has been hard-purged, so no incremental
      // batch can describe it. Advancing the cursor here would strand purged rows locally
      // forever; absence has to come from a snapshot instead (§1.5, §5.9).
      this.resyncRequired = true;
      await this.persist();
      return;
    }
    this.applyBatch(batch);
    this.purgeBelowFloor(batch.tombstoneFloorSeq);
    await this.persist();
  }

  /**
   * Drops the tombstoned rows the relay has purged. The relay removes every tombstone at or below
   * `tombstone_floor_seq` (§5.9), so a row this device holds deleted at a sequence the floor covers
   * is one the scope has no memory of, and holding it longer refuses a `create` on that id here
   * while another device accepts it (§9.23d).
   *
   * A row the device has unsent or set-aside work for stays and goes to quarantine instead, the way
   * §5.7 has a snapshot treat a row it does not mention. Absence is the one thing a device's own
   * work speaks to, because the person is the only one who can decide what happens to a write
   * addressed to a row the scope has since forgotten.
   */
  private purgeBelowFloor(floorSeq: number): void {
    for (const [key, row] of [...this.rows]) {
      // The relay's register, because the floor is a statement about what the relay has purged and
      // a tombstone this device has not had acknowledged is not one of them. Asking what the row
      // shows instead sets a device's own unsent delete aside as `row_absent` against a row the
      // relay is holding live, and §5.5 has that reason shown to the person.
      const seq = row.relay.serverSeq;
      if (isLiveAtRelay(row) || seq === null || seq > floorSeq) continue;
      const { tableName, rowId } = parseLocalKey(key);
      if (this.isNamedEventRow(tableName, rowId)) continue;
      if (this.isDirty(tableName, rowId)) {
        this.quarantineDirtyRow(tableName, rowId, "row_absent");
        continue;
      }
      this.retireRev(key);
      this.rows.delete(key);
      this.touch(key);
    }
  }

  async applySnapshot(snapshot: Snapshot): Promise<void> {
    const present = new Set(snapshot.rows.map((row) => localKey(row.tableName, row.rowId)));
    for (const key of [...this.rows.keys()]) {
      const { tableName, rowId } = parseLocalKey(key);
      if (!present.has(key) && !this.isNamedEventRow(tableName, rowId)) {
        if (this.isDirty(tableName, rowId)) this.quarantineDirtyRow(tableName, rowId, "row_absent");
        else {
          this.retireRev(key);
          this.rows.delete(key);
          this.touch(key);
        }
      }
    }
    this.applyBatch(snapshot);
    // The cursor is adopted outright. A snapshot describes the whole scope as the server holds it
    // now, so a cursor above the snapshot's head belongs to a history this server no longer has,
    // and keeping the higher of the two would leave the device asking for records after a point
    // that will never be reached again.
    this.lastServerSeq = snapshot.serverSeq;
    this.serverEpoch = snapshot.epoch;
    this.resyncRequired = false;
    await this.persist();
  }

  private applyBatch(batch: PullBatch): void {
    // Every record lands before any row is rebuilt, so a row a batch names once for its register
    // and again for each of its fields is replayed one time. A snapshot of a thousand six-field
    // rows carries seven thousand records over a thousand rows.
    const touched = new Set<string>();
    // The row this record is about, materialized where the scope names one this device has never
    // held. Its fields follow in the same batch: a create stamps them at the sequence the row
    // record carries, and a snapshot holds every field of every row it names, tombstoned ones
    // included (§9.23e).
    for (const row of batch.rows) touched.add(this.applyRowRecord(row));
    for (const field of batch.fields) touched.add(this.recordField(field));
    this.settleRows(touched);
    this.lastServerSeq = Math.max(this.lastServerSeq, batch.serverSeq);
  }

  private settleRows(keys: Iterable<string>): void {
    for (const key of keys) {
      const { tableName, rowId } = parseLocalKey(key);
      this.replayRow(tableName, rowId);
      this.recomputeDirty(tableName, rowId);
    }
  }

  /**
   * Takes the relay's record of one row, from a pull or from an acknowledgement. It is the whole of
   * what the relay says about the row's existence, identity and liveness, and the only thing that
   * writes those (§5.6). It answers with the row's key, which the caller replays.
   */
  private applyRowRecord(row: RowRecord): string {
    const key = localKey(row.tableName, row.rowId);
    const local = this.rows.get(key) ?? emptyRow(row.rowId, row.scopeId, row.tableName, this.beginRev(key));
    if (!this.rows.has(key)) {
      this.rows.set(key, local);
      this.touch(key);
    }
    // Where the relay's liveness register stands, which a delete or restore authored after this
    // has to outrank for the relay to move it (§5.9). A restore leaves `deletedHlc` null and puts
    // its own stamp on the register, so reading the stamp off `deletedHlc` folds in nothing for
    // the row records that most need it.
    //
    // `restampAfterSkew` is floored on this same value, so a skew correction lands above the
    // register instead of tying it and losing on device id.
    if (row.registerHlc) this.clock.acknowledge(row.registerHlc);
    if (local.relay.deletedHlc !== row.deletedHlc || local.relay.firstSeenAt !== row.firstSeenAt) this.touch(key);
    local.relay.registerHlc = row.registerHlc;
    local.relay.deletedHlc = row.deletedHlc;
    // The server's value is authoritative, because a purged id brought back by a later `create`
    // is a new row with a new `first_seen_at`, and a device holding the old one would expire it
    // on a different day (§7).
    local.relay.firstSeenAt = row.firstSeenAt;
    if (local.relay.serverSeq !== row.serverSeq) {
      local.relay.serverSeq = row.serverSeq;
      this.touch(key);
    }
    if (row.deletedHlc) {
      // A queued delete for a row the scope also reports deleted is agreement rather than
      // divergence. What this device asked for has happened, so it is dropped instead of set
      // aside. It has to be, because a subscribed socket is told about the delete by the same
      // relay that is still answering the push that carried it, so a device routinely hears
      // about its own delete before the push that made it has drained.
      this.dropQueued(row.tableName, row.rowId, (queued) => queued.kind === "delete");
      // Anything else queued for the row (an edit, a restore) genuinely disagrees with the
      // delete, and is surfaced instead of discarded. The register moves either way. The delete
      // is what the scope says happened, and a row left live would be visible on this device
      // alone.
      if (this.isDirty(row.tableName, row.rowId)) this.quarantineDirtyRow(row.tableName, row.rowId, "row_absent");
    } else {
      this.adoptRowIdentity(row.tableName, row.rowId, row.firstSeenAt);
    }
    return key;
  }

  /** One field record, recorded and replayed on its own. */
  private applyField(field: FieldRecord): void {
    this.settleRows([this.recordField(field)]);
  }

  private recordField(field: FieldRecord): string {
    // Receiving is half of an HLC. Without folding remote stamps into the local clock, an
    // edit made after a pull can carry a lower HLC than the value it was based on, lose the
    // field-wise comparison, and be dropped by a push the client still counts as applied.
    this.clock.observe(field.hlc);

    const key = localKey(field.tableName, field.rowId);
    // A field record for a deleted row is applied like any other. Liveness is a register on its own
    // axis (§5.9), so a value landing on a tombstoned row moves the field and leaves the row gone,
    // and no comparison between a field's stamp and the register is ever needed.
    const row = this.rows.get(key) ?? emptyRow(field.rowId, this.scopeId, field.tableName, this.beginRev(key));
    if (!this.rows.has(key)) this.rows.set(key, row);
    this.touch(key);
    row.relay.fields.set(field.field, field.value);
    row.relay.hlc.set(field.field, field.hlc);
    return key;
  }

  /**
   * Rebuilds one row from the relay's record and this device's unsent work, which is the
   * `snapshot + outbox_replay` of §9.5 and the replay §5.7 step 4 has a resync end on.
   *
   * A field this device has written and not yet sent keeps the value it was written with. What a
   * pull carries is what the relay holds, which cannot include a write it has not been given, so an
   * edit refused for skew, one made offline and one still queued behind a slow push all reach here
   * with the relay disagreeing. Reading the relay's copy shows the person the value they typed over
   * while their own edit sits in the outbox waiting its turn.
   *
   * Stamps decide nothing here. A `diff3` merge is accepted by the relay on the strength of its base
   * hash and whatever its stamp says (§5.4), so the relay can hold a value stamped below one a
   * device holds, and a device that refused it on that basis would never converge.
   */
  private replayRow(tableName: TableName, rowId: RowId): void {
    const key = localKey(tableName, rowId);
    const row = this.rows.get(key);
    if (row === undefined) return;
    // The row's maps are written into, because this runs for every field of every row a pull
    // carries and rebuilding would allocate a fresh field map and stamp map per field applied. A row
    // with nothing unsent gets no overlay map at all, which is every row of a pull into a device
    // that has drained.
    const unsent = this.queuedForRow(tableName, rowId) > 0 || this.quarantine.length > 0;
    const overlay = unsent ? new Map<FieldName, SetOp>() : EMPTY_OVERLAY;
    let deletedHlc = row.relay.deletedHlc;
    // Quarantine first, so a write still queued overrides one set aside. The outbox holds the last
    // thing the person said about the field and it is still going to be sent (§5.8).
    if (unsent) {
      for (const op of this.overlayOps(tableName, rowId)) {
        if (op.kind === "delete") deletedHlc = op.hlc;
        else if (op.kind === "restore" || op.kind === "create" || op.kind === "append") deletedHlc = null;
        else if (op.kind === "set") overlay.set(op.field, op);
      }
    }
    let moved = row.deletedHlc !== deletedHlc;
    row.deletedHlc = deletedHlc;
    for (const [field, value] of row.relay.fields) {
      if (overlay.has(field)) continue;
      moved = this.settleField(row, field, value, row.relay.hlc.get(field)) || moved;
    }
    for (const [field, op] of overlay) {
      moved = this.settleField(row, field, op.value, op.hlc) || moved;
    }
    for (const field of [...row.fields.keys()]) {
      if (row.relay.fields.has(field) || overlay.has(field)) continue;
      row.fields.delete(field);
      row.hlc.delete(field);
      moved = true;
    }
    // `created` is held twice: in the field map a decoder reads, and on the row itself, which is
    // the copy a store writes its column from. A row that arrived from the server rather than being
    // made here has only ever had the first, so a save would persist an empty column and the value
    // would be gone on the next hydrate.
    const created = row.fields.get(CREATED);
    if (typeof created === "string" && row.created !== created) {
      row.created = created;
      moved = true;
    }
    // The revision moves only where something the application can see moved. A pull names every row
    // whose sequence advanced, and bumping regardless would hand a subscriber a fresh object for
    // every row in the batch, which §8.2 has the revision exist to avoid.
    if (!moved) return;
    this.bumpRev(key, row);
    this.touch(key);
  }

  private settleField(row: LocalRow, field: FieldName, value: WireValue, hlc: HlcString | undefined): boolean {
    let moved = false;
    if (!row.fields.has(field) || !sameValue(row.fields.get(field), value)) {
      row.fields.set(field, value);
      moved = true;
    }
    if (hlc === undefined) {
      if (row.hlc.delete(field)) moved = true;
    } else if (row.hlc.get(field) !== hlc) {
      row.hlc.set(field, hlc);
      moved = true;
    }
    return moved;
  }

  /**
   * The writes this device has yet to have applied, in the order the replay lays them over the
   * relay's record. Everything set aside comes first and everything queued comes after it.
   *
   * A write speaks for the row it was made to and for no other, named by the `first_seen_at` the op
   * carries (§5.8), so a write set aside against a life of the id the relay has since replaced is
   * left out and the field keeps what the relay sent. A write from a transaction that was going to
   * open a row the relay turns out to hold already describes a life the scope never took, and is
   * left out for the same reason.
   */
  private *overlayOps(tableName: TableName, rowId: RowId): Generator<OutboxOp> {
    const identity = this.rows.get(localKey(tableName, rowId))?.relay.firstSeenAt ?? null;
    if (this.quarantine.length > 0) {
      const stillborn =
        identity === null
          ? new Set<TxnId>()
          : new Set(
              this.quarantine
                .filter((op) => op.tableName === tableName && op.rowId === rowId)
                .filter((op) => op.kind === "create" || op.kind === "append")
                .map((op) => op.txnId),
            );
      for (const op of this.quarantine) {
        if (op.tableName !== tableName || op.rowId !== rowId) continue;
        if (op.rowIdentity !== identity || stillborn.has(op.txnId)) continue;
        // A later write of this device's that the relay took supersedes the one set aside, because
        // the person typed over the text they are being asked about and the scope has it. Another
        // device's write does not, however it is stamped, so the comparison reads the device out of
        // the stamp as well.
        if (op.kind === "set") {
          const held = this.rows.get(localKey(tableName, rowId))?.relay.hlc.get(op.field);
          if (held !== undefined && compareHlc(held, op.hlc) > 0 && parseHlc(held).deviceId === this.deviceId) continue;
        }
        yield op;
      }
    }
    for (const op of this.queuedOpsForRow(tableName, rowId)) {
      // A base field is the row's identity, immutable once the row exists and refused by the relay
      // against one it already has (§9.24), so once the scope names the row the only value it can
      // hold is the scope's. A queued write to it belongs to a create the relay is going to refuse.
      // Before the scope names it, the queued write is the whole of what the row's identity is.
      if (op.kind === "set" && identity !== null && BASE_FIELDS.has(op.field)) continue;
      yield op;
    }
  }

  /** Removes the transactions a partly-successful push acknowledged from the outbox. */
  private drainAcked(acks: readonly PushAck[], sent: readonly WeftOp[]): void {
    if (acks.length === 0) return;
    const applied = new Set(acks.map((ack) => ack.txnId));
    const drained = sent.filter((op) => applied.has(op.txnId));
    if (drained.length === 0) return;
    // Identity, not transaction id. An edit made while the push was in flight can share a
    // transaction with what was sent (a create still being filled in is exactly that), and
    // draining it by id would retire an op the server has never seen.
    const acknowledged = new Set<WeftOp>(drained);
    this.retainQueued((op) => !acknowledged.has(op));
    for (const op of drained) this.outboxAttempts.delete(opKey(op));
    this.applyAcks([...acks], drained);
  }

  private applyAcks(acks: PushAck[], drained: readonly WeftOp[]): void {
    // A write of this device's that the server accepted is now part of what the clock must
    // stay above. A later skew correction is allowed to drop the inflated wall clock it was
    // rejected for, but not to land under something already accepted. Until the acknowledgment
    // was folded in here, the clock only learned of its own writes when it pulled them back,
    // which is after the correction has already been made (§5.5).
    for (const op of drained) this.clock.acknowledge(op.hlc);
    // The relay took these, so they are the record it will compare the next push against. A pull
    // records the same thing, and `flushWith` sends without one, so this is where a device that
    // pushes and does not read learns it.
    //
    // Above the supersededBy loop, which re-records the winner through `applyField`. A write that
    // lost the stamp comparison is acknowledged like any other, and what is recorded here is the
    // value the relay refused.
    for (const op of drained) {
      if (op.kind !== "set") continue;
      const relay = this.rows.get(localKey(op.tableName, op.rowId))?.relay;
      if (relay === undefined) continue;
      relay.fields.set(op.field, op.value);
      relay.hlc.set(op.field, op.hlc);
    }
    const touched = new Set(drained.map((op) => localKey(op.tableName, op.rowId)));
    for (const ack of acks) {
      for (const record of ack.rows) touched.add(this.applyRowRecord(record));
      // A write of this device's that lost is acknowledged like any other, and the record that
      // beat it kept a sequence below this device's cursor, so a pull will not bring it. Applied
      // here, this device holds what the scope holds instead of the value it wrote.
      for (const superseding of ack.supersededBy) touched.add(this.recordField(superseding));
    }
    this.settleRows(touched);
  }

  private rebase(rejection: Rejection): boolean {
    if (rejection.op.kind !== "set") return false;
    const rejectedOp = rejection.op;
    const row = this.rows.get(localKey(rejectedOp.tableName, rejectedOp.rowId));
    if (!row) return false;
    // The row as well as the field. A transaction can edit the same field on several rows, and
    // rewriting all of them with one row's merge sends the wrong text to the others and gives
    // them a base hash belonging to a row they have nothing to do with.
    const queued = this.outbox.filter(
      (candidate): candidate is Extract<OutboxOp, { kind: "set" }> =>
        candidate.kind === "set" &&
        candidate.txnId === rejectedOp.txnId &&
        candidate.tableName === rejectedOp.tableName &&
        candidate.rowId === rejectedOp.rowId &&
        candidate.field === rejectedOp.field,
    );
    // A keystroke landing while the push is in flight supersedes the write the relay is refusing
    // (§5.8), which leaves the merge nothing to rewrite and the row showing text later than either
    // side of it. The refused write has diverged and §5.5 has that surfaced.
    const rebasing = queued.at(-1);
    if (rebasing === undefined) return false;
    // An absent ancestor and an empty one are different claims. A note that was empty when the
    // relay last took it merges three ways like any other value. A write that reached the relay
    // carrying no ancestor has none to merge from, and `diff3("", local, remote)` finds no common
    // line between two versions that may share every one of them, so it marks up prose that was
    // never contended and writes that over what the person typed.
    const base = wireText(rebasing.diff3Ancestor ?? "");
    const local = wireText(rejectedOp.value);
    const remote = wireText(rejection.serverValue ?? "");
    const merged = diff3(base, local, remote).value;
    // The merge has to land after the write it merged with. Folding in the server's stamp
    // first is what makes the re-stamp below strictly later than it; otherwise the push
    // accepts the merge and the field's last-writer-wins comparison throws it away, which
    // looks exactly like the edit never happening.
    if (rejection.serverHlc !== undefined) this.clock.observe(rejection.serverHlc);
    // The value the relay answered with is what it is holding, so it is the ancestor the merge
    // fast-forwards from and the record the replay lays the merge over.
    row.relay.fields.set(rejectedOp.field, remote);
    if (rejection.serverHlc !== undefined) row.relay.hlc.set(rejectedOp.field, rejection.serverHlc);
    for (const op of queued) {
      op.value = merged;
      op.diff3Ancestor = remote;
      op.baseHash = stableHash(remote);
      op.hlc = this.clock.next();
    }
    this.replayRow(rejectedOp.tableName, rejectedOp.rowId);
    return true;
  }

  private moveTxnToQuarantine(rejection: Rejection): void {
    const rejected = this.outbox.filter((op) => op.txnId === rejection.op.txnId);
    this.retainQueued((op) => op.txnId !== rejection.op.txnId);
    for (const op of rejected) {
      this.outboxAttempts.delete(opKey(op));
      const quarantined = {
        ...op,
        rejectedAt: this.now(),
        reason: rejection.reason,
        rowIdentity: this.rowIdentityFor(op.tableName, op.rowId),
      };
      this.quarantine.push(
        rejection.serverValue === undefined ? quarantined : { ...quarantined, serverValue: rejection.serverValue },
      );
    }
    this.settleRows(new Set(rejected.map((op) => localKey(op.tableName, op.rowId))));
  }

  /**
   * Removes unsent work for a row that the scope has already carried out. Only a write whose
   * outcome is now certain belongs here. Quarantine is where anything a person still has to
   * decide about goes.
   *
   * Keyed on the row and the kind, where `quarantineDirtyRow` is keyed on the transaction. The
   * caller has watched the scope carry this op out, so its effect is realised and the rest of its
   * transaction still describes work the scope has not done. A caller passing `matches` for an op
   * the scope has not carried out drops a write nobody is ever told about, and §5.5 has divergence
   * surfaced.
   */
  private dropQueued(tableName: TableName, rowId: RowId, matches: (op: WeftOp) => boolean): void {
    const satisfied = this.outbox.filter((op) => op.tableName === tableName && op.rowId === rowId && matches(op));
    if (satisfied.length === 0) return;
    const dropped = new Set<WeftOp>(satisfied);
    this.retainQueued((op) => !dropped.has(op));
    for (const op of satisfied) this.outboxAttempts.delete(opKey(op));
    this.replayRow(tableName, rowId);
    this.recomputeDirty(tableName, rowId);
  }

  private quarantineDirtyRow(tableName: TableName, rowId: RowId, reason: Rejection["reason"]): void {
    // Quarantine is a move rather than a copy. An op left in the outbox would be pushed on the
    // next flush, and quarantined work is never auto-retried, because the user decides (§5.5).
    //
    // Keyed on the transaction, because rejection's unit is the transaction (§5.5). A transaction
    // that also touched another row moves whole; taking only this row's ops leaves the rest
    // queued for the next flush to push alone, and the relay then applies the fragment of a
    // transaction that §9.14 forbids.
    const transactions = new Set(
      this.outbox.filter((op) => op.tableName === tableName && op.rowId === rowId).map((op) => op.txnId),
    );
    if (transactions.size === 0) return;
    const diverged = this.outbox.filter((op) => transactions.has(op.txnId));
    this.retainQueued((op) => !transactions.has(op.txnId));
    for (const op of diverged) {
      this.outboxAttempts.delete(opKey(op));
      this.quarantine.push({
        ...op,
        rejectedAt: this.now(),
        reason,
        rowIdentity: this.rowIdentityFor(op.tableName, op.rowId),
      });
    }
    this.settleRows(new Set(diverged.map((op) => localKey(op.tableName, op.rowId))));
  }

  private rowOp(tableName: TableName, rowId: RowId, kind: "create" | "append" | "restore", txnId: TxnId): WeftOp {
    return { scopeId: this.scopeId, tableName, rowId, kind, hlc: this.clock.next(), txnId };
  }

  private setOp(
    tableName: TableName,
    rowId: RowId,
    field: FieldName,
    value: WireValue,
    txnId: TxnId,
  ): Extract<OutboxOp, { kind: "set" }> {
    return { scopeId: this.scopeId, tableName, rowId, kind: "set", field, value, hlc: this.clock.next(), txnId };
  }

  private pushOutbox(op: OutboxOp): void {
    this.outbox.push(op);
    this.outboxAttempts.set(opKey(op), 0);
    this.rememberQueued(op);
  }

  /**
   * Keeps the ops this predicate accepts, and drops the per-row counts along with the rest. A
   * length is the whole of what says whether those counts still describe the outbox, so counts
   * kept across a removal read as current again the moment later writes bring the outbox back to
   * the length they were taken at, and every row is answered for out of a queue that has since
   * been emptied.
   */
  private retainQueued(keep: (op: WeftOp) => boolean): void {
    this.outbox.splice(0, this.outbox.length, ...this.outbox.filter(keep));
    this.queuedIndexedLength = -1;
  }

  /**
   * The unsent ops a row has, in outbox order. The replay reads these for every row it rebuilds,
   * and `update` has to know whether a field already has a write queued, so answering either by
   * walking the outbox costs a scan per edit. On a device that has been offline for a morning,
   * that is a scan of thousands of ops for a keystroke.
   *
   * The index is rebuilt whenever the outbox's length disagrees with the length it was built
   * from, so appending to the outbox directly (which hydration does) cannot leave it stale.
   * Reordering the outbox without changing it leaves each row's list holding the same ops, and
   * the replay is order-sensitive only within a row, which reordering across rows does not touch.
   */
  private queuedOpsForRow(tableName: TableName, rowId: RowId): readonly OutboxOp[] {
    this.reindexQueued();
    return this.queuedByRow.get(localKey(tableName, rowId)) ?? EMPTY_OPS;
  }

  private queuedForRow(tableName: TableName, rowId: RowId): number {
    return this.queuedOpsForRow(tableName, rowId).length;
  }

  /** Whether a row's opening transaction is still unsent, which is what makes a write one. */
  private queuedCreatesForRow(tableName: TableName, rowId: RowId): number {
    this.reindexQueued();
    return this.queuedCreatesByRow.get(localKey(tableName, rowId)) ?? 0;
  }

  private reindexQueued(): void {
    if (this.queuedIndexedLength === this.outbox.length) return;
    this.queuedByRow.clear();
    this.queuedCreatesByRow.clear();
    for (const op of this.outbox) this.rememberIndexed(op);
    this.queuedIndexedLength = this.outbox.length;
  }

  private rememberQueued(op: OutboxOp): void {
    // Only when the index is already in step with the outbox; otherwise the rebuild will count
    // this op along with whatever else arrived behind it.
    if (this.queuedIndexedLength !== this.outbox.length - 1) return;
    this.rememberIndexed(op);
    this.queuedIndexedLength = this.outbox.length;
  }

  private forgetQueued(op: OutboxOp): void {
    if (this.queuedIndexedLength !== this.outbox.length + 1) return;
    const key = localKey(op.tableName, op.rowId);
    const queued = this.queuedByRow.get(key);
    const at = queued?.indexOf(op) ?? -1;
    if (queued !== undefined && at >= 0) queued.splice(at, 1);
    if (op.kind === "create" || op.kind === "append") {
      this.queuedCreatesByRow.set(key, Math.max(0, (this.queuedCreatesByRow.get(key) ?? 0) - 1));
    }
    this.queuedIndexedLength = this.outbox.length;
  }

  private rememberIndexed(op: OutboxOp): void {
    const key = localKey(op.tableName, op.rowId);
    const queued = this.queuedByRow.get(key);
    if (queued === undefined) this.queuedByRow.set(key, [op]);
    else queued.push(op);
    if (op.kind !== "create" && op.kind !== "append") return;
    this.queuedCreatesByRow.set(key, (this.queuedCreatesByRow.get(key) ?? 0) + 1);
  }

  /**
   * Drops an unsent write that this one replaces. It stops at the row's lifecycle ops. Writes
   * before a delete or restore belong to a different life of the row, and the values a row is
   * created with stay in the transaction that created it, because the server only accepts a
   * new row's opening writes there (§9.24).
   */
  private supersedeQueuedSet(tableName: TableName, rowId: RowId, field: FieldName): void {
    const queued = this.queuedOpsForRow(tableName, rowId);
    for (let index = queued.length - 1; index >= 0; index -= 1) {
      const op = queued[index];
      if (op === undefined) continue;
      if (op.kind !== "set") return;
      if (op.field !== field) continue;
      // Asked only of the one op that is about to go, rather than of the whole row up front.
      if (this.isOpeningWrite(op, queued)) return;
      const at = this.outbox.indexOf(op);
      if (at < 0) return;
      this.outbox.splice(at, 1);
      this.outboxAttempts.delete(opKey(op));
      this.forgetQueued(op);
      return;
    }
  }

  /** Whether this write is one of the values its row was created with (§9.24). */
  private isOpeningWrite(op: WeftOp, queued: readonly OutboxOp[]): boolean {
    // Only a row whose creation is still queued can have opening writes, and that is the rare
    // case (a row made on this device and not yet pushed). Everywhere else the answer is no
    // without looking at a single op.
    if (this.queuedCreatesForRow(op.tableName, op.rowId) === 0) return false;
    return queued.some(
      (candidate) => (candidate.kind === "create" || candidate.kind === "append") && candidate.txnId === op.txnId,
    );
  }

  /**
   * Gives a write set aside before the scope had ever named its row the identity the scope names it
   * by now. The row takes that identity in the same breath, from an acknowledgement or from a row
   * record, so a write left without one could never match the row it was written to again, and the
   * person's value would stop being shown the moment the row was named.
   */
  private adoptRowIdentity(tableName: TableName, rowId: RowId, firstSeenAt: number): void {
    for (const op of this.quarantine) {
      if (op.rowIdentity !== null || op.tableName !== tableName || op.rowId !== rowId) continue;
      op.rowIdentity = firstSeenAt;
    }
  }

  /** The identity of the row a write is being set aside against, absent until the row is named. */
  private rowIdentityFor(tableName: TableName, rowId: RowId): number | null {
    return this.rows.get(localKey(tableName, rowId))?.relay.firstSeenAt ?? null;
  }

  /**
   * The version a write authored now claims to follow, which is what the relay will be holding when
   * that write reaches it and what §5.4 has it compare the base hash against.
   *
   * The last write already queued for the field, which can differ from the last one the relay
   * acknowledged. Two edits queued before a sync are pushed together, so basing the second on the
   * relay's old value guarantees a `merge_required` for an edit nobody else touched.
   *
   * A row the scope has never named holds nothing at the relay, and the relay takes a new row's
   * opening writes only in the transaction that opens it (§9.24), so nothing this device says about
   * the field can land until that transaction does and its value is the ancestor whether it is
   * queued or set aside. Claiming an absent ancestor instead earns a `merge_required` against prose
   * this same device wrote.
   */
  private ancestorFor(row: LocalRow, tableName: TableName, rowId: RowId, field: FieldName): WireValue | null {
    const queued = lastValueFor(this.queuedOpsForRow(tableName, rowId), field);
    if (queued !== undefined) return queued;
    if (row.relay.firstSeenAt === null) {
      const opening = lastValueFor(
        this.quarantine.filter((op) => op.tableName === tableName && op.rowId === rowId),
        field,
      );
      if (opening !== undefined) return opening;
    }
    return row.relay.fields.get(field) ?? null;
  }

  private incrementAttempt(op: WeftOp): number {
    const key = opKey(op);
    const next = (this.outboxAttempts.get(key) ?? 0) + 1;
    this.outboxAttempts.set(key, next);
    return next;
  }

  private restampTxn(rejection: Rejection): void {
    const serverWallMs = typeof rejection.serverValue === "number" ? rejection.serverValue : this.now();
    for (const op of this.outbox.filter((candidate) => candidate.txnId === rejection.op.txnId)) {
      this.outboxAttempts.delete(opKey(op));
      op.hlc = this.clock.restampAfterSkew(serverWallMs);
      this.outboxAttempts.set(opKey(op), 0);
    }
  }

  /**
   * The row a write is addressed to. A deleted row is refused like an absent one: it is still in
   * `rows` to carry its values across a restore (§5.9), and an application that can no longer see
   * it has nothing to write to. Both are the case `WeftMissingRowError` names.
   */
  private requireRow(tableName: TableName, rowId: RowId): LocalRow {
    const row = this.rows.get(localKey(tableName, rowId));
    if (row === undefined || !isShownLive(row)) throw new WeftMissingRowError(tableName, rowId);
    return row;
  }

  /** The row a restore is addressed to, which is one this device is showing deleted (§5.9). */
  private requireBuriedRow(tableName: TableName, rowId: RowId): LocalRow {
    const row = this.rows.get(localKey(tableName, rowId));
    if (row === undefined || isShownLive(row)) throw new WeftMissingRowError(tableName, rowId);
    return row;
  }

  /** The revision a life beginning under `key` starts at, above every revision the key has held. */
  private beginRev(key: string): number {
    const rev = (this.revCeiling.get(key) ?? 0) + 1;
    this.revCeiling.set(key, rev);
    return rev;
  }

  private noteRev(key: string, rev: number): void {
    if ((this.revCeiling.get(key) ?? 0) < rev) this.revCeiling.set(key, rev);
  }

  private bumpRev(key: string, row: LocalRow): void {
    row.internals._weft_rev += 1;
    this.noteRev(key, row.internals._weft_rev);
  }

  /**
   * Called before a row leaves `rows`, which is a purge or a discarded creation rather than a
   * delete (§5.9). A row hydrated out of the store and purged without being edited carries the only
   * record of where its life reached, so the ceiling has to read it here.
   */
  private retireRev(key: string): void {
    const row = this.rows.get(key);
    if (row) this.noteRev(key, row.internals._weft_rev);
  }

  private recomputeDirty(tableName: TableName, rowId: RowId): void {
    const row = this.rows.get(localKey(tableName, rowId));
    if (!row) return;
    const dirty = this.isDirty(tableName, rowId) ? 1 : 0;
    if (row.internals._weft_dirty === dirty) return;
    this.touch(localKey(tableName, rowId));
    row.internals._weft_dirty = dirty;
    // Subscriptions treat the revision as the row's identity, so a dirty flag that moved
    // without it would leave every "unsent" marker in the UI showing the previous answer.
    this.bumpRev(localKey(tableName, rowId), row);
  }

  private isDirty(tableName: TableName, rowId: RowId): boolean {
    // Counted, not searched. A list asks this of every row it renders, so a scan of the outbox
    // here is a scan per row on every render, and the rows a person is most likely to be
    // looking at are the ones whose ops sit at the far end of it.
    return (
      this.queuedForRow(tableName, rowId) > 0 ||
      this.quarantine.some((op) => op.tableName === tableName && op.rowId === rowId)
    );
  }

  /**
   * Writes the client through to its store, and settles when the database has taken it. The naive
   * strategy (rewrite the scope on every change) keeps durability obviously correct; making it
   * incremental is an optimisation rather than a semantic change.
   */
  private async persist(): Promise<void> {
    await this.persistence?.save(this);
  }

  /** Records that a row's stored copy may be stale. Free when nothing is storing anything. */
  private touch(key: string): void {
    if (this.persistence !== undefined) this.touchedRows.add(key);
  }

  /** Hands a store the keys it has yet to write, and forgets them. */
  drainTouchedRows(): readonly string[] {
    const keys = [...this.touchedRows];
    this.touchedRows.clear();
    return keys;
  }

  /** Takes back keys a store drained and then could not write, so the next save owes them again. */
  touchRows(keys: readonly string[]): void {
    for (const key of keys) this.touchedRows.add(key);
  }

  private rejectAppendClassLifecycle(tableName: TableName, verb: string): void {
    if (this.isEventLog(tableName)) throw new Error(`append-class rows cannot be ${verb}: ${tableName}`);
  }

  private isEventLog(tableName: TableName): boolean {
    return this.schema.collections[tableName]?.kind === "eventLog";
  }

  /**
   * Whether §9.18 covers this row. It protects an event-log row the scope has named, which is what
   * stops a snapshot omitting an old one from taking it away and what makes the log durable.
   *
   * A row this device appended and never had acknowledged is in no log the scope holds, and
   * exempting that one strands it: the device keeps a row nothing else has and no sync can remove,
   * against §9.3. `_weft_first_synced_at` is server-authoritative (§5.8), so it is what tells the
   * two apart.
   */
  private isNamedEventRow(tableName: TableName, rowId: RowId): boolean {
    if (!this.isEventLog(tableName)) return false;
    const row = this.rows.get(localKey(tableName, rowId));
    return row !== undefined && row.relay.firstSeenAt !== null;
  }
}

/** Rebase and re-stamp each get three tries; the fourth pass exists to notice they failed. */
const MAX_PUSH_ATTEMPTS = 4;

const CREATED = fieldName("created");

function localKey(tableName: TableName, rowId: RowId): string {
  return `${tableName}\0${rowId}`;
}

function parseLocalKey(key: string): { tableName: TableName; rowId: RowId } {
  const [tableName, rowId] = key.split("\0");
  return { tableName: tableName as TableName, rowId: rowId as RowId };
}

function typedEntries<K extends string, V>(record: Record<K, V>): Array<[K, V]> {
  return Object.entries(record) as Array<[K, V]>;
}

function randomTxnId(): TxnId {
  return crypto.randomUUID() as TxnId;
}

/**
 * An op as the relay is given it. A diff3 ancestor is a second full copy of the value beside the
 * one being sent, so a note pushed with one costs twice its length on every keystroke that reaches
 * a sync, and §5.4 has the relay hold no ancestor at all.
 */
function toWireOp(op: OutboxOp): WeftOp {
  if (op.kind !== "set") return op;
  const { diff3Ancestor: _diff3Ancestor, ...wire } = op;
  return wire;
}

function opKey(op: WeftOp): string {
  return [op.txnId, op.tableName, op.rowId, op.kind, op.kind === "set" ? op.field : ""].join("\0");
}

/** A row the relay has said nothing about, whose whole visible state comes from `replayRow`. */
function emptyRow(id: RowId, scope: ScopeId, table: TableName, rev: number): LocalRow {
  return {
    id,
    scopeId: scope,
    tableName: table,
    created: "",
    fields: new Map<FieldName, WireValue>(),
    hlc: new Map<FieldName, HlcString>(),
    deletedHlc: null,
    relay: {
      fields: new Map<FieldName, WireValue>(),
      hlc: new Map<FieldName, HlcString>(),
      deletedHlc: null,
      registerHlc: null,
      serverSeq: null,
      firstSeenAt: null,
    },
    internals: { _weft_rev: rev, _weft_dirty: 0 },
  };
}

/** Whether the liveness register this device shows is clear (§5.9). */
function isShownLive(row: LocalRow): boolean {
  return row.deletedHlc === null;
}

/** Whether the register the relay last reported is clear, which is what the floor speaks to (§5.9). */
function isLiveAtRelay(row: LocalRow): boolean {
  return row.relay.deletedHlc === null;
}

/**
 * Whether a field would still read the same. A `WireValue` can be a nested record (§3.4), and two
 * copies of one that arrived by different routes are equal without being the same object, so a
 * reference test alone would bump the revision for every row of every pull and hand every
 * subscriber a fresh object (§8.2).
 */
function sameValue(left: WireValue | undefined, right: WireValue | undefined): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

const EMPTY_OPS: readonly OutboxOp[] = [];
const EMPTY_OVERLAY = new Map<FieldName, SetOp>();

/** The value the last write to this field in an ordered run of ops leaves in it (§5.8). */
function lastValueFor(ops: readonly OutboxOp[], field: FieldName): WireValue | undefined {
  for (let index = ops.length - 1; index >= 0; index -= 1) {
    const op = ops[index];
    if (op?.kind === "set" && op.field === field) return op.value;
  }
  return undefined;
}

export type MaterializedRow = {
  readonly id: RowId;
  readonly scope_id: ScopeId;
  readonly created: string;
  readonly fields: ReadonlyMap<FieldName, WireValue>;
};

function materializeRow(row: LocalRow): MaterializedRow {
  return Object.freeze({
    id: row.id,
    scope_id: row.scopeId,
    created: row.created,
    fields: new Map(row.fields),
  });
}

export { httpTransport, inProcessTransport, RelayError } from "./transport.ts";
export type { AsyncSyncTransport, FetchLike, HttpTransportOptions, PushResult } from "./transport.ts";
export {
  connectSocketTransport,
  SocketClosedError,
  SocketRequestError,
  TOKEN_PROTOCOL_PREFIX,
} from "./socket-transport.ts";
export type { ScopeAdvanced, SocketTransport, SocketTransportOptions, WebSocketFactory } from "./socket-transport.ts";
export { WeftSession } from "./session.ts";
export type { SessionStatus, SocketHandlers } from "./session.ts";
export {
  executorRowSelect,
  queryKey,
  reactiveSqlQuery,
  RowIdentityCache,
  SubscriptionEngine,
} from "./subscriptions.ts";
export type { QueryLifecycleSource, WeftSource } from "./source.ts";
export type {
  QueryDelta,
  QueryKey,
  QuerySnapshot,
  ReactiveSqlQuery,
  RowSelect,
  TypedQueryKey,
} from "./subscriptions.ts";
export { queryCacheKey } from "./query.ts";
export type { CompiledQuery, QueryBuilderLike } from "./query.ts";
export type { MutationTarget } from "./mutation-target.ts";
export { applyRetentionDeletes, planRetentionDeletes, visibleChildren } from "./retention.ts";
export type { RetentionCandidate, RetentionPolicy } from "./retention.ts";
export { compileOnlyKysely } from "./kysely.ts";
export type { ScopedRowQuery } from "./kysely.ts";
export { isDeltaPush, WorkerPortTransport } from "./worker.ts";
export type {
  WireRow,
  WorkerDelta,
  WorkerDeltaPush,
  WorkerLike,
  WorkerMessage,
  WorkerPush,
  WorkerRequest,
  WorkerResponse,
  WorkerStatusPush,
} from "./worker.ts";
export { serveWeftWorker, WeftWorkerHost } from "./worker-host.ts";
export type { WorkerHostPortLike } from "./worker-host.ts";
export { WeftClientMirror } from "./worker-mirror.ts";
export { weftDatabaseKey } from "./database-key.ts";
export type { WeftDatabaseIdentity } from "./database-key.ts";
export { Diff3EditorBuffer } from "./editor.ts";
export type { BufferedRemoteEdit } from "./editor.ts";
export { deviceIdForScope, openWeftDatabase, WeftOpenError } from "./open.ts";
export type { StorageLike, WeftDatabase } from "./open.ts";
