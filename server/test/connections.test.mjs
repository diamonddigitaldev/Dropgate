// Several requests sent on one connection without waiting for their answers:
// they're answered in order, one at a time, up to a limit, and a connection that
// ends with requests still on it drops them.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import net from 'node:net';
import { after, before, describe, test } from 'node:test';
import { startServer, waitFor } from './helpers/harness.mjs';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');

const ENV = { ENABLE_P2P: 'true', RATE_LIMIT_MAX_REQUESTS: '0' };
// How many requests may wait on a connection, behind the one being answered.
const MAX_WAITING = 10;
// A static file the server ships, big enough that an answer nobody reads isn't finished.
const BIG = '/js/dropgate-core.js';

/** A request as it's sent, with no body. */
const request = (target, { method = 'GET', headers = ['Host: x'] } = {}) => [`${method} ${target} HTTP/1.1`, ...headers, '', ''].join('\r\n');

/** A connection of the test's own. It reads nothing until it's asked to. */
const connection = (server) => new Promise((resolve) => {
    const socket = net.connect(Number(new URL(server.baseUrl).port), '127.0.0.1', () => {
        socket.pause();
        resolve(socket);
    });
    socket.on('error', () => {});
});

/** Reads this many answers, or those that came whole before the connection closed. */
const readAnswers = (socket, count) => new Promise((resolve) => {
    let held = Buffer.alloc(0);
    const answers = [];
    const onData = (part) => {
        held = Buffer.concat([held, part]);
        for (;;) {
            const end = held.indexOf('\r\n\r\n');
            if (end === -1) return;
            const head = held.toString('latin1', 0, end);
            // One with no length has no body, only the mark that ends it.
            const length = Number(/^content-length: (\d+)/im.exec(head)?.[1] ?? '0\r\n\r\n'.length);
            if (held.length < end + 4 + length) return;
            answers.push({ status: Number(head.slice(9, 12)), body: held.subarray(end + 4, end + 4 + length) });
            held = held.subarray(end + 4 + length);
            if (answers.length === count) {
                socket.off('data', onData);
                resolve(answers);
            }
        }
    };
    socket.on('data', onData);
    socket.once('close', () => resolve(answers));
    socket.resume();
});

/** The ways a connection ends with requests on it unanswered. */
const ENDS = {
    'the client leaving': (socket) => socket.destroy(),
    'an upgrade': (socket) => socket.write(request('/p2p', { headers: ['Host: x', 'Connection: Upgrade', 'Upgrade: websocket'] })),
    'a CONNECT': (socket) => socket.write(request('x:1', { method: 'CONNECT' })),
};

const info = async (server) => (await fetch(`${server.baseUrl}/api/info`)).status;

/** Uploads one file in a single chunk and returns its id, for a download the test can pipeline. */
const uploadFile = async (server, bytes) => {
    const base = server.baseUrl;
    const init = await (await fetch(`${base}/upload/init`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filename: 'big.bin', lifetime: 3600000, isEncrypted: false, totalSize: bytes.length, totalChunks: 1, maxDownloads: 0 }) })).json();
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    await fetch(`${base}/upload/chunk`, { method: 'POST', headers: { 'x-upload-id': init.uploadId, 'x-chunk-index': '0', 'x-chunk-hash': hash, 'content-type': 'application/octet-stream' }, body: bytes });
    return (await (await fetch(`${base}/upload/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uploadId: init.uploadId }) })).json()).id;
};

describe('requests sent together on one connection', () => {
    let server;
    before(async () => { server = await startServer({ env: ENV }); });
    after(() => server?.stop());

    test('are answered in order, each whole and its own', async () => {
        const files = ['/css/index.css', '/js/download-standard.js', '/js/tooltips.js'];
        const wanted = await Promise.all(files.map(async (f) => Buffer.from(await (await fetch(`${server.baseUrl}${f}`)).arrayBuffer())));
        const socket = await connection(server);
        socket.write(files.map((f) => request(f)).join(''));
        const answers = await readAnswers(socket, files.length);
        assert.deepEqual(answers.map((a) => a.status), files.map(() => 200));
        for (const [i, body] of wanted.entries()) assert.ok(answers[i].body.equals(body), `file ${i} came back whole and in order`);
        socket.destroy();
    });

    test(`up to ${MAX_WAITING} may wait: the connection stays open and the server still answers`, async () => {
        const socket = await connection(server);
        // One answer nobody reads holds the connection, and MAX_WAITING more wait behind it.
        socket.write(request(BIG).repeat(1 + MAX_WAITING));
        const closedEarly = await Promise.race([
            new Promise((resolve) => { socket.once('close', () => resolve(true)); }),
            new Promise((resolve) => { setTimeout(() => resolve(false), 500); }),
        ]);
        assert.equal(closedEarly, false, 'the connection with MAX_WAITING waiting stays open');
        assert.equal(await info(server), 200, 'the server still answers another connection');
        socket.destroy();
    });

    test(`with more than ${MAX_WAITING} waiting, the connection is closed`, async () => {
        for (const [what, asked] of [
            ['a file', request(BIG)],
            ['no Host', 'GET / HTTP/1.1\r\n\r\n'],
            ['an unknown Expect', request('/', { headers: ['Host: x', 'Expect: zq7'] })],
        ]) {
            const socket = await connection(server);
            // The first answer is never read, so only too many waiting can close the connection.
            socket.write(request(BIG) + asked.repeat(MAX_WAITING + 1));
            socket.resume();
            const outcome = await Promise.race([
                new Promise((resolve) => { socket.once('close', () => resolve('closed')); }),
                readAnswers(socket, 1).then(() => 'answered'),
                new Promise((resolve) => { setTimeout(() => resolve('open'), 2000); }),
            ]);
            assert.equal(outcome, 'closed', `${what}: one more than may wait closes the connection`);
        }
        assert.equal(await info(server), 200);
    });

    test('with no Host, or an Expect the server doesn\'t know, are refused in their turn, and the connection closes', async () => {
        for (const [asked, status] of [['GET / HTTP/1.1\r\n\r\n', 400], [request('/', { headers: ['Host: x', 'Expect: zq7'] }), 417]]) {
            const socket = await connection(server);
            socket.write(request('/api/info') + asked);
            const answers = await readAnswers(socket, 2);
            assert.deepEqual(answers.map((a) => a.status), [200, status]);
        }
        // HTTP/1.0 has no Host to leave out.
        const socket = await connection(server);
        socket.write('GET /api/info HTTP/1.0\r\n\r\n');
        assert.deepEqual((await readAnswers(socket, 1)).map((a) => a.status), [200]);
    });

    for (const [how, end] of Object.entries(ENDS)) {
        test(`are dropped when the connection ends with ${how}, and the server carries on`, async () => {
            const socket = await connection(server);
            socket.write(request(BIG).repeat(5));
            // Give the server a moment to start answering the first.
            await waitFor(async () => (await info(server)) === 200, { what: 'the server to answer' });
            end(socket);
            socket.resume();
            await Promise.race([
                new Promise((resolve) => { socket.once('close', resolve); }),
                new Promise((resolve) => { setTimeout(resolve, 2000); }),
            ]);
            assert.equal(await info(server), 200, 'the server still answers after the connection ends');
        });
    }

    test('a PeerJS WebSocket upgrade still connects', async () => {
        const url = `${server.baseUrl.replace('http', 'ws')}/peerjs/peerjs?key=peerjs&id=11111111-1111-4111-8111-111111111111&token=abcdef`;
        const opened = await new Promise((resolve) => {
            const ws = new WebSocket(url);
            const timer = setTimeout(() => { ws.terminate(); resolve(false); }, 3000);
            ws.on('open', () => { clearTimeout(timer); ws.close(); resolve(true); });
            ws.on('error', () => { clearTimeout(timer); resolve(false); });
        });
        assert.ok(opened, 'the PeerJS upgrade is answered 101 and the socket opens');
    });
});

// The heart of it: later requests aren't worked on until their turn, so what they
// open isn't opened early. A download opens the file it sends, so the files the
// server has open show how many answers are being worked on at once.
test('later requests on a connection aren\'t worked on until their turn', async (t) => {
    const server = await startServer({ files: true, env: { ...ENV, ENABLE_UPLOAD: 'true', UPLOAD_MAX_FILE_DOWNLOADS: '0' } });
    t.after(() => server.stop());
    // Big enough that a download nobody reads stalls with its file still open.
    const id = await uploadFile(server, crypto.randomBytes(2_000_000));
    const opened = (files) => files.filter((f) => f.endsWith(id));
    const socket = await connection(server);
    // Several downloads of it, pipelined, with nothing read.
    socket.write(request(`/api/file/${id}`).repeat(5));
    await waitFor(async () => opened(await server.openFiles()).length > 0, { what: 'the first download to start' });
    // Answer other connections meanwhile, so the server has had time for the rest if it were going to.
    for (let i = 0; i < 5; i++) assert.equal(await info(server), 200);
    assert.equal(opened(await server.openFiles()).length, 1, 'only the download being answered has its file open; the rest wait their turn');
    socket.destroy();
});
