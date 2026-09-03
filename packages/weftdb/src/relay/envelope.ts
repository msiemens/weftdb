/**
 * Wire-boundary parser. This is the only place an untrusted request body
 * becomes a `ValidatedClientEnvelope`. Every field the protocol assigns a
 * type is checked against that type; nothing reaches `RelayRuntime.handle`
 * by casting an unparsed value into place.
 */

import { fromWireJson } from "../shared/codec/envelope-json.ts";
import { hasKeySeparator } from "../core/shared/index.ts";
import type {
  AttemptHash,
  AttemptNo,
  ClientEnvelope,
  DeviceTxnSeq,
  Epoch,
  HandshakeRequest,
  InstallationId,
  MutationOp,
  PullRequest,
  PushRequest,
  RelaySeq,
  RequestId,
  RetireWriterRequest,
  SchemaGeneration,
  SchemaHash,
  SchemaVersion,
  ScopeId,
  SemanticAttemptBody,
  SessionClientBody,
  SessionId,
  SnapshotRequest,
  TxnId,
  TxnStatusRequest,
  WriterFence,
  WriterId,
} from "../core/protocol/index.ts";

declare const VALIDATED: unique symbol;

/** Producible only by `decodeClientEnvelope`. §3.21. */
export type ValidatedClientEnvelope = ClientEnvelope & { readonly [VALIDATED]: true };

function fail(context: string, detail: string): never {
  throw new Error(`${context}: ${detail}`);
}

function record(value: unknown, context: string): { readonly [key: string]: unknown } {
  if (typeof value !== "object" || value === null) fail(context, "not an object");
  return value as { readonly [key: string]: unknown };
}

function str(value: unknown, context: string): string {
  if (typeof value !== "string") fail(context, "not a string");
  if (hasKeySeparator(value)) fail(context, "contains a NUL character");
  return value;
}

function num(value: unknown, context: string): number {
  if (typeof value !== "number") fail(context, "not a number");
  return value;
}

function bool(value: unknown, context: string): boolean {
  if (typeof value !== "boolean") fail(context, "not a boolean");
  return value;
}

function arr(value: unknown, context: string): readonly unknown[] {
  if (!Array.isArray(value)) fail(context, "not an array");
  return value;
}

function orNull<T>(value: unknown, context: string, parse: (value: unknown, context: string) => T): T | null {
  return value === null ? null : parse(value, context);
}

function parseHandshakeRequest(value: unknown): HandshakeRequest {
  const v = record(value, "handshake body");
  if (v.kind !== "handshake") fail("handshake body", "kind is not handshake");
  const writer = orNull(v.writer, "handshake.writer", (raw, context) => {
    const w = record(raw, context);
    return {
      writerId: str(w.writerId, `${context}.writerId`) as WriterId,
      writerEpoch: orNull(w.writerEpoch, `${context}.writerEpoch`, (e, c) => str(e, c) as Epoch),
      nextDeviceTxnSeq: num(w.nextDeviceTxnSeq, `${context}.nextDeviceTxnSeq`) as DeviceTxnSeq,
      receiptAckSeq: num(w.receiptAckSeq, `${context}.receiptAckSeq`) as DeviceTxnSeq,
    };
  });
  const retiredWriter = orNull(v.retiredWriter, "handshake.retiredWriter", (raw, context) => {
    const w = record(raw, context);
    return {
      writerId: str(w.writerId, `${context}.writerId`) as WriterId,
      receiptAckSeq: num(w.receiptAckSeq, `${context}.receiptAckSeq`) as DeviceTxnSeq,
    };
  });
  return {
    kind: "handshake",
    scopeId: str(v.scopeId, "handshake.scopeId") as ScopeId,
    installationId: str(v.installationId, "handshake.installationId") as InstallationId,
    schemaVersion: num(v.schemaVersion, "handshake.schemaVersion") as SchemaVersion,
    schemaHash: str(v.schemaHash, "handshake.schemaHash") as SchemaHash,
    cursorEpoch: orNull(v.cursorEpoch, "handshake.cursorEpoch", (e, c) => str(e, c) as Epoch),
    lastRelaySeq: orNull(v.lastRelaySeq, "handshake.lastRelaySeq", (s, c) => num(s, c) as RelaySeq),
    acquireWriterFence: bool(v.acquireWriterFence, "handshake.acquireWriterFence"),
    writer,
    retiredWriter,
  };
}

function parseAttemptBody(value: unknown): SemanticAttemptBody {
  const v = record(value, "attempt");
  const header = {
    protocolVersion: num(v.protocolVersion, "attempt.protocolVersion") as SemanticAttemptBody["protocolVersion"],
    writerId: str(v.writerId, "attempt.writerId") as WriterId,
    deviceTxnSeq: num(v.deviceTxnSeq, "attempt.deviceTxnSeq") as DeviceTxnSeq,
    txnId: str(v.txnId, "attempt.txnId") as TxnId,
    attemptNo: num(v.attemptNo, "attempt.attemptNo") as AttemptNo,
    authoredEpoch: str(v.authoredEpoch, "attempt.authoredEpoch") as Epoch,
    authoredSchemaGeneration: num(v.authoredSchemaGeneration, "attempt.authoredSchemaGeneration") as SchemaGeneration,
  };
  if (v.kind === "mutation") {
    // §3.21: the container is validated here; each op's own shape is
    // validated by `isMutationOp` when the relay evaluates the attempt.
    return { ...header, kind: "mutation", ops: arr(v.ops, "attempt.ops") as readonly MutationOp[] };
  }
  if (v.kind === "abort") {
    return { ...header, kind: "abort", reason: str(v.reason, "attempt.reason") };
  }
  return fail("attempt", "kind is not mutation or abort");
}

function parsePushRequest(v: { readonly [key: string]: unknown }): PushRequest {
  return {
    kind: "push",
    writerId: str(v.writerId, "push.writerId") as WriterId,
    writerFence: num(v.writerFence, "push.writerFence") as WriterFence,
    receiptAckSeq: num(v.receiptAckSeq, "push.receiptAckSeq") as DeviceTxnSeq,
    attempt: parseAttemptBody(v.attempt),
    attemptHash: str(v.attemptHash, "push.attemptHash") as AttemptHash,
  };
}

function parseTxnStatusRequest(v: { readonly [key: string]: unknown }): TxnStatusRequest {
  return {
    kind: "txn_status",
    writerId: str(v.writerId, "txn_status.writerId") as WriterId,
    writerFence: num(v.writerFence, "txn_status.writerFence") as WriterFence,
    deviceTxnSeq: num(v.deviceTxnSeq, "txn_status.deviceTxnSeq") as DeviceTxnSeq,
  };
}

function parsePullRequest(v: { readonly [key: string]: unknown }): PullRequest {
  return {
    kind: "pull",
    epoch: str(v.epoch, "pull.epoch") as Epoch,
    schemaGeneration: orNull(v.schemaGeneration, "pull.schemaGeneration", (g, c) => num(g, c) as SchemaGeneration),
    fromSeq: num(v.fromSeq, "pull.fromSeq") as RelaySeq,
  };
}

function parseSnapshotRequest(v: { readonly [key: string]: unknown }): SnapshotRequest {
  return {
    kind: "snapshot",
    epoch: str(v.epoch, "snapshot.epoch") as Epoch,
    schemaGeneration: orNull(v.schemaGeneration, "snapshot.schemaGeneration", (g, c) => num(g, c) as SchemaGeneration),
  };
}

function parseRetireWriterRequest(v: { readonly [key: string]: unknown }): RetireWriterRequest {
  return {
    kind: "retire_writer",
    writerId: str(v.writerId, "retire_writer.writerId") as WriterId,
    writerFence: num(v.writerFence, "retire_writer.writerFence") as WriterFence,
  };
}

function parseSessionClientBody(value: unknown): SessionClientBody {
  const v = record(value, "session body");
  switch (v.kind) {
    case "push":
      return parsePushRequest(v);
    case "txn_status":
      return parseTxnStatusRequest(v);
    case "pull":
      return parsePullRequest(v);
    case "snapshot":
      return parseSnapshotRequest(v);
    case "retire_writer":
      return parseRetireWriterRequest(v);
    default:
      return fail("session body", `unknown kind: ${String(v.kind)}`);
  }
}

/**
 * The only function that may produce a `ValidatedClientEnvelope`. §3.21
 * covers what happens when the body a `push` names cannot be validated this
 * way at all versus when its `ops` cannot.
 */
export function decodeClientEnvelope(body: unknown): ValidatedClientEnvelope {
  const decoded = fromWireJson(body);
  const v = record(decoded, "envelope");
  const requestId = str(v.requestId, "envelope.requestId") as RequestId;

  if (v.kind === "handshake_envelope") {
    return {
      kind: "handshake_envelope",
      requestId,
      body: parseHandshakeRequest(v.body),
    } as ValidatedClientEnvelope;
  }
  if (v.kind === "session_envelope") {
    return {
      kind: "session_envelope",
      scopeId: str(v.scopeId, "envelope.scopeId") as ScopeId,
      sessionId: str(v.sessionId, "envelope.sessionId") as SessionId,
      requestId,
      body: parseSessionClientBody(v.body),
    } as ValidatedClientEnvelope;
  }
  return fail("envelope", `unknown kind: ${String(v.kind)}`);
}
