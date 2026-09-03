/**
 * Minimal RFC 6455 WebSocket framing.
 * Close on unsupported or malformed frames so the stream does not lose alignment.
 */

export const OPCODE = {
  continuation: 0x0,
  text: 0x1,
  binary: 0x2,
  close: 0x8,
  ping: 0x9,
  pong: 0xa,
} as const;

export type Opcode = (typeof OPCODE)[keyof typeof OPCODE];

export interface Frame {
  readonly fin: boolean;
  readonly opcode: Opcode;
  readonly payload: Buffer;
}

export type FrameRead =
  | { readonly status: "frame"; readonly frame: Frame; readonly rest: Buffer }
  /** Incomplete frame; the caller must accumulate more data. */
  | { readonly status: "partial" }
  | { readonly status: "invalid"; readonly reason: string };

/** Decode one frame. Enforces masking per RFC 6455 §5.1. */
export function decodeFrame(buffer: Buffer, requireMask = true): FrameRead {
  if (buffer.length < 2) return { status: "partial" };
  const first = buffer[0] ?? 0;
  const second = buffer[1] ?? 0;
  if ((first & 0x70) !== 0) return { status: "invalid", reason: "reserved bits set" };

  const opcode = (first & 0x0f) as Opcode;
  if (!Object.values(OPCODE).includes(opcode)) return { status: "invalid", reason: `unknown opcode ${opcode}` };
  const fin = (first & 0x80) !== 0;
  const masked = (second & 0x80) !== 0;
  if (requireMask !== masked) {
    return { status: "invalid", reason: masked ? "masked frame from a server" : "unmasked frame from a client" };
  }

  // Control frames (opcode & 0x8) cannot be fragmented and max out at 125 bytes.
  const control = (opcode & 0x8) !== 0;
  const short = second & 0x7f;
  if (control && (short > 125 || !fin)) return { status: "invalid", reason: "oversized or fragmented control frame" };

  let offset = 2;
  let length = short;
  if (short === 126) {
    if (buffer.length < offset + 2) return { status: "partial" };
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (short === 127) {
    if (buffer.length < offset + 8) return { status: "partial" };
    const big = buffer.readBigUInt64BE(offset);
    if (big > BigInt(MAX_PAYLOAD_BYTES)) return { status: "invalid", reason: "payload too large" };
    length = Number(big);
    offset += 8;
  }
  if (length > MAX_PAYLOAD_BYTES) return { status: "invalid", reason: "payload too large" };

  const maskLength = masked ? 4 : 0;
  if (buffer.length < offset + maskLength + length) return { status: "partial" };
  const mask = buffer.subarray(offset, offset + maskLength);
  offset += maskLength;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (masked) {
    for (let index = 0; index < payload.length; index += 1) {
      // `payload[index] ^= mask[index % 4]`, written for noUncheckedIndexedAccess.
      payload[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
    }
  }
  return { status: "frame", frame: { fin, opcode, payload }, rest: Buffer.from(buffer.subarray(offset + length)) };
}

/** Encode an unmasked (server-to-client) frame. Throws if the payload exceeds `MAX_PAYLOAD_BYTES`. */
export function encodeFrame(opcode: Opcode, payload: Buffer, fin = true): Buffer {
  if (payload.length > MAX_PAYLOAD_BYTES) {
    throw new RangeError(`websocket payload of ${payload.length} bytes exceeds the ${MAX_PAYLOAD_BYTES}-byte limit`);
  }
  const header: number[] = [(fin ? 0x80 : 0) | opcode];
  if (payload.length < 126) {
    header.push(payload.length);
  } else if (payload.length < 65_536) {
    header.push(126, (payload.length >> 8) & 0xff, payload.length & 0xff);
  } else {
    const length = BigInt(payload.length);
    header.push(127);
    for (let shift = 56n; shift >= 0n; shift -= 8n) header.push(Number((length >> shift) & 0xffn));
  }
  return Buffer.concat([Buffer.from(header), payload]);
}

export function encodeText(text: string): Buffer {
  return encodeFrame(OPCODE.text, Buffer.from(text, "utf8"));
}

/** Close frame: 2-byte status code plus optional UTF-8 reason. */
export function encodeClose(code: number, reason = ""): Buffer {
  const payload = Buffer.alloc(2 + Buffer.byteLength(reason, "utf8"));
  payload.writeUInt16BE(code, 0);
  payload.write(reason, 2, "utf8");
  return encodeFrame(OPCODE.close, payload);
}

/** Payload cap (8MB); matches the HTTP body limit. */
export const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

/** Fragment-count cap for one reassembled message: MAX_PAYLOAD_BYTES over a 16KiB minimum useful fragment. */
export const MAX_FRAGMENT_FRAMES = MAX_PAYLOAD_BYTES / (16 * 1024);

export const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  protocolError: 1002,
  tooLarge: 1009,
  internal: 1011,
} as const;
