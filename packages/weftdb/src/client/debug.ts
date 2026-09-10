/**
 * Read-only inspect and envelope log for a running client.
 *
 * Present only when `open({ debug: true })` (or the worker's
 * `openOptions.debug`). Production `WeftDatabase` leaves `debug` unset.
 * The snapshot is a copy decoded through schema codecs, so callers never
 * see `ClientState` or `CanonicalBytes`.
 */

import type {
  ActiveCarrier,
  CarrierKind,
  ClientDurableState,
  ClientState,
  HeldIntent,
  PendingTransaction,
  QuarantinedIntent,
  RecoveryClassification,
  SlotState,
} from "../core/client/index.ts";
import { authoringPaused, currentAttempt, transmissionPaused } from "../core/client/index.ts";
import { reportWeftDebug } from "./log.ts";
import { isRecoverable, recoverSafe } from "../core/client/migration.ts";
import { parseIdentity } from "../codegen/dsl.ts";
import { codecForToken } from "../codegen/runtime.ts";
import type {
  AttemptHash,
  AttemptNo,
  CanonicalBytes,
  ClientEnvelope,
  ClientId,
  DeviceTxnSeq,
  Epoch,
  FieldName,
  FieldRecord,
  Hlc,
  InstallationId,
  LivenessState,
  LocalTxnRecordId,
  LogicalIntentId,
  MutationOp,
  RelayEnvelope,
  RelaySeq,
  RequestId,
  Revision,
  RowRecord,
  RowUid,
  ScopeId,
  SessionId,
  TableName,
  TombstoneSeq,
  TxnId,
  WriterFence,
  WriterId,
} from "../core/protocol/index.ts";
import { bytesEqual } from "../core/shared/index.ts";
import type { ConnectionSupervisor, MessageTransport } from "../shared/transport.ts";
import type { Subscription } from "./api.ts";
import type { ClientRuntime } from "./runtime.ts";
import type { SchemaDescriptor } from "./schema.ts";

export const DEFAULT_WIRE_LOG_LIMIT = 64;

// ===========================================================================
// Public surface
// ===========================================================================

export interface WeftDebug {
  inspect(): Promise<DebugSnapshot>;
  observeInspect(listener: (snapshot: DebugSnapshot) => void): Subscription;
  wireLog(): Promise<readonly DebugWireEvent[]>;
  observeWire(listener: (event: DebugWireEvent) => void): Subscription;
  /** Per §7.3, shadow values held under an identity no currently declared field claims. */
  undeclared(): Promise<readonly DebugUndeclaredValue[]>;
}

/**
 * One shadow value under an identity no declared field claims, and not named
 * by that table's `retired`. Decoded through the identity's own codec
 * suffix, since no `FieldDescriptor` exists to decode it with.
 */
export type DebugUndeclaredValue =
  | {
      readonly table: TableName;
      readonly rowUid: RowUid;
      readonly identity: FieldName;
      readonly kind: "decoded";
      readonly value: unknown;
    }
  | {
      readonly table: TableName;
      readonly rowUid: RowUid;
      readonly identity: FieldName;
      readonly kind: "opaque";
      readonly byteLength: number;
    };

export interface DebugSnapshot {
  readonly atMs: number;
  readonly identity: DebugIdentity;
  readonly cursor: DebugCursor;
  readonly clock: DebugClock;
  readonly session: DebugSession;
  readonly held: readonly DebugHeldIntent[];
  readonly pending: readonly DebugPendingTxn[];
  readonly quarantine: readonly DebugQuarantine[];
  /**
   * Overlay entries whose address is not equal in the shadow
   * (§8.21 "may differ" set), decoded through the field codec.
   */
  readonly overlayDiff: readonly DebugFieldDiff[];
  /**
   * Overlay row liveness that is not equal in the shadow. Presence counts
   * as a difference; a live overlay over a live shadow is omitted.
   */
  readonly overlayRows: readonly DebugRowLiveness[];
}

export interface DebugIdentity {
  readonly clientId: ClientId;
  readonly scopeId: ScopeId;
  readonly installationId: InstallationId;
  readonly writerId: WriterId;
  readonly writerEpoch: Epoch | null;
  readonly writerFence: WriterFence | null;
}

export interface DebugCursor {
  readonly lastRelaySeq: RelaySeq;
  readonly knownRelayHead: RelaySeq | null;
  readonly tombstoneFloorSeq: TombstoneSeq;
  readonly shadowEpoch: Epoch;
  readonly resyncRequired: boolean;
}

export interface DebugClock {
  readonly blockedClock: boolean;
  readonly observedHlcFloor: Hlc | null;
  readonly lastEmittedHlc: Hlc | null;
}

export interface DebugSession {
  readonly sessionId: SessionId | null;
  readonly online: boolean;
  readonly lastRequestKind: CarrierKind | null;
  readonly authoringPaused: boolean;
  readonly transmissionPaused: boolean;
  readonly statusScan: {
    readonly pendingRecordIds: readonly string[];
    readonly fence: WriterFence | null;
  } | null;
  readonly carriers: readonly DebugCarrier[];
}

export interface DebugCarrier {
  readonly kind: CarrierKind;
  readonly requestId: RequestId;
  readonly openedAtMs: number;
}

export interface DebugHeldIntent {
  readonly localTxnRecordId: LocalTxnRecordId;
  readonly logicalIntentId: LogicalIntentId;
  readonly acceptedAtRevision: Revision;
  readonly reservedRows: readonly {
    readonly opIndex: number;
    readonly rowUid: RowUid;
    readonly writerId: WriterId;
  }[];
}

export interface DebugPendingTxn {
  readonly localTxnRecordId: LocalTxnRecordId;
  readonly logicalIntentId: LogicalIntentId;
  readonly writerId: WriterId;
  readonly deviceTxnSeq: DeviceTxnSeq;
  readonly txnId: TxnId;
  readonly slot: SlotState["kind"];
  readonly currentAttemptNo: AttemptNo | null;
  readonly latestEvaluatedAttemptNo: AttemptNo | null;
  readonly rebaseAttempts: number;
  readonly skewAttempts: number;
  readonly recoveryClassification: RecoveryClassification | null;
  readonly explicitlyRecovered: boolean;
  /** §2.4 identity of the current attempt, if authored. */
  readonly attemptHash: AttemptHash | null;
  readonly authoredEpoch: Epoch | null;
  readonly outcomeRelaySeq: RelaySeq | null;
}

export interface DebugQuarantine {
  readonly id: string;
  readonly logicalIntentId: LogicalIntentId;
  readonly reason: QuarantinedIntent["reason"];
  readonly recoverable: boolean;
  readonly undecidable: boolean;
}

export interface DebugFieldDiff {
  readonly table: TableName;
  readonly rowUid: RowUid;
  readonly field: FieldName;
  readonly overlay: unknown;
  readonly shadow: unknown;
  readonly shadowHlc: Hlc | null;
}

export interface DebugRowLiveness {
  readonly table: TableName;
  readonly rowUid: RowUid;
  readonly overlay: LivenessState | undefined;
  readonly shadow: LivenessState | undefined;
}

export type DebugWireDirection = "out" | "in";

export interface DebugWireEvent {
  readonly atMs: number;
  readonly direction: DebugWireDirection;
  readonly envelopeKind: ClientEnvelope["kind"] | RelayEnvelope["kind"];
  readonly bodyKind: string;
  readonly requestId: RequestId | null;
  readonly sessionId: SessionId | null;
  /**
   * Discriminated summary of the envelope. Push names writer, slot, and
   * attempt hash; pull names fromSeq; snapshot names the target epoch;
   * a protocol error names its code. The envelope itself is not included.
   */
  readonly summary: Readonly<Record<string, string | number | boolean | null>>;
  /**
   * A push's operations, and the field and row changes a pull or snapshot
   * answers with. Empty for every other body, and for a runtime opened
   * without a schema to decode against.
   */
  readonly records: readonly DebugWireRecord[];
}

export interface DebugWireRecord {
  /** `create`, `set`, `delete` or `restore` for a push; `field` or `row` for a change. */
  readonly kind: string;
  readonly table: TableName;
  readonly rowUid: RowUid;
  readonly field: FieldName | null;
  readonly hlc: Hlc | null;
  /** The relay's sequence for this record. Null on a push, which has none yet. */
  readonly relaySeq: RelaySeq | null;
  readonly liveness: LivenessState | null;
  /**
   * Decoded through the field codec, then rendered as JSON: this event is
   * structure-cloned to a tab, and a codec may decode to a value that is not
   * cloneable. Null for a record that writes liveness rather than a value,
   * and where the field has no codec.
   */
  readonly value: string | null;
}

// ===========================================================================
// Envelope log
// ===========================================================================

export class WireLog {
  readonly #limit: number;
  readonly #buffer: DebugWireEvent[] = [];
  readonly #listeners = new Set<(event: DebugWireEvent) => void>();

  constructor(limit: number) {
    this.#limit = limit < 1 ? 1 : limit;
  }

  append(event: DebugWireEvent): void {
    this.#buffer.push(event);
    const extra = this.#buffer.length - this.#limit;
    if (extra > 0) this.#buffer.splice(0, extra);
    for (const listener of [...this.#listeners]) listener(event);
  }

  events(): readonly DebugWireEvent[] {
    return [...this.#buffer];
  }

  subscribe(listener: (event: DebugWireEvent) => void): Subscription {
    this.#listeners.add(listener);
    return {
      unsubscribe: () => {
        this.#listeners.delete(listener);
      },
    };
  }
}

/**
 * Logs every envelope this runtime sends or receives. `connect` is
 * forwarded when the inner transport has one, so a socket still dials.
 */
export function tapTransport(
  inner: MessageTransport,
  log: WireLog,
  nowMs: () => number,
  schema?: SchemaDescriptor,
): MessageTransport {
  const record = (direction: DebugWireDirection, envelope: ClientEnvelope | RelayEnvelope): void => {
    const event = summarizeEnvelope(direction, envelope, nowMs(), schema);
    log.append(event);
    reportWeftDebug("wire", `${direction} ${event.envelopeKind}/${event.bodyKind}`, event.summary);
  };
  const tapped: MessageTransport = {
    send: async (envelope) => {
      record("out", envelope);
      await inner.send(envelope);
    },
    subscribe: (listener) =>
      inner.subscribe((envelope) => {
        record("in", envelope);
        listener(envelope);
      }),
  };
  const supervisor = inner as Partial<ConnectionSupervisor>;
  if (typeof supervisor.connect === "function") {
    const connect = supervisor.connect.bind(inner);
    (tapped as MessageTransport & ConnectionSupervisor).connect = () => connect();
  }
  return tapped;
}

export function prepareDebugTransport(
  transport: MessageTransport,
  options: { readonly debug?: boolean; readonly wireLogLimit?: number },
  nowMs: () => number,
  schema?: SchemaDescriptor,
): { readonly transport: MessageTransport; readonly log: WireLog | null } {
  if (options.debug !== true) return { transport, log: null };
  const log = new WireLog(options.wireLogLimit ?? DEFAULT_WIRE_LOG_LIMIT);
  return { transport: tapTransport(transport, log, nowMs, schema), log };
}

export function summarizeEnvelope(
  direction: DebugWireDirection,
  envelope: ClientEnvelope | RelayEnvelope,
  atMs: number,
  schema?: SchemaDescriptor,
): DebugWireEvent {
  // §5.22 answers no request, so it has neither body nor request id.
  if (envelope.kind === "advance_envelope") {
    return {
      atMs,
      direction,
      envelopeKind: envelope.kind,
      bodyKind: "advance",
      requestId: null,
      sessionId: null,
      summary: { scopeId: String(envelope.scopeId) },
      records: [],
    };
  }
  return {
    atMs,
    direction,
    envelopeKind: envelope.kind,
    bodyKind: envelope.body.kind,
    requestId: envelope.requestId,
    sessionId: envelope.kind === "session_envelope" ? envelope.sessionId : null,
    summary: bodySummary(envelope.body),
    records: schema === undefined ? [] : bodyRecords(envelope.body, codecLookup(schema)),
  };
}

type EnvelopeBody = ClientEnvelope["body"] | Extract<RelayEnvelope, { readonly body: unknown }>["body"];

function bodySummary(body: EnvelopeBody): DebugWireEvent["summary"] {
  switch (body.kind) {
    case "push":
      return {
        writerId: body.writerId,
        deviceTxnSeq: body.attempt.deviceTxnSeq,
        attemptNo: body.attempt.attemptNo,
        attemptHash: body.attemptHash,
      };
    case "push_receipt":
      return {
        deviceTxnSeq: body.receipt.deviceTxnSeq,
        attemptNo: body.receipt.attemptNo,
        outcome: body.receipt.outcome.kind,
      };
    case "attempt_identity_conflict":
      return {
        writerId: body.writerId,
        deviceTxnSeq: body.deviceTxnSeq,
        attemptNo: body.attemptNo,
      };
    case "push_protocol_error":
      return { disposition: body.disposition };
    case "pull":
      // The cut the response is for, and how much came back in it. The
      // changes themselves are in `records`.
      return "disposition" in body
        ? {
            fromSeq: body.fromSeq,
            throughSeq: body.throughSeq,
            fields: body.fieldChanges.length,
            rows: body.rowChanges.length,
            tombstoneFloorSeq: body.tombstoneFloorSeq,
            disposition: body.disposition,
          }
        : { fromSeq: body.fromSeq };
    case "snapshot":
      return "epoch" in body && "fields" in body
        ? { epoch: body.epoch, fields: body.fields.length, rows: body.rows.length }
        : { epoch: body.epoch };
    case "handshake":
      return "disposition" in body
        ? {
            disposition: body.disposition,
            epoch: body.epoch,
            fenceAcquired: body.writer?.fenceAcquired ?? null,
            writerFence: body.writer?.writerFence ?? null,
          }
        : {
            acquireWriterFence: body.acquireWriterFence,
            cursorEpoch: body.cursorEpoch,
          };
    case "txn_status":
      return "disposition" in body
        ? { disposition: body.disposition }
        : { writerId: body.writerId, deviceTxnSeq: body.deviceTxnSeq };
    case "retire_writer":
      return "disposition" in body
        ? { disposition: body.disposition, writerId: body.writerId }
        : { writerId: body.writerId };
  }
}

function bodyRecords(body: EnvelopeBody, codecs: CodecLookup): readonly DebugWireRecord[] {
  switch (body.kind) {
    case "push":
      return body.attempt.kind === "mutation" ? body.attempt.ops.map((op) => pushRecord(op, codecs)) : [];
    case "pull":
      return "disposition" in body
        ? [...body.fieldChanges.map((change) => fieldRecord(change, codecs)), ...body.rowChanges.map(rowRecord)]
        : [];
    case "snapshot":
      return "fields" in body
        ? [...body.fields.map((change) => fieldRecord(change, codecs)), ...body.rows.map(rowRecord)]
        : [];
    default:
      return [];
  }
}

function pushRecord(op: MutationOp, codecs: CodecLookup): DebugWireRecord {
  const address = { table: op.table, rowUid: op.rowUid, hlc: op.hlc, relaySeq: null };
  switch (op.kind) {
    case "create":
      return { ...address, kind: "create", field: null, liveness: "live", value: null };
    case "set":
      return {
        ...address,
        kind: "set",
        field: op.field,
        liveness: null,
        value: renderValue(decodeField(codecs, op.table, op.field, op.value)),
      };
    case "delete":
      return { ...address, kind: "delete", field: null, liveness: "deleted", value: null };
    case "restore":
      return { ...address, kind: "restore", field: null, liveness: "live", value: null };
  }
}

function fieldRecord(record: FieldRecord, codecs: CodecLookup): DebugWireRecord {
  return {
    kind: "field",
    table: record.table,
    rowUid: record.rowUid,
    field: record.field,
    hlc: record.hlc,
    relaySeq: record.relaySeq,
    liveness: null,
    value: renderValue(decodeField(codecs, record.table, record.field, record.value)),
  };
}

function rowRecord(record: RowRecord): DebugWireRecord {
  return {
    kind: "row",
    table: record.table,
    rowUid: record.rowUid,
    field: null,
    hlc: record.liveness.hlc,
    relaySeq: record.relaySeq,
    liveness: record.liveness.state,
    value: null,
  };
}

function renderValue(value: unknown): string | null {
  if (value === undefined) return null;
  try {
    return JSON.stringify(value) ?? renderOpaque(value);
  } catch {
    return renderOpaque(value);
  }
}

/** What `JSON.stringify` refuses: a function, a symbol, a bigint, a cycle. */
function renderOpaque(value: unknown): string {
  if (typeof value === "bigint" || typeof value === "symbol") return value.toString();
  return Object.prototype.toString.call(value);
}

// ===========================================================================
// Snapshot projection
// ===========================================================================

export function projectDebugSnapshot(state: ClientState, schema: SchemaDescriptor, atMs: number): DebugSnapshot {
  const { durable, ephemeral } = state;
  const scan = ephemeral.statusScan;
  return {
    atMs,
    identity: {
      clientId: durable.clientId,
      scopeId: durable.scopeId,
      installationId: durable.installationId,
      writerId: durable.writerId,
      writerEpoch: durable.writerEpoch,
      writerFence: durable.writerFence,
    },
    cursor: {
      lastRelaySeq: durable.lastRelaySeq,
      knownRelayHead: ephemeral.knownRelayHead,
      tombstoneFloorSeq: durable.tombstoneFloorSeq,
      shadowEpoch: durable.shadowEpoch,
      resyncRequired: durable.resyncRequired,
    },
    clock: {
      blockedClock: durable.blockedClock,
      observedHlcFloor: durable.observedHlcFloor,
      lastEmittedHlc: durable.lastEmittedHlc,
    },
    session: {
      sessionId: ephemeral.sessionId,
      online: ephemeral.online,
      lastRequestKind: ephemeral.lastRequestKind,
      authoringPaused: authoringPaused(state),
      transmissionPaused: transmissionPaused(ephemeral),
      statusScan: scan === null ? null : { pendingRecordIds: [...scan.pending], fence: scan.fence },
      carriers: Object.values(ephemeral.carriers)
        .filter((carrier): carrier is ActiveCarrier => carrier !== undefined)
        .map(projectCarrier),
    },
    held: Object.values(durable.heldIntents).map(projectHeld),
    pending: Object.values(durable.pendingTransactions).map(projectPending),
    quarantine: Object.values(durable.quarantine).map((intent) => projectQuarantine(intent, durable)),
    overlayDiff: projectOverlayDiff(state, schema),
    overlayRows: projectOverlayRows(state),
  };
}

function projectCarrier(carrier: ActiveCarrier): DebugCarrier {
  return {
    kind: carrier.kind,
    requestId: carrier.requestId,
    openedAtMs: carrier.openedAtMs,
  };
}

function projectHeld(held: HeldIntent): DebugHeldIntent {
  return {
    localTxnRecordId: held.localTxnRecordId,
    logicalIntentId: held.logicalIntentId,
    acceptedAtRevision: held.acceptedAtRevision,
    reservedRows: held.reservedRows.map((row) => ({
      opIndex: row.opIndex,
      rowUid: row.rowUid,
      writerId: row.writerId,
    })),
  };
}

function projectPending(txn: PendingTransaction): DebugPendingTxn {
  const attempt = currentAttempt(txn);
  const slot = slotNumbers(txn.slotState);
  return {
    localTxnRecordId: txn.localTxnRecordId,
    logicalIntentId: txn.logicalIntentId,
    writerId: txn.writerId,
    deviceTxnSeq: txn.deviceTxnSeq,
    txnId: txn.txnId,
    slot: txn.slotState.kind,
    currentAttemptNo: slot.currentAttemptNo,
    latestEvaluatedAttemptNo: slot.latestEvaluatedAttemptNo,
    rebaseAttempts: txn.rebaseAttempts,
    skewAttempts: txn.skewAttempts,
    recoveryClassification: txn.recoveryClassification,
    explicitlyRecovered: txn.explicitlyRecovered,
    attemptHash: attempt?.attemptHash ?? null,
    authoredEpoch: attempt?.semanticBody.authoredEpoch ?? null,
    outcomeRelaySeq: slot.outcomeRelaySeq,
  };
}

function slotNumbers(slot: SlotState): {
  readonly currentAttemptNo: AttemptNo | null;
  readonly latestEvaluatedAttemptNo: AttemptNo | null;
  readonly outcomeRelaySeq: RelaySeq | null;
} {
  switch (slot.kind) {
    case "unprocessed":
      return {
        currentAttemptNo: slot.currentAttemptNo,
        latestEvaluatedAttemptNo: slot.latestEvaluatedAttemptNo,
        outcomeRelaySeq: null,
      };
    case "retryable":
      return {
        currentAttemptNo: slot.currentAttemptNo,
        latestEvaluatedAttemptNo: slot.latestEvaluatedAttemptNo,
        outcomeRelaySeq: slot.receipt.outcomeRelaySeq,
      };
    case "terminal_awaiting_cursor":
    case "terminal_finalized":
      return {
        currentAttemptNo: slot.terminalAttemptNo,
        latestEvaluatedAttemptNo: slot.terminalAttemptNo,
        outcomeRelaySeq: slot.receipt.outcomeRelaySeq,
      };
    case "diverged":
      return {
        currentAttemptNo: null,
        latestEvaluatedAttemptNo: null,
        outcomeRelaySeq: null,
      };
  }
}

function projectQuarantine(intent: QuarantinedIntent, durable: ClientState["durable"]): DebugQuarantine {
  return {
    id: intent.id,
    logicalIntentId: intent.logicalIntentId,
    reason: intent.reason,
    recoverable: isRecoverable(intent.reason) && recoverSafe(intent.ops, durable),
    undecidable: intent.recoveryClassification === "historically_ambiguous",
  };
}

function projectOverlayDiff(state: ClientState, schema: SchemaDescriptor): DebugFieldDiff[] {
  const codecs = codecLookup(schema);
  const diffs: DebugFieldDiff[] = [];
  for (const entry of Object.values(state.durable.overlay.fields)) {
    const key = `${entry.table}\0${entry.rowUid}\0${entry.field}`;
    const shadow = state.durable.shadow.fields[key];
    if (shadow !== undefined && bytesEqual(entry.value, shadow.value)) continue;
    diffs.push({
      table: entry.table,
      rowUid: entry.rowUid,
      field: entry.field,
      overlay: decodeField(codecs, entry.table, entry.field, entry.value),
      shadow: shadow === undefined ? undefined : decodeField(codecs, entry.table, entry.field, shadow.value),
      shadowHlc: shadow?.hlc ?? null,
    });
  }
  diffs.sort(compareFieldDiff);
  return diffs;
}

function projectOverlayRows(state: ClientState): DebugRowLiveness[] {
  const rows: DebugRowLiveness[] = [];
  for (const entry of Object.values(state.durable.overlay.rows)) {
    const key = `${entry.table}\0${entry.rowUid}`;
    const shadow = state.durable.shadow.rows[key];
    const shadowLiveness = shadow?.liveness.state;
    if (shadowLiveness === entry.liveness) continue;
    rows.push({
      table: entry.table,
      rowUid: entry.rowUid,
      overlay: entry.liveness,
      shadow: shadowLiveness,
    });
  }
  rows.sort((left, right) => {
    const table = left.table.localeCompare(right.table);
    return table !== 0 ? table : left.rowUid.localeCompare(right.rowUid);
  });
  return rows;
}

type CodecLookup = ReadonlyMap<string, (bytes: CanonicalBytes) => unknown>;

function codecLookup(schema: SchemaDescriptor): CodecLookup {
  const codecs = new Map<string, (bytes: CanonicalBytes) => unknown>();
  for (const table of schema.tables) {
    for (const field of table.fields) {
      codecs.set(`${table.table}\0${field.field}`, (bytes) => field.codec.decode(bytes));
    }
  }
  return codecs;
}

function decodeField(codecs: CodecLookup, table: TableName, field: FieldName, bytes: CanonicalBytes): unknown {
  const decode = codecs.get(`${table}\0${field}`);
  if (decode === undefined) return undefined;
  try {
    return decode(bytes);
  } catch {
    return undefined;
  }
}

function compareFieldDiff(left: DebugFieldDiff, right: DebugFieldDiff): number {
  const table = left.table.localeCompare(right.table);
  if (table !== 0) return table;
  const row = left.rowUid.localeCompare(right.rowUid);
  if (row !== 0) return row;
  return left.field.localeCompare(right.field);
}

// ===========================================================================
// §7.3 undeclared shadow values and the dev-mode drift signal
// ===========================================================================

/** `table` -> every identity a currently declared field or that table's `retired` names. */
function knownIdentitiesByTable(schema: SchemaDescriptor): ReadonlyMap<string, ReadonlySet<string>> {
  const known = new Map<string, ReadonlySet<string>>();
  for (const table of schema.tables) {
    known.set(String(table.table), new Set([...table.fields.map((field) => String(field.field)), ...table.retired]));
  }
  return known;
}

/**
 * Per §7.3, shadow values held under an identity no field of a currently
 * declared table claims and that table's `retired` does not name, and all
 * shadow values under a table outside the schema.
 */
export function undeclaredShadowValues(
  schema: SchemaDescriptor,
  durable: ClientDurableState,
): readonly DebugUndeclaredValue[] {
  const known = knownIdentitiesByTable(schema);
  const found: DebugUndeclaredValue[] = [];
  for (const entry of Object.values(durable.shadow.fields)) {
    const declared = known.get(String(entry.table));
    const inScope =
      declared === undefined ? !schema.retired.includes(String(entry.table)) : !declared.has(String(entry.field));
    if (!inScope) continue;
    const base = { table: entry.table, rowUid: entry.rowUid, identity: entry.field };
    const codec = parseIdentity(String(entry.field))?.codec ?? "json";
    try {
      found.push({ ...base, kind: "decoded", value: codecForToken(codec).decode(entry.value) });
    } catch {
      found.push({ ...base, kind: "opaque", byteLength: entry.value.length });
    }
  }
  return found;
}

/**
 * Per §7.3, returns one line per undeclared identity a still-declared table's
 * shadow holds, naming the row count and cause. A codec change under the same
 * wire name reads as a distinct identity. For a table outside the schema,
 * one line names the collection.
 */
export function summarizeUndeclaredDrift(schema: SchemaDescriptor, durable: ClientDurableState): readonly string[] {
  const known = knownIdentitiesByTable(schema);
  const currentCodecByWire = new Map<string, ReadonlyMap<string, string>>();
  for (const table of schema.tables) {
    const byWire = new Map<string, string>();
    for (const field of table.fields) {
      const parsed = parseIdentity(String(field.field));
      if (parsed !== undefined) byWire.set(parsed.wire, parsed.codec);
    }
    currentCodecByWire.set(String(table.table), byWire);
  }

  const identityCounts = new Map<string, { readonly table: TableName; readonly identity: FieldName; count: number }>();
  const tableCounts = new Map<string, { readonly table: TableName; count: number }>();
  for (const entry of undeclaredShadowValues(schema, durable)) {
    if (!known.has(String(entry.table))) {
      const group = tableCounts.get(String(entry.table));
      if (group === undefined) tableCounts.set(String(entry.table), { table: entry.table, count: 1 });
      else group.count += 1;
      continue;
    }
    const key = `${entry.table}\0${entry.identity}`;
    const group = identityCounts.get(key);
    if (group === undefined) identityCounts.set(key, { table: entry.table, identity: entry.identity, count: 1 });
    else group.count += 1;
  }

  const lines: string[] = [];
  for (const { table, count } of tableCounts.values()) {
    lines.push(
      `${String(table)}: ${String(count)} row(s) hold a value under a collection removed; add it to the schema's retired if the drop was deliberate`,
    );
  }
  for (const { table, identity, count } of identityCounts.values()) {
    const parsed = parseIdentity(String(identity));
    const currentCodec = parsed === undefined ? undefined : currentCodecByWire.get(String(table))?.get(parsed.wire);
    const cause =
      currentCodec === undefined
        ? "changed the type, or renamed without `wire`; add `retired` if the drop was deliberate"
        : `changed the type from \`${parsed?.codec}\` to \`${currentCodec}\``;
    lines.push(
      `${String(table)}: ${String(count)} row(s) hold a value under identity ${JSON.stringify(String(identity))}, which no field declares (${cause})`,
    );
  }
  return lines;
}

// ===========================================================================
// Local runtime adapter
// ===========================================================================

export function createLocalDebug<DomainTx>(
  runtime: ClientRuntime<DomainTx>,
  schema: SchemaDescriptor,
  log: WireLog,
  nowMs: () => number,
): WeftDebug {
  const inspect = async (): Promise<DebugSnapshot> => {
    const state = runtime.state;
    if (state === null) throw new Error("this database is not started");
    return projectDebugSnapshot(state, schema, nowMs());
  };
  return {
    inspect,
    observeInspect: (listener) => {
      let seq = 0;
      const subscription = runtime.observeStatus(() => {
        const n = ++seq;
        void inspect().then((snapshot) => {
          if (n !== seq) return;
          listener(snapshot);
        });
      });
      return {
        unsubscribe: () => subscription.unsubscribe(),
      };
    },
    wireLog: async () => log.events(),
    observeWire: (listener) => log.subscribe(listener),
    undeclared: async () => {
      const state = runtime.state;
      if (state === null) throw new Error("this database is not started");
      return undeclaredShadowValues(schema, state.durable);
    },
  };
}
