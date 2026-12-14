/**
 * Envelope log and summarizer. Snapshot projection is covered by the Node
 * e2e suite against a running `ClientRuntime`.
 */
import { describe, expect, it } from "vitest";

import type { ClientEnvelope, RelayEnvelope } from "../core/protocol/index.ts";
import type { ConnectionSupervisor, MessageTransport } from "../shared/transport.ts";
import type { SchemaDescriptor } from "./schema.ts";
import { summarizeEnvelope, tapTransport, WireLog } from "./debug.ts";

describe("WireLog", () => {
  it("keeps the newest events when the ring is full", () => {
    const log = new WireLog(2);
    log.append(event("a"));
    log.append(event("b"));
    log.append(event("c"));
    expect(log.events().map((e) => e.bodyKind)).toEqual(["b", "c"]);
  });

  it("delivers each append to subscribers and unsubscribes", () => {
    const log = new WireLog(8);
    const seen: string[] = [];
    const sub = log.subscribe((e) => seen.push(e.bodyKind));
    log.append(event("handshake"));
    sub.unsubscribe();
    log.append(event("push"));
    expect(seen).toEqual(["handshake"]);
  });
});

describe("summarizeEnvelope", () => {
  it("names a handshake's acquire flag on the way out", () => {
    const summarized = summarizeEnvelope("out", handshakeOut(), 10);
    expect(summarized).toMatchObject({
      direction: "out",
      envelopeKind: "handshake_envelope",
      bodyKind: "handshake",
      requestId: "r1",
      sessionId: null,
      summary: { acquireWriterFence: true, cursorEpoch: null },
    });
  });

  it("names a handshake disposition and fence on the way in", () => {
    const summarized = summarizeEnvelope("in", handshakeIn(), 11);
    expect(summarized.summary).toMatchObject({
      disposition: "normal",
      epoch: "E1",
      fenceAcquired: true,
      writerFence: 3,
    });
  });

  it("names a push's writer slot and attempt hash", () => {
    const summarized = summarizeEnvelope("out", pushOut(), 12);
    expect(summarized).toMatchObject({
      direction: "out",
      envelopeKind: "session_envelope",
      bodyKind: "push",
      sessionId: "s1",
      summary: {
        writerId: "w1",
        deviceTxnSeq: 4,
        attemptNo: 1,
        attemptHash: "hash-1",
      },
    });
  });

  it("names a pull's fromSeq", () => {
    const summarized = summarizeEnvelope("out", pullOut(), 13);
    expect(summarized.summary).toEqual({ fromSeq: 7 });
  });

  it("names a push_protocol_error disposition", () => {
    const summarized = summarizeEnvelope("in", pushErrorIn(), 14);
    expect(summarized.summary).toEqual({ disposition: "stale_writer_fence" });
  });

  it("reports a push's operations, with values decoded", () => {
    const summarized = summarizeEnvelope("out", mutationOut(), 15, schema());
    expect(summarized.records).toEqual([
      {
        kind: "create",
        table: "notes",
        rowUid: "row-1",
        field: null,
        identity: null,
        hlc: "h1",
        relaySeq: null,
        liveness: "live",
        value: null,
      },
      {
        kind: "set",
        table: "notes",
        rowUid: "row-1",
        field: "title",
        identity: "title~string",
        hlc: "h2",
        relaySeq: null,
        liveness: null,
        value: '"Buy milk"',
      },
      {
        kind: "delete",
        table: "notes",
        rowUid: "row-2",
        field: null,
        identity: null,
        hlc: "h3",
        relaySeq: null,
        liveness: "deleted",
        value: null,
      },
    ]);
  });

  it("reports a pull response's field and row changes", () => {
    const summarized = summarizeEnvelope("in", pullIn(), 16, schema());
    expect(summarized.records).toEqual([
      {
        kind: "field",
        table: "notes",
        rowUid: "row-1",
        field: "title",
        identity: "title~string",
        hlc: "h2",
        relaySeq: 11,
        liveness: null,
        value: '"Buy milk"',
      },
      {
        kind: "field",
        table: "notes",
        rowUid: "row-1",
        field: null,
        identity: "subtitle~string",
        hlc: "h4",
        relaySeq: 11,
        liveness: null,
        value: null,
      },
      {
        kind: "row",
        table: "notes",
        rowUid: "row-2",
        field: null,
        identity: null,
        hlc: "h3",
        relaySeq: 12,
        liveness: "deleted",
        value: null,
      },
    ]);
  });

  it("reports no records when no schema decodes them", () => {
    expect(summarizeEnvelope("out", mutationOut(), 17).records).toEqual([]);
    expect(summarizeEnvelope("in", pullIn(), 18).records).toEqual([]);
  });
});

describe("tapTransport", () => {
  it("logs send and subscribe without changing delivery", async () => {
    const inner = new FakeTransport();
    const log = new WireLog(16);
    const tapped = tapTransport(inner, log, () => 100);
    const inbound: RelayEnvelope[] = [];
    tapped.subscribe((envelope) => inbound.push(envelope));

    await tapped.send(handshakeOut());
    inner.deliver(handshakeIn());

    expect(inner.sent).toEqual([handshakeOut()]);
    expect(inbound).toEqual([handshakeIn()]);
    expect(log.events().map((e) => e.direction)).toEqual(["out", "in"]);
    expect(log.events().map((e) => e.bodyKind)).toEqual(["handshake", "handshake"]);
  });

  it("forwards the connection supervisor when the inner transport is one", async () => {
    const inner = new FakeTransport();
    const tapped = tapTransport(inner, new WireLog(4), () => 0) as MessageTransport & ConnectionSupervisor;
    await tapped.connect();
    expect(inner.connectCalls).toBe(1);

    let disconnects = 0;
    tapped.onDisconnect(() => (disconnects += 1));
    inner.disconnect();
    expect(disconnects).toBe(1);
  });
});

function event(bodyKind: string) {
  return {
    atMs: 0,
    direction: "out" as const,
    envelopeKind: "handshake_envelope" as const,
    bodyKind,
    requestId: "r" as never,
    sessionId: null,
    summary: {},
    records: [],
  };
}

function handshakeOut(): ClientEnvelope {
  return {
    kind: "handshake_envelope",
    requestId: "r1",
    body: {
      kind: "handshake",
      scopeId: "scope",
      installationId: "inst",
      cursorEpoch: null,
      lastRelaySeq: null,
      acquireWriterFence: true,
      writer: null,
    },
  } as ClientEnvelope;
}

function handshakeIn(): RelayEnvelope {
  return {
    kind: "handshake_envelope",
    requestId: "r1",
    body: {
      kind: "handshake",
      disposition: "normal",
      sessionId: "s1",
      epoch: "E1",
      relaySeq: 0,
      tombstoneFloorSeq: 0,
      writer: {
        writerId: "w1",
        writerFence: 3,
        fenceAcquired: true,
        processedTxnSeq: 0,
        acknowledgedReceiptSeq: 0,
        maxCreatedRowSeq: 0,
        status: "active",
      },
    },
  } as RelayEnvelope;
}

function pushOut(): ClientEnvelope {
  return {
    kind: "session_envelope",
    scopeId: "scope",
    sessionId: "s1",
    requestId: "r2",
    body: {
      kind: "push",
      writerId: "w1",
      writerFence: 3,
      receiptAckSeq: 0,
      attemptHash: "hash-1",
      attempt: { deviceTxnSeq: 4, attemptNo: 1 },
    },
  } as ClientEnvelope;
}

function pullOut(): ClientEnvelope {
  return {
    kind: "session_envelope",
    scopeId: "scope",
    sessionId: "s1",
    requestId: "r3",
    body: { kind: "pull", fromSeq: 7 },
  } as ClientEnvelope;
}

function mutationOut(): ClientEnvelope {
  return {
    kind: "session_envelope",
    scopeId: "scope",
    sessionId: "s1",
    requestId: "r4",
    body: {
      kind: "push",
      writerId: "w1",
      writerFence: 3,
      receiptAckSeq: 0,
      attemptHash: "hash-2",
      attempt: {
        kind: "mutation",
        deviceTxnSeq: 5,
        attemptNo: 1,
        ops: [
          { kind: "create", table: "notes", rowUid: "row-1", creatorRowSeq: 1, hlc: "h1" },
          {
            kind: "set",
            mode: "lww",
            table: "notes",
            rowUid: "row-1",
            field: "title~string",
            value: text("Buy milk"),
            hlc: "h2",
          },
          { kind: "delete", table: "notes", rowUid: "row-2", hlc: "h3" },
        ],
      },
    },
  } as unknown as ClientEnvelope;
}

function pullIn(): RelayEnvelope {
  return {
    kind: "session_envelope",
    scopeId: "scope",
    sessionId: "s1",
    requestId: "r3",
    body: {
      kind: "pull",
      disposition: null,
      epoch: "E1",
      fromSeq: 7,
      throughSeq: 12,
      tombstoneFloorSeq: 0,
      fieldChanges: [
        {
          scopeId: "scope",
          table: "notes",
          rowUid: "row-1",
          field: "title~string",
          value: text("Buy milk"),
          hlc: "h2",
          relaySeq: 11,
        },
        {
          scopeId: "scope",
          table: "notes",
          rowUid: "row-1",
          field: "subtitle~string",
          value: text("from another version"),
          hlc: "h4",
          relaySeq: 11,
        },
      ],
      rowChanges: [
        {
          scopeId: "scope",
          table: "notes",
          rowUid: "row-2",
          liveness: { state: "deleted", hlc: "h3", tombstoneSeq: 1 },
          relaySeq: 12,
        },
      ],
    },
  } as unknown as RelayEnvelope;
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function schema(): SchemaDescriptor {
  return {
    tables: [
      {
        table: "notes",
        kind: "collection",
        fields: [
          {
            field: "title~string",
            merge: "lww",
            column: "title",
            codec: {
              encode: (value: unknown) => text(String(value)),
              decode: (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
            },
          },
        ],
      },
    ],
  } as unknown as SchemaDescriptor;
}

function pushErrorIn(): RelayEnvelope {
  return {
    kind: "session_envelope",
    scopeId: "scope",
    sessionId: "s1",
    requestId: "r2",
    body: { kind: "push_protocol_error", disposition: "stale_writer_fence", detail: null },
  } as RelayEnvelope;
}

class FakeTransport implements MessageTransport, ConnectionSupervisor {
  readonly sent: ClientEnvelope[] = [];
  connectCalls = 0;
  readonly #listeners = new Set<(envelope: RelayEnvelope) => void>();

  send(envelope: ClientEnvelope): Promise<void> {
    this.sent.push(envelope);
    return Promise.resolve();
  }

  subscribe(listener: (envelope: RelayEnvelope) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  connect(): Promise<void> {
    this.connectCalls += 1;
    return Promise.resolve();
  }

  readonly #disconnectListeners = new Set<() => void>();

  onDisconnect(listener: () => void): () => void {
    this.#disconnectListeners.add(listener);
    return () => {
      this.#disconnectListeners.delete(listener);
    };
  }

  disconnect(): void {
    for (const listener of [...this.#disconnectListeners]) listener();
  }

  deliver(envelope: RelayEnvelope): void {
    for (const listener of [...this.#listeners]) listener(envelope);
  }
}
