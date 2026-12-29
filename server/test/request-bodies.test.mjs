// How much of a request's body the server reads. A refused request's body is
// read and dropped up to one chunk's length, so a client still sending it gets
// the answer; past that, or with no length given, the connection closes with
// the answer. JSON is read only by the routes that take it, once the rate
// limiter and the sign-in check have passed the request.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { startServer, waitFor } from './helpers/harness.mjs';
import { SMALL_CHUNKS, answer, contentDigest, fileBytes, plainObject, startBody, startUpload, uploads } from './helpers/dgup4.mjs';
import { account, bearer, from, join, runSql } from './helpers/accounts.mjs';

const MIB = 1024 * 1024;
const TAG_BYTES = 16;
const ANSWER_WITHIN_MS = 10_000;
const JSON_TYPE = { 'Content-Type': 'application/json' };
const NOT_SENT = randomBytes(32).toString('base64url');

/** Bytes as one part of a body with no length given. */
const inParts = (bytes) => Buffer.concat([Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, Buffer.from('\r\n')]);

/**
 * A request sent as raw bytes: its headers, and as much of its body as the test
 * writes. `length` is what it says its body's length is; null sends it in parts,
 * with none given. Nothing here ends the body, so an answer is one the server
 * gave without waiting for the rest.
 *
 * `first` goes with the headers, in one write. Sent after them, it could reach a
 * connection the server has answered and closed, and lose the answer.
 */
function open(server, method, route, { length, headers = {}, first = Buffer.alloc(0) }) {
    const socket = net.connect(Number(new URL(server.baseUrl).port), '127.0.0.1');
    let text = '';
    let wake = () => { };
    const closed = new Promise((resolve) => socket.once('close', resolve));
    socket.setEncoding('utf8');
    socket.on('data', (part) => { text += part; wake(); });
    // The server closing part-way is what some of these are about.
    let failure = '';
    socket.on('error', (err) => { failure = ` (${err.code})`; });
    socket.on('close', () => wake());
    const framed = (bytes) => (length === null && bytes.length ? inParts(bytes) : bytes);
    const lines = Object.entries({ Host: 'localhost', ...headers, ...(length === null ? { 'Transfer-Encoding': 'chunked' } : { 'Content-Length': length }) });
    socket.write(Buffer.concat([Buffer.from(`${method} ${route} HTTP/1.1\r\n${lines.map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`), framed(first)]));
    const parsed = () => {
        const end = text.indexOf('\r\n\r\n');
        if (end === -1) return null;
        const [head, body] = [text.slice(0, end), text.slice(end + 4)];
        const whole = /^transfer-encoding: chunked/im.test(head)
            ? body.endsWith('0\r\n\r\n')
            : Buffer.byteLength(body) >= Number(/^content-length: (\d+)/im.exec(head)?.[1]);
        if (!whole) return null;
        let said = null;
        try { said = JSON.parse(body); } catch { /* A page. */ }
        return { status: Number(text.slice(9, 12)), connection: /^connection: (.+)$/im.exec(head)?.[1].trim(), code: said?.code };
    };
    return {
        write: (bytes) => new Promise((resolve) => {
            // Whether all of it went, once it has gone or the connection has.
            socket.write(framed(bytes), (err) => resolve(!err));
        }),
        end: () => { if (length === null) socket.write('0\r\n\r\n'); },
        /** The answer, or what came instead of one. */
        answered: () => new Promise((resolve) => {
            const timer = setTimeout(() => resolve('no answer'), ANSWER_WITHIN_MS);
            wake = () => {
                const got = parsed();
                if (!got && !socket.closed) return;
                clearTimeout(timer);
                resolve(got ?? `closed with no answer${failure}`);
            };
            wake();
        }),
        /** The answer to another request, with no body, on the same connection. */
        next(nextMethod, nextRoute) {
            text = '';
            socket.write(`${nextMethod} ${nextRoute} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
            return this.answered();
        },
        /** Whether the server closes the connection. */
        closed: () => Promise.race([closed.then(() => true), new Promise((resolve) => { setTimeout(resolve, ANSWER_WITHIN_MS, false).unref(); })]),
        gone: () => socket.destroy(),
    };
}

/** The answer to a request once its headers and the body's first byte are sent, with no more to come. */
async function early(server, method, route, options) {
    const request = open(server, method, route, { ...options, first: Buffer.from('{') });
    const got = await request.answered();
    if (got.connection === 'close') assert.equal(await request.closed(), true, `${method} ${route}: the connection closes`);
    request.gone();
    return got;
}

/**
 * How many MiB of a body with no end the server takes, of at most 128, while its
 * request waits behind others whose answers the client never reads. What the connection
 * itself holds is counted too. `more` is about a MiB of the body, sent again and again.
 * As many answers are ahead of it as may be, each too long for the connection to hold.
 */
async function takenBehindOthers(server, method, route, { headers, first, more }) {
    const socket = net.connect(Number(new URL(server.baseUrl).port), '127.0.0.1');
    let closed = false;
    socket.on('error', () => { });
    socket.on('close', () => { closed = true; });
    const write = (bytes) => new Promise((resolve) => { socket.write(bytes, (err) => resolve(!err)); });
    const stuck = () => new Promise((resolve) => { setTimeout(resolve, 2000, false); });
    const lines = Object.entries({ Host: 'localhost', 'Transfer-Encoding': 'chunked', ...headers });
    try {
        // In one write, so the body is on its way before those answers fill the connection.
        await write(Buffer.concat([
            Buffer.from('GET /js/dropgate-core.js HTTP/1.1\r\nHost: localhost\r\n\r\n'.repeat(10)),
            Buffer.from(`${method} ${route} HTTP/1.1\r\n${lines.map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`),
            first,
        ]));
        let sent = 0;
        while (sent < 128 && await Promise.race([write(more), stuck()])) sent++;
        assert.equal(closed, false, 'the connection is still open');
        return sent;
    } finally {
        socket.destroy();
    }
}

describe('a body the server has no use for', () => {
    // Both of the longest body's two rules: a chunk of the default size, and an
    // upload's start where chunks are shorter than that.
    for (const [name, chunkSize, longest] of [
        ['a chunk', 5 * MIB, 5 * MIB + TAG_BYTES],
        ['an upload\'s start, where chunks are shorter', Number(SMALL_CHUNKS), 2 * MIB],
    ]) {
        test(`up to the length of ${name}, the connection stays open for it; any longer, or with no length given, it closes with the answer, and the answer never waits for the body`, async () => {
            const server = await startServer({ env: { ENABLE_UPLOAD: 'true', RATE_LIMIT_MAX_REQUESTS: '0', UPLOAD_CHUNK_SIZE_BYTES: String(chunkSize) } });
            try {
                const gone = { 'Dropgate-Upload': 'gone' };
                const refused = [
                    ['PUT', '/api/v4/upload/chunks/0', gone, 404], ['POST', '/api/v4/upload/pause', gone, 404], ['POST', '/api/v4/upload/resume', gone, 404],
                    ['POST', '/api/v4/upload/complete', gone, 404], ['DELETE', '/api/v4/upload', gone, 404], ['GET', '/api/v4/upload', gone, 404],
                    ['POST', '/api/v4/lease/renew', {}, 404], ['POST', '/api/v4/nothing-here', {}, 404], ['POST', '/api/nothing-here', {}, 404],
                    ['POST', '/upload/chunk', {}, 410], ['POST', '/', {}, 404], ['OPTIONS', '/api/v4/uploads', {}, 204], ['OPTIONS', '/', {}, 404],
                    // A target with no path, which no route or middleware sees.
                    ['POST', 'foo://a?x', {}, 404],
                ];
                for (const [method, route, headers, status] of refused) {
                    for (const type of [{}, JSON_TYPE]) {
                        for (const [length, connection] of [[longest, 'keep-alive'], [longest + 1, 'close'], [1024 * MIB, 'close'], [null, 'close']]) {
                            const got = await early(server, method, route, { length, headers: { ...headers, ...type } });
                            assert.deepEqual([got.status, got.connection], [status, connection], `${method} ${route} ${length} ${JSON.stringify(type)}`);
                        }
                    }
                }
            } finally {
                await server.stop();
            }
        });
    }

    test('a target with no path is 404, with the headers that keep an answer from being used as a page', async () => {
        const server = await startServer();
        try {
            const socket = net.connect(Number(new URL(server.baseUrl).port), '127.0.0.1');
            let text = '';
            socket.setEncoding('utf8').on('data', (part) => { text += part; });
            socket.write('GET foo://a?x HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
            await new Promise((resolve) => { socket.once('close', resolve); });
            assert.match(text, /^HTTP\/1\.1 404 /);
            assert.match(text, /^content-security-policy: default-src 'none'\r$/im);
            assert.match(text, /^x-content-type-options: nosniff\r$/im);
        } finally {
            await server.stop();
        }
    });

    test('an Expect the server doesn\'t know is 417, and closes the connection', async () => {
        const server = await startServer({ env: { ENABLE_UPLOAD: 'true' } });
        try {
            for (const length of [100, 1024 * MIB, null]) {
                const got = await early(server, 'POST', '/api/v4/uploads', { length, headers: { Expect: 'something-else' } });
                assert.deepEqual([got.status, got.connection], [417, 'close'], String(length));
            }
        } finally {
            await server.stop();
        }
    });

    test('a request with no body keeps its connection', async () => {
        const server = await startServer({ env: { ENABLE_UPLOAD: 'true' } });
        try {
            const socket = net.connect(Number(new URL(server.baseUrl).port), '127.0.0.1');
            const text = await new Promise((resolve) => {
                socket.once('data', (part) => resolve(String(part)));
                socket.write('GET /api/info HTTP/1.1\r\nHost: localhost\r\n\r\n');
            });
            socket.destroy();
            assert.match(text, /^HTTP\/1\.1 200 /);
            assert.match(text, /^connection: keep-alive\r$/im);
        } finally {
            await server.stop();
        }
    });
});

describe('a chunk\'s body', () => {
    let server;
    const object = plainObject({ files: [{ name: 'two.bin', bytes: fileBytes(2 * Number(SMALL_CHUNKS)) }] });
    before(async () => {
        server = await startServer({ env: { ENABLE_UPLOAD: 'true', RATE_LIMIT_MAX_REQUESTS: '0', UPLOAD_CHUNK_SIZE_BYTES: SMALL_CHUNKS } });
    });
    after(() => server?.stop());

    test('refused before it\'s read, it\'s dropped, and the connection stays open', async () => {
        const uploadId = await startUpload(server, object);
        const [chunk] = object.chunks;
        const digest = { 'Content-Digest': contentDigest(chunk) };
        const refusals = [
            ['/9', chunk.length, digest, 'INVALID_CHUNK'], ['/0', chunk.length - 1, digest, 'INVALID_CHUNK'], ['/0', chunk.length, {}, 'DIGEST_MISMATCH'],
        ];
        for (const [index, length, headers, code] of refusals) {
            const got = await early(server, 'PUT', `/api/v4/upload/chunks${index}`, { length, headers: { 'Dropgate-Upload': uploadId, ...headers } });
            assert.deepEqual(got, { status: 400, connection: 'keep-alive', code });
        }

        const first = open(server, 'PUT', '/api/v4/upload/chunks/0', { length: chunk.length, headers: { 'Dropgate-Upload': uploadId, ...digest } });
        first.write(chunk.subarray(0, 100));
        await waitFor(() => fs.statSync(path.join(server.tmpDir, uploadId)).size >= 100, { what: 'the first to be on its way' });
        const again = await early(server, 'PUT', '/api/v4/upload/chunks/0', { length: chunk.length, headers: { 'Dropgate-Upload': uploadId, ...digest } });
        assert.deepEqual(again, { status: 429, connection: 'keep-alive', code: 'RATE_LIMITED' });
        first.write(chunk.subarray(100));
        assert.equal((await first.answered()).status, 200);
        first.gone();
    });

    test('with no length given, one byte past the chunk\'s is refused and the connection closes, with the rest never read', async () => {
        const uploadId = await startUpload(server, object);
        const [chunk] = object.chunks;
        const request = open(server, 'PUT', '/api/v4/upload/chunks/0', { length: null, headers: { 'Dropgate-Upload': uploadId, 'Content-Digest': contentDigest(chunk) } });
        request.write(chunk);
        request.write(Buffer.from([0]));
        assert.deepEqual(await request.answered(), { status: 400, connection: 'close', code: 'INVALID_CHUNK' });
        assert.equal(await request.closed(), true);
    });

    test('one whose write to the disk fails part-way is 500, and the rest is read, so the connection still works', async () => {
        const failing = await startServer({ env: { ENABLE_UPLOAD: 'true' }, failingDisk: true });
        try {
            // Longer than the server holds while it waits for the disk, so it has stopped reading when the write fails.
            const size = 5 * MIB;
            const uploadId = await startUpload(failing, { encrypted: false, size, files: [{ name: 'lost.bin', size }] });
            const bytes = Buffer.alloc(size);
            const request = open(failing, 'PUT', '/api/v4/upload/chunks/0', { length: size, headers: { 'Dropgate-Upload': uploadId, 'Content-Digest': contentDigest(bytes) } });
            request.write(bytes);
            assert.deepEqual(await request.answered(), { status: 500, connection: 'keep-alive', code: 'SERVER_ERROR' });
            assert.equal((await request.next('GET', '/api/v4/no-such-route')).status, 404);
            request.gone();
        } finally {
            await failing.stop();
        }
    });

    test('with no length given, is read no further than the chunk\'s while its answer waits, for the disk or for its turn', async () => {
        const [chunk] = object.chunks;
        const part = Buffer.alloc(MIB);
        // The answer waits for the write in progress, which takes a second to fail. The chunk is a few bytes, so that
        // it's the length that stops the reading, and not the disk.
        const small = plainObject({ files: [{ name: 'small.bin', bytes: fileBytes(10) }] });
        const slow = await startServer({ env: { ENABLE_UPLOAD: 'true', UPLOAD_CHUNK_SIZE_BYTES: SMALL_CHUNKS }, failingDisk: true });
        try {
            const headers = { 'Dropgate-Upload': await startUpload(slow, small), 'Content-Digest': contentDigest(small.chunks[0]) };
            const request = open(slow, 'PUT', '/api/v4/upload/chunks/0', { length: null, headers });
            request.write(small.chunks[0]);
            // A moment for the write to start.
            await new Promise((resolve) => { setTimeout(resolve, 200); });
            let sent = 0;
            while (sent < 128 && await request.write(part)) sent++;
            assert.equal(await request.closed(), true);
            assert.ok(sent < 24, `MiB sent: ${sent}, waiting for the disk`);
        } finally {
            await slow.stop();
        }
        const sent = await takenBehindOthers(server, 'PUT', '/api/v4/upload/chunks/0', {
            headers: { 'Dropgate-Upload': await startUpload(server, object), 'Content-Digest': contentDigest(chunk) }, first: inParts(chunk), more: inParts(part),
        });
        assert.ok(sent < 24, `MiB sent: ${sent}, waiting its turn`);
    });

    test('one sent as JSON is its bytes, like any other', async () => {
        const uploadId = await startUpload(server, object);
        for (const [index, chunk] of object.chunks.entries()) {
            const res = await fetch(`${server.baseUrl}/api/v4/upload/chunks/${index}`, {
                method: 'PUT', headers: { ...JSON_TYPE, 'Dropgate-Upload': uploadId, 'Content-Digest': contentDigest(chunk) }, body: chunk,
            });
            assert.equal(res.status, 200, await res.text());
        }
        assert.equal((await uploads.complete(server, uploadId)).status, 201);
    });
});

describe('a JSON body', () => {
    const ENV = { ENABLE_UPLOAD: 'true', ENABLE_ACCOUNTS: 'true', TRUST_PROXY: '1', UPLOAD_CHUNK_SIZE_BYTES: SMALL_CHUNKS };
    const TOO_LARGE = { status: 413, code: 'TOO_LARGE' };
    let server;
    let boss;
    let sam;
    let addresses = 0;
    const ownAddress = () => from(`2001:db8:${(++addresses).toString(16)}::1`);
    const START = ['POST', '/api/v4/uploads', 2 * MIB];
    const ADMIN = [['POST', '/api/v4/admin/invites', MIB], ['PATCH', '/api/v4/admin/account', MIB]];
    const OPEN = [['POST', '/api/v4/account/sign-in', MIB], ['POST', '/api/v4/account/redeem', MIB]];

    before(async () => {
        server = await startServer({ env: { ...ENV, RATE_LIMIT_MAX_REQUESTS: '0' } });
        boss = await join(server, { role: 'admin' }, ownAddress());
        sam = await join(server, {}, ownAddress());
    });
    after(() => server?.stop());

    test('over its route\'s limit, it\'s 413 from its length alone, or as soon as it\'s past the limit, with the rest never waited for', async () => {
        for (const [method, route, limit] of [START, ...ADMIN, ...OPEN]) {
            const headers = { ...JSON_TYPE, ...bearer(boss.token), ...ownAddress() };
            const told = await early(server, method, route, { length: limit + 1, headers });
            assert.deepEqual([told.status, told.code], [TOO_LARGE.status, TOO_LARGE.code], `${route}, its length given`);

            const request = open(server, method, route, { length: null, headers });
            // A string that never ends: only its length can be wrong with it so far.
            request.write(Buffer.from('"'));
            request.write(Buffer.alloc(limit - 1, 'a'));
            request.write(Buffer.from('a'));
            assert.deepEqual(await request.answered(), { ...TOO_LARGE, connection: 'close' }, `${route}, with no length given`);
            assert.equal(await request.closed(), true);
        }
    });

    test('of exactly the limit is read, with its length given or not', async () => {
        const start = startBody(plainObject({ files: [{ name: 'long.bin', bytes: fileBytes(10) }] }));
        for (const [[method, route, limit], said] of [[OPEN[0], { number: sam.number }], [START, start]]) {
            const body = Buffer.from(JSON.stringify(said).padEnd(limit));
            for (const length of [body.length, null]) {
                const request = open(server, method, route, { length, headers: { ...JSON_TYPE, ...bearer(sam.token), ...ownAddress() } });
                request.write(body);
                request.end();
                assert.equal((await request.answered()).status, 201, `${route} ${length}`);
                request.gone();
            }
        }
    });

    test('compressed, is read no further than the limit, though its JSON ended before', async () => {
        const body = gzipSync(JSON.stringify({ number: '1234567890123456' }));
        const part = Buffer.alloc(MIB);
        // At once, so that each waits its turn to be checked, with time to read far more.
        const taken = await Promise.all(Array.from({ length: 16 }, async () => {
            const request = open(server, 'POST', '/api/v4/account/sign-in', { length: null, headers: { ...JSON_TYPE, 'Content-Encoding': 'gzip', ...ownAddress() } });
            request.write(body);
            let sent = 0;
            while (sent < 256 && await request.write(part)) sent++;
            assert.equal(await request.closed(), true);
            return sent;
        }));
        // What the connection itself holds is counted too. The answer isn't looked at: a client still
        // sending when its connection closes can lose it.
        assert.ok(Math.max(...taken) < 24, `MiB sent: ${taken}`);
    });

    test('is read no further than the limit while its request waits its turn, compressed or not', async () => {
        // Compressed, it's whole blocks that unpack to nothing, all in one part, so only what's sent can be counted.
        const nothing = Buffer.from([0, 0, 0, 0xff, 0xff]);
        const onePart = Buffer.from('40000000\r\n');
        for (const [encoding, first, more] of [
            [{}, onePart, Buffer.alloc(MIB, ' ')],
            [{ 'Content-Encoding': 'gzip' }, Buffer.concat([onePart, gzipSync('').subarray(0, 10)]), Buffer.alloc(MIB - (MIB % nothing.length), nothing)],
        ]) {
            const sent = await takenBehindOthers(server, 'POST', '/api/v4/account/sign-in', { headers: { ...JSON_TYPE, ...encoding, ...ownAddress() }, first, more });
            assert.ok(sent < 24, `MiB sent: ${sent} ${JSON.stringify(encoding)}`);
        }
    });

    test('isn\'t read for a request with no sign-in, or one that can\'t: that\'s the answer, whatever the body says', async () => {
        for (const [method, route, limit] of [START, ...ADMIN]) {
            for (const length of [100, limit + 1, null]) {
                for (const [headers, status, code] of [
                    [{}, 401, 'AUTH_REQUIRED'], [bearer(NOT_SENT), 401, 'AUTH_EXPIRED'],
                    ...(route === START[1] ? [] : [[bearer(sam.token), 403, 'AUTH_DENIED']]),
                ]) {
                    const got = await early(server, method, route, { length, headers: { ...JSON_TYPE, ...headers } });
                    assert.deepEqual([got.status, got.code], [status, code], `${method} ${route} ${length}`);
                }
            }
            const unreadable = await fetch(server.baseUrl + route, { method, headers: JSON_TYPE, body: '{bad' });
            assert.deepEqual([unreadable.status, (await unreadable.json()).code], [401, 'AUTH_REQUIRED']);
        }
    });

    test('that can\'t be read counts towards the rate limit, and one over the limit isn\'t read', async () => {
        const limited = await startServer({ env: { ...ENV, RATE_LIMIT_MAX_REQUESTS: '2' } });
        try {
            const { token } = await join(limited, { role: 'admin' }, ownAddress());
            for (const [method, route, limit] of [START, ...ADMIN, ...OPEN]) {
                const headers = { ...JSON_TYPE, ...bearer(token), ...ownAddress() };
                const unreadable = await fetch(limited.baseUrl + route, { method, headers, body: '{bad' });
                assert.deepEqual([unreadable.status, (await unreadable.json()).code], [400, 'INVALID_REQUEST'], route);
                assert.equal((await early(limited, method, route, { length: limit + 1, headers })).status, 413, route);
                for (const length of [100, limit + 1, null]) {
                    const got = await early(limited, method, route, { length, headers });
                    assert.deepEqual([got.status, got.code], [429, 'RATE_LIMITED'], `${route} ${length}`);
                }
            }
        } finally {
            await limited.stop();
        }
    });

    test('still on its way when its sign-in ends does nothing', async () => {
        const [before, temp] = [runSql(server, 'SELECT * FROM invites'), server.tempFiles()];
        const object = plainObject({ files: [{ name: 'late.bin', bytes: fileBytes(10) }] });
        const samId = runSql(server, "SELECT id FROM accounts WHERE role = 'user'")[0].id;
        for (const [method, route, said, extra] of [
            [...ADMIN[0].slice(0, 2), { role: 'admin' }, {}], [...ADMIN[1].slice(0, 2), { disabled: true }, { 'Dropgate-Account': samId }],
            [...START.slice(0, 2), startBody(object), {}],
        ]) {
            const { body: { token } } = await answer(await account.signIn(server, boss.number, ownAddress()));
            const body = Buffer.from(JSON.stringify(said));
            const request = open(server, method, route, { length: body.length, headers: { ...JSON_TYPE, ...bearer(token), ...extra } });
            request.write(body.subarray(0, 5));
            // A moment for the server to pass its headers, and be waiting for the rest.
            await new Promise((resolve) => { setTimeout(resolve, 200); });
            assert.equal((await account.signOut(server, bearer(token))).status, 204);
            request.write(body.subarray(5));
            const got = await request.answered();
            assert.deepEqual([got.status, got.code], [401, 'AUTH_EXPIRED'], route);
            request.gone();
        }
        assert.deepEqual(runSql(server, 'SELECT * FROM invites'), before);
        assert.equal(runSql(server, "SELECT disabled FROM accounts WHERE role = 'user'")[0].disabled, 0);
        assert.deepEqual(server.tempFiles(), temp);
    });
});
