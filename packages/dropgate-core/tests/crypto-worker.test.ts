import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { crc32 as zlibCrc32 } from 'node:zlib';
import { existsSync, readFileSync } from 'node:fs';
import { Worker as NodeWorker } from 'node:worker_threads';
import { nobleProvider, webCryptoProvider, type CryptoProvider, type NamedCryptoProvider } from '../src/crypto/index.js';
import { blobInTurns, COPY_PIECE_BYTES, CryptoWorker, inlineChunks, type ChunkCipher, type WorkerClass } from '../src/crypto/chunk-cipher.js';
import { answerChunk, type ChunkRequest } from '../src/crypto/chunk-worker.js';
import { createObject, openObject, chunkNonce, type ObjectWriter } from '../src/object/index.js';
import { DropgateClient } from '../src/index.js';
import type { DownloadSink } from '../src/index.js';
import * as reference from './helpers/reference-object.mjs';
import { readZip } from './helpers/zip-reader.js';
// The server suite's own harness: the real server.js, in a throwaway folder, on a free port.
import { startServer } from '../../../server/test/helpers/harness.mjs';

// The crypto worker: where core runs on @noble (a page with no secure context)
// and the app names the worker's script, every hosted object chunk is sealed
// and opened there, every upload chunk hashed there for its Content-Digest,
// and a ZIP download's CRC-32s worked out there, off the page's thread, and
// the bytes are exactly what the provider makes inline. Node has no Worker, so a stand-in runs the worker's
// own message handler, its buffers moved as a real worker's are; the built
// script itself runs in a Node worker thread.

// Every chunk @noble seals or opens on this thread, counted: a chunk's nonce is
// its index, so its first bytes are zero, where the meta's random nonce's aren't.
const inline = { seal: 0, open: 0, exported: 0, hashed: [] as Buffer[] };
const isChunkNonce = (nonce: Uint8Array) => nonce.subarray(0, 8).every((byte) => byte === 0);
vi.mock('../src/crypto/noble.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/crypto/noble.js')>();
  return {
    ...actual,
    nobleProvider: (source: Parameters<typeof actual.nobleProvider>[0]) => {
      const base = actual.nobleProvider(source);
      return Object.freeze({
        ...base,
        encryptWithNonce: (...args: Parameters<typeof base.encryptWithNonce>) => {
          if (isChunkNonce(args[1])) inline.seal++;
          return base.encryptWithNonce(...args);
        },
        decryptWithNonce: (...args: Parameters<typeof base.decryptWithNonce>) => {
          if (isChunkNonce(args[1])) inline.open++;
          return base.decryptWithNonce(...args);
        },
        exportKey: (...args: Parameters<typeof base.exportKey>) => {
          inline.exported++;
          return base.exportKey(...args);
        },
        // Everything hashed on this thread, to look for an upload's chunks among it.
        sha256: (data: Uint8Array) => {
          inline.hashed.push(Buffer.from(data));
          return base.sha256(data);
        },
      });
    },
  };
});

// Every CRC-32 core works out on this thread, by its length: the stand-in worker's own are left out.
const crcHere = { lengths: [] as number[], inWorker: false, onCall: null as null | (() => void) };
vi.mock('../src/zip/crc32.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/zip/crc32.js')>();
  return {
    crc32: (data: Uint8Array, crc?: number) => {
      if (!crcHere.inWorker) {
        crcHere.lengths.push(data.byteLength);
        crcHere.onCall?.();
      }
      return actual.crc32(data, crc);
    },
  };
});

const KiB = 1024;
const C = 64 * KiB;
const noble = nobleProvider(globalThis.crypto);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** zlib's CRC-32, not core's. */
const crcOf = (bytes: Uint8Array, crc = 0) => zlibCrc32(bytes, crc);
const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));

afterEach(() => {
  inline.seal = 0;
  inline.open = 0;
  inline.exported = 0;
  inline.hashed = [];
  crcHere.lengths = [];
  crcHere.onCall = null;
  vi.unstubAllGlobals();
});

/** How a stand-in worker behaves: answers everything, never starts, errors once it has answered `answers` calls, or can't do any. */
type Behaviour = { kind: 'works' } | { kind: 'throws' } | { kind: 'errors'; answers: number } | { kind: 'refuses' };

/**
 * A stand-in for `Worker`: each message is structured-cloned into "the
 * worker" with its transfer list, so a transferred buffer is detached here as
 * it would be, then answered by the worker build's own handler, its result
 * moved back the same way, a task later.
 */
function fakeWorkers(behaviour: Behaviour = { kind: 'works' }) {
  const log = {
    made: [] as Array<{ url: string; terminated: boolean }>,
    /** Each request as the worker got it, and what the page transferred with it. */
    received: [] as Array<{ request: ChunkRequest; transfer: ArrayBuffer[] }>,
    /** The page's own buffers, as they were sent. */
    sent: [] as Array<{ key?: ArrayBuffer; data: ArrayBuffer; transfer: ArrayBuffer[] }>,
    /** A copy of every chunk the worker was asked to hash. */
    hashed: [] as Buffer[],
    /** A copy of the bytes of every CRC-32 the worker was asked to carry on, and the CRC it was given. */
    crcs: [] as Array<{ bytes: Buffer; crc: number }>,
    answered: 0,
  };
  class FakeWorker {
    readonly #listeners = new Map<string, Array<(event: unknown) => void>>();
    readonly #record: { url: string; terminated: boolean };
    constructor(url: string | URL) {
      if (behaviour.kind === 'throws') throw new DOMException('Refused by the CSP', 'SecurityError');
      this.#record = { url: String(url), terminated: false };
      log.made.push(this.#record);
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
    }
    #emit(type: string, event: unknown) {
      for (const listener of this.#listeners.get(type) ?? []) listener(event);
    }
    postMessage(message: ChunkRequest, transfer: ArrayBuffer[]) {
      log.sent.push({ key: 'key' in message ? message.key : undefined, data: message.data, transfer });
      const request = structuredClone(message, { transfer });
      log.received.push({ request, transfer });
      // A copy: the handler writes its input over once it has answered.
      if (request.op === 'digest') log.hashed.push(Buffer.from(new Uint8Array(request.data)));
      if (request.op === 'crc32') log.crcs.push({ bytes: Buffer.from(new Uint8Array(request.data)), crc: request.crc });
      setTimeout(() => {
        if (this.#record.terminated) return;
        if (behaviour.kind === 'errors' && log.answered >= behaviour.answers) {
          this.#emit('error', { preventDefault: () => {} });
          return;
        }
        log.answered++;
        // Refusing, it's sent a key of the wrong length, which @noble won't take; any bytes can be hashed or
        // given a CRC-32, so it says no to those itself.
        if (behaviour.kind === 'refuses' && (request.op === 'digest' || request.op === 'crc32')) {
          this.#emit('message', { data: { id: request.id, ok: false } });
          return;
        }
        crcHere.inWorker = true;
        let answer: ReturnType<typeof answerChunk>;
        try {
          answer = answerChunk(behaviour.kind === 'refuses' ? { ...request, key: new ArrayBuffer(5) } as ChunkRequest : request);
        } finally {
          crcHere.inWorker = false;
        }
        const { reply, transfer: back } = answer;
        this.#emit('message', { data: structuredClone(reply, { transfer: back }) });
      }, 0);
    }
    terminate() {
      this.#record.terminated = true;
    }
  }
  return { Worker: FakeWorker as unknown as WorkerClass, log };
}

/** A cipher on @noble's provider through a stand-in worker. */
const workerCipher = (fake: ReturnType<typeof fakeWorkers>, provider: NamedCryptoProvider = noble) =>
  new CryptoWorker(async () => provider, '/js/dropgate-core-worker.js', () => fake.Worker);

/** Bytes that differ along the file. */
const fileBytes = (size: number, seed: number) => new Uint8Array(reference.vectorFileBytes(seed, size));

/** An object for `bytes` on `provider`, every chunk sealed by `cipher`, as an upload seals them. */
async function sealAll(provider: CryptoProvider, cipher: ChunkCipher, bytes: Uint8Array, opts: { secret?: Uint8Array; salt?: Uint8Array; chunkSize?: number } = {}) {
  const writer: ObjectWriter = await createObject(provider, { files: [{ name: 'a.bin', size: bytes.byteLength }], chunkSize: opts.chunkSize ?? C, cipher, ...opts });
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < writer.layout.chunkCount; i++) {
    const plaintext = new Uint8Array(writer.layout.chunkLength(i));
    for (const part of writer.chunkParts(i).parts) plaintext.set(bytes.subarray(part.offset, part.offset + part.length));
    chunks.push(await writer.seal(i, plaintext));
  }
  return { writer, chunks, object: new Uint8Array(Buffer.concat([writer.header, ...chunks])) };
}

/** Opens `object` whole with `cipher`, as a download does, in pieces of 1000 bytes. */
async function openAll(provider: CryptoProvider, cipher: ChunkCipher, writer: ObjectWriter, object: Uint8Array) {
  const opened = await openObject(provider, { secret: writer.secret(), header: writer.header, meta: writer.meta, size: object.byteLength, cipher });
  function* pieces() {
    for (let i = 0; i < object.byteLength; i += 1000) yield object.slice(i, i + 1000);
  }
  const out: Uint8Array[] = [];
  for await (const { plaintext } of opened.read(pieces())) out.push(plaintext);
  return new Uint8Array(Buffer.concat(out)).subarray(0, opened.totalSize);
}

describe("The crypto worker's message handler", () => {
  const key = () => noble.randomBytes(32);

  it('seals and opens as @noble does inline, and gives its result as a buffer of its own, transferred', async () => {
    const raw = key();
    const contentKey = await noble.importKey(raw);
    const nonce = chunkNonce(3, false);
    const plaintext = fileBytes(C, 1);
    const { reply, transfer } = answerChunk({ id: 7, op: 'seal', key: raw.slice().buffer, nonce: nonce.slice().buffer, data: plaintext.slice().buffer });
    expect(reply.ok && reply.id).toBe(7);
    const sealed = new Uint8Array((reply as { data: ArrayBuffer }).data);
    expect(transfer).toEqual([(reply as { data: ArrayBuffer }).data]);
    expect(sealed.byteLength).toBe(C + 16);
    expect(sha256(sealed)).toBe(sha256(await noble.encryptWithNonce(contentKey, nonce, plaintext)));

    const opened = answerChunk({ id: 8, op: 'open', key: raw.slice().buffer, nonce: nonce.slice().buffer, data: sealed.slice().buffer });
    expect(opened.reply.ok).toBe(true);
    expect(sha256(new Uint8Array((opened.reply as { data: ArrayBuffer }).data))).toBe(sha256(plaintext));
  });

  it('answers ok: false, and nothing more, for a changed chunk, the wrong key, a short nonce or an unknown operation', async () => {
    const raw = key();
    const nonce = chunkNonce(0, true);
    const sealed = await noble.encryptWithNonce(await noble.importKey(raw), nonce, fileBytes(100, 2));
    const changed = sealed.slice();
    changed[5] ^= 1;
    const cases: ChunkRequest[] = [
      { id: 1, op: 'open', key: raw.slice().buffer, nonce: nonce.slice().buffer, data: changed.buffer },
      { id: 2, op: 'open', key: key().buffer, nonce: nonce.slice().buffer, data: sealed.slice().buffer },
      { id: 3, op: 'open', key: raw.slice().buffer, nonce: new Uint8Array(8).buffer, data: sealed.slice().buffer },
      { id: 4, op: 'unwrap' as 'seal', key: raw.slice().buffer, nonce: nonce.slice().buffer, data: sealed.slice().buffer },
    ];
    for (const request of cases) expect(answerChunk(request), `call ${request.id}`).toEqual({ reply: { id: request.id, ok: false }, transfer: [] });
  });

  it('hashes a chunk as SHA-256 does, its 32 bytes a buffer of their own, transferred, with no key or nonce', () => {
    for (const size of [0, 1, C, C + 16]) {
      const chunk = fileBytes(size, 15);
      const { reply, transfer } = answerChunk({ id: 9, op: 'digest', data: chunk.slice().buffer });
      expect(reply.ok && reply.id, `${size} bytes`).toBe(9);
      const digest = (reply as { data: ArrayBuffer }).data;
      expect(transfer, `${size} bytes`).toEqual([digest]);
      expect(Buffer.from(digest).toString('hex'), `${size} bytes`).toBe(sha256(chunk));
    }
  });

  it("carries a CRC-32 on as zlib does, from 0 or from the CRC so far, its four bytes big-endian a buffer of their own, transferred; ok: false for a CRC that isn't one", () => {
    const bytes = fileBytes(C + 16, 19);
    for (const [from, at] of [[0, 0], [crcOf(bytes.subarray(0, 1000)), 1000], [crcOf(bytes.subarray(0, C)), C], [crcOf(bytes), C + 16]]) {
      const { reply, transfer } = answerChunk({ id: 4, op: 'crc32', data: bytes.slice(at).buffer, crc: from });
      expect(reply.ok && reply.id, `from ${at}`).toBe(4);
      const out = (reply as { data: ArrayBuffer }).data;
      expect(transfer, `from ${at}`).toEqual([out]);
      expect(out.byteLength).toBe(4);
      expect(new DataView(out).getUint32(0), `from ${at}`).toBe(crcOf(bytes));
    }
    for (const crc of [-1, 2 ** 32, 1.5, Number.NaN, '7' as unknown as number]) {
      expect(answerChunk({ id: 5, op: 'crc32', data: bytes.slice().buffer, crc }), String(crc)).toEqual({ reply: { id: 5, ok: false }, transfer: [] });
    }
  });

  it('keeps nothing: the key and the data it was given are written over once it has answered, whether or not it could', () => {
    for (const op of ['seal', 'open'] as const) {
      const request: ChunkRequest = { id: 1, op, key: key().buffer, nonce: chunkNonce(0, true).buffer, data: fileBytes(4096, 3).buffer };
      answerChunk(request);
      expect(new Uint8Array(request.key).every((byte) => byte === 0), `${op}: the key`).toBe(true);
      expect(new Uint8Array(request.data).every((byte) => byte === 0), `${op}: the data`).toBe(true);
    }
    const hashed: ChunkRequest = { id: 2, op: 'digest', data: fileBytes(4096, 16).buffer };
    answerChunk(hashed);
    expect(new Uint8Array(hashed.data).every((byte) => byte === 0), 'digest: the data').toBe(true);
    for (const crc of [0, -1]) {
      const checked: ChunkRequest = { id: 3, op: 'crc32', data: fileBytes(4096, 16).buffer, crc };
      answerChunk(checked);
      expect(new Uint8Array(checked.data).every((byte) => byte === 0), `crc32 from ${crc}: the data`).toBe(true);
    }
  });
});

describe('Chunks through the crypto worker, on @noble', () => {
  it('every chunk is sealed and opened in the worker and none here, the bytes the same as inline', async () => {
    const fake = fakeWorkers();
    const cipher = workerCipher(fake);
    const bytes = fileBytes(C * 3 + 77, 4);
    const salt = noble.randomBytes(16);
    const secret = noble.randomBytes(32);
    const viaWorker = await sealAll(noble, cipher, bytes, { secret, salt });
    const chunkCount = viaWorker.writer.layout.chunkCount;
    expect(chunkCount).toBeGreaterThan(3);
    expect(fake.log.received.map((r) => r.request.op)).toEqual(Array(chunkCount).fill('seal'));
    expect(inline.seal, 'none sealed here').toBe(0);

    // The same object sealed inline is the same bytes, chunk for chunk.
    const here = await sealAll(noble, inlineChunks(noble), bytes, { secret, salt });
    expect(inline.seal).toBe(chunkCount);
    expect(viaWorker.chunks.map(sha256)).toEqual(here.chunks.map(sha256));

    inline.open = 0;
    expect(sha256(await openAll(noble, cipher, viaWorker.writer, viaWorker.object))).toBe(sha256(bytes));
    expect(fake.log.received.slice(chunkCount).map((r) => r.request.op)).toEqual(Array(chunkCount).fill('open'));
    expect(inline.open, 'none opened here').toBe(0);
    expect(fake.log.made, 'one worker, made at the first chunk').toEqual([{ url: '/js/dropgate-core-worker.js', terminated: false }]);
  });

  it("makes the object vectors' pinned bytes, and opens them", async () => {
    const { vectors } = JSON.parse(readFileSync(new URL('./fixtures/dgup4-object-vectors.json', import.meta.url), 'utf8'));
    for (const { name, input, output } of vectors) {
      const fake = fakeWorkers();
      const cipher = workerCipher(fake);
      const pinned: CryptoProvider = { ...noble, randomBytes: (n: number) => (n === 12 ? fromHex(input.metaNonce) : noble.randomBytes(n)) };
      const writer = await createObject(pinned, {
        files: input.files, chunkSize: input.chunkSize, maxBytes: input.maxBytes || 0, secret: fromHex(input.secret), salt: fromHex(input.salt), cipher,
      });
      const files = input.files.map((file: { size: number }, k: number) => new Uint8Array(reference.vectorFileBytes(k, file.size)));
      const chunks: Uint8Array[] = [];
      for (let i = 0; i < writer.layout.chunkCount; i++) {
        const plaintext = new Uint8Array(writer.layout.chunkLength(i));
        let at = 0;
        for (const part of writer.chunkParts(i).parts) {
          plaintext.set(files[part.file].subarray(part.offset, part.offset + part.length), at);
          at += part.length;
        }
        chunks.push(await writer.seal(i, plaintext));
      }
      expect(chunks.map((chunk) => ({ length: chunk.byteLength, sha256: sha256(chunk) })), name).toEqual(output.chunks);
      const object = new Uint8Array(Buffer.concat([writer.header, ...chunks]));
      expect(sha256(object), name).toBe(output.object.sha256);
      expect(fake.log.received.length, name).toBe(writer.layout.chunkCount);
      const plaintext = await openAll(noble, cipher, writer, object);
      expect(sha256(plaintext), name).toBe(sha256(Buffer.concat(files)));
      expect(inline.seal + inline.open, name).toBe(0);
    }
  });

  it("a changed chunk is still INTEGRITY_FAILED with inline's message, and a seal that fails ENCRYPT_FAILED", async () => {
    const fake = fakeWorkers();
    const cipher = workerCipher(fake);
    const { writer, object } = await sealAll(noble, cipher, fileBytes(C * 2, 5));
    const changed = object.slice();
    changed[60 + C + 16 + 9] ^= 1;
    const got = openAll(noble, cipher, writer, changed);
    await expect(got).rejects.toMatchObject({ name: 'DropgateError', code: 'INTEGRITY_FAILED', message: "A chunk didn't pass its integrity check." });
    // Inline, the same code and message.
    await expect(openAll(noble, inlineChunks(noble), writer, changed)).rejects.toMatchObject({ code: 'INTEGRITY_FAILED', message: "A chunk didn't pass its integrity check." });

    // A seal the worker can't do fails as a seal does here: ENCRYPT_FAILED, in the same words.
    const sealer = await createObject(noble, { files: [{ name: 'a', size: 10 }], chunkSize: C, cipher: workerCipher(fakeWorkers({ kind: 'refuses' })) });
    const failure = await sealer.seal(0, new Uint8Array(sealer.layout.chunkLength(0))).catch((err: unknown) => err);
    expect(failure).toMatchObject({ name: 'DropgateError', code: 'ENCRYPT_FAILED' });
    // A provider whose chunk seals fail, and only those.
    const failing: CryptoProvider = {
      ...noble,
      encryptWithNonce: (...args: Parameters<typeof noble.encryptWithNonce>) => (isChunkNonce(args[1]) ? Promise.reject(new Error('no')) : noble.encryptWithNonce(...args)),
    };
    const inlineFailure = await (await createObject(failing, { files: [{ name: 'a', size: 10 }], chunkSize: C }))
      .seal(0, new Uint8Array(sealer.layout.chunkLength(0))).catch((err: unknown) => err);
    expect((failure as Error).message).toBe((inlineFailure as Error).message);
  });

  it("transfers its own copies, each a buffer of exactly the chunk; the caller's bytes stay whole; the key never goes through exportKey", async () => {
    const fake = fakeWorkers();
    const cipher = workerCipher(fake);
    // The payload key is derived, so it can't be exported at all: the worker still gets it.
    const { writer, object } = await sealAll(noble, cipher, fileBytes(C + 5, 6));
    await openAll(noble, cipher, writer, object);
    expect(fake.log.received.length).toBe(4);
    for (const [i, received] of fake.log.received.entries()) {
      const { transfer } = received;
      const request = received.request as Extract<ChunkRequest, { op: 'seal' | 'open' }>;
      expect(transfer.length, `call ${i}: the key and the data`).toBe(2);
      expect(request.key.byteLength, `call ${i}`).toBe(32);
      expect(request.nonce.byteLength, `call ${i}`).toBe(12);
      const chunk = writer.layout.chunkLength(i % 2);
      expect(request.data.byteLength, `call ${i}: the chunk, no more`).toBe(request.op === 'seal' ? chunk : chunk + 16);
    }
    // Transferred: the page's sent buffers are detached, so nothing of them stays here.
    for (const [i, sent] of fake.log.sent.entries()) {
      expect(sent.transfer, `call ${i}`).toEqual([sent.key, sent.data]);
      expect(sent.key?.byteLength, `call ${i}: the key's copy moved`).toBe(0);
      expect(sent.data.byteLength, `call ${i}: the data's copy moved`).toBe(0);
    }
    expect(inline.exported, 'exportKey never called').toBe(0);
    // A plaintext the caller holds is still whole after its chunk is sealed.
    const plaintext = fileBytes(C, 7);
    const kept = plaintext.slice();
    const key = await noble.deriveContentKey(noble.randomBytes(32), new Uint8Array(16), new Uint8Array(1));
    await cipher.seal(key, chunkNonce(0, false), plaintext);
    expect(Buffer.from(plaintext).equals(Buffer.from(kept))).toBe(true);
  });

  it('hashes a chunk in the worker, not here, as SHA-256 does; it sends a copy of the chunk alone, and the caller keeps its bytes', async () => {
    const fake = fakeWorkers();
    const cipher = workerCipher(fake);
    const chunk = fileBytes(C + 16, 17);
    const kept = chunk.slice();
    const digest = await cipher.digest(chunk);
    expect(Buffer.from(digest).toString('hex')).toBe(sha256(kept));
    expect(Buffer.from(chunk).equals(Buffer.from(kept)), "the caller's bytes whole").toBe(true);
    expect(inline.hashed, 'nothing hashed here').toEqual([]);
    expect(fake.log.received.map((r) => r.request.op)).toEqual(['digest']);
    expect(fake.log.received[0].request, 'no key, no nonce').not.toHaveProperty('key');
    expect(fake.log.received[0].request).not.toHaveProperty('nonce');
    expect(fake.log.received[0].request.data.byteLength, 'the chunk, no more').toBe(C + 16);
    const [sent] = fake.log.sent;
    expect(sent.transfer).toEqual([sent.data]);
    expect(sent.data.byteLength, "the copy moved").toBe(0);
    expect(inline.exported).toBe(0);
  });

  it("carries a CRC-32 on in the worker, not here; it sends a copy of the bytes and the CRC so far, no key, and the caller keeps its bytes", async () => {
    const fake = fakeWorkers();
    const cipher = workerCipher(fake);
    const bytes = fileBytes(C + 16, 21);
    const kept = bytes.slice();
    const first = await cipher.crc32(bytes.subarray(0, 1000), 0);
    expect(first).toBe(crcOf(kept.subarray(0, 1000)));
    expect(await cipher.crc32(bytes.subarray(1000), first)).toBe(crcOf(kept));
    expect(Buffer.from(bytes).equals(Buffer.from(kept)), "the caller's bytes whole").toBe(true);
    expect(crcHere.lengths, 'none here').toEqual([]);
    expect(fake.log.received.map((r) => r.request.op)).toEqual(['crc32', 'crc32']);
    expect(fake.log.crcs.map((c) => [c.bytes.byteLength, c.crc]), 'the bytes, no more, and the CRC so far').toEqual([[1000, 0], [C + 16 - 1000, first]]);
    for (const { request } of fake.log.received) {
      expect(request, 'no key').not.toHaveProperty('key');
      expect(request, 'no nonce').not.toHaveProperty('nonce');
    }
    for (const sent of fake.log.sent) {
      expect(sent.transfer).toEqual([sent.data]);
      expect(sent.data.byteLength, 'the copy moved').toBe(0);
    }
  });

  it("refuses a key @noble didn't make, as inline does", async () => {
    const cipher = workerCipher(fakeWorkers());
    const webKey = await webCryptoProvider(globalThis.crypto).importKey(noble.randomBytes(32));
    await expect(cipher.seal(webKey, chunkNonce(0, true), new Uint8Array(4))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

/** A counter a task moves on, to see whether the event loop got a turn between two points. */
function taskTicks() {
  let ticks = 0;
  let running = true;
  const tick = () => {
    ticks++;
    if (running) setImmediate(tick);
  };
  setImmediate(tick);
  return { now: () => ticks, stop: () => { running = false; } };
}

/** @noble's provider, each chunk it does here written down with the task counter at that moment. */
function watchedNoble(ticks: { now: () => number }) {
  const at: number[] = [];
  const provider: NamedCryptoProvider = Object.freeze({
    ...noble,
    encryptWithNonce: (...args: Parameters<typeof noble.encryptWithNonce>) => {
      at.push(ticks.now());
      return noble.encryptWithNonce(...args);
    },
    decryptWithNonce: (...args: Parameters<typeof noble.decryptWithNonce>) => {
      at.push(ticks.now());
      return noble.decryptWithNonce(...args);
    },
  });
  return { provider, at };
}

describe("A crypto worker that can't be used", () => {
  const cases: Array<[string, () => WorkerClass | undefined, Behaviour]> = [
    ['no Worker here', () => undefined, { kind: 'works' }],
    ["a Worker that won't start (a CSP that forbids it)", () => fakeWorkers({ kind: 'throws' }).Worker, { kind: 'throws' }],
  ];
  for (const [label, workerClass] of cases) {
    it(`${label}: every chunk is done here, the same bytes, with a task's turn before each`, async () => {
      const ticks = taskTicks();
      try {
        const { provider, at } = watchedNoble(ticks);
        const cipher = new CryptoWorker(async () => provider, '/js/dropgate-core-worker.js', workerClass);
        const bytes = fileBytes(C * 4 + 3, 8);
        const salt = noble.randomBytes(16);
        const secret = noble.randomBytes(32);
        const { writer, object, chunks } = await sealAll(noble, cipher, bytes, { secret, salt });
        expect(sha256(await openAll(noble, cipher, writer, object))).toBe(sha256(bytes));
        expect(chunks.map(sha256)).toEqual((await sealAll(noble, inlineChunks(noble), bytes, { secret, salt })).chunks.map(sha256));
        const count = writer.layout.chunkCount;
        expect(at.length, 'every chunk sealed and opened here').toBe(count * 2);
        // The task counter moved between every two chunks: the page had a turn.
        for (let i = 1; i < at.length; i++) expect(at[i], `chunk call ${i}`).toBeGreaterThan(at[i - 1]);
      } finally {
        ticks.stop();
      }
    });
  }

  it('one that errors as it starts (its script missing): made once, then every chunk here with a turn before each', async () => {
    const ticks = taskTicks();
    try {
      const fake = fakeWorkers({ kind: 'errors', answers: 0 });
      const { provider, at } = watchedNoble(ticks);
      const cipher = new CryptoWorker(async () => provider, '/missing.js', () => fake.Worker);
      const bytes = fileBytes(C * 3, 9);
      const { writer, object } = await sealAll(noble, cipher, bytes);
      expect(sha256(await openAll(noble, cipher, writer, object))).toBe(sha256(bytes));
      expect(fake.log.made).toEqual([{ url: '/missing.js', terminated: true }]);
      expect(fake.log.received.length, 'only the first call was sent').toBe(1);
      expect(at.length).toBe(writer.layout.chunkCount * 2);
      for (let i = 1; i < at.length; i++) expect(at[i], `chunk call ${i}`).toBeGreaterThan(at[i - 1]);
    } finally {
      ticks.stop();
    }
  });

  it('one that stops part-way: the call it was doing and every later one done here, with a turn before each, the bytes the same', async () => {
    const ticks = taskTicks();
    try {
      const fake = fakeWorkers({ kind: 'errors', answers: 3 });
      const { provider, at } = watchedNoble(ticks);
      const cipher = new CryptoWorker(async () => provider, '/js/dropgate-core-worker.js', () => fake.Worker);
      const bytes = fileBytes(C * 5 + 11, 10);
      const salt = noble.randomBytes(16);
      const secret = noble.randomBytes(32);
      const { writer, object, chunks } = await sealAll(noble, cipher, bytes, { secret, salt });
      expect(chunks.map(sha256)).toEqual((await sealAll(noble, inlineChunks(noble), bytes, { secret, salt })).chunks.map(sha256));
      expect(sha256(await openAll(noble, cipher, writer, object))).toBe(sha256(bytes));
      const count = writer.layout.chunkCount;
      expect(fake.log.answered, 'three answered there').toBe(3);
      expect(fake.log.received.length, 'the fourth sent, never answered').toBe(4);
      expect(fake.log.made[0].terminated).toBe(true);
      expect(at.length, 'the rest done here').toBe(count * 2 - 3);
      for (let i = 1; i < at.length; i++) expect(at[i], `chunk call ${i}`).toBeGreaterThan(at[i - 1]);
    } finally {
      ticks.stop();
    }
  });
});

describe('A big chunk', () => {
  const BIG = COPY_PIECE_BYTES * 2 + 5;
  const big = () => fileBytes(BIG, 40);

  /**
   * The most bytes copied here with `set()` between two turns while `run` ran, the worker's own left out.
   * A turn is a message to itself, here delivered as a task of its own.
   */
  async function mostCopied(run: () => Promise<void>): Promise<number> {
    let turn = 0;
    vi.stubGlobal('MessageChannel', class {
      port1 = { onmessage: () => {}, close() {} };
      port2 = { postMessage: () => setImmediate(() => { turn++; this.port1.onmessage(); }), close() {} };
    });
    const real = Uint8Array.prototype.set;
    const copied = new Map<number, number>();
    const spy = vi.spyOn(Uint8Array.prototype, 'set').mockImplementation(function set(this: Uint8Array, from: ArrayLike<number>, at?: number) {
      if (!crcHere.inWorker) copied.set(turn, (copied.get(turn) ?? 0) + from.length);
      real.call(this, from, at);
    });
    try {
      await run();
    } finally {
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
    expect([...copied.values()].reduce((sum, n) => sum + n, 0), 'the copies were seen').toBeGreaterThanOrEqual(BIG);
    return Math.max(...copied.values());
  }

  it('goes to the worker as a copy made with a turn between its pieces, the digest the same', async () => {
    const cipher = workerCipher(fakeWorkers());
    const bytes = big();
    let digest = '';
    expect(await mostCopied(async () => { digest = Buffer.from(await cipher.digest(bytes)).toString('hex'); })).toBeLessThanOrEqual(COPY_PIECE_BYTES);
    expect(digest).toBe(sha256(bytes));
  });

  it('is put together from the pieces that came with turns between, in order, the bytes the same', async () => {
    const provider: NamedCryptoProvider = noble;
    const bytes = big();
    const { writer, object } = await sealAll(provider, inlineChunks(provider), bytes, { chunkSize: BIG });
    const cipher = workerCipher(fakeWorkers());
    const opened = await openObject(provider, { secret: writer.secret(), header: writer.header, meta: writer.meta, size: object.byteLength, cipher });
    const pieces = function* () {
      for (let i = 0; i < object.byteLength; i += 700_001) yield object.subarray(i, i + 700_001);
    };
    const out: Uint8Array[] = [];
    // The end of putting it together and the start of the worker's copy may share a turn.
    expect(await mostCopied(async () => { for await (const { plaintext } of opened.read(pieces())) out.push(plaintext); })).toBeLessThanOrEqual(COPY_PIECE_BYTES * 2);
    expect(sha256(Buffer.concat(out).subarray(0, BIG))).toBe(sha256(bytes));
  });

  it('goes into the Blob that is sent with a turn between its pieces, the bytes the same', async () => {
    const bytes = big();
    let turn = 0;
    const copied: Array<[number, number]> = [];
    const RealBlob = globalThis.Blob;
    vi.stubGlobal('MessageChannel', class {
      port1 = { onmessage: () => {}, close() {} };
      port2 = { postMessage: () => setImmediate(() => { turn++; this.port1.onmessage(); }), close() {} };
    });
    vi.stubGlobal('Blob', class extends RealBlob {
      constructor(parts: BlobPart[] = [], options?: BlobPropertyBag) {
        super(parts, options);
        for (const part of parts) if (ArrayBuffer.isView(part)) copied.push([turn, part.byteLength]);
      }
    });
    let blob: Blob;
    try {
      blob = await blobInTurns(bytes);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(copied).toEqual([[0, COPY_PIECE_BYTES], [1, COPY_PIECE_BYTES], [2, 5]]);
    expect(sha256(new Uint8Array(await blob.arrayBuffer()))).toBe(sha256(bytes));
  });

  it('is done here if the worker stops while it is being copied', async () => {
    const fake = fakeWorkers({ kind: 'errors', answers: 0 });
    const cipher = workerCipher(fake);
    const small = fileBytes(C, 41);
    const bytes = big();
    const digests = await Promise.all([cipher.digest(small), cipher.digest(bytes)]);
    expect(digests.map((d) => Buffer.from(d).toString('hex'))).toEqual([small, bytes].map(sha256));
    expect(fake.log.received.length, 'only the small one was sent').toBe(1);
  });
});

describe("An upload chunk's hash, when the crypto worker can't give it", () => {
  const cases: Array<[string, Behaviour | null, number]> = [
    // [what, the stand-in's behaviour (null: no Worker here), how many of the four are hashed here]
    ['no Worker here', null, 4],
    ["a Worker that won't start", { kind: 'throws' }, 4],
    ['a worker that says it can\'t', { kind: 'refuses' }, 4],
    ['a worker that stops after one', { kind: 'errors', answers: 1 }, 3],
  ];
  for (const [label, behaviour, here] of cases) {
    it(`${label}: done here from then on, with a turn before each, the same digest`, async () => {
      const ticks = taskTicks();
      try {
        const fake = behaviour ? fakeWorkers(behaviour) : null;
        const at: number[] = [];
        const provider: NamedCryptoProvider = Object.freeze({
          ...noble,
          sha256: (data: Uint8Array) => {
            at.push(ticks.now());
            return noble.sha256(data);
          },
        });
        const cipher = new CryptoWorker(async () => provider, '/js/dropgate-core-worker.js', () => fake?.Worker);
        const chunks = [0, 1, 2, 3].map((i) => fileBytes(C, 20 + i));
        const digests: string[] = [];
        for (const chunk of chunks) digests.push(Buffer.from(await cipher.digest(chunk)).toString('hex'));
        expect(digests).toEqual(chunks.map(sha256));
        expect(at.length, 'hashed here').toBe(here);
        for (let i = 1; i < at.length; i++) expect(at[i], `hash ${i}`).toBeGreaterThan(at[i - 1]);
        if (fake && behaviour?.kind !== 'throws') expect(fake.log.made, 'let go').toEqual([{ url: '/js/dropgate-core-worker.js', terminated: true }]);
      } finally {
        ticks.stop();
      }
    });
  }
});

describe("A ZIP's CRC-32, when the crypto worker can't give it", () => {
  const cases: Array<[string, Behaviour | null, number]> = [
    // [what, the stand-in's behaviour (null: no Worker here), how many of the four are worked out here]
    ['no Worker here', null, 4],
    ["a Worker that won't start", { kind: 'throws' }, 4],
    ["a worker that says it can't", { kind: 'refuses' }, 4],
    ['a worker that stops after one', { kind: 'errors', answers: 1 }, 3],
    ['a worker that answers with the wrong length', { kind: 'works' }, 4],
  ];
  for (const [label, behaviour, here] of cases) {
    it(`${label}: done here from then on, with a turn before each, the same CRC`, async () => {
      const ticks = taskTicks();
      try {
        const fake = behaviour ? fakeWorkers(behaviour) : null;
        const at: number[] = [];
        crcHere.onCall = () => at.push(ticks.now());
        let WorkerHere = fake?.Worker;
        if (fake && label.includes('wrong length')) {
          // Each answer's four bytes cut to three, as from a worker core can't trust.
          WorkerHere = class extends (fake.Worker as unknown as new (url: string | URL) => { addEventListener(type: string, listener: (event: { data?: unknown }) => void): void }) {
            addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
              super.addEventListener(type, (event) => {
                const data = event.data as { id: number; ok: boolean; data?: ArrayBuffer } | undefined;
                listener(type === 'message' && data?.data ? { data: { ...data, data: data.data.slice(0, 3) } } : event);
              });
            }
          } as unknown as WorkerClass;
        }
        const cipher = new CryptoWorker(async () => noble, '/js/dropgate-core-worker.js', () => WorkerHere);
        const bytes = fileBytes(C * 4, 30);
        let crc = 0;
        for (let i = 0; i < 4; i++) crc = await cipher.crc32(bytes.subarray(i * C, (i + 1) * C), crc);
        expect(crc).toBe(crcOf(bytes));
        expect(at.length, 'worked out here').toBe(here);
        for (let i = 1; i < at.length; i++) expect(at[i], `CRC ${i}`).toBeGreaterThan(at[i - 1]);
        if (fake && behaviour?.kind !== 'throws') expect(fake.log.made, 'let go').toEqual([{ url: '/js/dropgate-core-worker.js', terminated: true }]);
      } finally {
        ticks.stop();
      }
    });
  }
});

describe('WebCrypto never uses the crypto worker', () => {
  it('makes no worker and seals and opens with WebCrypto, with no turn added', async () => {
    const fake = fakeWorkers();
    const webCrypto = webCryptoProvider(globalThis.crypto);
    const cipher = new CryptoWorker(async () => webCrypto, '/js/dropgate-core-worker.js', () => fake.Worker);
    const bytes = fileBytes(C * 2 + 1, 11);
    const { writer, object } = await sealAll(webCrypto, cipher, bytes);
    expect(sha256(await openAll(webCrypto, cipher, writer, object))).toBe(sha256(bytes));
    expect(Buffer.from(await cipher.digest(bytes)).toString('hex'), 'and hashes with WebCrypto').toBe(sha256(bytes));
    expect(await cipher.crc32(bytes, 0), 'and works a CRC-32 out here').toBe(crcOf(bytes));
    expect(crcHere.lengths).toEqual([bytes.byteLength]);
    expect(fake.log.made).toEqual([]);
    expect(fake.log.received).toEqual([]);
  });
});

describe("The worker build's script, in a worker thread", () => {
  const BUILD = new URL('../dist/dropgate-core-worker.js', import.meta.url);

  it('answers a seal, an open, a hash and a CRC-32 as @noble and zlib do (run npm run build first)', async () => {
    expect(existsSync(BUILD), 'dist/dropgate-core-worker.js is missing: run npm run build first').toBe(true);
    // A classic worker's globals, from the thread's port.
    const shim = [
      "const { parentPort } = require('node:worker_threads');",
      'globalThis.postMessage = (message, transfer) => parentPort.postMessage(message, transfer);',
      'parentPort.on("message", (data) => globalThis.onmessage({ data }));',
    ].join('\n');
    const thread = new NodeWorker(`${shim}\n${readFileSync(BUILD, 'utf8')}`, { eval: true });
    try {
      const ask = (request: ChunkRequest) => new Promise<{ id: number; ok: boolean; data?: ArrayBuffer }>((resolve) => {
        thread.once('message', resolve);
        thread.postMessage(request, 'key' in request ? [request.key, request.data] : [request.data]);
      });
      const raw = noble.randomBytes(32);
      const key = await noble.importKey(raw);
      const nonce = chunkNonce(1, true);
      const plaintext = fileBytes(C, 12);
      const sealed = await ask({ id: 1, op: 'seal', key: raw.slice().buffer, nonce: nonce.slice().buffer, data: plaintext.slice().buffer });
      expect(sealed.ok && sealed.id).toBe(1);
      expect(sha256(new Uint8Array(sealed.data!))).toBe(sha256(await noble.encryptWithNonce(key, nonce, plaintext)));
      const opened = await ask({ id: 2, op: 'open', key: raw.slice().buffer, nonce: nonce.slice().buffer, data: sealed.data! });
      expect(sha256(new Uint8Array(opened.data!))).toBe(sha256(plaintext));
      const changed = new Uint8Array(await noble.encryptWithNonce(key, nonce, plaintext));
      changed[0] ^= 1;
      expect(await ask({ id: 3, op: 'open', key: raw.slice().buffer, nonce: nonce.slice().buffer, data: changed.buffer })).toEqual({ id: 3, ok: false });
      const hashed = await ask({ id: 4, op: 'digest', data: plaintext.slice().buffer });
      expect(hashed.ok && hashed.id).toBe(4);
      expect(Buffer.from(hashed.data!).toString('hex')).toBe(sha256(plaintext));
      const from = crcOf(plaintext.subarray(0, 100));
      const checked = await ask({ id: 5, op: 'crc32', data: plaintext.slice(100).buffer, crc: from });
      expect(checked.ok && checked.id).toBe(5);
      expect(new DataView(checked.data!).getUint32(0)).toBe(crcOf(plaintext));
    } finally {
      await thread.terminate();
    }
  });
});

describe('A client given cryptoWorker, against the real server', { timeout: 60_000 }, () => {
  interface Server { baseUrl: string; stop(): Promise<void> }

  /** A client where core can only use @noble (no `crypto.subtle`, as on a plain-HTTP page), with a stand-in Worker. */
  const nobleClient = (baseUrl: string, fake: ReturnType<typeof fakeWorkers> | null, cryptoWorker?: string | URL) => {
    const { getRandomValues } = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: getRandomValues.bind(globalThis.crypto) });
    if (fake) vi.stubGlobal('Worker', fake.Worker);
    const client = new DropgateClient({ server: baseUrl, ...(cryptoWorker !== undefined ? { cryptoWorker } : {}) });
    vi.unstubAllGlobals();
    if (fake) vi.stubGlobal('Worker', fake.Worker);
    return client;
  };

  const keeping = () => {
    const chunks: Uint8Array[] = [];
    const sink: DownloadSink = { write: (chunk) => { chunks.push(chunk.slice()); }, close: () => {} };
    return { sink, bytes: () => Buffer.concat(chunks) };
  };

  /** How many of `chunks` were hashed on this thread. */
  const hashedHere = (chunks: Buffer[]) => chunks.filter((chunk) => inline.hashed.some((here) => here.equals(chunk))).length;

  it('seals and hashes every chunk of an upload and opens every chunk of its download in the worker, none here, byte for byte', async () => {
    const server = (await startServer({ env: { ENABLE_UPLOAD: 'true', UPLOAD_CHUNK_SIZE_BYTES: String(C), UPLOAD_MAX_FILE_DOWNLOADS: '0' } })) as Server;
    try {
      const fake = fakeWorkers();
      const client = nobleClient(server.baseUrl, fake, new URL('http://pages.example/js/dropgate-core-worker.js'));
      const bytes = fileBytes(C * 4 + 99, 13);
      const up = await client.hosted.upload({ files: new File([bytes], 'w.bin'), lifetimeMs: 60_000, encrypt: true, maxDownloads: 0 }).result;
      if (up.status !== 'completed') throw up.status === 'failed' ? up.error : new Error('cancelled');
      const sealedThere = fake.log.received.filter((r) => r.request.op === 'seal').length;
      expect(sealedThere, 'every chunk sealed there (Padmé adds none at this size)').toBeGreaterThanOrEqual(5);
      expect(inline.seal, 'none sealed here').toBe(0);
      // Each sealed chunk hashed there for its Content-Digest, which the server checked.
      expect(fake.log.hashed.length, 'every chunk hashed there').toBe(sealedThere);
      expect(hashedHere(fake.log.hashed), 'none hashed here').toBe(0);

      const { sink, bytes: got } = keeping();
      const down = await client.hosted.download({ id: up.value.id, secret: new URL(up.value.downloadUrl).hash.slice(1), sink }).result;
      expect(down.status).toBe('completed');
      expect(got().equals(Buffer.from(bytes))).toBe(true);
      expect(fake.log.received.filter((r) => r.request.op === 'open').length, 'every chunk opened there').toBe(sealedThere);
      expect(inline.open, 'none opened here').toBe(0);
      expect(fake.log.made).toEqual([{ url: 'http://pages.example/js/dropgate-core-worker.js', terminated: false }]);
      expect(inline.exported).toBe(0);

      // Without the option, the same client opens every chunk here, as before.
      const plain = nobleClient(server.baseUrl, fake);
      const again = keeping();
      const second = await plain.hosted.download({ id: up.value.id, secret: new URL(up.value.downloadUrl).hash.slice(1), sink: again.sink }).result;
      expect(second.status === 'failed' ? second.error : second.status).toBe('completed');
      expect(inline.open).toBe(sealedThere);
      expect(fake.log.made.length, 'and makes no worker').toBe(1);
    } finally {
      await server.stop();
    }
  });

  it("hashes every chunk of an unencrypted upload in the worker, none here; without the option, here, as before", async () => {
    const server = (await startServer({ env: { ENABLE_UPLOAD: 'true', UPLOAD_CHUNK_SIZE_BYTES: String(C), UPLOAD_MAX_FILE_DOWNLOADS: '0' } })) as Server;
    try {
      const bytes = fileBytes(C * 3 + 5, 18);
      const chunks = [0, 1, 2, 3].map((i) => Buffer.from(bytes.subarray(i * C, (i + 1) * C)));
      const fake = fakeWorkers();
      const client = nobleClient(server.baseUrl, fake, '/js/dropgate-core-worker.js');
      const up = await client.hosted.upload({ files: new File([bytes], 'plain.bin'), lifetimeMs: 60_000, encrypt: false, maxDownloads: 0 }).result;
      if (up.status !== 'completed') throw up.status === 'failed' ? up.error : new Error('cancelled');
      expect(fake.log.received.map((r) => r.request.op), 'only hashed: nothing to seal').toEqual(['digest', 'digest', 'digest', 'digest']);
      expect(fake.log.hashed.map((chunk, i) => chunk.equals(chunks[i])), 'each chunk as sent').toEqual([true, true, true, true]);
      expect(hashedHere(chunks), 'none hashed here').toBe(0);
      const { sink, bytes: got } = keeping();
      expect((await client.hosted.download({ id: up.value.id, sink }).result).status).toBe('completed');
      expect(got().equals(Buffer.from(bytes))).toBe(true);

      const plain = nobleClient(server.baseUrl, fakeWorkers());
      const again = await plain.hosted.upload({ files: new File([bytes], 'plain.bin'), lifetimeMs: 60_000, encrypt: false }).result;
      expect(again.status).toBe('completed');
      expect(hashedHere(chunks), 'without it, every chunk hashed here').toBe(4);
    } finally {
      await server.stop();
    }
  });

  it("works out every CRC-32 of a ZIP download in the worker, none here, the archive whole; without the option, here, as before", async () => {
    const server = (await startServer({ env: { ENABLE_UPLOAD: 'true', UPLOAD_CHUNK_SIZE_BYTES: String(C), UPLOAD_MAX_FILE_DOWNLOADS: '0' } })) as Server;
    try {
      const contents = [fileBytes(3000, 31), fileBytes(C + 500, 32), fileBytes(C * 2 - 7, 33)];
      const fake = fakeWorkers();
      const client = nobleClient(server.baseUrl, fake, '/js/dropgate-core-worker.js');
      const files = contents.map((bytes, i) => new File([bytes], `f${i}.bin`));
      const up = await client.hosted.upload({ files, lifetimeMs: 60_000, encrypt: true, maxDownloads: 0 }).result;
      if (up.status !== 'completed') throw up.status === 'failed' ? up.error : new Error('cancelled');
      const secret = new URL(up.value.downloadUrl).hash.slice(1);
      const total = contents.reduce((sum, bytes) => sum + bytes.byteLength, 0);
      const zipOf = async (from: DropgateClient) => {
        const { sink, bytes } = keeping();
        const down = await from.hosted.download({ id: up.value.id, secret, asZip: true, sink }).result;
        expect(down.status === 'failed' ? down.error : down.status).toBe('completed');
        const archive = readZip([{ bytes: new Uint8Array(bytes()) }]);
        expect(archive.entries.map((entry) => entry.name)).toEqual(['f0.bin', 'f1.bin', 'f2.bin']);
        for (const [i, entry] of archive.entries.entries()) {
          expect(Buffer.from(archive.bytesOf(entry)).equals(Buffer.from(contents[i])), entry.name).toBe(true);
          expect(entry.crc, `${entry.name}'s CRC-32`).toBe(crcOf(contents[i]));
        }
      };

      await zipOf(client);
      expect(fake.log.crcs.length, 'a call for each piece of a chunk').toBeGreaterThanOrEqual(contents.length);
      expect(fake.log.crcs.reduce((sum, c) => sum + c.bytes.byteLength, 0), "every file's bytes, once").toBe(total);
      expect(fake.log.crcs[0].crc, 'each file from 0').toBe(0);
      expect(crcHere.lengths, 'none here').toEqual([]);

      await zipOf(nobleClient(server.baseUrl, fakeWorkers()));
      expect(crcHere.lengths.reduce((sum, length) => sum + length, 0), "without it, every file's bytes here").toBe(total);
    } finally {
      await server.stop();
    }
  });

  it('with WebCrypto (Node, a secure page) never makes the worker', async () => {
    const server = (await startServer({ env: { ENABLE_UPLOAD: 'true', UPLOAD_CHUNK_SIZE_BYTES: String(C) } })) as Server;
    try {
      const fake = fakeWorkers();
      vi.stubGlobal('Worker', fake.Worker);
      const client = new DropgateClient({ server: server.baseUrl, cryptoWorker: '/js/dropgate-core-worker.js' });
      const bytes = fileBytes(C * 2 + 1, 14);
      const up = await client.hosted.upload({ files: new File([bytes], 'w.bin'), lifetimeMs: 60_000, encrypt: true }).result;
      if (up.status !== 'completed') throw new Error('The upload failed.');
      const { sink, bytes: got } = keeping();
      expect((await client.hosted.download({ id: up.value.id, secret: new URL(up.value.downloadUrl).hash.slice(1), sink }).result).status).toBe('completed');
      expect(got().equals(Buffer.from(bytes))).toBe(true);
      expect(fake.log.made).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it('refuses a cryptoWorker that is neither a string nor a URL', () => {
    for (const cryptoWorker of ['', '  ', 5, {}, null]) {
      expect(() => new DropgateClient({ server: 'https://example.com', cryptoWorker: cryptoWorker as string }), String(cryptoWorker))
        .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: "cryptoWorker must be the worker script's URL, as a string or a URL." }));
    }
  });
});
