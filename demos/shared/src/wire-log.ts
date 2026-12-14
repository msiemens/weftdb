/**
 * The envelopes crossing the wire, in the console.
 *
 * These demos have no WebSocket to open in a network panel, because the relay
 * is a `SharedWorker` and the traffic is `postMessage`. `open({ debug: true })`
 * records every envelope either way, so this prints the same sequence a
 * deployment's socket would show, both what the client asked and what the
 * relay answered.
 *
 * Each envelope prints a header line, then one indented line per record, for
 * the operations a push sends and the field and row changes a pull or snapshot
 * answers with, field values included.
 */

import type { DebugWireEvent, DebugWireRecord, WeftDatabase, SchemaShape, Subscription } from "weftdb/client";

/** How many envelopes the ring holds before the oldest is dropped. */
export const DEMO_WIRE_LOG_LIMIT = 200;

const ARROW: Record<DebugWireEvent["direction"], string> = { out: "→", in: "←" };

/** `writer=w:… slot=1`, skipping what a line does not name. */
function describeSummary(summary: DebugWireEvent["summary"]): string {
  return Object.entries(summary)
    .filter(([, value]) => value !== null && value !== "")
    .map(([key, value]) => `${key}=${shorten(String(value))}`)
    .join(" ");
}

/** A hash or a uuid is recognisable by its head. */
function shorten(value: string): string {
  return value.length > 20 ? `${value.slice(0, 20)}…` : value;
}

/**
 * A request id is `req:<client>:<revision>:<seq>`. Its tail is what tells two
 * apart, and what matches a response to its request.
 */
function shortenRequestId(value: string): string {
  const parts = value.split(":");
  if (parts.length < 4) return shorten(value);
  return `req…${parts.at(-2) ?? ""}:${parts.at(-1) ?? ""}`;
}

/** A value gets more room than an id. */
function shortenValue(value: string): string {
  return value.length > 60 ? `${value.slice(0, 60)}…` : value;
}

/**
 * A row uid is `w:<writer uuid>#<seq>`, and every row one device creates
 * shares that uuid. The sequence is what tells two rows apart, so it is kept
 * whole and the uuid is cut.
 */
function shortenRowUid(value: string): string {
  const hash = value.lastIndexOf("#");
  if (hash < 0) return shorten(value);
  return `${value.slice(0, Math.min(hash, 8))}…${value.slice(hash)}`;
}

function formatRecord(record: DebugWireRecord): string {
  const row = shortenRowUid(record.rowUid);
  const field = record.field ?? record.identity;
  const address = field === null ? `${record.table}/${row}` : `${record.table}/${row}.${field}`;
  const value = record.value === null ? "" : ` = ${shortenValue(record.value)}`;
  const liveness = record.liveness === null ? "" : ` ${record.liveness}`;
  const seq = record.relaySeq === null ? "" : ` @${record.relaySeq}`;
  return `    ${record.kind} ${address}${liveness}${value}${seq}`;
}

/** The header line, then one line per record. */
export function formatWireEvent(event: DebugWireEvent): readonly string[] {
  const request = event.requestId === null ? "" : ` ${shortenRequestId(String(event.requestId))}`;
  const summary = describeSummary(event.summary);
  const header = `${ARROW[event.direction]} ${event.bodyKind}${request}${summary === "" ? "" : ` ${summary}`}`;
  return [header, ...event.records.map(formatRecord)];
}

export interface WireLogOptions {
  /** Prefixes each line, so two tabs of one demo are told apart. */
  readonly label: string;
  readonly log?: (line: string) => void;
}

/**
 * Prints every envelope this device sends and receives. Returns the
 * subscription, or null when the database was opened without `debug`.
 */
export function logWireTraffic<S extends SchemaShape>(
  db: WeftDatabase<S>,
  options: WireLogOptions,
): Subscription | null {
  const debug = db.debug;
  if (debug === undefined) return null;
  const write = options.log ?? ((line: string) => console.info(line));
  return debug.observeWire((event) => {
    for (const line of formatWireEvent(event)) write(`weft ${options.label} ${line}`);
  });
}
