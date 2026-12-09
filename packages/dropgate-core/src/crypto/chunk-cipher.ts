// How a hosted object's chunks are sealed and opened: by the provider, on the
// caller's thread, or, where core runs on @noble and the app has named a
// crypto worker (the client's `cryptoWorker`), in that worker.
//
// @noble's AES-GCM is synchronous: on a page with no secure context, every
// chunk sealed or opened holds the page's thread until it's done (seconds a
// chunk on a phone), and where a browser hands over a whole response at once a
// download's chunks run back to back with no paint at all. In a worker, the
// page keeps its turns. WebCrypto's AES-GCM already runs off the caller's
// thread, so with WebCrypto no worker is ever made.
//
// Only the chunks go to the worker: Noise, key derivation, HMACs, the object's
// header and its meta stay where they are. Each call is one message carrying
// all it needs, so the worker keeps nothing between calls (worker.ts).
import { DropgateError } from '../errors.js';
import { checkNonce, type ContentKey, type CryptoProvider, type NamedCryptoProvider } from './common.js';
import type { ChunkReply, ChunkRequest } from './chunk-worker.js';
import { nobleKeyCopy } from './noble.js';

/** Seals and opens an object's chunks, as `encryptWithNonce()` and `decryptWithNonce()` do with no associated data. */
export interface ChunkCipher {
  seal(key: ContentKey, nonce: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
  open(key: ContentKey, nonce: Uint8Array, sealed: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
}

/** Chunks sealed and opened by `provider` itself. */
export const inlineChunks = (provider: CryptoProvider): ChunkCipher => ({
  seal: (key, nonce, plaintext) => provider.encryptWithNonce(key, nonce, plaintext),
  open: (key, nonce, sealed) => provider.decryptWithNonce(key, nonce, sealed),
});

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

/** The worker stopped, or never started: the call is done inline. */
const GONE = Symbol('the crypto worker is gone');

/**
 * Chunks sealed and opened in the crypto worker at `script`, while the
 * runtime's chosen provider is @noble; with WebCrypto, by the provider, as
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
    return this.#run('seal', key, nonce, plaintext);
  }

  open(key: ContentKey, nonce: Uint8Array, sealed: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    return this.#run('open', key, nonce, sealed);
  }

  async #run(op: ChunkRequest['op'], key: ContentKey, nonce: Uint8Array, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    const provider = await this.#provider();
    const inline = () => (op === 'seal' ? provider.encryptWithNonce(key, nonce, data) : provider.decryptWithNonce(key, nonce, data));
    if (provider.name !== 'noble') return inline();
    const worker = this.#started();
    if (!worker) {
      await yieldTask();
      return inline();
    }
    checkNonce(nonce);
    // Copies, each a buffer of its own, transferred: the caller's bytes stay
    // whole, for the call to be done inline if the worker stops part-way.
    const keyCopy = nobleKeyCopy(key);
    const request: ChunkRequest = { id: this.#next++, op, key: keyCopy.buffer, nonce: nonce.slice().buffer, data: data.slice().buffer };
    try {
      return await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
        this.#pending.set(request.id, { resolve, reject, op });
        try {
          worker.postMessage(request, [request.key, request.data]);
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
      if (keyCopy.byteLength > 0) keyCopy.fill(0);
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
    if (ok === true && data instanceof ArrayBuffer) {
      this.#pending.delete(id!);
      call.resolve(new Uint8Array(data));
    } else if (ok === false) {
      this.#pending.delete(id!);
      // ChunkOpener and ChunkSealer say what it means, as they do inline.
      call.reject(new DropgateError({
        code: call.op === 'open' ? 'INTEGRITY_FAILED' : 'ENCRYPT_FAILED',
        message: call.op === 'open' ? "AES-GCM couldn't open it." : "AES-GCM couldn't seal it.",
      }));
    } else {
      // An answer that isn't one: not a worker core can trust with the rest.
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
