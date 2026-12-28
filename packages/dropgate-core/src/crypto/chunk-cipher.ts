// How a hosted object's chunks are sealed and opened, an upload's chunks
// hashed for their Content-Digest, and a ZIP download's bytes given their
// CRC-32: by the provider (core's own CRC-32), on the caller's thread,
// or, where core runs on @noble and the app has named a crypto worker (the
// client's `cryptoWorker`), in that worker.
//
// @noble's AES-GCM and SHA-256 are synchronous, as is CRC-32: on a page with no
// secure context, every chunk sealed, opened or hashed holds the page's thread until
// it's done (seconds a chunk on a phone), and where a browser hands over a
// whole response at once a download's chunks run back to back with no paint
// at all. In a worker, the page keeps its turns. WebCrypto already runs off the
// caller's thread, so with WebCrypto no worker is ever made.
//
// Only the chunks go to the worker: Noise, key derivation, HMACs, the object's
// header and its meta stay where they are. Each call is one message carrying
// all it needs, so the worker keeps nothing between calls (worker.ts).
import { DropgateError } from '../errors.js';
import { checkNonce, type ContentKey, type CryptoProvider, type NamedCryptoProvider } from './common.js';
import type { ChunkReply, ChunkRequest } from './chunk-worker.js';
import { nobleKeyCopy } from './noble.js';
import { crc32 } from '../zip/crc32.js';

/**
 * Seals and opens an object's chunks, as `encryptWithNonce()` and
 * `decryptWithNonce()` do with no associated data, hashes an upload's
 * chunks, as `sha256()` does, and carries a ZIP member's CRC-32 on over the
 * next of its bytes, as `crc32()` does.
 */
export interface ChunkCipher {
  seal(key: ContentKey, nonce: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
  open(key: ContentKey, nonce: Uint8Array, sealed: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
  digest(chunk: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
  crc32(bytes: Uint8Array, crc: number): Promise<number>;
}

/** Chunks sealed, opened and hashed by `provider` itself. */
export const inlineChunks = (provider: CryptoProvider): ChunkCipher => ({
  seal: (key, nonce, plaintext) => provider.encryptWithNonce(key, nonce, plaintext),
  open: (key, nonce, sealed) => provider.decryptWithNonce(key, nonce, sealed),
  digest: (chunk) => provider.sha256(chunk),
  crc32: async (bytes, crc) => crc32(bytes, crc),
});

/** One call for the worker: to seal or open with a key and nonce, to hash, or to carry a CRC-32 on. */
type Call =
  | { readonly op: 'seal' | 'open'; readonly key: ContentKey; readonly nonce: Uint8Array }
  | { readonly op: 'digest' }
  | { readonly op: 'crc32'; readonly crc: number };

/** What core needs of a `Worker`. */
interface WorkerLike {
  postMessage(message: unknown, transfer: Transferable[]): void;
  terminate(): void;
  addEventListener(type: string, listener: (event: { data?: unknown; preventDefault?: () => void }) => void): void;
}

/** A `Worker` class, or what stands in for one. */
export type WorkerClass = new (url: string | URL) => WorkerLike;

/**
 * A turn for the event loop: a task, not a microtask, so a page can paint and
 * take input before the next chunk. A message to itself where there's a
 * `MessageChannel`, which a background tab doesn't slow as it does a timer.
 */
export function yieldTask(): Promise<void> {
  if (typeof MessageChannel !== 'function') return new Promise((resolve) => setTimeout(resolve, 0));
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
    port2.close();
  });
}

/**
 * The most copied before the page has a turn. A chunk can be 64 MiB, and
 * copying one whole into new memory, then again for the worker, holds a slow
 * page's thread for a quarter of a second.
 */
export const COPY_PIECE_BYTES = 16 * 1024 * 1024;

/** A copy of `bytes` in a buffer of its own, with a turn for the event loop between its pieces. */
async function copyInTurns(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Uint8Array(bytes.byteLength);
  for (let at = 0; at < bytes.byteLength; at += COPY_PIECE_BYTES) {
    if (at > 0) await yieldTask();
    out.set(bytes.subarray(at, at + COPY_PIECE_BYTES), at);
  }
  return out;
}

/** A Blob of `bytes`, which copies them, with a turn for the event loop between its pieces. */
export async function blobInTurns(bytes: Uint8Array<ArrayBuffer>): Promise<Blob> {
  if (bytes.byteLength <= COPY_PIECE_BYTES) return new Blob([bytes]);
  const pieces: Blob[] = [];
  for (let at = 0; at < bytes.byteLength; at += COPY_PIECE_BYTES) {
    if (at > 0) await yieldTask();
    pieces.push(new Blob([bytes.subarray(at, at + COPY_PIECE_BYTES)]));
  }
  return new Blob(pieces);
}

/** The worker stopped, or never started: the call is done inline. */
const GONE = Symbol('the crypto worker is gone');

/**
 * Chunks sealed, opened and hashed, and CRC-32s carried on, in the crypto worker at `script`, while
 * the runtime's chosen provider is @noble; with WebCrypto, by the provider, as
 * ever. `workerClass` gives the runtime's `Worker`, if it has one. The worker is made at the first chunk and kept while the client is.
 * One that can't be made or started (no `Worker`, a missing script, a CSP
 * that forbids it), or that stops part-way, leaves that call and every later
 * one to the provider, each after a turn for the event loop.
 */
export class CryptoWorker implements ChunkCipher {
  readonly #provider: () => Promise<NamedCryptoProvider>;
  readonly #script: string | URL;
  readonly #workerClass: () => WorkerClass | undefined;
  #worker: WorkerLike | null = null;
  #failed = false;
  #next = 1;
  readonly #pending = new Map<number, { resolve: (bytes: Uint8Array<ArrayBuffer>) => void; reject: (reason: unknown) => void; op: ChunkRequest['op'] }>();

  constructor(provider: () => Promise<NamedCryptoProvider>, script: string | URL, workerClass: () => WorkerClass | undefined) {
    this.#provider = provider;
    this.#script = script;
    this.#workerClass = workerClass;
  }

  seal(key: ContentKey, nonce: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    return this.#run({ op: 'seal', key, nonce }, plaintext);
  }

  open(key: ContentKey, nonce: Uint8Array, sealed: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    return this.#run({ op: 'open', key, nonce }, sealed);
  }

  digest(chunk: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    return this.#run({ op: 'digest' }, chunk);
  }

  async crc32(bytes: Uint8Array, crc: number): Promise<number> {
    const out = await this.#run({ op: 'crc32', crc }, bytes);
    return new DataView(out.buffer, out.byteOffset, out.byteLength).getUint32(0);
  }

  async #run(call: Call, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    const provider = await this.#provider();
    const inline = async (): Promise<Uint8Array<ArrayBuffer>> => {
      if (call.op === 'digest') return provider.sha256(data);
      if (call.op === 'crc32') {
        const out = new Uint8Array(4);
        new DataView(out.buffer).setUint32(0, crc32(data, call.crc));
        return out;
      }
      return call.op === 'seal' ? provider.encryptWithNonce(call.key, call.nonce, data) : provider.decryptWithNonce(call.key, call.nonce, data);
    };
    if (provider.name !== 'noble') return inline();
    if (!this.#started()) {
      await yieldTask();
      return inline();
    }
    const sealing = call.op === 'seal' || call.op === 'open';
    if (sealing) checkNonce(call.nonce);
    // Copies, each a buffer of its own, transferred: the caller's bytes stay
    // whole, for the call to be done inline if the worker stops part-way.
    const copy = (await copyInTurns(data)).buffer;
    // It may have stopped, on another call, while this one's bytes were copied.
    const worker = this.#started();
    if (!worker) {
      await yieldTask();
      return inline();
    }
    const keyCopy = sealing ? nobleKeyCopy(call.key) : null;
    const id = this.#next++;
    const request: ChunkRequest = call.op === 'digest'
      ? { id, op: 'digest', data: copy }
      : call.op === 'crc32'
        ? { id, op: 'crc32', data: copy, crc: call.crc }
        : { id, op: call.op, key: keyCopy!.buffer, nonce: call.nonce.slice().buffer, data: copy };
    try {
      return await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
        this.#pending.set(id, { resolve, reject, op: call.op });
        try {
          worker.postMessage(request, 'key' in request ? [request.key, request.data] : [request.data]);
        } catch {
          this.#lost();
        }
      });
    } catch (err) {
      if (err !== GONE) throw err;
      await yieldTask();
      return inline();
    } finally {
      // Sent, the copy is the worker's; unsent, it's written over here.
      if (keyCopy && keyCopy.byteLength > 0) keyCopy.fill(0);
    }
  }

  /** The worker, made now if this is the first chunk; null if it can't be. */
  #started(): WorkerLike | null {
    if (this.#failed) return null;
    if (this.#worker) return this.#worker;
    const WorkerHere = this.#workerClass();
    if (typeof WorkerHere !== 'function') {
      this.#failed = true;
      return null;
    }
    let worker: WorkerLike;
    try {
      worker = new WorkerHere(this.#script);
    } catch {
      this.#failed = true;
      return null;
    }
    worker.addEventListener('message', (event) => this.#answered(event.data));
    worker.addEventListener('error', (event) => {
      // Said here, by falling back: not an uncaught error on the page.
      event.preventDefault?.();
      this.#lost();
    });
    worker.addEventListener('messageerror', () => this.#lost());
    this.#worker = worker;
    return worker;
  }

  #answered(reply: unknown): void {
    const { id, ok, data } = (reply ?? {}) as Partial<ChunkReply> & { data?: unknown };
    const call = typeof id === 'number' ? this.#pending.get(id) : undefined;
    if (!call) return;
    // A hash is 32 bytes and a CRC-32 four.
    const length = call.op === 'digest' ? 32 : call.op === 'crc32' ? 4 : null;
    if (ok === true && data instanceof ArrayBuffer && (length === null || data.byteLength === length)) {
      this.#pending.delete(id!);
      call.resolve(new Uint8Array(data));
    } else if (ok === false && (call.op === 'seal' || call.op === 'open')) {
      this.#pending.delete(id!);
      // ChunkOpener and ChunkSealer say what it means, as they do inline.
      call.reject(new DropgateError({
        code: call.op === 'open' ? 'INTEGRITY_FAILED' : 'ENCRYPT_FAILED',
        message: call.op === 'open' ? "AES-GCM couldn't open it." : "AES-GCM couldn't seal it.",
      }));
    } else {
      // An answer that isn't one, or a hash or CRC-32 it couldn't give (any
      // bytes can be): not a worker core can trust with the rest.
      this.#lost();
    }
  }

  /** The worker is no use: every call waiting on it, and every later one, is done inline. */
  #lost(): void {
    this.#failed = true;
    const worker = this.#worker;
    this.#worker = null;
    try {
      worker?.terminate();
    } catch {
      // Already gone.
    }
    const waiting = [...this.#pending.values()];
    this.#pending.clear();
    for (const call of waiting) call.reject(GONE);
  }
}
