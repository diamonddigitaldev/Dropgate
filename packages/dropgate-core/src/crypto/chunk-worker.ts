// What the crypto worker does with each message: seal or open one hosted
// object chunk with @noble's AES-256-GCM, give an upload chunk's SHA-256 with
// @noble's, or carry a ZIP member's CRC-32 on over a download's bytes, and
// answer. src/worker.ts is the worker build's whole script,
// this and its message loop; chunk-cipher.ts is the page's side, which sends
// the messages.
//
// It keeps nothing. Each message brings everything the call needs: the
// operation, the data and, to seal or open, a copy of the key's 32 bytes, the
// nonce and any associated data; for a CRC-32, the member's CRC so far. The key and the data are written over once
// used, the result goes back as a transfer, and nothing outlives the call.
import { gcm } from '@noble/ciphers/aes.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { crc32 } from '../zip/crc32.js';

/** One call to the crypto worker. Every buffer is the worker's to keep for the call, then to drop. */
export type ChunkRequest =
  | {
    readonly id: number;
    readonly op: 'seal' | 'open';
    readonly key: ArrayBuffer;
    readonly nonce: ArrayBuffer;
    readonly data: ArrayBuffer;
    readonly associatedData?: ArrayBuffer;
  }
  | { readonly id: number; readonly op: 'digest'; readonly data: ArrayBuffer }
  | { readonly id: number; readonly op: 'crc32'; readonly data: ArrayBuffer; readonly crc: number };

/** The crypto worker's answer: the result as a buffer of its own, or that it couldn't (a tag that failed, for one). */
export type ChunkReply = { readonly id: number; readonly ok: true; readonly data: ArrayBuffer } | { readonly id: number; readonly ok: false };

/** A buffer that holds exactly `bytes`, with nothing else in it, to transfer. */
const whole = (bytes: Uint8Array): ArrayBuffer =>
  (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer ? bytes : bytes.slice()).buffer as ArrayBuffer;

/** The answer to `request`, and the buffers to transfer with it. */
export function answerChunk(request: ChunkRequest): { reply: ChunkReply; transfer: ArrayBuffer[] } {
  const id = typeof request?.id === 'number' ? request.id : -1;
  let key: Uint8Array | undefined;
  let data: Uint8Array | undefined;
  try {
    data = new Uint8Array(request.data);
    let out: Uint8Array;
    if (request.op === 'digest') {
      out = sha256(data);
    } else if (request.op === 'crc32') {
      if (!Number.isInteger(request.crc) || request.crc < 0 || request.crc > 0xffffffff) return { reply: { id, ok: false }, transfer: [] };
      // Its four bytes, big-endian.
      out = new Uint8Array(4);
      new DataView(out.buffer).setUint32(0, crc32(data, request.crc));
    } else {
      key = new Uint8Array(request.key);
      const ad = request.associatedData === undefined ? undefined : new Uint8Array(request.associatedData);
      const cipher = gcm(key, new Uint8Array(request.nonce), ad);
      if (request.op === 'seal') out = cipher.encrypt(data);
      else if (request.op === 'open') out = cipher.decrypt(data);
      else return { reply: { id, ok: false }, transfer: [] };
    }
    const buffer = whole(out);
    return { reply: { id, ok: true, data: buffer }, transfer: [buffer] };
  } catch {
    // A tag that didn't match, a key or nonce of the wrong length: the page says what it means.
    return { reply: { id, ok: false }, transfer: [] };
  } finally {
    key?.fill(0);
    data?.fill(0);
  }
}
