/**
 * Reassembly state for one fragmented WebSocket message. `append` is the only
 * mutator. Bytes and frame count move together inside it, and both caps are
 * enforced there too, so a caller cannot grow the buffered chunks without
 * accounting for them.
 */
import { MAX_FRAGMENT_FRAMES, MAX_PAYLOAD_BYTES, type Opcode } from "./frames.ts";

export class FragmentAccumulator {
  readonly opcode: Opcode;
  #chunks: Buffer[];
  #bytes: number;
  #frames: number;

  constructor(opcode: Opcode, payload: Buffer) {
    this.opcode = opcode;
    this.#chunks = [payload];
    this.#bytes = payload.length;
    this.#frames = 1;
  }

  /** Appends one continuation frame's payload. Returns false once either cap is exceeded. */
  append(payload: Buffer): boolean {
    if (this.#bytes + payload.length > MAX_PAYLOAD_BYTES) return false;
    if (this.#frames + 1 > MAX_FRAGMENT_FRAMES) return false;
    this.#chunks.push(payload);
    this.#bytes += payload.length;
    this.#frames += 1;
    return true;
  }

  concat(): Buffer {
    return Buffer.concat(this.#chunks);
  }
}
