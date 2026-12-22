import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DropgateClient } from '../src/index.js';
import type { DownloadSink, UploadResult } from '../src/index.js';
import { encryptedSize, paddedLength, padme, ObjectLayout } from '../src/object/index.js';
import { readZip } from './helpers/zip-reader.js';
// The server suite's own harness: the real server.js, in a throwaway folder, on a free port.
import { join } from '../../../server/test/helpers/accounts.mjs';
import { startServer } from '../../../server/test/helpers/harness.mjs';

// Uploads, metadata and downloads, one file and several, against the real
// server: what core sends is what the server takes, stores and gives back.

interface Server {
  baseUrl: string;
  uploadsDir: string;
  storedFiles(): string[];
  requests(): Array<{ method: string; url: string; headers: Record<string, string | string[]>; body: Buffer }>;
  restart(opts?: { env?: Record<string, string> }): Promise<void>;
  stop(): Promise<void>;
}

const KiB = 1024;
const MiB = 1024 * 1024;
// The smallest chunk size the server takes, so the files here can be small and still span chunks.
const CHUNK = 64 * KiB;
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A server with uploads on, its chunk size CHUNK, writing down every request it gets. */
async function withServer(env: Record<string, string>, run: (server: Server) => Promise<void>): Promise<void> {
  const server = (await startServer({
    env: { ENABLE_UPLOAD: 'true', UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK), ...env },
    requests: true,
  })) as Server;
  try {
    await run(server);
  } finally {
    await server.stop();
  }
}

/** Bytes that differ along the file, so a chunk out of place would show. */
const fileBytes = (size: number, seed: number) => {
  const bytes = new Uint8Array(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    bytes[i] = x >>> 24;
  }
  return bytes;
};

/** A sink that keeps what it's given. */
const keeping = () => {
  const chunks: Uint8Array[] = [];
  const sink: DownloadSink = { write: (chunk) => { chunks.push(chunk.slice()); }, close: () => {} };
  return { sink, bytes: () => Buffer.concat(chunks) };
};

const upload = async (client: DropgateClient, file: File, opts: { encrypt: boolean; maxDownloads?: number }): Promise<UploadResult> => {
  const outcome = await client.hosted.upload({ files: file, lifetimeMs: 60 * 60 * 1000, ...opts }).result;
  if (outcome.status !== 'completed') throw outcome.status === 'failed' ? outcome.error : new Error('The upload was cancelled.');
  return outcome.value;
};

const download = async (client: DropgateClient, id: string, secret?: string) => {
  const { sink, bytes } = keeping();
  const outcome = await client.hosted.download({ id, secret, sink }).result;
  if (outcome.status !== 'completed') throw outcome.status === 'failed' ? outcome.error : new Error('The download was cancelled.');
  return { value: outcome.value, bytes: bytes() };
};

/** Waits for the upload to be gone: a download's release, at its limit, is sent without waiting for the answer. */
const goneSoon = (client: DropgateClient, id: string, secret?: string) => expect.poll(
  () => client.hosted.metadata({ id, secret }).then(() => 'still there', (err: { code?: string }) => err.code),
).toBe('NOT_FOUND');

/** Each request as `METHOD /path`. */
const routes = (server: Server) => server.requests().map((r) => `${r.method} ${new URL(r.url, 'http://server').pathname}`);

/** Every way a secret could be written into a request: as text, and as the bytes it stands for. */
const spellings = (base64url: string) => {
  const raw = Buffer.from(base64url, 'base64url');
  return [base64url, raw.toString('base64'), raw.toString('hex'), encodeURIComponent(raw.toString('base64'))].map((s) => Buffer.from(s)).concat([raw]);
};

/** Each request whose URL, headers or body holds any of `forms`. */
const holding = (server: Server, forms: Buffer[]) => server.requests()
  .filter((r) => [Buffer.from(r.url), Buffer.from(JSON.stringify(r.headers)), r.body].some((part) => forms.some((form) => part.includes(form))))
  .map((r) => `${r.method} ${r.url}`);

describe('One file on Dropgate 4, against the real server', { timeout: 60_000 }, () => {
  it('unencrypted: uploads as the file\'s own bytes, reads its metadata with no lease, and downloads intact', async () => {
    await withServer({}, async (server) => {
      const client = new DropgateClient({ server: server.baseUrl });
      const bytes = fileBytes(CHUNK * 2 + 123, 1);
      const value = await upload(client, new File([bytes], 'Field notes é.bin'), { encrypt: false });

      // The link is the upload's ID, with nothing after it.
      expect(value.id).toMatch(UPLOAD_ID);
      expect(value.downloadUrl).toBe(`${server.baseUrl}/${value.id}`);
      expect(value.files).toEqual([{ name: 'Field notes é.bin', size: bytes.length }]);
      expect(server.storedFiles()).toEqual([`objects/${value.id}`]);
      expect(fs.readFileSync(path.join(server.uploadsDir, 'objects', value.id)).equals(Buffer.from(bytes)), 'what the server stores').toBe(true);

      expect(await client.hosted.metadata({ id: value.id })).toEqual({
        kind: 'file', id: value.id, encrypted: false, files: value.files, totalSize: bytes.length, transport: { secure: true },
      });
      expect(routes(server).filter((route) => route.endsWith('/leases')), 'metadata takes no lease').toEqual([]);

      const got = await download(client, value.id);
      expect(got.value).toEqual({ filename: 'Field notes é.bin', receivedBytes: bytes.length, wasEncrypted: false, transport: { secure: true } });
      expect(got.bytes.equals(Buffer.from(bytes))).toBe(true);
    });
  });

  it('encrypted: one padded object, its chunks sealed and each sent with its digest; the secret and the name never reach the server', async () => {
    await withServer({}, async (server) => {
      const client = new DropgateClient({ server: server.baseUrl });
      const name = 'Bank statements for Sam.pdf';
      const bytes = fileBytes(CHUNK * 3 + 5000, 2);
      const value = await upload(client, new File([bytes], name), { encrypt: true, maxDownloads: 1 });

      // The link: the ID, then 32 bytes of secret as 43 characters of URL-safe base64.
      const link = new URL(value.downloadUrl);
      expect(`${link.origin}${link.pathname}`).toBe(`${server.baseUrl}/${value.id}`);
      const secret = link.hash.slice(1);
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(secret, 'base64url')).toHaveLength(32);

      // What the server stores is the object: its header, then the padded file sealed in chunks.
      const stored = fs.readFileSync(path.join(server.uploadsDir, 'objects', value.id));
      const expectedSize = encryptedSize(padme(bytes.length), CHUNK);
      expect(stored.length, 'the stored object, padding and tags included').toBe(expectedSize);
      expect(stored.length).toBeGreaterThan(60 + bytes.length + 16 * 4);
      expect(stored.subarray(0, 4).toString('latin1')).toBe('DGUP');
      expect(stored.includes(Buffer.from(bytes.subarray(1000, 1064))), 'the stored object holds plaintext').toBe(false);
      expect(stored.includes(Buffer.from(name)), 'the stored object holds the name').toBe(false);

      // The start carries the header, the sealed list and the manage token's hash, and no list in plain.
      const requests = server.requests();
      const start = JSON.parse(requests.find((r) => r.url === '/api/v4/uploads')!.body.toString('utf8'));
      expect(Object.keys(start).sort()).toEqual(['encrypted', 'header', 'lifetimeMs', 'manageTokenHash', 'maxDownloads', 'meta', 'size']);
      expect(start).toMatchObject({ encrypted: true, size: expectedSize, maxDownloads: 1 });
      expect(Buffer.from(start.header, 'base64url').equals(stored.subarray(0, 60))).toBe(true);
      expect(start.manageTokenHash).toBe(createHash('sha256').update(Buffer.from(value.manageToken!, 'base64url')).digest('base64url'));

      // Each chunk once, in order, named by the upload's header, with a digest that matches it.
      const chunks = requests.filter((r) => r.method === 'PUT');
      expect(chunks.map((r) => r.url)).toEqual([0, 1, 2, 3].map((i) => `/api/v4/upload/chunks/${i}`));
      for (const chunk of chunks) {
        expect(chunk.headers['content-digest']).toBe(`sha-256=:${createHash('sha256').update(chunk.body).digest('base64')}:`);
        expect(chunk.headers['dropgate-upload']).toBeTruthy();
      }
      // No request holds the secret, the name, or the manage token, however it's written.
      expect(holding(server, spellings(secret)), 'requests holding the secret').toEqual([]);
      expect(holding(server, [Buffer.from(name), Buffer.from(encodeURIComponent(name))]), 'requests holding the name').toEqual([]);
      expect(holding(server, spellings(value.manageToken!)), 'requests holding the manage token').toEqual([]);
      // Nor does any URL hold the upload in progress.
      const uploadIds = new Set(chunks.map((r) => String(r.headers['dropgate-upload'])));
      expect(requests.filter((r) => [...uploadIds].some((id) => r.url.includes(id)))).toEqual([]);

      expect(await client.hosted.metadata({ id: value.id, secret })).toEqual({
        kind: 'file', id: value.id, encrypted: true, files: [{ name, size: bytes.length }], totalSize: bytes.length, transport: { secure: true },
      });
      const got = await download(client, value.id, secret);
      expect(got.value).toEqual({ filename: name, receivedBytes: bytes.length, wasEncrypted: true, transport: { secure: true } });
      expect(got.bytes.equals(Buffer.from(bytes))).toBe(true);

      // One lease, taken by the request for the bytes and released as the download ended: at a limit of 1 the upload goes.
      await goneSoon(client, value.id, secret);
      expect(routes(server).filter((route) => route.includes('lease'))).toEqual(['DELETE /api/v4/lease']);
      expect(server.storedFiles()).toEqual([]);
      expect(holding(server, spellings(secret)), 'requests holding the secret').toEqual([]);
    });
  });

  it('a server whose chunk size changed since the upload still serves it: the object records its own', async () => {
    await withServer({ UPLOAD_PRESERVE_UPLOADS: 'true' }, async (server) => {
      const before = new DropgateClient({ server: server.baseUrl });
      const bytes = fileBytes(CHUNK * 2 + 7, 3);
      const encrypted = await upload(before, new File([bytes], 'sealed.bin'), { encrypt: true });
      const plain = await upload(before, new File([bytes], 'plain.bin'), { encrypt: false });

      await server.restart({ env: { UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK * 2) } });
      const after = new DropgateClient({ server: server.baseUrl });
      expect((await after.server.info()).capabilities?.upload?.chunkSize).toBe(CHUNK * 2);

      const secret = new URL(encrypted.downloadUrl).hash.slice(1);
      expect((await download(after, encrypted.id, secret)).bytes.equals(Buffer.from(bytes))).toBe(true);
      expect((await download(after, plain.id)).bytes.equals(Buffer.from(bytes))).toBe(true);
      // And a new upload takes the new size.
      const fresh = await upload(after, new File([bytes], 'fresh.bin'), { encrypt: true });
      expect((await download(after, fresh.id, new URL(fresh.downloadUrl).hash.slice(1))).bytes.equals(Buffer.from(bytes))).toBe(true);
    });
  });

  // The limits are the server's, for everyone on it together: accounts change nothing about them.
  const signedIn = async (server: Server, accounts: boolean) => {
    if (!accounts) return new DropgateClient({ server: server.baseUrl });
    const { token } = await join(server, { name: 'Sam' }) as { token: string };
    return new DropgateClient({ server: server.baseUrl, auth: () => ({ token }) });
  };
  const EITHER_WAY = [{ how: 'accounts off', accounts: false }, { how: 'accounts on', accounts: true }];

  it.each(EITHER_WAY)("checks the server's limit against the stored size: padding is clamped to it, and a file too large unpadded is refused before it starts, with $how", async ({ accounts }) => {
    await withServer({ UPLOAD_MAX_FILE_SIZE_MB: '1', ENABLE_ACCOUNTS: String(accounts) }, async (server) => {
      const client = await signedIn(server, accounts);
      // Padmé would take this past 1 MiB stored, so the padding stops at exactly 1 MiB.
      const near = 1_040_000;
      expect(encryptedSize(padme(near), CHUNK)).toBeGreaterThan(MiB);
      const bytes = fileBytes(near, 4);
      const value = await upload(client, new File([bytes], 'near.bin'), { encrypt: true });
      expect(fs.statSync(path.join(server.uploadsDir, 'objects', value.id)).size).toBe(MiB);
      expect(encryptedSize(paddedLength(near, CHUNK, MiB), CHUNK)).toBe(MiB);
      expect((await download(client, value.id, new URL(value.downloadUrl).hash.slice(1))).bytes.equals(Buffer.from(bytes))).toBe(true);

      // The most that fits encrypted: 1 MiB less the header and a tag per chunk. One byte more doesn't.
      const most = MiB - 60 - 16 * 16;
      expect(encryptedSize(most, CHUNK)).toBe(MiB);
      const fits = await upload(client, new File([fileBytes(most, 5)], 'most.bin'), { encrypt: true });
      expect(fs.statSync(path.join(server.uploadsDir, 'objects', fits.id)).size).toBe(MiB);
      const starts = () => routes(server).filter((route) => route === 'POST /api/v4/uploads').length;
      const started = starts();
      const over = await client.hosted.upload({ files: new File([new Uint8Array(most + 1)], 'over.bin'), lifetimeMs: 60_000, encrypt: true }).result;
      expect(over.status === 'failed' && over.error.code).toBe('FILE_TOO_LARGE');
      expect(starts(), 'uploads started for a file too large').toBe(started);

      // Unencrypted, the limit is the file's own size.
      expect((await upload(client, new File([new Uint8Array(MiB)], 'exact.bin'), { encrypt: false })).id).toMatch(UPLOAD_ID);
      const plainOver = await client.hosted.upload({ files: new File([new Uint8Array(MiB + 1)], 'over.bin'), lifetimeMs: 60_000, encrypt: false }).result;
      expect(plainOver.status === 'failed' && plainOver.error.code).toBe('FILE_TOO_LARGE');
    });
  });

  it.each(EITHER_WAY)("counts the stored, padded size against the server's storage, with $how", async ({ accounts }) => {
    // Room for the file's 1,040,000 bytes and its tags, but not for its padding.
    await withServer({ UPLOAD_MAX_FILE_SIZE_MB: '0', UPLOAD_MAX_STORAGE_GB: '0.00097', ENABLE_ACCOUNTS: String(accounts) }, async (server) => {
      const client = await signedIn(server, accounts);
      const room = Math.floor(0.00097 * 1024 ** 3);
      const near = 1_040_000;
      expect(encryptedSize(near, CHUNK)).toBeLessThan(room);
      expect(encryptedSize(padme(near), CHUNK)).toBeGreaterThan(room);
      const outcome = await client.hosted.upload({ files: new File([new Uint8Array(near)], 'near.bin'), lifetimeMs: 60_000, encrypt: true }).result;
      expect(outcome.status === 'failed' && outcome.error).toMatchObject({ code: 'SERVER_FULL', status: 507 });
      // Unencrypted, it isn't padded, and fits.
      expect((await upload(client, new File([new Uint8Array(near)], 'near.bin'), { encrypt: false })).id).toMatch(UPLOAD_ID);
      // What one person stores is room nobody else has.
      const other = await signedIn(server, accounts);
      const late = await other.hosted.upload({ files: new File([new Uint8Array(CHUNK)], 'late.bin'), lifetimeMs: 60_000, encrypt: false }).result;
      expect(late.status === 'failed' && late.error).toMatchObject({ code: 'SERVER_FULL', status: 507 });
    });
  });
});

/** A copy of `body` that gives its first `bytes` bytes, then drops as a lost connection does. */
function cutAfter(body: ReadableStream<Uint8Array>, bytes: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let left = bytes;
  return new ReadableStream({
    async pull(controller) {
      if (left <= 0) {
        // The connection goes: the server's answer is never read to its end.
        await reader.cancel().catch(() => {});
        controller.error(new TypeError('terminated'));
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      const part = value.subarray(0, left);
      left -= part.byteLength;
      controller.enqueue(part);
    },
  });
}

/** Numbers from a seed, the same every run, so a failure can be run again. */
const seeded = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) >>> 0;
  return seed / 2 ** 32;
};

/** The content requests the server got, as their Range, If-Range and lease. */
const contentRequests = (requests: ReturnType<Server['requests']>) => requests
  .filter((r) => r.method === 'GET' && /^\/api\/v4\/objects\/[^/]+\/content$/.test(r.url))
  .map((r) => ({ range: r.headers.range, ifRange: r.headers['if-range'], lease: r.headers['dropgate-lease'] }));

describe('A download\'s requests, against the real server', { timeout: 60_000 }, () => {
  it('asks once before its bytes come, the request for them taking the lease, and resolves without waiting for the release', async () => {
    await withServer({}, async (server) => {
      const uploader = new DropgateClient({ server: server.baseUrl });
      const bytes = fileBytes(CHUNK * 2 + 77, 30);
      for (const encrypt of [true, false]) {
        const value = await upload(uploader, new File([bytes], 'quick.bin'), { encrypt, maxDownloads: 1 });
        const secret = encrypt ? new URL(value.downloadUrl).hash.slice(1) : undefined;
        const client = new DropgateClient({ server: server.baseUrl });
        await client.server.info();
        // The release is held back, unsent, until the test lets it go.
        let sendRelease!: () => void;
        const releaseHeld = new Promise<void>((resolve) => { sendRelease = resolve; });
        const fetchFn: typeof fetch = async (input, init = {}) => {
          if (init.method === 'DELETE' && String(input).endsWith('/api/v4/lease')) await releaseHeld;
          return fetch(input, init);
        };
        const before = server.requests().length;
        const { sink, bytes: got } = keeping();
        const outcome = await new DropgateClient({ server: server.baseUrl, fetchFn }).hosted.download({ id: value.id, secret, sink }).result;
        expect(outcome.status, `encrypted: ${encrypt}`).toBe('completed');
        expect(got().equals(Buffer.from(bytes)), `encrypted: ${encrypt}: byte for byte`).toBe(true);

        const sent = () => routes(server).slice(before).filter((route) => route !== 'GET /api/info');
        expect(sent(), `encrypted: ${encrypt}: the metadata, then the bytes; resolved with its release unsent`)
          .toEqual([`GET /api/v4/objects/${value.id}`, `GET /api/v4/objects/${value.id}/content`]);
        expect(contentRequests(server.requests().slice(before))[0].lease, 'asked with no lease').toBe(undefined);
        expect(server.storedFiles(), 'still there until the release').toEqual([`objects/${value.id}`]);

        sendRelease();
        await goneSoon(uploader, value.id, secret);
        // Then the release, and only the waiting's own metadata checks, which the server's log may hold before or after it.
        expect(sent().slice(0, 2)).toEqual([`GET /api/v4/objects/${value.id}`, `GET /api/v4/objects/${value.id}/content`]);
        expect(sent().slice(2).filter((route) => route !== `GET /api/v4/objects/${value.id}`)).toEqual(['DELETE /api/v4/lease']);
        const released = server.requests().slice(before).find((r) => r.method === 'DELETE' && r.url === '/api/v4/lease')!;
        expect(released.headers['dropgate-lease']).toMatch(/^[A-Za-z0-9_-]{43}$/);
      }
    });
  });
});

describe('A download over the receive limit, on a page with no secure context, against the real server', { timeout: 60_000 }, () => {
  /** A client made where `isSecureContext` is false, its limit `limit`, every request it makes written down. */
  const insecurePageClient = (server: Server, limit: number) => {
    const asked: string[] = [];
    const fetchFn: typeof fetch = async (input, init = {}) => {
      asked.push(`${init.method ?? 'GET'} ${new URL(String(input)).pathname}`);
      return fetch(input, init);
    };
    vi.stubGlobal('isSecureContext', false);
    try {
      return { client: new DropgateClient({ server: server.baseUrl, fetchFn, insecureReceiveLimit: limit }), asked };
    } finally {
      vi.unstubAllGlobals();
    }
  };
  /** A sink that fails the test if it's ever opened or written. */
  const untouched = () => {
    const touched: string[] = [];
    const sink: DownloadSink = { write: () => { touched.push('write'); }, close: () => { touched.push('close'); }, abort: () => { touched.push('abort'); } };
    return { sink, touched };
  };

  it('is refused from the metadata, RECEIVE_TOO_LARGE in its words: no content request, no lease, no sink', async () => {
    await withServer({}, async (server) => {
      const uploader = new DropgateClient({ server: server.baseUrl });
      const bytes = fileBytes(CHUNK + 1, 40);
      for (const encrypt of [true, false]) {
        const value = await upload(uploader, new File([bytes], 'big.bin'), { encrypt });
        const secret = encrypt ? new URL(value.downloadUrl).hash.slice(1) : undefined;
        const { client, asked } = insecurePageClient(server, CHUNK);
        expect(client.receiveLimit).toBe(CHUNK);
        const before = server.requests().length;
        const { sink, touched } = untouched();
        const outcome = await client.hosted.download({ id: value.id, secret, sink }).result;
        expect(outcome.status === 'failed' && outcome.error, `encrypted: ${encrypt}`).toMatchObject({
          code: 'RECEIVE_TOO_LARGE', origin: 'local', retryable: false, message: 'Without HTTPS, a browser can take up to 1 GB.',
          details: { limit: CHUNK }, transport: { secure: true },
        });
        expect(asked, `encrypted: ${encrypt}: the info and the metadata, nothing else`).toEqual(['GET /api/info', `GET /api/v4/objects/${value.id}`]);
        expect(routes(server).slice(before), `encrypted: ${encrypt}: the server saw the same`).toEqual(['GET /api/info', `GET /api/v4/objects/${value.id}`]);
        expect(touched, `encrypted: ${encrypt}`).toEqual([]);
      }
    });
  });

  it("counts each hand-over's own files: a bundle's ZIP over it refused, one of its files under it downloaded, an opened upload's downloads the same", async () => {
    await withServer({ UPLOAD_MAX_FILE_DOWNLOADS: '0' }, async (server) => {
      const uploader = new DropgateClient({ server: server.baseUrl });
      const first = fileBytes(CHUNK, 41);
      const second = fileBytes(CHUNK + 5, 42);
      const outcome = await uploader.hosted.upload({ files: [new File([first], 'a.bin'), new File([second], 'b.bin')], lifetimeMs: 60 * 60 * 1000, maxDownloads: 0 }).result;
      if (outcome.status !== 'completed') throw new Error('The upload failed.');
      const { id } = outcome.value;
      const secret = new URL(outcome.value.downloadUrl).hash.slice(1);
      const total = first.byteLength + second.byteLength;

      // Both files as one ZIP: refused one byte under their total, from the metadata alone.
      const under = insecurePageClient(server, total - 1);
      const zip = untouched();
      const refused = await under.client.hosted.download({ id, secret, sink: zip.sink, asZip: true }).result;
      expect(refused.status === 'failed' && refused.error.code).toBe('RECEIVE_TOO_LARGE');
      expect(under.asked.filter((route) => route.includes('/content') || route.includes('/lease'))).toEqual([]);
      expect(zip.touched).toEqual([]);
      // The first file alone fits.
      const got = keeping();
      const one = await under.client.hosted.download({ id, secret, files: [0], sink: got.sink }).result;
      expect(one.status).toBe('completed');
      expect(got.bytes().equals(Buffer.from(first))).toBe(true);

      // An opened upload: the second file alone is over a limit of the first's size, and refused before any content request.
      const tight = insecurePageClient(server, first.byteLength);
      const opened = await tight.client.hosted.open({ id, secret });
      const before = tight.asked.length;
      const secondSink = untouched();
      const over = await opened.download({ files: [1], sink: secondSink.sink }).result;
      expect(over.status === 'failed' && over.error).toMatchObject({ code: 'RECEIVE_TOO_LARGE', transport: { secure: true } });
      expect(tight.asked.slice(before)).toEqual([]);
      expect(secondSink.touched).toEqual([]);
      const kept = keeping();
      expect((await opened.download({ files: [0], sink: kept.sink }).result).status).toBe('completed');
      expect(kept.bytes().equals(Buffer.from(first))).toBe(true);
      await opened.close();

      // At exactly the total, the ZIP is taken.
      const exact = insecurePageClient(server, total);
      const whole = keeping();
      expect((await exact.client.hosted.download({ id, secret, sink: whole.sink, asZip: true }).result).status).toBe('completed');
    });
  });
});

describe('Retries and reconnecting downloads, against the real server', { timeout: 60_000 }, () => {
  it('a chunk that gets a 500, a reset, a 429 with Retry-After, no answer in time, or an answer lost on the way back is sent again, the same sealed bytes, and the upload completes intact', async () => {
    await withServer({}, async (server) => {
      const faults = ['500', 'reset', '429', 'no answer', 'answer lost'];
      const fetchFn: typeof fetch = async (input, init = {}) => {
        const fault = init.method === 'PUT' ? faults.shift() : undefined;
        if (fault === '500') return new Response(JSON.stringify({ code: 'SERVER_ERROR', error: 'Something went wrong on the server.' }), { status: 500 });
        if (fault === 'reset') throw new TypeError('fetch failed');
        if (fault === '429') return new Response(JSON.stringify({ code: 'RATE_LIMITED', error: 'Too many requests.' }), { status: 429, headers: { 'Retry-After': '1' } });
        if (fault === 'no answer') {
          return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
        }
        if (fault === 'answer lost') {
          await (await fetch(input, init)).text();
          throw new TypeError('terminated');
        }
        return fetch(input, init);
      };
      const client = new DropgateClient({ server: server.baseUrl, fetchFn });
      const bytes = fileBytes(CHUNK * 2 + 999, 11);
      const started = Date.now();
      const outcome = await client.hosted.upload({
        files: new File([bytes], 'retried.bin'), lifetimeMs: 60 * 60 * 1000, encrypt: true,
        timeouts: { chunkMs: 500 }, retry: { backoffMs: 10 },
      }).result;
      if (outcome.status !== 'completed') throw outcome.status === 'failed' ? outcome.error : new Error('Cancelled.');
      expect(Date.now() - started, "the 429's Retry-After was waited").toBeGreaterThanOrEqual(1000);

      // The server got chunk 0 twice (its answer was lost the first time), the same bytes both times, then the rest once.
      const puts = server.requests().filter((r) => r.method === 'PUT');
      expect(puts.map((r) => r.url)).toEqual(['/api/v4/upload/chunks/0', '/api/v4/upload/chunks/0', '/api/v4/upload/chunks/1', '/api/v4/upload/chunks/2']);
      expect(puts[1].body.equals(puts[0].body)).toBe(true);
      expect(puts[1].headers['content-digest']).toBe(puts[0].headers['content-digest']);

      const got = await download(new DropgateClient({ server: server.baseUrl }), outcome.value.id, new URL(outcome.value.downloadUrl).hash.slice(1));
      expect(got.bytes.equals(Buffer.from(bytes))).toBe(true);
    });
  });

  it('a download cut off at random places continues with Range under the same lease, is byte for byte, and counts once, encrypted or not', async () => {
    await withServer({ UPLOAD_MAX_FILE_DOWNLOADS: '2' }, async (server) => {
      const uploader = new DropgateClient({ server: server.baseUrl });
      const bytes = fileBytes(CHUNK * 5 + 4321, 12);
      const random = seeded(7);
      for (const encrypt of [true, false]) {
        const value = await upload(uploader, new File([bytes], 'cut.bin'), { encrypt, maxDownloads: 2 });
        const secret = encrypt ? new URL(value.downloadUrl).hash.slice(1) : undefined;
        const before = server.requests().length;
        const cuts = Array.from({ length: 4 }, () => Math.floor(random() * CHUNK));
        const fetchFn: typeof fetch = async (input, init = {}) => {
          const res = await fetch(input, init);
          const cut = String(input).endsWith('/content') ? cuts.shift() : undefined;
          return cut === undefined || !res.body ? res : new Response(cutAfter(res.body, cut), { status: res.status, headers: res.headers });
        };
        const { sink, bytes: got } = keeping();
        const outcome = await new DropgateClient({ server: server.baseUrl, fetchFn }).hosted.download({ id: value.id, secret, sink, retry: { backoffMs: 10 } }).result;
        expect(outcome.status, `encrypted: ${encrypt}`).toBe('completed');
        expect(got().equals(Buffer.from(bytes)), `encrypted: ${encrypt}: byte for byte`).toBe(true);

        const asked = contentRequests(server.requests().slice(before));
        expect(asked.length, `encrypted: ${encrypt}`).toBe(5);
        expect(asked[0].lease, 'the first takes it').toBe(undefined);
        expect(new Set(asked.slice(1).map((a) => a.lease)).size, 'one lease').toBe(1);
        const leases = () => server.requests().slice(before).filter((r) => r.url.endsWith('/leases') || r.url === '/api/v4/lease');
        await expect.poll(() => leases().map((r) => r.method), { message: 'released once' }).toEqual(['DELETE']);
        expect(leases()[0].headers['dropgate-lease']).toBe(asked[1].lease);
        for (const { range, ifRange } of asked.filter((a) => a.range !== undefined)) {
          expect(ifRange).toBe(`"${value.id}"`);
          const from = Number(/^bytes=(\d+)-$/.exec(String(range))![1]);
          // Encrypted, from a whole chunk; unencrypted, from the next byte.
          if (encrypt) expect((from - 60) % (CHUNK + 16), `${range}`).toBe(0);
        }

        // It counted once: one more download is allowed, and then the upload is gone.
        expect((await download(uploader, value.id, secret)).bytes.equals(Buffer.from(bytes))).toBe(true);
        await goneSoon(uploader, value.id, secret);
      }
    });
  });

  it("refuses to append the whole upload the server sends when a resumed download's If-Range doesn't match", async () => {
    await withServer({}, async (server) => {
      const uploader = new DropgateClient({ server: server.baseUrl });
      const bytes = fileBytes(CHUNK * 3 + 10, 13);
      const value = await upload(uploader, new File([bytes], 'changed.bin'), { encrypt: true });
      let first = true;
      const fetchFn: typeof fetch = async (input, init = {}) => {
        const headers = new Headers(init.headers);
        // As if the upload had changed since the download started.
        if (headers.has('If-Range')) headers.set('If-Range', '"another upload"');
        const res = await fetch(input, { ...init, headers });
        if (!String(input).endsWith('/content') || !first) return res;
        first = false;
        return new Response(cutAfter(res.body!, 60 + (CHUNK + 16) + 100), { status: res.status, headers: res.headers });
      };
      const { sink, bytes: got } = keeping();
      const aborted: unknown[] = [];
      const outcome = await new DropgateClient({ server: server.baseUrl, fetchFn }).hosted.download({
        id: value.id, secret: new URL(value.downloadUrl).hash.slice(1), sink: { ...sink, abort: (reason) => { aborted.push(reason); } }, retry: { backoffMs: 10 },
      }).result;
      expect(outcome.status === 'failed' && outcome.error.code).toBe('INTEGRITY_FAILED');
      expect(got().equals(Buffer.from(bytes.subarray(0, CHUNK))), 'only the chunk before the cut').toBe(true);
      expect(aborted).toHaveLength(1);
      expect(contentRequests(server.requests()).map((a) => a.ifRange)).toEqual([undefined, '"another upload"']);
    });
  });
});

describe("The uploader's delete, against the real server", { timeout: 60_000 }, () => {
  it('deletes the upload with its manage token, sent only in Dropgate-Manage-Token: its details and bytes are gone, and a download under way stops', async () => {
    await withServer({}, async (server) => {
      const client = new DropgateClient({ server: server.baseUrl });
      // Large enough that the server is still sending when the delete comes.
      const bytes = fileBytes(8 * MiB, 14);
      const value = await upload(client, new File([bytes], 'to delete.bin'), { encrypt: true, maxDownloads: 0 });
      const secret = new URL(value.downloadUrl).hash.slice(1);
      const token = value.manageToken!;

      // A token that isn't the upload's deletes nothing.
      const wrong = Buffer.alloc(32, 1).toString('base64url');
      await expect(client.hosted.delete({ id: value.id, manageToken: wrong })).rejects.toMatchObject({ code: 'REQUEST_REJECTED', status: 403 });
      expect(server.storedFiles()).toEqual([`objects/${value.id}`]);

      // A download under way, held at its first write.
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      let writes = 0;
      const downloading = client.hosted.download({
        id: value.id, secret, retry: { backoffMs: 10 },
        sink: { write: async () => { if (writes++ === 0) await held; }, close: () => {} },
      });
      await expect.poll(() => writes).toBe(1);

      await expect(client.hosted.delete({ id: value.id, manageToken: token })).resolves.toBeUndefined();
      release();
      const stopped = await downloading.result;
      expect(stopped.status === 'failed' && stopped.error.code, 'the download under way').toBe('NOT_FOUND');

      expect(server.storedFiles()).toEqual([]);
      await expect(client.hosted.metadata({ id: value.id, secret })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const content = await fetch(`${server.baseUrl}/api/v4/objects/${value.id}/leases`, { method: 'POST' });
      expect(content.status, 'a new lease').toBe(404);
      await expect(client.hosted.delete({ id: value.id, manageToken: token })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

      // The token went in its header, in the deletes, and nowhere else.
      const withToken = holding(server, spellings(token));
      expect(withToken).toEqual([`DELETE /api/v4/objects/${value.id}`, `DELETE /api/v4/objects/${value.id}`]);
      for (const request of server.requests().filter((r) => r.method === 'DELETE' && r.url.startsWith('/api/v4/objects/'))) {
        expect(request.url.includes(token)).toBe(false);
        expect(request.headers.authorization).toBeUndefined();
      }
    });
  });
});

describe('Several files on Dropgate 4, against the real server', { timeout: 90_000 }, () => {
  /** Three files, as File objects, with names the server must never see when they're encrypted. */
  const three = (sizes: number[], seed: number) => sizes.map((size, i) => ({
    name: ['Holiday plans – été.pdf', 'budget 2026.xlsx', 'Sam passport scan.png'][i],
    bytes: fileBytes(size, seed + i),
  }));
  const asFiles = (files: Array<{ name: string; bytes: Uint8Array }>) => files.map((f) => new File([f.bytes], f.name));

  const uploadAll = async (client: DropgateClient, files: File[], opts: { encrypt: boolean; maxDownloads?: number }): Promise<UploadResult> => {
    const outcome = await client.hosted.upload({ files, lifetimeMs: 60 * 60 * 1000, ...opts }).result;
    if (outcome.status !== 'completed') throw outcome.status === 'failed' ? outcome.error : new Error('The upload was cancelled.');
    return outcome.value;
  };

  it('encrypted: one start, one object and one record, with no file name, count or size of a file reaching the server; its manage token deletes it', async () => {
    await withServer({ UPLOAD_PRESERVE_UPLOADS: 'true', LOG_LEVEL: 'DEBUG' }, async (server) => {
      const client = new DropgateClient({ server: server.baseUrl });
      const files = three([CHUNK + 10, 3000, CHUNK * 2 + 7], 20);
      const value = await uploadAll(client, asFiles(files), { encrypt: true });
      const secret = new URL(value.downloadUrl).hash.slice(1);

      // One link, of the same shape as a single file's.
      expect(value.downloadUrl).toBe(`${server.baseUrl}/${value.id}#${secret}`);
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(value.files).toEqual(files.map((f) => ({ name: f.name, size: f.bytes.length })));
      expect(routes(server).filter((route) => route === 'POST /api/v4/uploads'), 'one start').toHaveLength(1);
      expect(routes(server).some((route) => route.startsWith('POST /upload/')), "Dropgate 3's routes").toBe(false);

      // Nothing of a name, the secret or the manage token went in any request.
      const names = files.flatMap((f) => [Buffer.from(f.name), Buffer.from(encodeURIComponent(f.name))]);
      expect(holding(server, [...names, ...spellings(secret), ...spellings(value.manageToken)])).toEqual([]);
      const start = JSON.parse(server.requests().find((r) => r.url === '/api/v4/uploads')!.body.toString());
      expect(Object.keys(start).sort()).toEqual(['encrypted', 'header', 'lifetimeMs', 'manageTokenHash', 'meta', 'size']);
      expect(start.size, 'the whole object, padded').toBe(encryptedSize(paddedLength(CHUNK * 3 + 3017, CHUNK, 100 * MiB), CHUNK));

      // One stored object, one record: its sealed list, and no file's name, count or size.
      expect(server.storedFiles()).toEqual([`objects/${value.id}`]);
      const records = server.records('objects.sqlite');
      expect(records.map((r) => r.id)).toEqual([value.id]);
      const allowed = ['downloadCount', 'encrypted', 'expiresAt', 'manageTokenHash', 'maxDownloads', 'meta', 'size'];
      expect(Object.keys(records[0].value).filter((key) => !allowed.includes(key)), 'fields beyond the allowlist').toEqual([]);
      expect(records[0].value.files, 'a list of files the server can read').toBeUndefined();
      expect(Buffer.from(records[0].value.meta, 'base64url').length, 'the sealed list, in its 4 KiB bucket').toBe(12 + 4096 + 16);
      const kept = JSON.stringify(records);
      for (const f of files) expect(kept.includes(f.name) || kept.includes(String(f.bytes.length)), f.name).toBe(false);

      // Its log lines give sizes alone: no name, and not how many files.
      const output = server.output.stdout + server.output.stderr;
      expect(output).toMatch(/Upload started\./);
      for (const f of files) expect(output.includes(f.name), f.name).toBe(false);
      expect(output).not.toMatch(/\b3 files?\b|\(3\)|files: 3/);

      // Read back with the secret: the files, as one upload of several.
      expect(await client.hosted.metadata({ id: value.id, secret })).toEqual({
        kind: 'bundle', id: value.id, encrypted: true, files: value.files, totalSize: CHUNK * 3 + 3017, transport: { secure: true },
      });

      // The manage token, as a single file's does, deletes it at once.
      await client.hosted.delete({ id: value.id, manageToken: value.manageToken });
      expect(server.storedFiles()).toEqual([]);
      await expect(client.hosted.metadata({ id: value.id, secret })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  it("a file of several downloads by one Range of its own chunks, never a chunk of padding alone, byte for byte; all of them as a ZIP read whole", async () => {
    await withServer({ UPLOAD_MAX_FILE_DOWNLOADS: '0' }, async (server) => {
      const uploader = new DropgateClient({ server: server.baseUrl });
      // 4 MiB and a byte altogether, so Padme pads past the last file's chunk with a chunk of padding alone.
      const files = three([10, 4 * MiB - 10 - (CHUNK + 5) + 1, CHUNK + 5], 30);
      const total = 4 * MiB + 1;
      for (const encrypt of [true, false]) {
        const value = await uploadAll(uploader, asFiles(files), { encrypt, maxDownloads: 0 });
        const secret = encrypt ? new URL(value.downloadUrl).hash.slice(1) : undefined;
        const { size } = JSON.parse(server.requests().filter((r) => r.url === '/api/v4/uploads').at(-1)!.body.toString());
        const layout = encrypt ? ObjectLayout.fromStoredSize(size, CHUNK) : null;
        if (layout) expect((layout.chunkCount - 1) * CHUNK, 'a last chunk of padding alone').toBeGreaterThanOrEqual(total);
        const offsets = [0, files[0].bytes.length, files[0].bytes.length + files[1].bytes.length];
        // What a file's download asks for: its chunks' stored bytes encrypted, its own bytes not.
        const asked = (index: number) => {
          const start = offsets[index];
          const end = start + files[index].bytes.length;
          if (!layout) return end === total ? `bytes=${start}-` : `bytes=${start}-${end - 1}`;
          const run = layout.range(Math.floor(start / CHUNK), Math.floor((end - 1) / CHUNK));
          return run.end === layout.storedSize ? `bytes=${run.start}-` : `bytes=${run.start}-${run.end - 1}`;
        };

        for (let index = 0; index < 3; index++) {
          const before = server.requests().length;
          const { sink, bytes } = keeping();
          const outcome = await uploader.hosted.download({ id: value.id, secret, files: [index], sink }).result;
          expect(outcome.status, `encrypted: ${encrypt}, file ${index}`).toBe('completed');
          expect(bytes().equals(Buffer.from(files[index].bytes)), `encrypted: ${encrypt}, file ${index}`).toBe(true);
          expect(contentRequests(server.requests().slice(before)).map((r) => r.range), `encrypted: ${encrypt}, file ${index}`).toEqual([asked(index)]);
        }
        if (layout) {
          const padding = layout.range(layout.chunkCount - 1).start;
          for (const { range } of contentRequests(server.requests())) {
            const last = /^bytes=\d+-(\d*)$/.exec(String(range))![1];
            if (last !== '') expect(Number(last), `${range}`).toBeLessThan(padding);
          }
        }

        // All of them as a ZIP: the whole upload, read to its last chunk, and every member intact.
        const before = server.requests().length;
        const { sink, bytes } = keeping();
        const zipped = await uploader.hosted.download({ id: value.id, secret, asZip: true, sink }).result;
        expect(zipped.status, `encrypted: ${encrypt}, the ZIP`).toBe('completed');
        expect(contentRequests(server.requests().slice(before)).map((r) => r.range)).toEqual([undefined]);
        const zip = readZip([{ bytes: new Uint8Array(bytes()) }]);
        expect(zip.entries.map((entry) => entry.name)).toEqual(files.map((f) => f.name));
        zip.entries.forEach((entry, i) => expect(Buffer.from(zip.bytesOf(entry)).equals(Buffer.from(files[i].bytes)), entry.name).toBe(true));
      }
    });
  });

  it('an opened upload counts once however many downloads it makes; at a limit of 1, another waits while it is open, then finds the upload gone once it closes', async () => {
    await withServer({}, async (server) => {
      const uploader = new DropgateClient({ server: server.baseUrl });
      const files = three([100, CHUNK + 1, 200], 40);
      for (const encrypt of [true, false]) {
        const value = await uploadAll(uploader, asFiles(files), { encrypt, maxDownloads: 1 });
        const secret = encrypt ? new URL(value.downloadUrl).hash.slice(1) : undefined;
        const before = server.requests().length;
        const leaseRoutes = () => routes(server).slice(before).filter((route) => route.endsWith('/leases') || route === 'DELETE /api/v4/lease');

        // A page opened and closed with no download counts nothing.
        const idle = await new DropgateClient({ server: server.baseUrl }).hosted.open({ id: value.id, secret });
        await idle.close();
        expect(leaseRoutes(), 'a page opened and closed').toEqual([]);

        // One page: each file, then the ZIP, under one lease.
        const page = await new DropgateClient({ server: server.baseUrl }).hosted.open({ id: value.id, secret });
        for (let index = 0; index < 3; index++) {
          const { sink, bytes } = keeping();
          expect((await page.download({ files: [index], sink }).result).status).toBe('completed');
          expect(bytes().equals(Buffer.from(files[index].bytes))).toBe(true);
        }
        expect((await page.download({ asZip: true, sink: keeping().sink }).result).status).toBe('completed');
        expect(leaseRoutes(), 'none taken first, none released while open').toEqual([]);
        const leases = contentRequests(server.requests().slice(before)).map((a) => a.lease);
        expect(leases[0], 'the first request takes it').toBe(undefined);
        expect(new Set(leases.slice(1)).size, 'one lease for four downloads').toBe(1);

        // A second page waits while the first is open: its one place is taken.
        const second = await new DropgateClient({ server: server.baseUrl }).hosted.open({ id: value.id, secret });
        const waiting = second.download({ files: [0], sink: keeping().sink });
        await expect.poll(() => waiting.snapshot.text, { timeout: 10_000 }).toBe('Someone is downloading this right now.');
        expect(waiting.snapshot.status).toBe('downloading');

        // The first page closes: its one download counts, and at the limit the whole upload goes.
        await page.close();
        expect(server.storedFiles()).toEqual([]);
        const outcome = await waiting.result;
        expect(outcome.status === 'failed' && outcome.error.code, `encrypted: ${encrypt}`).toBe('NOT_FOUND');
        await second.close();
        await expect(uploader.hosted.metadata({ id: value.id, secret })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      }
    });
  });
});

/**
 * A fetch that sends chunk 1's first try with only its first kilobyte, then
 * holds it there, unfinished, until it's aborted: a chunk in flight. Gives the
 * bytes core meant to send, and settles `arrived` once the server has it open.
 */
function holdingChunkOne() {
  let holding = true;
  let opened!: () => void;
  const arrived = new Promise<void>((resolve) => { opened = resolve; });
  const meant: Uint8Array[] = [];
  const fetchFn: typeof fetch = async (input, init = {}) => {
    if (!holding || init.method !== 'PUT' || !String(input).endsWith('/chunks/1')) return fetch(input, init);
    holding = false;
    const all = new Uint8Array(await (init.body as Blob).arrayBuffer());
    meant.push(all);
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(all.slice(0, 1000)); } });
    const sent = fetch(input, { ...init, body, duplex: 'half' } as RequestInit);
    setTimeout(opened, 300);
    return sent;
  };
  return { fetchFn, arrived, meant };
}

/**
 * A response body that gives the first `bytes` of `body`, then nothing more
 * until it's cancelled, which closes the connection under it.
 */
function stallAfter(body: ReadableStream<Uint8Array>, bytes: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let left = bytes;
  return new ReadableStream({
    async pull(controller) {
      if (left <= 0) return new Promise<void>(() => { });
      const { done, value } = await reader.read();
      if (done) return controller.close();
      const part = value.subarray(0, left);
      left -= part.byteLength;
      controller.enqueue(part);
      return undefined;
    },
    cancel() {
      reader.cancel().catch(() => { });
    },
  });
}

/** The routes a run of requests asked for, as `METHOD /path`, the upload and lease routes only. */
const pauseRoutes = (requests: ReturnType<Server['requests']>) => requests
  .map((r) => `${r.method} ${new URL(r.url, 'http://server').pathname}`)
  .filter((route) => /\/api\/v4\/(upload|lease|objects\/[^/]+\/(leases|content))/.test(route));

describe('Pausing and resuming, against the real server', { timeout: 60_000 }, () => {
  it("an upload paused with a chunk in flight is held by the server, then resumed from the chunks it holds: that chunk goes again as it was, and the object is byte for byte", async () => {
    await withServer({}, async (server) => {
      const { fetchFn, arrived, meant } = holdingChunkOne();
      const client = new DropgateClient({ server: server.baseUrl, fetchFn });
      const bytes = fileBytes(CHUNK * 3 + 777, 21);
      const upload = client.hosted.upload({ files: new File([bytes], 'paused.bin'), lifetimeMs: 60 * 60 * 1000, encrypt: true });
      await arrived;
      const asked = Date.now();
      await upload.pause();
      expect(upload.snapshot).toMatchObject({ status: 'paused', pausedBy: 'self', canPause: true });
      // The server's default pause length, 60 minutes.
      expect(Math.abs(upload.snapshot.deadline! - (asked + 60 * 60_000))).toBeLessThan(5000);

      // What the server says it holds while paused: chunk 0 only, the one in flight never finished.
      const uploadId = server.requests().find((r) => r.url === '/api/v4/upload/pause')!.headers['dropgate-upload'] as string;
      const status = await (await fetch(`${server.baseUrl}/api/v4/upload`, { headers: { 'Dropgate-Upload': uploadId } })).json();
      expect(status).toMatchObject({ chunks: 4, received: [[0, 0]], paused: true });
      expect(Math.abs(status.deadline - upload.snapshot.deadline!), "the snapshot's deadline is the server's").toBeLessThan(5000);
      expect(server.tempFiles()).toEqual([uploadId]);

      await upload.resume();
      const outcome = await upload.result;
      if (outcome.status !== 'completed') throw outcome.status === 'failed' ? outcome.error : new Error('Cancelled.');

      const requests = server.requests();
      expect(pauseRoutes(requests)).toEqual([
        'POST /api/v4/uploads', 'PUT /api/v4/upload/chunks/0', 'PUT /api/v4/upload/chunks/1', 'POST /api/v4/upload/pause',
        'GET /api/v4/upload', 'POST /api/v4/upload/resume',
        'PUT /api/v4/upload/chunks/1', 'PUT /api/v4/upload/chunks/2', 'PUT /api/v4/upload/chunks/3', 'POST /api/v4/upload/complete',
      ]);
      const ones = requests.filter((r) => r.url === '/api/v4/upload/chunks/1');
      expect(ones[0].body.length, 'the first try never finished').toBe(1000);
      expect(ones[1].body.equals(Buffer.from(meant[0])), 'sent again as it was sealed').toBe(true);

      const got = await download(new DropgateClient({ server: server.baseUrl }), outcome.value.id, new URL(outcome.value.downloadUrl).hash.slice(1));
      expect(got.bytes.equals(Buffer.from(bytes))).toBe(true);
    });
  });

  it("an upload paused before its first chunk reached the server isn't held, and its snapshot keeps the server's deadline; after chunks a pause holds it, and pausing again with none since moves nothing", async () => {
    await withServer({}, async (server) => {
      // The first try at chunk 0, and at chunk 2, each send 1,000 bytes and no more: the pause stops them.
      const arrivals = new Map<number, () => void>();
      const arrived = (index: number) => new Promise<void>((resolve) => arrivals.set(index, resolve));
      const toArrive = [arrived(0), arrived(2)];
      const fetchFn: typeof fetch = async (input, init = {}) => {
        const index = init.method === 'PUT' ? Number(/\/chunks\/(\d+)$/.exec(String(input))?.[1]) : NaN;
        const opened = arrivals.get(index);
        if (!opened) return fetch(input, init);
        arrivals.delete(index);
        const all = new Uint8Array(await (init.body as Blob).arrayBuffer());
        const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(all.slice(0, 1000)); } });
        const sent = fetch(input, { ...init, body, duplex: 'half' } as RequestInit);
        setTimeout(opened, 300);
        return sent;
      };
      const bytes = fileBytes(CHUNK * 3 + 777, 24);
      const started = Date.now();
      const upload = new DropgateClient({ server: server.baseUrl, fetchFn }).hosted.upload({
        files: new File([bytes], 'early.bin'), lifetimeMs: 60 * 60 * 1000, encrypt: true,
      });
      await toArrive[0];
      await upload.pause();
      expect(upload.snapshot).toMatchObject({ status: 'paused', pausedBy: 'self' });
      // The server keeps it to 5 minutes from its start, not the pause's 60, and the snapshot says so.
      expect(Math.abs(upload.snapshot.deadline! - (started + 5 * 60_000))).toBeLessThan(5000);
      const uploadId = server.requests().find((r) => r.url === '/api/v4/upload/pause')!.headers['dropgate-upload'] as string;
      const status = await (await fetch(`${server.baseUrl}/api/v4/upload`, { headers: { 'Dropgate-Upload': uploadId } })).json();
      expect(status).toMatchObject({ received: [], paused: true });
      expect(Math.abs(status.deadline - upload.snapshot.deadline!), "the snapshot's deadline is the server's").toBeLessThan(5000);
      const unheld = upload.snapshot.deadline;
      await upload.pause();
      expect(upload.snapshot.deadline, 'pausing again moves nothing').toBe(unheld);

      // Resumed, chunks 0 and 1 reach the server; paused as chunk 2 goes, it's held for the pause's 60 minutes.
      await upload.resume();
      await toArrive[1];
      const asked = Date.now();
      await upload.pause();
      expect(Math.abs(upload.snapshot.deadline! - (asked + 60 * 60_000))).toBeLessThan(5000);
      const held = upload.snapshot.deadline;
      await upload.pause();
      expect(upload.snapshot.deadline, 'pausing again with no chunk since moves nothing').toBe(held);

      await upload.resume();
      const outcome = await upload.result;
      if (outcome.status !== 'completed') throw outcome.status === 'failed' ? outcome.error : new Error('Cancelled.');
      const got = await download(new DropgateClient({ server: server.baseUrl }), outcome.value.id, new URL(outcome.value.downloadUrl).hash.slice(1));
      expect(got.bytes.equals(Buffer.from(bytes))).toBe(true);
    });
  });

  it('a download paused part-way closes its request; resumed, it asks for the rest by Range from the next whole chunk under the same lease, byte for byte, and counts once', async () => {
    await withServer({ UPLOAD_MAX_FILE_DOWNLOADS: '2' }, async (server) => {
      const uploader = new DropgateClient({ server: server.baseUrl });
      const bytes = fileBytes(CHUNK * 4 + 321, 22);
      for (const encrypt of [true, false]) {
        const value = await upload(uploader, new File([bytes], 'held.bin'), { encrypt, maxDownloads: 2 });
        const secret = encrypt ? new URL(value.downloadUrl).hash.slice(1) : undefined;
        const before = server.requests().length;
        let first = true;
        const fetchFn: typeof fetch = async (input, init = {}) => {
          const res = await fetch(input, init);
          if (!first || !String(input).endsWith('/content') || !res.body) return res;
          first = false;
          return new Response(stallAfter(res.body, 60 + (CHUNK + 16) * 2 + 999), { status: res.status, headers: res.headers });
        };
        const { sink, bytes: got } = keeping();
        const held = new DropgateClient({ server: server.baseUrl, fetchFn }).hosted.download({ id: value.id, secret, sink, timeoutMs: 200 });
        await expect.poll(() => held.snapshot.processedBytes, { timeout: 10_000 }).toBeGreaterThanOrEqual(CHUNK * 2);
        await held.pause();
        expect(held.snapshot, `encrypted: ${encrypt}`).toMatchObject({ status: 'paused', pausedBy: 'self' });
        // Longer than its timeout: nothing times out while paused.
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(held.snapshot.status).toBe('paused');
        await held.resume();
        const outcome = await held.result;
        expect(outcome.status, `encrypted: ${encrypt}`).toBe('completed');
        expect(got().equals(Buffer.from(bytes)), `encrypted: ${encrypt}: byte for byte`).toBe(true);

        // The release, sent without waiting for it.
        await expect.poll(() => pauseRoutes(server.requests().slice(before)), { message: `encrypted: ${encrypt}` }).toEqual([
          `GET /api/v4/objects/${value.id}/content`, 'POST /api/v4/lease/pause',
          'POST /api/v4/lease/renew', `GET /api/v4/objects/${value.id}/content`, 'DELETE /api/v4/lease',
        ]);
        const requests = server.requests().slice(before);
        const asked = contentRequests(requests);
        expect(asked.map((a) => a.lease), 'one lease, taken by the first').toEqual([undefined, requests.find((r) => r.method === 'POST' && r.url === '/api/v4/lease/pause')!.headers['dropgate-lease']]);
        expect(asked[1].ifRange).toBe(`"${value.id}"`);
        const from = Number(/^bytes=(\d+)-$/.exec(String(asked[1].range))![1]);
        // Encrypted, from the next whole chunk (chunks 0 and 1 came whole); unencrypted, from the next byte.
        expect(from, `encrypted: ${encrypt}`).toBe(encrypt ? 60 + (CHUNK + 16) * 2 : 60 + (CHUNK + 16) * 2 + 999);

        // It counted once: one more download is allowed, and then the upload is gone.
        expect((await download(uploader, value.id, secret)).bytes.equals(Buffer.from(bytes))).toBe(true);
        await goneSoon(uploader, value.id, secret);
      }
    });
  });

  it("an upload paused past the server's pause length fails NOT_FOUND, saying the server dropped it, and the server keeps nothing of it", async () => {
    const server = (await startServer({
      env: { ENABLE_UPLOAD: 'true', UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK), UPLOAD_MAX_PAUSE_MINUTES: '1' },
      clock: true,
    })) as Server & { advanceClock(ms: number): Promise<void>; tempFiles(): string[] };
    try {
      const { fetchFn, arrived } = holdingChunkOne();
      const upload = new DropgateClient({ server: server.baseUrl, fetchFn }).hosted.upload({
        files: new File([fileBytes(CHUNK * 3, 23)], 'left.bin'), lifetimeMs: 60 * 60 * 1000, encrypt: true,
      });
      await arrived;
      await upload.pause();
      expect(server.tempFiles()).toHaveLength(1);
      // The server's clock moves past its 1 minute; this device's hasn't, so only the server knows.
      await server.advanceClock(61_000);
      expect(server.tempFiles()).toEqual([]);

      await expect(upload.resume()).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'The server dropped this paused upload.' });
      const outcome = await upload.result;
      expect(outcome.status === 'failed' && outcome.error).toMatchObject({ code: 'NOT_FOUND', message: 'The server dropped this paused upload.' });
    } finally {
      await server.stop();
    }
  });

  it('with UPLOAD_MAX_PAUSE_MINUTES=0, neither an upload nor a download can pause: canPause stays false, and pause() asks nothing', async () => {
    await withServer({ UPLOAD_MAX_PAUSE_MINUTES: '0' }, async (server) => {
      const client = new DropgateClient({ server: server.baseUrl });
      const bytes = fileBytes(CHUNK * 2 + 5, 24);
      const uploading = client.hosted.upload({ files: new File([bytes], 'unpausable.bin'), lifetimeMs: 60 * 60 * 1000, encrypt: true });
      const seen: Array<{ canPause: boolean }> = [];
      uploading.subscribe((snapshot) => seen.push(snapshot));
      const refusals: Promise<unknown>[] = [];
      uploading.subscribe((snapshot) => { if (snapshot.status === 'uploading' && refusals.length === 0) refusals.push(uploading.pause().catch((err) => err)); });
      const outcome = await uploading.result;
      if (outcome.status !== 'completed') throw outcome.status === 'failed' ? outcome.error : new Error('Cancelled.');
      expect(await refusals[0]).toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });
      expect(seen.length).toBeGreaterThan(3);
      expect(seen.every((snapshot) => !snapshot.canPause)).toBe(true);

      const { sink } = keeping();
      const downloading = client.hosted.download({ id: outcome.value.id, secret: new URL(outcome.value.downloadUrl).hash.slice(1), sink });
      const downloadSeen: Array<{ canPause: boolean }> = [];
      downloading.subscribe((snapshot) => downloadSeen.push(snapshot));
      expect((await downloading.result).status).toBe('completed');
      expect(downloadSeen.every((snapshot) => !snapshot.canPause)).toBe(true);
      expect(routes(server).filter((route) => route.endsWith('/pause'))).toEqual([]);
    });
  });
});

describe('Encrypted downloads in windows, on a page with no secure context, against the real server', { timeout: 120_000 }, () => {
  const C5 = 5 * MiB;
  /** The most stored bytes in a window, and so how many whole chunks of `chunkSize` one holds. */
  const WINDOW = 16 * MiB;
  const perWindow = (chunkSize: number) => Math.max(1, Math.floor(WINDOW / (chunkSize + 16)));

  /** The Range of each window of chunks `first` to `last`, as a download with no secure context asks for them. */
  const windowsOf = (layout: ObjectLayout, first: number, last: number, whole: boolean) => {
    const ranges: string[] = [];
    for (let f = first; f <= last; f += perWindow(layout.chunkSize)) {
      const l = Math.min(last, f + perWindow(layout.chunkSize) - 1);
      const { start, end } = layout.range(f, l);
      const from = whole && f === 0 ? 0 : start;
      ranges.push(end === layout.storedSize ? `bytes=${from}-` : `bytes=${from}-${end - 1}`);
    }
    return ranges;
  };

  /** The layout of an encrypted upload of `length` bytes in all. */
  const layoutOf = (length: number, chunkSize: number) => ObjectLayout.encrypted(paddedLength(length, chunkSize), chunkSize);

  /**
   * A server as `withServer` starts one, writing down every request without
   * its body: written down, these uploads' bodies would take minutes.
   */
  async function withBigServer(env: Record<string, string>, run: (server: Server) => Promise<void>): Promise<void> {
    const server = (await startServer({
      env: { ENABLE_UPLOAD: 'true', UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK), ...env },
      requests: true,
      requestBodies: false,
    })) as Server;
    try {
      await run(server);
    } finally {
      await server.stop();
    }
  }

  /**
   * A client made where `isSecureContext` is false (or, with `secure`, a
   * normal one), `answer` able to change each content response (its index
   * from 0), every content body watched: `early` lists each content request
   * asked for while the one before still had bytes unread, and `cancelled`
   * each whose body the client let go before its end.
   */
  const pageClient = (server: Server, opts: { secure?: boolean; answer?: (n: number, init: RequestInit, input: RequestInfo | URL) => Promise<Response> } = {}) => {
    const early: number[] = [];
    const cancelled: number[] = [];
    let current: { done: boolean } | null = null;
    let asked = 0;
    const fetchFn: typeof fetch = async (input, init = {}) => {
      if (!String(input).endsWith('/content')) return fetch(input, init);
      const n = asked++;
      if (current && !current.done) early.push(n);
      const res = await (opts.answer ? opts.answer(n, init, input) : fetch(input, init));
      if (!res.body) return res;
      const state = { done: false };
      current = state;
      const reader = res.body.getReader();
      // Pulled only as it's read, so `done` means every byte before it was taken.
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          // A body that drops has nothing more to read either.
          const next = await reader.read().catch((err: unknown) => { state.done = true; controller.error(err); return null; });
          if (!next) return;
          if (next.done) {
            state.done = true;
            controller.close();
          } else {
            controller.enqueue(next.value);
          }
        },
        cancel: (reason) => {
          if (!state.done) cancelled.push(n);
          state.done = true;
          return reader.cancel(reason);
        },
      }, { highWaterMark: 0 });
      return new Response(body, { status: res.status, headers: res.headers });
    };
    if (opts.secure) return { client: new DropgateClient({ server: server.baseUrl, fetchFn }), early, cancelled };
    vi.stubGlobal('isSecureContext', false);
    try {
      return { client: new DropgateClient({ server: server.baseUrl, fetchFn }), early, cancelled };
    } finally {
      vi.unstubAllGlobals();
    }
  };

  /** Checks a download's content requests: these Ranges, the first with no lease, every later one under the one lease with If-Range. */
  const expectWindows = (asked: ReturnType<typeof contentRequests>, ranges: string[], id: string, label: string) => {
    expect(asked.map((a) => a.range), label).toEqual(ranges);
    expect(asked[0].lease, `${label}: the first takes the lease`).toBe(undefined);
    expect(asked[0].ifRange, `${label}: the first has no If-Range`).toBe(undefined);
    if (asked.length > 1) {
      expect(new Set(asked.slice(1).map((a) => a.lease)).size, `${label}: one lease`).toBe(1);
      expect(asked[1].lease, label).toMatch(/^[A-Za-z0-9_-]{43}$/);
      for (const a of asked.slice(1)) expect(a.ifRange, `${label}: ${a.range}`).toBe(`"${id}"`);
    }
  };

  it('a whole download asks for windows of whole chunks of about 16 MiB, one at a time under one lease, counted once; a secure context asks once', async () => {
    await withBigServer({ UPLOAD_CHUNK_SIZE_BYTES: String(C5), UPLOAD_MAX_FILE_DOWNLOADS: '2' }, async (server) => {
      const bytes = fileBytes(36 * MiB + 123, 50);
      const value = await upload(new DropgateClient({ server: server.baseUrl }), new File([bytes], 'big.bin'), { encrypt: true, maxDownloads: 2 });
      const secret = new URL(value.downloadUrl).hash.slice(1);
      const layout = layoutOf(bytes.byteLength, C5);
      expect(layout.chunkCount, 'eight chunks: windows of three, three and two').toBe(8);

      const before = server.requests().length;
      const { client, early } = pageClient(server);
      expect(client.receiveLimit).not.toBe(null);
      const { sink, bytes: got } = keeping();
      const outcome = await client.hosted.download({ id: value.id, secret, sink }).result;
      expect(outcome.status === 'failed' ? outcome.error : outcome.status).toBe('completed');
      expect(got().equals(Buffer.from(bytes)), 'byte for byte').toBe(true);

      const asked = contentRequests(server.requests().slice(before));
      expectWindows(asked, windowsOf(layout, 0, layout.chunkCount - 1, true), value.id, 'whole');
      expect(asked.map((a) => a.range)).toEqual([
        `bytes=0-${60 + 3 * (C5 + 16) - 1}`, `bytes=${60 + 3 * (C5 + 16)}-${60 + 6 * (C5 + 16) - 1}`, `bytes=${60 + 6 * (C5 + 16)}-`,
      ]);
      expect(early, 'each window asked for once the one before was read to its end').toEqual([]);
      const leases = () => server.requests().slice(before).filter((r) => r.url.endsWith('/leases') || r.url === '/api/v4/lease');
      await expect.poll(() => leases().map((r) => r.method), { message: 'released once' }).toEqual(['DELETE']);

      // With a secure context, one request for the whole upload, as before; and the first counted once, so this is the last.
      const secureBefore = server.requests().length;
      const secure = pageClient(server, { secure: true });
      expect(secure.client.receiveLimit).toBe(null);
      const again = keeping();
      expect((await secure.client.hosted.download({ id: value.id, secret, sink: again.sink }).result).status).toBe('completed');
      expect(again.bytes().equals(Buffer.from(bytes))).toBe(true);
      expect(contentRequests(server.requests().slice(secureBefore)).map((a) => a.range)).toEqual([undefined]);
      await goneSoon(new DropgateClient({ server: server.baseUrl }), value.id, secret);
    });
  });

  it("a file of several, and each file of a ZIP, come in windows of whole chunks, one at a time under one lease", async () => {
    await withBigServer({ UPLOAD_CHUNK_SIZE_BYTES: String(C5), UPLOAD_MAX_FILE_DOWNLOADS: '0' }, async (server) => {
      const files = [fileBytes(7 * MiB, 51), fileBytes(20 * MiB, 52), fileBytes(3 * MiB, 53)];
      const names = ['a.bin', 'b.bin', 'c.bin'];
      const up = await new DropgateClient({ server: server.baseUrl }).hosted.upload({
        files: files.map((bytes, i) => new File([bytes], names[i])), lifetimeMs: 60 * 60 * 1000, encrypt: true, maxDownloads: 0,
      }).result;
      if (up.status !== 'completed') throw up.status === 'failed' ? up.error : new Error('The upload was cancelled.');
      const { id } = up.value;
      const secret = new URL(up.value.downloadUrl).hash.slice(1);
      const layout = layoutOf(30 * MiB, C5);
      expect(layout.chunkCount).toBe(6);

      // The second file: 7 MiB to 27 MiB, chunks 1 to 5, in windows of three and two.
      for (const [index, first, last] of [[1, 1, 5], [0, 0, 1], [2, 5, 5]]) {
        const before = server.requests().length;
        const { client, early } = pageClient(server);
        const { sink, bytes } = keeping();
        const outcome = await client.hosted.download({ id, secret, files: [index], sink }).result;
        expect(outcome.status, `file ${index}`).toBe('completed');
        expect(bytes().equals(Buffer.from(files[index])), `file ${index}`).toBe(true);
        expectWindows(contentRequests(server.requests().slice(before)), windowsOf(layout, first, last, false), id, `file ${index}`);
        expect(early, `file ${index}`).toEqual([]);
      }

      // All of them as one ZIP: the whole upload from byte 0, in windows of three and three.
      const before = server.requests().length;
      const { client, early } = pageClient(server);
      const { sink, bytes } = keeping();
      expect((await client.hosted.download({ id, secret, asZip: true, sink }).result).status).toBe('completed');
      const asked = contentRequests(server.requests().slice(before));
      expectWindows(asked, windowsOf(layout, 0, 5, true), id, 'the ZIP');
      expect(asked).toHaveLength(2);
      expect(early).toEqual([]);
      const zip = readZip([{ bytes: new Uint8Array(bytes()) }]);
      expect(zip.entries.map((entry) => entry.name)).toEqual(names);
      zip.entries.forEach((entry, i) => expect(Buffer.from(zip.bytesOf(entry)).equals(Buffer.from(files[i])), entry.name).toBe(true));
    });
  });

  it('a window cut part-way goes on from the next whole chunk, then in windows from there, under the same lease, counted once', async () => {
    await withBigServer({ UPLOAD_CHUNK_SIZE_BYTES: String(C5), UPLOAD_MAX_FILE_DOWNLOADS: '2' }, async (server) => {
      const bytes = fileBytes(36 * MiB + 123, 54);
      const value = await upload(new DropgateClient({ server: server.baseUrl }), new File([bytes], 'cut.bin'), { encrypt: true, maxDownloads: 2 });
      const secret = new URL(value.downloadUrl).hash.slice(1);
      const layout = layoutOf(bytes.byteLength, C5);
      const before = server.requests().length;
      // The second window (chunks 3 to 5) drops part-way through chunk 4.
      const { client, early } = pageClient(server, {
        answer: async (n, init, input) => {
          const res = await fetch(input, init);
          return n === 1 && res.body ? new Response(cutAfter(res.body, C5 + 16 + 1000), { status: res.status, headers: res.headers }) : res;
        },
      });
      const { sink, bytes: got } = keeping();
      const outcome = await client.hosted.download({ id: value.id, secret, sink, retry: { backoffMs: 10 } }).result;
      expect(outcome.status === 'failed' ? outcome.error : outcome.status).toBe('completed');
      expect(got().equals(Buffer.from(bytes)), 'byte for byte').toBe(true);
      const asked = contentRequests(server.requests().slice(before));
      expectWindows(asked, [
        ...windowsOf(layout, 0, 5, true).slice(0, 2),
        // From chunk 4, the next whole chunk, in windows from there.
        ...windowsOf(layout, 4, 7, false),
      ], value.id, 'cut');
      expect(early).toEqual([]);

      // It counted once: one more download is allowed, and then the upload is gone.
      expect((await download(new DropgateClient({ server: server.baseUrl }), value.id, secret)).bytes.equals(Buffer.from(bytes))).toBe(true);
      await goneSoon(new DropgateClient({ server: server.baseUrl }), value.id, secret);
    });
  });

  it('a pause between windows closes nothing half-read; resumed, it asks for the next window from the next whole chunk under the same lease', async () => {
    await withBigServer({ UPLOAD_CHUNK_SIZE_BYTES: String(C5), UPLOAD_MAX_FILE_DOWNLOADS: '2' }, async (server) => {
      const bytes = fileBytes(36 * MiB + 123, 55);
      const value = await upload(new DropgateClient({ server: server.baseUrl }), new File([bytes], 'held.bin'), { encrypt: true, maxDownloads: 2 });
      const secret = new URL(value.downloadUrl).hash.slice(1);
      const layout = layoutOf(bytes.byteLength, C5);
      const before = server.requests().length;
      let held!: ReturnType<DropgateClient['hosted']['download']>;
      let paused = false;
      // As the second window is asked for, the download is paused: that request waits, unsent, until the pause ends it.
      const { client, early } = pageClient(server, {
        answer: async (n, init, input) => {
          if (n === 1 && !paused) {
            paused = true;
            void held.pause();
            const signal = init.signal!;
            await new Promise((_, reject) => {
              if (signal.aborted) reject(signal.reason);
              else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          }
          return fetch(input, init);
        },
      });
      const { sink, bytes: got } = keeping();
      held = client.hosted.download({ id: value.id, secret, sink, timeoutMs: 200 });
      await expect.poll(() => held.snapshot.status, { timeout: 20_000 }).toBe('paused');
      expect(held.snapshot.processedBytes, 'the first window, written whole').toBe(3 * C5);
      // Longer than its timeout: nothing times out while paused.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(held.snapshot.status).toBe('paused');
      await held.resume();
      const outcome = await held.result;
      expect(outcome.status === 'failed' ? outcome.error : outcome.status).toBe('completed');
      expect(got().equals(Buffer.from(bytes)), 'byte for byte').toBe(true);

      await expect.poll(() => pauseRoutes(server.requests().slice(before))).toEqual([
        `GET /api/v4/objects/${value.id}/content`, 'POST /api/v4/lease/pause', 'POST /api/v4/lease/renew',
        `GET /api/v4/objects/${value.id}/content`, `GET /api/v4/objects/${value.id}/content`, 'DELETE /api/v4/lease',
      ]);
      const requests = server.requests().slice(before);
      const asked = contentRequests(requests);
      expectWindows(asked, windowsOf(layout, 0, layout.chunkCount - 1, true), value.id, 'paused');
      expect(asked[1].lease).toBe(requests.find((r) => r.method === 'POST' && r.url === '/api/v4/lease/pause')!.headers['dropgate-lease']);
      expect(early).toEqual([]);

      expect((await download(new DropgateClient({ server: server.baseUrl }), value.id, secret)).bytes.equals(Buffer.from(bytes))).toBe(true);
      await goneSoon(new DropgateClient({ server: server.baseUrl }), value.id, secret);
    });
  });

  it("a window that ends early, runs over or doesn't open is refused, never pieced onto the next, and one left part-read is let go", async () => {
    await withBigServer({ UPLOAD_CHUNK_SIZE_BYTES: String(C5), UPLOAD_MAX_FILE_DOWNLOADS: '0' }, async (server) => {
      const bytes = fileBytes(36 * MiB + 123, 57);
      const value = await upload(new DropgateClient({ server: server.baseUrl }), new File([bytes], 'odd.bin'), { encrypt: true, maxDownloads: 0 });
      const secret = new URL(value.downloadUrl).hash.slice(1);
      /** The first window's body, its last `cut` bytes left off (the body ending cleanly), `extra` bytes added, or the byte at `flip` changed. */
      const changed = (body: ReadableStream<Uint8Array>, how: { cut?: number; extra?: number; flip?: number }) => {
        const reader = body.getReader();
        const parts: Uint8Array[] = [];
        return new ReadableStream<Uint8Array>({
          async start(controller) {
            for (;;) {
              const { done, value: part } = await reader.read();
              if (done) break;
              parts.push(part);
            }
            const whole = Buffer.concat(parts);
            if (how.flip !== undefined) whole[how.flip] ^= 1;
            controller.enqueue(new Uint8Array(how.cut ? whole.subarray(0, whole.length - how.cut) : Buffer.concat([whole, Buffer.alloc(how.extra ?? 0)])));
            controller.close();
          },
        });
      };
      for (const [how, code, message, letGo] of [
        [{ cut: 1000 }, 'INTEGRITY_FAILED', 'The data ended before its last chunk.', false],
        [{ extra: 100 }, 'INVALID_RESPONSE', "The server didn't send the part of the upload asked for.", true],
        // A byte of the window's second chunk: the window is let go with its third chunk unread.
        [{ flip: 60 + C5 + 16 + 10 }, 'INTEGRITY_FAILED', "A chunk didn't pass its integrity check.", true],
      ] as const) {
        const before = server.requests().length;
        const { client, cancelled } = pageClient(server, {
          answer: async (n, init, input) => {
            const res = await fetch(input, init);
            const headers = new Headers(res.headers);
            headers.delete('Content-Length');
            return n === 0 && res.body ? new Response(changed(res.body, how), { status: res.status, headers }) : res;
          },
        });
        const { sink } = keeping();
        const outcome = await client.hosted.download({ id: value.id, secret, sink, retry: { backoffMs: 10 } }).result;
        expect(outcome.status === 'failed' && outcome.error, JSON.stringify(how)).toMatchObject({ code, message });
        expect(contentRequests(server.requests().slice(before)), `${JSON.stringify(how)}: nothing asked after it`).toHaveLength(1);
        expect(cancelled, `${JSON.stringify(how)}: the window let go before its end`).toEqual(letGo ? [0] : []);
      }
    });
  });

  it('a server with 64 KiB chunks still gets whole chunks per window: 255 of them, at most 16 MiB', async () => {
    await withBigServer({}, async (server) => {
      const bytes = fileBytes(33 * MiB + 7, 56);
      const value = await upload(new DropgateClient({ server: server.baseUrl }), new File([bytes], 'small-chunks.bin'), { encrypt: true });
      const secret = new URL(value.downloadUrl).hash.slice(1);
      const layout = layoutOf(bytes.byteLength, CHUNK);
      expect(perWindow(CHUNK)).toBe(255);
      const before = server.requests().length;
      const { client, early } = pageClient(server);
      const { sink, bytes: got } = keeping();
      expect((await client.hosted.download({ id: value.id, secret, sink }).result).status).toBe('completed');
      expect(got().equals(Buffer.from(bytes))).toBe(true);
      const asked = contentRequests(server.requests().slice(before));
      expectWindows(asked, windowsOf(layout, 0, layout.chunkCount - 1, true), value.id, '64 KiB');
      expect(asked.length).toBe(Math.ceil(layout.chunkCount / 255));
      expect(asked.length).toBeGreaterThanOrEqual(3);
      for (const { range } of asked) {
        const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(String(range))!;
        const end = to === '' ? layout.storedSize - 1 : Number(to);
        // Each from a chunk's start (or the header's), each at most 16 MiB of stored bytes.
        if (Number(from) > 0) expect((Number(from) - 60) % (CHUNK + 16), String(range)).toBe(0);
        expect(end - Number(from) + 1, String(range)).toBeLessThanOrEqual(WINDOW);
      }
      expect(early).toEqual([]);
    });
  });
});
