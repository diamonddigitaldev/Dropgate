// Where a sign-in is needed with accounts on, against the real server: every
// request of an upload, and every CREATE of a direct transfer's room. And where
// it never is: downloads, the uploader's delete, /api/info and a receiver's
// JOIN. The account routes themselves are in accounts-api.test.mjs.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startServer, waitFor } from './helpers/harness.mjs';
import {
    MINUTE_MS, SMALL_CHUNKS, answer, bytesOf, downloads, encryptedObject, fileBytes, manageToken, plainObject, sendChunks, startBody, uploads,
} from './helpers/dgup4.mjs';
import { DAY_MS, account, bearer, from, join, runSql, signInAgain } from './helpers/accounts.mjs';
import { BY, ERROR, TYPE, askCode, connect, errorMessage, expectError, joinByCode, joinRoom, msg, openRoom } from './helpers/rendezvous.mjs';

const ENV = {
    ENABLE_ACCOUNTS: 'true', ENABLE_UPLOAD: 'true', UPLOAD_PRESERVE_UPLOADS: 'true', UPLOAD_CHUNK_SIZE_BYTES: SMALL_CHUNKS,
    UPLOAD_MAX_FILE_DOWNLOADS: '0', TRUST_PROXY: '1', RATE_LIMIT_MAX_REQUESTS: '0',
};
const AUTH_REQUIRED = { status: 401, body: { code: 'AUTH_REQUIRED', error: 'Sign in first.' } };
const AUTH_EXPIRED = { status: 401, body: { code: 'AUTH_EXPIRED', error: 'Your sign-in has ended. Sign in again.' } };
const SERVER_ERROR = { status: 500, body: { code: 'SERVER_ERROR', error: 'Something went wrong on the server.' } };

let addresses = 0;
/** An address no other test has used, in a /56 of its own. */
const ownAddress = () => from(`2001:db8:${(++addresses).toString(16)}::1`);
const madeUp = () => randomBytes(32).toString('base64url');
const output = (server) => server.output.stdout + server.output.stderr;
const twoChunks = () => plainObject({ files: [{ name: 'two.bin', bytes: fileBytes(70_000) }] });

/** Starts an upload as this token's account, and gives its upload ID. */
const startAs = async (server, token, object, options) => {
    const started = await answer(await uploads.start(server, startBody(object, options), { ...bearer(token), ...ownAddress() }));
    assert.equal(started.status, 201);
    return started.body.uploadId;
};
const chunkAs = (server, token, uploadId, object, index) => uploads.chunk(server, uploadId, index, object.chunks[index], { headers: bearer(token) });

/** A whole upload as this token's account: the stored upload's ID, and its manage token. */
const uploadAs = async (server, token, object, options = {}) => {
    const manage = manageToken();
    const uploadId = await startAs(server, token, object, { manageTokenHash: manage.hash, ...options });
    for (let i = 0; i < object.chunks.length; i++) assert.equal((await chunkAs(server, token, uploadId, object, i)).status, 200);
    const finished = await answer(await uploads.complete(server, uploadId, bearer(token)));
    assert.equal(finished.status, 201);
    return { id: finished.body.id, manageToken: manage.token };
};

/** Every request an upload makes, with these headers. */
const uploadRequests = (server, uploadId, object, headers) => ({
    start: () => uploads.start(server, startBody(object), { ...ownAddress(), ...headers }),
    chunk: () => uploads.chunk(server, uploadId, 1, object.chunks[1], { headers }),
    status: () => uploads.status(server, uploadId, headers),
    pause: () => uploads.pause(server, uploadId, headers),
    resume: () => uploads.resume(server, uploadId, headers),
    complete: () => uploads.complete(server, uploadId, headers),
    cancel: () => uploads.cancel(server, uploadId, headers),
});

describe('uploads', () => {
    let server;

    before(async () => {
        server = await startServer({ env: ENV });
    });

    after(() => server?.stop());

    test('every request of one needs a token that\'s held: without, AUTH_REQUIRED, with another, AUTH_EXPIRED, and neither changes it', async () => {
        const { token } = await join(server, {}, ownAddress());
        const signedOut = (await join(server, {}, ownAddress())).token;
        assert.equal((await account.signOut(server, bearer(signedOut))).status, 204);
        const object = twoChunks();
        const uploadId = await startAs(server, token, object);
        assert.equal((await chunkAs(server, token, uploadId, object, 0)).status, 200);
        const status = async () => (await answer(await uploads.status(server, uploadId, bearer(token)))).body;
        const before = await status();

        const refused = [
            ...[{}, { Authorization: '' }, { Authorization: token }, { Authorization: 'Bearer' }, { Authorization: `Basic ${token}` }, { Authorization: `Bearer ${token} x` }].map((h) => [h, AUTH_REQUIRED]),
            ...['abc', madeUp(), `${token}=`, signedOut].map((t) => [bearer(t), AUTH_EXPIRED]),
        ];
        for (const [headers, expected] of refused) {
            for (const [name, request] of Object.entries(uploadRequests(server, uploadId, object, headers))) {
                const res = await request();
                assert.equal(res.headers.get('Cache-Control'), 'no-store');
                assert.deepEqual(await answer(res), expected, `${name} with ${JSON.stringify(headers)}`);
            }
        }
        // Nothing was started, paused, resumed, finished or cancelled, and no chunk was taken.
        const now = await status();
        assert.deepEqual({ ...now, expiresInMs: 0 }, { ...before, expiresInMs: 0 });
        assert.deepEqual(server.tempFiles(), [uploadId]);
        for (const name of ['pause', 'resume', 'chunk', 'status', 'complete', 'cancel']) {
            const { status: given } = await uploadRequests(server, uploadId, object, bearer(token))[name]();
            assert.equal(given, { complete: 201, cancel: 404 }[name] ?? 200, `${name} with the right one`);
        }
    });

    test('any sign-in may carry on an upload, as it holds nothing of whose it is', async () => {
        const [one, other] = [await join(server, {}, ownAddress()), await join(server, {}, ownAddress())];
        const object = twoChunks();
        const uploadId = await startAs(server, one.token, object);
        await chunkAs(server, one.token, uploadId, object, 0);
        await chunkAs(server, other.token, uploadId, object, 1);
        assert.equal((await uploads.complete(server, uploadId, bearer(other.token))).status, 201);
    });

    test('a stored upload has nothing of its account: no field, and no number, token, name or ID anywhere with the uploads', async () => {
        const { number, token, name } = await join(server, { name: 'zq7-the-uploader' }, ownAddress());
        const [{ id: accountId }] = runSql(server, 'SELECT id FROM accounts WHERE name = ?', name);
        const { id } = await uploadAs(server, token, encryptedObject({ files: [{ name: 'a.bin', bytes: fileBytes(70_000) }] }), { maxDownloads: 1 });
        const record = server.records('objects.sqlite').find((r) => r.id === id);
        assert.deepEqual(Object.keys(record.value).sort(), ['downloadCount', 'encrypted', 'expiresAt', 'manageTokenHash', 'maxDownloads', 'meta', 'size'].sort());
        const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
        for (const file of walk(server.uploadsDir)) {
            const bytes = fs.readFileSync(file).toString('latin1');
            for (const secret of [number, token, name, accountId]) assert.ok(!bytes.includes(secret) && !file.includes(secret), `${file} holds ${secret}`);
        }
    });

    for (const [how, sql] of [['removed', 'DELETE FROM accounts WHERE name = ?'], ['disabled', 'UPDATE accounts SET disabled = 1 WHERE name = ?']]) {
        test(`an account ${how} part-way stops its upload at the next request, and nobody else's`, async () => {
            const gone = await join(server, { name: `to be ${how}` }, ownAddress());
            const other = await join(server, {}, ownAddress());
            const object = twoChunks();
            const uploadId = await startAs(server, gone.token, object);
            const othersId = await startAs(server, other.token, object);
            await chunkAs(server, gone.token, uploadId, object, 0);
            await chunkAs(server, other.token, othersId, object, 0);
            const stored = server.storedFiles().length;
            assert.equal(runSql(server, sql, `to be ${how}`).changes, 1);
            assert.deepEqual(await answer(await chunkAs(server, gone.token, uploadId, object, 1)), AUTH_EXPIRED);
            assert.deepEqual(await answer(await uploads.complete(server, uploadId, bearer(gone.token))), AUTH_EXPIRED);
            assert.equal(server.storedFiles().length, stored);
            assert.equal((await chunkAs(server, other.token, othersId, object, 1)).status, 200);
            assert.equal((await uploads.complete(server, othersId, bearer(other.token))).status, 201);
        });
    }

    test('the uploader\'s delete needs its manage token and no sign-in, and ignores one sent', async () => {
        const { token } = await join(server, {}, ownAddress());
        for (const headers of [{}, bearer(madeUp())]) {
            const stored = await uploadAs(server, token, twoChunks());
            const remove = (given) => fetch(`${server.baseUrl}/api/v4/objects/${stored.id}`, { method: 'DELETE', headers: { 'Dropgate-Manage-Token': given, ...headers } });
            assert.equal((await remove(manageToken().token)).status, 403, 'with another upload\'s');
            assert.equal((await remove(stored.manageToken)).status, 204);
        }
        const stored = await uploadAs(server, token, twoChunks());
        const signedIn = await fetch(`${server.baseUrl}/api/v4/objects/${stored.id}`, { method: 'DELETE', headers: bearer(token) });
        assert.equal(signedIn.status, 403, 'and a sign-in alone deletes nothing');
    });

    test('a download needs no sign-in, and is the same with one, good or not', async () => {
        const { token } = await join(server, {}, ownAddress());
        const object = twoChunks();
        const { id } = await uploadAs(server, token, object, { maxDownloads: 0 });
        const runs = [];
        for (const headers of [{}, { Authorization: 'Basic x' }, bearer(madeUp()), bearer(token)]) {
            const call = (route, method = 'GET', more = {}) => fetch(server.baseUrl + route, { method, headers: { ...headers, ...more } });
            const run = [];
            const metadata = await answer(await call(`/api/v4/objects/${id}`));
            delete metadata.body.expiresInMs;
            run.push(metadata);
            const taken = await answer(await call(`/api/v4/objects/${id}/leases`, 'POST'));
            assert.equal(taken.status, 201);
            const lease = taken.body.lease;
            const naming = { 'Dropgate-Lease': lease };
            run.push(await bytesOf(await call(`/api/v4/objects/${id}/content`, 'GET', { ...naming, Range: 'bytes=10-99' }), 'content-range'));
            run.push(await bytesOf(await call(`/api/v4/objects/${id}/content`, 'GET', naming)));
            run.push((await call('/api/v4/lease/pause', 'POST', naming)).status, (await call('/api/v4/lease/renew', 'POST', naming)).status);
            run.push(await bytesOf(await call(`/api/v4/leases/${lease}/files/0`)), (await call('/api/v4/lease', 'DELETE', naming)).status);
            run.push((await call(`/${id}`)).status, await answer(await call('/api/info')));
            runs.push(run);
        }
        assert.equal(runs[0][0].status, 200);
        assert.equal(runs[0][1].status, 206);
        assert.ok(runs[0][2].bytes.equals(object.bytes));
        for (const run of runs.slice(1)) assert.deepEqual(run, runs[0]);
    });

    test('core\'s client, its sign-in ended part-way, asks for another once and finishes the upload', async () => {
        const big = await startServer({ env: { ...ENV, UPLOAD_CHUNK_SIZE_BYTES: String(5 * 1024 * 1024) } });
        try {
            const { number, token } = await join(big, {}, ownAddress());
            const { DropgateClient } = await big.loadCore();
            const asked = [];
            const sent = [];
            const client = new DropgateClient({
                server: big.baseUrl,
                auth: async ({ operation, reason }) => {
                    asked.push(`${operation} ${reason}`);
                    return { token: reason === 'expired' ? await signInAgain(big, number, ownAddress()) : token };
                },
                fetchFn: async (url, init = {}) => {
                    // The sign-in ends as the second chunk goes.
                    if (/\/chunks\/1$/.test(String(url)) && !sent.includes('ended')) {
                        sent.push('ended');
                        await account.signOut(big, bearer(token));
                    }
                    const res = await fetch(url, init);
                    if (/\/chunks\//.test(String(url))) sent.push(res.status);
                    return res;
                },
            });
            const bytes = randomBytes(12 * 1024 * 1024);
            const handle = client.hosted.upload({ files: new File([bytes], 'big.bin'), encrypt: false, lifetimeMs: 60 * MINUTE_MS, maxDownloads: 1 });
            const outcome = await handle.result;
            assert.equal(outcome.status, 'completed', String(outcome.error));
            assert.deepEqual(asked, ['hosted.upload required', 'hosted.upload expired']);
            assert.ok(sent.includes(401), 'a chunk was refused');
            const taken = await answer(await downloads.take(big, outcome.value.id));
            assert.ok((await bytesOf(await downloads.content(big, outcome.value.id, taken.body.lease))).bytes.equals(bytes));
        } finally {
            await big.stop();
        }
    });

    test('a chunk refused for its sign-in or the rate limit keeps the connection for a body no longer than an upload may send, and closes it for any other', async () => {
        /** The answer to a chunk's headers and first byte, with the rest of its body never sent. */
        const refused = (to, length, headers = {}) => new Promise((resolve, reject) => {
            const req = http.request(`${to.baseUrl}/api/v4/upload/chunks/0`, {
                method: 'PUT', agent: new http.Agent({ keepAlive: true }),
                headers: { 'Dropgate-Upload': madeUp(), ...(length === null ? {} : { 'Content-Length': length }), ...headers },
            }, (res) => {
                resolve([res.statusCode, res.headers.connection]);
                req.destroy();
            });
            req.on('error', reject);
            req.write('x');
        });
        // An upload's start, which is longer than these chunks.
        const longest = 2 * 1024 * 1024;
        for (const headers of [{}, bearer(madeUp())]) {
            assert.deepEqual(await refused(server, longest, headers), [401, 'keep-alive']);
            assert.deepEqual(await refused(server, longest + 1, headers), [401, 'close']);
            assert.deepEqual(await refused(server, null, headers), [401, 'close'], 'no length given');
        }

        const limited = await startServer({ env: { ...ENV, RATE_LIMIT_MAX_REQUESTS: '1' } });
        try {
            await refused(limited, longest);
            assert.deepEqual(await refused(limited, longest), [429, 'keep-alive']);
            assert.deepEqual(await refused(limited, longest + 1), [429, 'close']);
        } finally {
            await limited.stop();
        }
    });

    test('a sign-in that runs out stops its upload, which a new one carries on', async () => {
        const short = await startServer({ env: { ...ENV, ACCOUNTS_SESSION_DAYS: '1' }, clock: true });
        try {
            const { number, token } = await join(short, {}, ownAddress());
            await short.advanceClock(DAY_MS - MINUTE_MS);
            const object = twoChunks();
            const uploadId = await startAs(short, token, object);
            assert.equal((await chunkAs(short, token, uploadId, object, 0)).status, 200);
            await short.advanceClock(MINUTE_MS);
            assert.deepEqual(await answer(await chunkAs(short, token, uploadId, object, 1)), AUTH_EXPIRED);
            const next = await signInAgain(short, number, ownAddress());
            assert.equal((await chunkAs(short, next, uploadId, object, 1)).status, 200);
            assert.equal((await uploads.complete(short, uploadId, bearer(next))).status, 201);

            await short.restart();
            assert.deepEqual(await answer(await uploads.start(short, startBody(object), bearer(next))), AUTH_EXPIRED, 'after a restart');
        } finally {
            await short.stop();
        }
    });
});

describe('direct transfers', () => {
    let server;
    let token;
    let number;

    before(async () => {
        server = await startServer({ env: ENV, held: true });
        ({ token, number } = await join(server, {}, ownAddress()));
    });

    after(() => server?.stop());

    const roomsHeld = async () => {
        const { rooms, codes } = await server.rendezvousHeld();
        return { rooms, codes };
    };
    /** A CREATE the server refuses with this ERROR, its socket then closed. */
    const refusedCreate = async (options, code) => {
        const sender = await connect(server, { headers: options.headers });
        sender.send(msg.create({ roomId: randomBytes(16), ...options }));
        const { message, closeCode, expected } = await expectError(sender, code);
        assert.deepEqual({ message, closeCode }, expected);
    };

    test('CREATE with no credential is AUTH_REQUIRED and with one not held AUTH_EXPIRED, before any room exists', async () => {
        const ended = await signInAgain(server, number, ownAddress());
        await account.signOut(server, bearer(ended));
        for (const [credential, code] of [['', ERROR.AUTH_REQUIRED], ['abc', ERROR.AUTH_EXPIRED], [madeUp(), ERROR.AUTH_EXPIRED], [ended, ERROR.AUTH_EXPIRED], ['a'.repeat(8192), ERROR.AUTH_EXPIRED]]) {
            const roomId = randomBytes(16);
            await refusedCreate({ roomId, credential, code: true, headers: ownAddress() }, code);
            assert.deepEqual(await roomsHeld(), { rooms: 0, codes: 0 });
            const receiver = await connect(server);
            receiver.send(msg.joinByLink(roomId));
            assert.deepEqual(await receiver.next(), errorMessage(ERROR.NOT_FOUND));
        }
        // Only in CREATE: never in the upgrade's headers or its URL.
        await refusedCreate({ headers: { ...bearer(token), ...ownAddress() } }, ERROR.AUTH_REQUIRED);
    });

    test('a malformed CREATE is MALFORMED and one of another version VERSION_UNSUPPORTED, whatever its credential', async () => {
        for (const [options, code] of [[{ credential: 'a b' }, ERROR.MALFORMED], [{ credential: `${token}"` }, ERROR.MALFORMED], [{ major: 5 }, ERROR.VERSION_UNSUPPORTED]]) {
            await refusedCreate(options, code);
        }
    });

    test('with a sign-in it opens its room, with a code, and its receivers by link and by code need none', async () => {
        const room = await openRoom(server, { credential: token, code: true, headers: ownAddress() });
        assert.notEqual(room.locator, null);
        const byLink = await joinRoom(server, room);
        const byCode = await joinByCode(server, room, { headers: { ...bearer(madeUp()), ...ownAddress() } });
        room.sender.send(msg.send(byLink.tag, Buffer.from('hello')));
        assert.deepEqual(await byLink.receiver.next(), Buffer.concat([Buffer.from([TYPE.FRAME_TO_RECEIVER]), Buffer.from('hello')]));
        byCode.receiver.close();
        room.sender.close();
        await byLink.receiver.closed;
    });

    test('its transfer room and a reopen are checked again, and one refused leaves the room there is alone', async () => {
        const mine = await signInAgain(server, number, ownAddress());
        const room = await openRoom(server, { credential: mine });
        await account.signOut(server, bearer(mine));
        // The room stays open, as it's checked when it's opened.
        const first = await joinRoom(server, room);
        const again = { roomId: room.roomId, roomNonce: room.roomNonce, ownerKey: room.ownerKey };
        await refusedCreate({ ...again, credential: mine }, ERROR.AUTH_EXPIRED);
        await refusedCreate(again, ERROR.AUTH_REQUIRED);
        await refusedCreate({ credential: mine }, ERROR.AUTH_EXPIRED);
        // Neither a wrong key nor a room that's there is said of without a sign-in.
        await refusedCreate({ ...again, ownerKey: randomBytes(16) }, ERROR.AUTH_REQUIRED);

        first.receiver.send(msg.receiverSend(Buffer.from('still here')));
        assert.deepEqual(await room.sender.next(), Buffer.concat([Buffer.from([TYPE.FRAME_TO_SENDER, first.tag]), Buffer.from('still here')]));
        const second = await joinRoom(server, room);
        assert.notEqual(second.tag, first.tag);

        const reopened = await openRoom(server, { ...again, credential: token });
        await room.sender.closed;
        const joined = await joinRoom(server, { ...room, sender: reopened.sender });
        reopened.sender.close();
        await joined.receiver.closed;
    });

    test('an account removed is refused at its next CREATE', async () => {
        const gone = await join(server, { name: 'sender to go' }, ownAddress());
        (await openRoom(server, { credential: gone.token })).sender.close();
        runSql(server, "DELETE FROM accounts WHERE name = 'sender to go'");
        await refusedCreate({ credential: gone.token }, ERROR.AUTH_EXPIRED);
    });

    test('codes are limited by address alone, whoever is signed in', async () => {
        const other = await join(server, {}, ownAddress());
        const shared = ownAddress();
        const rooms = [];
        for (const credential of [token, other.token, token, other.token, token]) rooms.push(await openRoom(server, { credential, code: true, headers: shared }));
        assert.ok(rooms.every(({ locator }) => locator !== null));
        const sixth = await openRoom(server, { credential: other.token, code: true, headers: shared });
        assert.equal(sixth.locator, null, 'the sixth from one address');
        const elsewhere = await openRoom(server, { credential: token, code: false, headers: ownAddress() });
        assert.notEqual(await askCode(elsewhere.sender), null, 'another address, the same account');
        for (const { sender } of [...rooms, sixth, elsewhere]) sender.close();
        await waitFor(async () => (await roomsHeld()).rooms === 0, { what: 'the rooms to close' });
    });

    test('a JOIN by link tells the sender nothing of a sign-in', async () => {
        const room = await openRoom(server, { credential: token });
        const receiver = await connect(server, { headers: bearer(token) });
        receiver.send(msg.joinByLink(room.roomId));
        assert.deepEqual(await receiver.next(), Buffer.concat([Buffer.from([TYPE.JOINED]), room.roomNonce]));
        assert.deepEqual(await room.sender.next(), Buffer.from([TYPE.ATTEMPT, 1, BY.LINK]));
        room.sender.close();
        await receiver.closed;
    });
});

test('if the accounts file can\'t be read, nothing is let through: uploads are SERVER_ERROR, a direct send\'s socket closes 1011, and the server carries on', async () => {
    const server = await startServer({ env: ENV, held: true });
    try {
        const { token } = await join(server, {}, ownAddress());
        const object = twoChunks();
        const uploadId = await startAs(server, token, object);
        const room = await openRoom(server, { credential: token });
        runSql(server, 'ALTER TABLE accounts RENAME TO elsewhere');

        assert.deepEqual(await answer(await chunkAs(server, token, uploadId, object, 0)), SERVER_ERROR);
        assert.deepEqual(await answer(await uploads.start(server, startBody(object), bearer(token))), SERVER_ERROR);
        assert.deepEqual(await answer(await account.who(server, bearer(token))), SERVER_ERROR);
        const sender = await connect(server);
        sender.send(msg.create({ roomId: randomBytes(16), credential: token }));
        assert.equal((await sender.closed).code, 1011);
        assert.deepEqual(sender.pending(), [], 'with no ERROR, as its sign-in may be good');
        assert.equal((await server.rendezvousHeld()).rooms, 1);
        const lines = output(server).split(/\r?\n/).filter((l) => l.includes('[ERROR]')).map((l) => l.replace(/^\[[^\]]*\] /, ''));
        assert.ok(lines.includes("[ERROR] A direct transfer's sign-in couldn't be checked."), lines.join('\n'));
        assert.ok(!output(server).includes(token));

        await joinRoom(server, room);
        runSql(server, 'ALTER TABLE elsewhere RENAME TO accounts');
        assert.equal((await chunkAs(server, token, uploadId, object, 0)).status, 200, 'once it can be read again');
        (await openRoom(server, { credential: token })).sender.close();
        room.sender.close();
    } finally {
        await server.stop();
    }
});

test('with accounts off, a token is ignored, whatever it is', async () => {
    const server = await startServer({ env: { ...ENV, ENABLE_ACCOUNTS: 'false' } });
    try {
        const object = twoChunks();
        for (const headers of [{}, bearer(madeUp()), { Authorization: 'Basic x' }]) {
            const started = await answer(await uploads.start(server, startBody(object), headers));
            assert.equal(started.status, 201);
            await sendChunks(server, started.body.uploadId, object);
            assert.equal((await uploads.complete(server, started.body.uploadId, headers)).status, 201);
        }
        for (const credential of ['', madeUp()]) (await openRoom(server, { credential })).sender.close();
    } finally {
        await server.stop();
    }
});
