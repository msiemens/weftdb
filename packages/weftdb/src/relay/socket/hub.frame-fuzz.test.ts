/**
 * Byte-level fuzzing of `RelaySocketHub`'s RFC 6455 framing. It drives
 * `upgrade()` plus raw `"data"` bytes on a fake `Duplex`, the same
 * attachment idiom `hub.test.ts` uses, exercising `decodeFrame` and
 * `#assemble` directly. `tests/world/` only drives already-decoded
 * envelopes, so this is the first thing in the repository to fuzz the wire
 * bytes underneath them.
 *
 * `encodeRawFrame` below builds a frame header and mask directly. `frames.ts`'s
 * own `encodeFrame` only accepts the six opcodes in `OPCODE` and throws above
 * `MAX_PAYLOAD_BYTES`, and a fuzzer needs reserved and unknown opcodes,
 * arbitrary reserved bits, and unmasked frames beyond what it can produce.
 */
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { AuthContext } from "../../core/relay/index.ts";
import type { ScopeId } from "../../core/protocol/index.ts";
import type { Authenticator, RelayRuntime } from "../runtime.ts";
import type { LogFields, LogLevel, Logger } from "../log.ts";
import { describeError } from "../log.ts";
import { OPCODE } from "./frames.ts";
import { RelaySocketHub, SOCKET_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from "./hub.ts";

interface RawFrameSpec {
  readonly fin: boolean;
  readonly rsv: number;
  readonly opcode: number;
  readonly masked: boolean;
  readonly payload: Buffer;
}

type FrameStep = ({ readonly kind: "frame" } & RawFrameSpec) | { readonly kind: "raw"; readonly bytes: Buffer };

function encodeRawFrame(spec: RawFrameSpec): Buffer {
  const length = spec.payload.length;
  const first = (spec.fin ? 0x80 : 0) | ((spec.rsv & 0x07) << 4) | (spec.opcode & 0x0f);
  const maskBit = spec.masked ? 0x80 : 0;
  const header: number[] = [first];
  if (length < 126) {
    header.push(maskBit | length);
  } else if (length < 65_536) {
    header.push(maskBit | 126, (length >> 8) & 0xff, length & 0xff);
  } else {
    header.push(maskBit | 127);
    const big = BigInt(length);
    for (let shift = 56n; shift >= 0n; shift -= 8n) header.push(Number((big >> shift) & 0xffn));
  }
  if (!spec.masked) return Buffer.concat([Buffer.from(header), spec.payload]);
  const mask = Buffer.from([
    Math.floor(Math.random() * 256),
    Math.floor(Math.random() * 256),
    Math.floor(Math.random() * 256),
    Math.floor(Math.random() * 256),
  ]);
  const masked = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) masked[index] = (spec.payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
  return Buffer.concat([Buffer.from(header), mask, masked]);
}

function encodeStep(step: FrameStep): Buffer {
  return step.kind === "frame" ? encodeRawFrame(step) : step.bytes;
}

function encodeSteps(steps: readonly FrameStep[]): Buffer {
  return Buffer.concat(steps.map(encodeStep));
}

const OPCODE_NAME: Record<number, string> = {
  0: "continuation",
  1: "text",
  2: "binary",
  8: "close",
  9: "ping",
  10: "pong",
};

function describeStep(step: FrameStep): string {
  if (step.kind === "raw") return `raw(${step.bytes.length}B)`;
  const name = OPCODE_NAME[step.opcode] ?? `reserved(0x${step.opcode.toString(16)})`;
  const flags = [
    step.fin ? "fin" : "more",
    step.masked ? "masked" : "unmasked",
    step.rsv !== 0 ? `rsv=${step.rsv}` : undefined,
  ].filter((flag): flag is string => flag !== undefined);
  return `${name}[${flags.join(",")}](${step.payload.length}B)`;
}

function describeSteps(steps: readonly FrameStep[]): string {
  return steps.map(describeStep).join(" -> ");
}

function chunkBuffer(buffer: Buffer, maxChunkSize: number): Buffer[] {
  if (!Number.isFinite(maxChunkSize) || maxChunkSize >= buffer.length || maxChunkSize <= 0) return [buffer];
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < buffer.length; offset += maxChunkSize) {
    chunks.push(buffer.subarray(offset, Math.min(offset + maxChunkSize, buffer.length)));
  }
  return chunks;
}

const chunkSizeArbitrary: fc.Arbitrary<number> = fc.constantFrom(1, 2, 3, 5, 8, 13, 64, Number.POSITIVE_INFINITY);

function payloadOfLength(length: number): fc.Arbitrary<Buffer> {
  return fc.uint8Array({ minLength: length, maxLength: length }).map((bytes) => Buffer.from(bytes));
}

/** Weighted toward small payloads, with the 125/126/65535/65536 encoding-boundary lengths reachable. */
const boundaryPayload: fc.Arbitrary<Buffer> = fc
  .oneof(
    { weight: 6, arbitrary: fc.integer({ min: 0, max: 40 }) },
    { weight: 1, arbitrary: fc.constant(125) },
    { weight: 1, arbitrary: fc.constant(126) },
    { weight: 1, arbitrary: fc.constant(65_535) },
    { weight: 1, arbitrary: fc.constant(65_536) },
  )
  .chain(payloadOfLength);

const CONTROL_OPCODES = [9, 10] as const;
const DATA_OPCODES = [1, 2] as const;

type Intent =
  | { readonly type: "start"; readonly dataOpcode: 1 | 2; readonly fin: boolean; readonly payload: Buffer }
  | { readonly type: "continue"; readonly fin: boolean; readonly payload: Buffer }
  | { readonly type: "control"; readonly opcode: 9 | 10; readonly payload: Buffer };

const controlPayload = fc.integer({ min: 0, max: 125 }).chain(payloadOfLength);

const intentArbitrary: fc.Arbitrary<Intent> = fc.oneof(
  fc.record({
    type: fc.constant("start" as const),
    dataOpcode: fc.constantFrom(...DATA_OPCODES),
    fin: fc.boolean(),
    payload: boundaryPayload,
  }),
  fc.record({ type: fc.constant("continue" as const), fin: fc.boolean(), payload: boundaryPayload }),
  fc.record({
    type: fc.constant("control" as const),
    opcode: fc.constantFrom(...CONTROL_OPCODES),
    payload: controlPayload,
  }),
);

/**
 * Turns a list of intents into an always-well-formed, always-masked step
 * sequence. A "continue" or a second "start" is dropped unless a fragment is
 * genuinely open, and any fragment left open at the end is closed with a
 * final zero-length `fin` continuation.
 */
function buildWellFormedSteps(intents: readonly Intent[]): FrameStep[] {
  const steps: FrameStep[] = [];
  let open = false;
  for (const intent of intents) {
    if (intent.type === "control") {
      steps.push({ kind: "frame", fin: true, rsv: 0, opcode: intent.opcode, masked: true, payload: intent.payload });
      continue;
    }
    if (intent.type === "start") {
      if (open) continue;
      steps.push({
        kind: "frame",
        fin: intent.fin,
        rsv: 0,
        opcode: intent.dataOpcode,
        masked: true,
        payload: intent.payload,
      });
      open = !intent.fin;
      continue;
    }
    if (!open) continue;
    steps.push({ kind: "frame", fin: intent.fin, rsv: 0, opcode: 0, masked: true, payload: intent.payload });
    if (intent.fin) open = false;
  }
  if (open) steps.push({ kind: "frame", fin: true, rsv: 0, opcode: 0, masked: true, payload: Buffer.alloc(0) });
  return steps;
}

const wellFormedStreamArbitrary: fc.Arbitrary<readonly FrameStep[]> = fc
  .array(intentArbitrary, { minLength: 0, maxLength: 20 })
  .map(buildWellFormedSteps);

const anyOpcode = fc.integer({ min: 0, max: 15 });

const chaosFrameStep: fc.Arbitrary<FrameStep> = fc.record({
  kind: fc.constant("frame" as const),
  fin: fc.boolean(),
  rsv: fc.integer({ min: 0, max: 7 }),
  opcode: anyOpcode,
  masked: fc.boolean(),
  payload: boundaryPayload,
});

const rawNoiseStep: fc.Arbitrary<FrameStep> = fc
  .integer({ min: 0, max: 32 })
  .chain(payloadOfLength)
  .map((bytes) => ({ kind: "raw" as const, bytes }));

/** Opcode, fin, mask, reserved bits, and length category all vary independently and unconstrained. */
const adversarialStreamArbitrary: fc.Arbitrary<readonly FrameStep[]> = fc.array(
  fc.oneof({ weight: 5, arbitrary: chaosFrameStep }, { weight: 1, arbitrary: rawNoiseStep }),
  { minLength: 0, maxLength: 12 },
);

interface StarvedFragmentPlan {
  readonly continuationCount: number;
  readonly interleaveControl: boolean;
}

/**
 * `continuationCount` starts well past any count a real fragmented message
 * would need at zero bytes per frame, so every value in range is already an
 * excessive stream regardless of where in the range fast-check happens to
 * land.
 */
const starvedFragmentPlanArbitrary: fc.Arbitrary<StarvedFragmentPlan> = fc.record({
  continuationCount: fc.integer({ min: 1_000, max: 5_000 }),
  interleaveControl: fc.boolean(),
});

function buildStarvedFragmentSteps(plan: StarvedFragmentPlan): FrameStep[] {
  const steps: FrameStep[] = [{ kind: "frame", fin: false, rsv: 0, opcode: 1, masked: true, payload: Buffer.alloc(0) }];
  for (let index = 0; index < plan.continuationCount; index += 1) {
    if (plan.interleaveControl && index > 0 && index % 250 === 0) {
      steps.push({ kind: "frame", fin: true, rsv: 0, opcode: 9, masked: true, payload: Buffer.alloc(0) });
    }
    steps.push({ kind: "frame", fin: false, rsv: 0, opcode: 0, masked: true, payload: Buffer.alloc(0) });
  }
  return steps;
}

class FakeSocket extends EventEmitter {
  readonly written: Buffer[] = [];
  destroyed = false;
  write(data: Buffer | string): boolean {
    this.written.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    return true;
  }
  destroy(): void {
    this.destroyed = true;
  }
  ended = false;
  end(): void {
    this.ended = true;
  }
}

interface LogCall {
  readonly level: LogLevel;
  readonly event: string;
  readonly fields: LogFields | undefined;
}

function captureLogger(): { readonly logger: Logger; readonly calls: LogCall[] } {
  const calls: LogCall[] = [];
  const record = (level: LogLevel) => (event: string, fields?: LogFields) => calls.push({ level, event, fields });
  return {
    logger: { error: record("error"), warn: record("warn"), info: record("info"), debug: record("debug") },
    calls,
  };
}

function fakeUpgradeRequest(token: string): IncomingMessage {
  return {
    headers: {
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      upgrade: "websocket",
      "sec-websocket-protocol": `${SOCKET_PROTOCOL}, ${TOKEN_PROTOCOL_PREFIX}${token}`,
    },
  } as unknown as IncomingMessage;
}

const authenticator: Authenticator<string> = {
  authenticate: async (): Promise<AuthContext> => ({
    subject: "test-subject",
    authorizedScopes: new Set(["scope-a"] as ScopeId[]),
  }),
};

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

interface Setup {
  readonly hub: RelaySocketHub;
  readonly socket: FakeSocket;
  readonly calls: LogCall[];
  readonly handled: readonly unknown[];
}

async function setupConnection(): Promise<Setup> {
  const { logger, calls } = captureLogger();
  const handled: unknown[] = [];
  const runtime = {
    handle: async (request: unknown) => {
      handled.push(request);
    },
  } as unknown as RelayRuntime<string>;
  const hub = new RelaySocketHub({ runtime, authenticator, logger, keepaliveMs: 0 });
  const socket = new FakeSocket();
  const accepted = await hub.upgrade(fakeUpgradeRequest("dev-token"), socket as unknown as Duplex, Buffer.alloc(0));
  if (!accepted) throw new Error("upgrade unexpectedly refused");
  return { hub, socket, calls, handled };
}

function jsonEnvelopeOfLength(byteLength: number): Buffer {
  const envelopeWithRequestId = (requestId: string): unknown => ({
    kind: "handshake_envelope",
    requestId,
    body: {
      kind: "handshake",
      scopeId: "scope-a",
      installationId: "install-1",
      schemaVersion: 1,
      schemaHash: "hash-1",
      cursorEpoch: null,
      lastRelaySeq: null,
      acquireWriterFence: false,
      writer: null,
      retiredWriter: null,
    },
  });
  const baselineLength = Buffer.byteLength(JSON.stringify(envelopeWithRequestId("")), "utf8");
  if (byteLength < baselineLength) {
    throw new Error(`requested length ${byteLength} is below the ${baselineLength}-byte baseline envelope`);
  }
  const encoded = Buffer.from(JSON.stringify(envelopeWithRequestId("A".repeat(byteLength - baselineLength))), "utf8");
  if (encoded.length !== byteLength) throw new Error(`padding produced ${encoded.length} bytes, wanted ${byteLength}`);
  return encoded;
}

function connectionClosedReasons(calls: readonly LogCall[]): readonly string[] {
  return calls.filter((call) => call.event === "connection_closed").map((call) => String(call.fields?.reason ?? ""));
}

describe("RelaySocketHub frame-level fuzzing: no unhandled throw", () => {
  it("never throws while decoding an adversarial byte stream", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      await fc.assert(
        fc.asyncProperty(adversarialStreamArbitrary, chunkSizeArbitrary, async (steps, chunkSize) => {
          const { hub, socket } = await setupConnection();
          const bytes = encodeSteps(steps);
          for (const chunk of chunkBuffer(bytes, chunkSize)) {
            try {
              socket.emit("data", chunk);
            } catch (error) {
              throw new Error(`stream threw: ${describeSteps(steps)}\ncaused by: ${describeError(error)}`, {
                cause: error,
              });
            }
          }
          await flush();
          hub.close();
        }),
        { numRuns: 150 },
      );
      await flush();
      expect(rejections).toEqual([]);
    } finally {
      process.removeListener("unhandledRejection", onRejection);
    }
  }, 30_000);
});

describe("RelaySocketHub frame-level fuzzing: termination", () => {
  it("leaves a well-formed, complete stream's connection open and responsive", async () => {
    await fc.assert(
      fc.asyncProperty(wellFormedStreamArbitrary, async (steps) => {
        const { hub, socket, calls } = await setupConnection();
        const bytes = encodeSteps(steps);
        try {
          socket.emit("data", bytes);
        } catch (error) {
          throw new Error(`well-formed stream threw: ${describeSteps(steps)}\ncaused by: ${describeError(error)}`, {
            cause: error,
          });
        }
        await flush();

        expect(connectionClosedReasons(calls), describeSteps(steps)).toEqual([]);
        expect(hub.size, describeSteps(steps)).toBe(1);

        const nonce = Buffer.from([0x01, 0x02, 0x03, 0x04]);
        socket.emit("data", encodeRawFrame({ fin: true, rsv: 0, opcode: OPCODE.ping, masked: true, payload: nonce }));
        const answered = socket.written.some(
          (frame) => frame[0] === (0x80 | OPCODE.pong) && frame.subarray(2).equals(nonce),
        );
        expect(answered, describeSteps(steps)).toBe(true);
      }),
      { numRuns: 80 },
    );
  }, 30_000);

  it("answers an interleaved ping without disturbing an in-progress fragment", async () => {
    const { hub, socket, handled } = await setupConnection();
    const envelope = jsonEnvelopeOfLength(400);
    const half = Math.floor(envelope.length / 2);
    socket.emit(
      "data",
      encodeRawFrame({ fin: false, rsv: 0, opcode: OPCODE.text, masked: true, payload: envelope.subarray(0, half) }),
    );
    const nonce = Buffer.from([9, 8, 7]);
    socket.emit("data", encodeRawFrame({ fin: true, rsv: 0, opcode: OPCODE.ping, masked: true, payload: nonce }));
    socket.emit(
      "data",
      encodeRawFrame({
        fin: true,
        rsv: 0,
        opcode: OPCODE.continuation,
        masked: true,
        payload: envelope.subarray(half),
      }),
    );
    await flush();

    const answered = socket.written.some(
      (frame) => frame[0] === (0x80 | OPCODE.pong) && frame.subarray(2).equals(nonce),
    );
    expect(answered).toBe(true);
    expect(handled.length).toBe(1);
    expect(hub.size).toBe(1);
  });
});

describe("RelaySocketHub frame-level fuzzing: minimal protocol violations", () => {
  it("closes with protocolError on a continuation frame with nothing to continue", async () => {
    const { hub, socket, calls } = await setupConnection();
    socket.emit(
      "data",
      encodeRawFrame({ fin: true, rsv: 0, opcode: OPCODE.continuation, masked: true, payload: Buffer.alloc(0) }),
    );
    expect(hub.size).toBe(0);
    expect(connectionClosedReasons(calls)).toEqual(["continuation frame with nothing to continue"]);
  });

  it("closes when a new data frame begins before the previous fragment finished", async () => {
    const { hub, socket, calls } = await setupConnection();
    socket.emit(
      "data",
      encodeRawFrame({ fin: false, rsv: 0, opcode: OPCODE.text, masked: true, payload: Buffer.from("a") }),
    );
    expect(hub.size).toBe(1);
    socket.emit(
      "data",
      encodeRawFrame({ fin: true, rsv: 0, opcode: OPCODE.binary, masked: true, payload: Buffer.from("b") }),
    );
    expect(hub.size).toBe(0);
    expect(connectionClosedReasons(calls)).toEqual(["a new message began before the last one finished"]);
  });

  it.each([3, 4, 5, 6, 7, 11, 12, 13, 14, 15])("closes on opcode %i, outside RFC 6455's set", async (opcode) => {
    const { hub, socket, calls } = await setupConnection();
    socket.emit("data", encodeRawFrame({ fin: true, rsv: 0, opcode, masked: true, payload: Buffer.alloc(0) }));
    expect(hub.size).toBe(0);
    expect(connectionClosedReasons(calls)).toEqual([`unknown opcode ${opcode}`]);
  });

  it("rejects an unmasked frame from a client", async () => {
    const { hub, socket, calls } = await setupConnection();
    socket.emit(
      "data",
      encodeRawFrame({ fin: true, rsv: 0, opcode: OPCODE.text, masked: false, payload: Buffer.from("{}") }),
    );
    expect(hub.size).toBe(0);
    expect(connectionClosedReasons(calls)).toEqual(["unmasked frame from a client"]);
  });

  it("closes when a reserved bit is set", async () => {
    const { hub, socket, calls } = await setupConnection();
    socket.emit(
      "data",
      encodeRawFrame({ fin: true, rsv: 0b010, opcode: OPCODE.text, masked: true, payload: Buffer.alloc(0) }),
    );
    expect(hub.size).toBe(0);
    expect(connectionClosedReasons(calls)).toEqual(["reserved bits set"]);
  });

  it("closes on an oversized control frame", async () => {
    const { hub, socket, calls } = await setupConnection();
    socket.emit(
      "data",
      encodeRawFrame({ fin: true, rsv: 0, opcode: OPCODE.ping, masked: true, payload: Buffer.alloc(126) }),
    );
    expect(hub.size).toBe(0);
    expect(connectionClosedReasons(calls)).toEqual(["oversized or fragmented control frame"]);
  });

  it("closes on a fragmented control frame", async () => {
    const { hub, socket, calls } = await setupConnection();
    socket.emit(
      "data",
      encodeRawFrame({ fin: false, rsv: 0, opcode: OPCODE.ping, masked: true, payload: Buffer.alloc(10) }),
    );
    expect(hub.size).toBe(0);
    expect(connectionClosedReasons(calls)).toEqual(["oversized or fragmented control frame"]);
  });
});

describe("RelaySocketHub frame-level fuzzing: payload-length boundaries", () => {
  it.each([65_535, 65_536])("decodes and dispatches a single frame with a %i-byte payload", async (length) => {
    const { hub, socket, handled } = await setupConnection();
    const envelope = jsonEnvelopeOfLength(length);
    socket.emit("data", encodeRawFrame({ fin: true, rsv: 0, opcode: OPCODE.text, masked: true, payload: envelope }));
    await flush();
    expect(handled.length).toBe(1);
    expect(hub.size).toBe(1);
  });

  // A valid envelope does not fit under 126 bytes, so these two widths assert
  // that the header length field delivered the exact payload and the hub
  // refused it as content rather than closing the connection.
  it.each([125, 126])("delivers a %i-byte payload to the decoder without closing", async (length) => {
    const { hub, socket, handled, calls } = await setupConnection();
    const payload = Buffer.from(
      JSON.stringify({ kind: "handshake_envelope", requestId: "A".repeat(length) }),
      "utf8",
    ).subarray(0, length);
    socket.emit("data", encodeRawFrame({ fin: true, rsv: 0, opcode: OPCODE.text, masked: true, payload }));
    await flush();
    expect(handled.length).toBe(0);
    expect(hub.size).toBe(1);
    expect(connectionClosedReasons(calls)).toEqual([]);
    expect(calls.some((call) => call.event === "envelope_dropped")).toBe(true);
  });
});

describe("RelaySocketHub frame-level fuzzing: bounded memory", () => {
  it("drops the connection once fragmented bytes cross MAX_PAYLOAD_BYTES with real payload", async () => {
    const { hub, socket, calls } = await setupConnection();
    const chunkSize = 200_000;
    socket.emit(
      "data",
      encodeRawFrame({ fin: false, rsv: 0, opcode: OPCODE.binary, masked: true, payload: Buffer.alloc(chunkSize) }),
    );
    let framesSent = 1;
    while (hub.size === 1 && framesSent < 100) {
      socket.emit(
        "data",
        encodeRawFrame({
          fin: false,
          rsv: 0,
          opcode: OPCODE.continuation,
          masked: true,
          payload: Buffer.alloc(chunkSize),
        }),
      );
      framesSent += 1;
    }
    expect(hub.size).toBe(0);
    expect(connectionClosedReasons(calls)).toEqual(["fragmented message exceeds the payload limit"]);
    expect(framesSent).toBeLessThan(100);
  });

  it.fails(
    "reassembly buffers must not accumulate without the byte cap advancing (zero-length continuations)",
    async () => {
      await fc.assert(
        fc.asyncProperty(starvedFragmentPlanArbitrary, async (plan) => {
          const { hub, socket, calls } = await setupConnection();
          const steps = buildStarvedFragmentSteps(plan);
          try {
            socket.emit("data", encodeSteps(steps));
          } catch (error) {
            throw new Error(`starved-fragment stream threw: ${describeError(error)}`, { cause: error });
          }
          await flush();

          const cappedForBytes = connectionClosedReasons(calls).includes(
            "fragmented message exceeds the payload limit",
          );
          if (!cappedForBytes && hub.size === 1) {
            throw new Error(
              `${plan.continuationCount} zero-length continuation frames (interleaveControl=${plan.interleaveControl}) ` +
                "were all accepted with the connection still open and no byte-cap closure",
            );
          }
          expect(cappedForBytes).toBe(true);
        }),
        { numRuns: 20 },
      );
    },
  );
});
