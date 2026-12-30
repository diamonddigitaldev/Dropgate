// How the API answers when something's wrong, and who may call it: every
// error is JSON with a code, nothing from the request comes back in it, and
// CORS lets any origin send Dropgate's headers and read the ones its answers
// carry, while pages get no CORS headers at all.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startServer, waitFor } from './helpers/harness.mjs';
import { downloads, encryptedObject, fileBytes, uploadObject } from './helpers/dgup4.mjs';

const ORIGIN = 'https://integrator.example';
const ALLOWED = ['Content-Type', 'Content-Digest', 'Range', 'If-Range', 'Authorization', 'Dropgate-Upload', 'Dropgate-Lease', 'Dropgate-Manage-Token', 'Dropgate-Account', 'Dropgate-Invite'];
const EXPOSED = ['ETag', 'Content-Range', 'Accept-Ranges', 'Retry-After', 'Content-Length', 'Dropgate-Lease'];

const headerList = (value) => (value ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean).sort();
const lowerSorted = (names) => names.map((h) => h.toLowerCase()).sort();

/** An answer's status, its type, and its body as JSON. */
async function jsonAnswer(res) {
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/, `${res.url} answered ${res.status} with something other than JSON`);
    return { status: res.status, body: await res.json() };
}

describe('errors', () => {
    let server;

    before(async () => {
        server = await startServer({ env: { ENABLE_UPLOAD: 'true', RATE_LIMIT_MAX_REQUESTS: '0' } });
    });
    after(() => server?.stop());

    test('a route under /api/v4 that doesn\'t exist answers 404 NOT_FOUND, and isn\'t cached', async () => {
        for (const route of ['/api/v4', '/api/v4/', '/api/v4/no-such-route', `/api/v4/objects/${randomUUID()}/nothing`]) {
            const res = await fetch(server.baseUrl + route, { method: 'POST' });
            assert.equal(res.headers.get('cache-control'), 'no-store', route);
            assert.deepEqual(await jsonAnswer(res), { status: 404, body: { code: 'NOT_FOUND', error: 'There is nothing here.' } }, route);
        }
    });

    test('a request body that can\'t be read answers 400 INVALID_REQUEST, and one too large 413 TOO_LARGE, uncached and quoting none of it', async () => {
        const send = (route, body) => fetch(server.baseUrl + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        const unreadable = await send('/api/v4/uploads', '{"files": zq7BODY');
        assert.equal(unreadable.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await jsonAnswer(unreadable), { status: 400, body: { code: 'INVALID_REQUEST', error: "The request couldn't be read." } });

        const tooLarge = await send('/api/v4/uploads', JSON.stringify({ files: 'zq7BODY'.repeat(400_000) }));
        assert.equal(tooLarge.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await jsonAnswer(tooLarge), { status: 413, body: { code: 'TOO_LARGE', error: 'The request is too large.' } });

        // A route that takes no body doesn't read one, so nothing about it can be wrong.
        for (const body of ['{"files": zq7BODY', JSON.stringify({ files: 'zq7BODY'.repeat(400_000) })]) {
            assert.deepEqual(await jsonAnswer(await send('/api/v4/upload/complete', body)), { status: 404, body: { code: 'NOT_FOUND', error: 'The server has no such upload.' } });
        }
    });

    test('an error while answering gives 500 SERVER_ERROR, and the log names the route\'s pattern, never its ID', async () => {
        // A stored upload's object that can't be read: a folder where its file should be. (One
        // that has gone from disk, as when an expiry races a download, is simply not there.)
        const object = encryptedObject({ files: [{ name: 'unreadable.bin', bytes: fileBytes(1000) }], chunkSize: 5 * 1024 * 1024 });
        const { id } = await uploadObject(server, object);
        fs.rmSync(path.join(server.uploadsDir, 'objects', id));
        fs.mkdirSync(path.join(server.uploadsDir, 'objects', id));

        const mark = server.mark();
        const res = await downloads.metadata(server, id);
        assert.deepEqual(await jsonAnswer(res), { status: 500, body: { code: 'SERVER_ERROR', error: 'Something went wrong on the server.' } });

        await waitFor(() => server.since(mark).stderr.includes('[ERROR]'), { what: 'the error\'s log line' });
        const { stdout, stderr } = server.since(mark);
        const lines = (stdout + stderr).split(/\r?\n/).filter(Boolean);
        assert.equal(lines.length, 1, `one line was written, not:\n${lines.join('\n')}`);
        assert.match(lines[0], /\[ERROR\] Unexpected error while answering a request to GET \/api\/v4\/objects\/:id \(Error, E[A-Z]+\)\.$/);
        assert.ok(!lines[0].includes(id), 'the log line holds the upload\'s ID');
    });
});

describe('an address whose %-encoding is broken', () => {
    // Every route with a parameter, in each one.
    const ROUTES = [
        ['GET', '/%'], ['GET', '/%ff'], ['GET', '/%zq7'], ['HEAD', '/%zq7'], ['POST', '/%zq7'],
        ['GET', '/p2p/%'], ['GET', '/p2p/%zq7'], ['GET', '/b/%zq7'],
        ['GET', '/api/v4/objects/%'], ['GET', '/api/v4/objects/%zq7'], ['DELETE', '/api/v4/objects/%zq7'],
        ['POST', '/api/v4/objects/%zq7/leases'], ['GET', '/api/v4/objects/%zq7/content'],
        ['GET', '/api/v4/leases/%zq7'], ['GET', '/api/v4/leases/%zq7/files/0'], ['GET', '/api/v4/leases/zq7/files/%zq7'],
        ['PUT', '/api/v4/upload/chunks/%zq7'],
    ];
    // No route takes these: what's there is a file or nothing.
    const NOT_ROUTES = ['/js/%zq7', '/css/%zq7.css', '/zq7/%ff/zq7', '/api/%zq7', '/api/v4/%zq7'];
    const REFUSED = "[DEBUG] Refused a request whose address couldn't be read.";
    const linesSince = (server, mark) => {
        const { stdout, stderr } = server.since(mark);
        return (stdout + stderr).split(/\r?\n/).filter(Boolean);
    };

    for (const level of ['DEBUG', 'INFO']) {
        test(`an address that can't be read answers 400 INVALID_REQUEST on every route, with nothing of it in the answer or the log, at ${level}`, async (t) => {
            const server = await startServer({ env: { ENABLE_UPLOAD: 'true', ENABLE_P2P: 'true', RATE_LIMIT_MAX_REQUESTS: '0', LOG_LEVEL: level } });
            t.after(server.stop);
            await waitFor(() => server.output.stdout.includes('is running'), { what: 'the startup log' });
            const mark = server.mark();
            for (const [method, route] of ROUTES) {
                const res = await fetch(server.baseUrl + route, { method });
                assert.equal(res.status, 400, `${method} ${route}`);
                if (method === 'HEAD') continue;
                assert.deepEqual(await jsonAnswer(res), { status: 400, body: { code: 'INVALID_REQUEST', error: "The request couldn't be read." } }, `${method} ${route}`);
            }
            for (const route of NOT_ROUTES) {
                const res = await fetch(server.baseUrl + route);
                assert.equal(res.status, 404, route);
                assert.ok(!(await res.text()).includes('zq7'), route);
            }
            if (level === 'DEBUG') await waitFor(() => linesSince(server, mark).length >= ROUTES.length, { what: 'the log lines' });
            await new Promise((resolve) => setTimeout(resolve, 300));
            assert.deepEqual(linesSince(server, mark).map((line) => line.replace(/^\[[^\]]+\] /, '')), level === 'DEBUG' ? ROUTES.map(() => REFUSED) : []);
        });
    }

    test("the same error from the server's own code is still 500 SERVER_ERROR, logged at ERROR", async (t) => {
        const server = await startServer({
            env: { RATE_LIMIT_MAX_REQUESTS: '0' },
            prepare: (dir) => fs.writeFileSync(path.join(dir, 'views', 'pages', 'older-version.ejs'), "<%= decodeURIComponent('%') %>"),
        });
        t.after(server.stop);
        const mark = server.mark();
        assert.deepEqual(await jsonAnswer(await fetch(`${server.baseUrl}/b/zq7`)), { status: 500, body: { code: 'SERVER_ERROR', error: 'Something went wrong on the server.' } });
        await waitFor(() => server.since(mark).stderr.includes('[ERROR]'), { what: "the error's log line" });
        assert.match(server.since(mark).stderr, /\[ERROR\] Unexpected error while answering a request to GET \/b\/:id \(URIError\)\.\r?\n$/);
    });
});

test('the rate limit answers 429 RATE_LIMITED, with Retry-After, and isn\'t cached', async (t) => {
    const server = await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '1' } });
    t.after(server.stop);
    assert.equal((await fetch(`${server.baseUrl}/api/info`)).status, 200);
    const res = await fetch(`${server.baseUrl}/api/info`);
    assert.ok(Number(res.headers.get('retry-after')) > 0, 'Retry-After gives a number of seconds');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await jsonAnswer(res), { status: 429, body: { code: 'RATE_LIMITED', error: 'Too many requests. Try again later.' } });
});

test("a client that leaves as soon as it has asked isn't logged as a problem with the server's setup", async (t) => {
    // The server looks for a file of the request's name before the limiter has its turn. This copy says
    // when it's asked to, and only looks once that request's connection has closed.
    const waits = `{
        const fs = require('fs');
        const { stat } = fs;
        let socket;
        require('diagnostics_channel').subscribe('net.server.socket', (opened) => { socket ??= opened.socket; });
        fs.stat = (...args) => {
            if (!socket) return stat(...args);
            fs.stat = stat;
            socket.once('close', () => stat(...args));
            fs.writeFileSync('asked', '');
        };
    }\n`;
    const server = await startServer({
        env: { LOG_LEVEL: 'DEBUG' },
        prepare: (dir) => fs.writeFileSync(path.join(dir, 'server.js'), waits + fs.readFileSync(path.join(dir, 'server.js'), 'utf8')),
    });
    t.after(server.stop);
    // The limiter checks for an address only at its first request, so that's this one.
    const socket = net.connect(Number(new URL(server.baseUrl).port), '127.0.0.1');
    socket.on('error', () => {});
    socket.write('GET /api/info HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitFor(() => fs.existsSync(path.join(server.dir, 'asked')), { what: 'the server to read the request' });
    socket.resetAndDestroy();
    await waitFor(() => server.output.stdout.includes('[DEBUG] A request had no client address. The client had probably left.'), { what: 'the log line' });
    assert.equal((await fetch(`${server.baseUrl}/api/info`)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(server.output.stderr.includes('[ERROR]'), false, server.output.stderr);
});

test('a client address the rate limiter can\'t read is logged by its code alone, and not at all at NONE', async () => {
    // A reverse proxy that passes the client's port along with its address.
    const address = '203.0.113.9:4567';
    for (const level of ['NONE', 'ERROR']) {
        const server = await startServer({ env: { LOG_LEVEL: level, TRUST_PROXY: '1' } });
        try {
            const res = await fetch(`${server.baseUrl}/api/info`, { headers: { 'X-Forwarded-For': address } });
            assert.equal(res.status, 200);
            await new Promise((resolve) => setTimeout(resolve, 300));
            const written = server.output.stdout + server.output.stderr;
            assert.ok(!written.includes('203.0.113.9'), `${level}: the address was written`);
            if (level === 'NONE') {
                assert.equal(written, '', 'NONE: something was written');
            } else {
                assert.match(written, /\[ERROR\] The rate limiter reported a problem with the server's setup \(ValidationError, ERR_ERL_INVALID_IP_ADDRESS\)\./);
            }
        } finally {
            await server.stop();
        }
    }
});

describe('CORS', () => {
    let server;

    before(async () => {
        server = await startServer({ env: { ENABLE_UPLOAD: 'true', RATE_LIMIT_MAX_REQUESTS: '0' } });
    });
    after(() => server?.stop());

    test('any origin may send the API Dropgate\'s request headers, and only those', async () => {
        for (const route of ['/api/v4/upload', '/api/info']) {
            const res = await fetch(server.baseUrl + route, {
                method: 'OPTIONS',
                headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'dropgate-upload, content-digest, x-something-else' },
            });
            assert.equal(res.status, 204, route);
            assert.equal(res.headers.get('access-control-allow-origin'), '*', route);
            assert.deepEqual(headerList(res.headers.get('access-control-allow-headers')), lowerSorted(ALLOWED), route);
            const methods = headerList(res.headers.get('access-control-allow-methods'));
            for (const method of ['get', 'put', 'patch', 'post', 'delete']) assert.ok(methods.includes(method), `${route}: ${method}`);
        }
    });

    test('the API\'s answers let any origin read ETag, Content-Range, Accept-Ranges, Retry-After, Content-Length and Dropgate-Lease', async () => {
        for (const route of ['/api/info', '/api/v4/no-such-route']) {
            const res = await fetch(server.baseUrl + route, { headers: { Origin: ORIGIN } });
            await res.arrayBuffer();
            assert.equal(res.headers.get('access-control-allow-origin'), '*', route);
            assert.deepEqual(headerList(res.headers.get('access-control-expose-headers')), lowerSorted(EXPOSED), route);
        }
    });

    test('pages and the web UI\'s files get no CORS headers', async () => {
        for (const route of ['/', '/js/theme.js', `/${randomUUID()}`]) {
            const res = await fetch(server.baseUrl + route, { headers: { Origin: ORIGIN } });
            await res.arrayBuffer();
            const cors = [...res.headers.keys()].filter((name) => name.startsWith('access-control-'));
            assert.deepEqual(cors, [], route);
        }
    });
});
