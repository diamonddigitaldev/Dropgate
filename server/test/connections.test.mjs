// Several requests sent on one connection without waiting for their answers:
// they're answered in order, one at a time, and what the server opens to answer
// a request closes with its connection.
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startServer, waitFor } from './helpers/harness.mjs';
import { MINUTE_MS, SMALL_CHUNKS, answer, downloads, fileBytes, plainObject, takeLease, uploadObject } from './helpers/dgup4.mjs';

const ENV = { ENABLE_P2P: 'true', ENABLE_UPLOAD: 'true', RATE_LIMIT_MAX_REQUESTS: '0', UPLOAD_CHUNK_SIZE_BYTES: SMALL_CHUNKS, UPLOAD_MAX_FILE_DOWNLOADS: '0' };
// How many requests may wait on a connection, behind the one being answered.
const MAX_WAITING = 10;
// Longer than a connection holds by itself, so an answer nobody reads isn't finished.
const LONG = 12 * 1024 * 1024;

/** A request as it's sent, with no body. */
const request = (target, { method = 'GET', headers = [] } = {}) => [`${method} ${target} HTTP/1.1`, 'Host: x', ...headers, '', ''].join('\r\n');
const content = (id, lease, ...headers) => request(`/api/v4/objects/${id}/content`, { headers: [...(lease ? [`Dropgate-Lease: ${lease}`] : []), ...headers] });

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
    'an upgrade': (socket) => socket.write(request('/p2p', { headers: ['Connection: Upgrade', 'Upgrade: websocket'] })),
    'a CONNECT': (socket) => socket.write(request('x:1', { method: 'CONNECT' })),
};

describe('requests sent together on one connection', () => {
    let server;
    // An upload whose bytes no connection holds by itself.
    let long;
    before(async () => {
        server = await startServer({ files: true, env: ENV });
        long = (await uploadObject(server, plainObject({ files: [{ name: 'long.bin', bytes: Buffer.alloc(LONG, 7) }] }))).id;
    });
    after(() => server?.stop());
    const noFilesOpen = () => waitFor(async () => (await server.openFiles()).length === 0, { what: 'every file to be closed' });

    test(`are all answered, in order, with up to ${MAX_WAITING} waiting, again and again`, async () => {
        const bytes = fileBytes(200_000);
        const { id } = await uploadObject(server, plainObject({ files: [{ name: 'a.bin', bytes }] }));
        const lease = await takeLease(server, id);
        const socket = await connection(server);
        for (let round = 0; round < 3; round++) {
            // One fewer after the first round, as its last answer can be read before the server is done with it.
            const parts = Array.from({ length: MAX_WAITING - (round ? 2 : 1) }, (_, i) => [i * 20_000, i * 20_000 + 19_999]);
            socket.write([
                request('/api/info'),
                ...parts.map(([from, to]) => content(id, lease, `Range: bytes=${from}-${to}`)),
                request('/js/dropgate-core.js'),
            ].join(''));
            const answers = await readAnswers(socket, parts.length + 2);
            assert.deepEqual(answers.map((a) => a.status), [200, ...parts.map(() => 206), 200]);
            assert.equal(JSON.parse(answers[0].body).name, 'Dropgate Server');
            for (const [i, [from, to]] of parts.entries()) assert.ok(answers[i + 1].body.equals(bytes.subarray(from, to + 1)), `part ${i}`);
        }
        socket.destroy();
        await noFilesOpen();
    });

    test("one whose address can't be read is answered in its turn, and so are those after it", async () => {
        const socket = await connection(server);
        socket.write(['/api/info', '/%zq7', '/api/v4/objects/%zq7', '/api/info'].map((target) => request(target)).join(''));
        const answers = await readAnswers(socket, 4);
        assert.deepEqual(answers.map((a) => [a.status, JSON.parse(a.body).code]), [[200, undefined], [400, 'INVALID_REQUEST'], [400, 'INVALID_REQUEST'], [200, undefined]]);
        socket.destroy();
    });

    test('are answered one at a time: what the later ones ask for isn\'t opened until their turn', async () => {
        const lease = await takeLease(server, long);
        const socket = await connection(server);
        socket.write(content(long, lease).repeat(5) + request('/js/dropgate-core.js').repeat(5));
        await waitFor(async () => (await server.openFiles()).length > 0, { what: 'the first download to start' });
        // Answered on another connection meanwhile, so the server has had time for the rest.
        for (let i = 0; i < 5; i++) assert.equal((await fetch(`${server.baseUrl}/api/info`)).status, 200);
        assert.deepEqual((await server.openFiles()).map((file) => path.basename(file)), [long]);
        socket.destroy();
        await noFilesOpen();
    });

    test(`with more than ${MAX_WAITING} waiting, the connection is closed`, async () => {
        for (const [what, asked] of [
            ['a file', request('/js/dropgate-core.js')], ['no Host', 'GET / HTTP/1.1\r\n\r\n'], ['an unknown Expect', request('/', { headers: ['Expect: zq7'] })],
        ]) {
            // Nothing is read, so the first answer is never finished, and only too many waiting can close the connection.
            const first = content(long, await takeLease(server, long));
            const socket = await connection(server);
            socket.write(first + asked.repeat(MAX_WAITING));
            await waitFor(async () => (await server.openFiles()).length > 0, { what: 'the first answer to start' });
            for (let i = 0; i < 5; i++) assert.equal((await fetch(`${server.baseUrl}/api/info`)).status, 200);
            assert.equal((await server.openFiles()).length, 1, `${what}: ${MAX_WAITING} may wait`);
            socket.destroy();
            await noFilesOpen();

            const over = await connection(server);
            over.write(first + asked.repeat(MAX_WAITING + 1));
            over.resume();
            assert.equal(await Promise.race([new Promise((resolve) => { over.once('close', () => resolve('closed')); }), readAnswers(over, 1).then(() => 'answered')]), 'closed', what);
            await noFilesOpen();
        }
        assert.equal((await fetch(`${server.baseUrl}/api/info`)).status, 200);
    });

    test('with no Host, or an Expect the server doesn\'t know, are refused in their turn, and the connection closes', async () => {
        for (const [asked, status] of [['GET / HTTP/1.1\r\n\r\n', 400], [request('/', { headers: ['Expect: zq7'] }), 417]]) {
            const socket = await connection(server);
            socket.write(request('/api/info') + asked + request('/api/info'));
            const answers = await readAnswers(socket, 3);
            assert.deepEqual(answers.map((a) => a.status), [200, status]);
        }
        // HTTP/1.0 has no Host to leave out.
        const socket = await connection(server);
        socket.write('GET /api/info HTTP/1.0\r\n\r\n');
        assert.deepEqual((await readAnswers(socket, 1)).map((a) => a.status), [200]);
    });

    for (const [how, end] of Object.entries(ENDS)) {
        test(`are dropped when the connection ends with ${how}, and every file is closed`, async () => {
            const lease = await takeLease(server, long);
            for (const asked of [content(long, lease), request('/js/dropgate-core.js')]) {
                const sockets = await Promise.all(Array.from({ length: 5 }, () => connection(server)));
                for (const socket of sockets) socket.write(asked.repeat(5));
                await waitFor(async () => (await server.openFiles()).length > 0, { what: 'an answer to start' });
                for (const socket of sockets) {
                    end(socket);
                    // The server's close is only seen once what it sent has been read.
                    socket.resume();
                }
                await Promise.all(sockets.map((socket) => socket.closed || new Promise((resolve) => { socket.once('close', resolve); })));
                await noFilesOpen();
            }
        });
    }

    test('a client that leaves as soon as it has asked leaves no file open', async () => {
        const lease = await takeLease(server, long);
        for (const asked of [content(long, lease), request('/js/dropgate-core.js')]) {
            for (let i = 0; i < 60; i++) {
                const socket = await connection(server);
                socket.write(asked);
                setImmediate(() => socket.resetAndDestroy());
                await new Promise((resolve) => { socket.once('close', resolve); });
            }
            assert.equal((await fetch(`${server.baseUrl}/api/info`)).status, 200);
            await noFilesOpen();
        }
    });
});

test('a download whose connection ends lets go of its place at the limit, however it ended', async (t) => {
    const server = await startServer({ clock: true, env: ENV });
    t.after(server.stop);
    const object = plainObject({ files: [{ name: 'a.bin', bytes: fileBytes(300_000) }] });
    const leaves = (socket) => setImmediate(() => socket.resetAndDestroy());
    const ways = [
        ...Object.entries(ENDS).map(([how, end]) => [`waiting, then ${how}`, true, end]),
        // Whether it leaves before the server has found the upload is down to timing, so it's tried several times.
        ...Array.from({ length: 12 }, (_, i) => [`leaving as soon as it has asked, ${i + 1}`, false, leaves]),
    ];
    const ids = [];
    for (const [, waits, end] of ways) {
        const { id } = await uploadObject(server, object, { maxDownloads: 1 });
        ids.push(id);
        const socket = await connection(server);
        socket.write((waits ? request('/js/dropgate-core.js') : '') + content(id));
        end(socket);
        socket.resume();
        await new Promise((resolve) => { socket.once('close', resolve); });
    }
    assert.equal((await fetch(`${server.baseUrl}/api/info`)).status, 200);
    // Its lease ends 5 minutes on. One that sent any bytes was the upload's one download, so then the upload has gone.
    await server.advanceClock(6 * MINUTE_MS);
    for (const [i, [how]] of ways.entries()) {
        const take = async () => (await answer(await downloads.take(server, ids[i]))).status;
        let status = await take();
        // The server may have found the upload, and taken its lease, only after the clock moved. That lease ends by the next move.
        if (status === 423) {
            await server.advanceClock(6 * MINUTE_MS);
            status = await take();
        }
        assert.ok(status === 201 || status === 404, `${how}: ${status}`);
    }
});
