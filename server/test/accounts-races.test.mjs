// Accounts misused, and used by two at once, against the real server: two
// admins at each other, an account that goes while its work is under way, the
// admin-invite command beside a server that's writing, requests that aren't
// what they should be, and guesses while others upload.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer, waitFor } from './helpers/harness.mjs';
import { QUIET_MS, SMALL_CHUNKS, answer, contentDigest, fileBytes, plainObject, startBody, uploads } from './helpers/dgup4.mjs';
import { MAX_FAILED_TRIES, account, admin, bearer, from, inviteTo, join, runSql, signInAgain, withAccounts } from './helpers/accounts.mjs';
import { ERROR, connect, errorMessage, joinRoom, msg, openRoom } from './helpers/rendezvous.mjs';

const ENV = {
    ENABLE_ACCOUNTS: 'true', ENABLE_UPLOAD: 'true', UPLOAD_CHUNK_SIZE_BYTES: SMALL_CHUNKS, TRUST_PROXY: '1', RATE_LIMIT_MAX_REQUESTS: '0',
};
const AUTH_EXPIRED = { status: 401, body: { code: 'AUTH_EXPIRED', error: 'Your sign-in has ended. Sign in again.' } };
const INVALID = { status: 400, body: { code: 'INVALID_REQUEST', error: 'A field of the request is missing or wrong.' } };
const TOO_LARGE = { status: 413, body: { code: 'TOO_LARGE', error: 'The request is too large.' } };

let addresses = 0;
/** An address no other test has used, in a /56 of its own. */
const ownAddress = () => from(`2001:db8:${(++addresses).toString(16)}::1`);
const twoChunks = () => plainObject({ files: [{ name: 'two.bin', bytes: fileBytes(70_000) }] });
const idOf = async (server, token) => (await answer(await admin.list(server, bearer(token)))).body.accounts.find(({ you }) => you).id;
const idNamed = (server, name) => runSql(server, 'SELECT id FROM accounts WHERE name = ?', name)[0].id;

describe('two at once', () => {
    let server;

    before(async () => {
        server = await startServer({ env: ENV });
    });
    after(() => server?.stop());
    beforeEach(() => {
        runSql(server, 'DELETE FROM accounts');
        runSql(server, 'DELETE FROM invites');
    });

    test('one invite redeemed by ten makes one account, and the rest are told it\'s invalid', async () => {
        const invite = await inviteTo(server);
        const answers = await Promise.all(Array.from({ length: 10 }, async () => answer(await account.redeem(server, invite, ownAddress()))));
        assert.deepEqual(answers.map(({ status }) => status).sort(), [201, ...new Array(9).fill(404)]);
        for (const { body } of answers.filter(({ status }) => status === 404)) assert.equal(body.code, 'INVITE_INVALID');
        assert.equal(runSql(server, 'SELECT id FROM accounts').length, 1);
    });

    const ACTS = {
        demote: (id, as) => admin.change(server, id, { role: 'user' }, as),
        disable: (id, as) => admin.change(server, id, { disabled: true }, as),
        remove: (id, as) => admin.remove(server, id, as),
    };
    for (const [one, first] of Object.entries(ACTS)) {
        for (const [other, second] of Object.entries(ACTS)) {
            test(`of two admins, one asking to ${one} the other and the other to ${other} them, one admin is left`, async () => {
                const [a, b] = [await join(server, { role: 'admin' }), await join(server, { role: 'admin' })];
                const [idA, idB] = [await idOf(server, a.token), await idOf(server, b.token)];
                const answers = await Promise.all([first(idB, bearer(a.token)), second(idA, bearer(b.token))].map(async (asked) => answer(await asked)));
                const done = answers.filter(({ status }) => status < 300);
                assert.equal(done.length, 1, JSON.stringify(answers));
                const { body } = answers.find(({ status }) => status >= 300);
                // Whoever was second is no longer signed in, or no longer an admin.
                assert.ok(['AUTH_EXPIRED', 'AUTH_DENIED'].includes(body.code), body.code);
                assert.equal(runSql(server, "SELECT id FROM accounts WHERE role = 'admin' AND disabled = 0").length, 1);
            });
        }
    }

    test('five devices asking for a new number leave one that works', async () => {
        const { number, token } = await join(server, {}, ownAddress());
        const tokens = [token, ...await Promise.all(Array.from({ length: 4 }, () => signInAgain(server, number, ownAddress())))];
        const answers = await Promise.all(tokens.map(async (held) => answer(await account.rotate(server, bearer(held)))));
        const given = answers.filter(({ status }) => status === 201);
        assert.equal(given.length, 1);
        for (const refused of answers.filter(({ status }) => status !== 201)) assert.deepEqual(refused, AUTH_EXPIRED);
        assert.equal((await account.signIn(server, given[0].body.number, ownAddress())).status, 201);
        assert.equal((await account.signIn(server, number, ownAddress())).status, 401);
        for (const held of tokens) assert.deepEqual(await answer(await account.who(server, bearer(held))), AUTH_EXPIRED);
        assert.equal((await account.who(server, bearer(given[0].body.token))).status, 200);
    });
});

describe('an account that goes while its work is under way', () => {
    let server;
    let boss;

    before(async () => {
        server = await startServer({ env: ENV, clock: true, held: true });
        boss = await join(server, { role: 'admin', name: 'Priya' }, ownAddress());
    });
    after(() => server?.stop());

    const GOING = {
        removed: (id) => admin.remove(server, id, bearer(boss.token)),
        disabled: (id) => admin.change(server, id, { disabled: true }, bearer(boss.token)),
    };
    /** Someone signed in, with an upload started and its first chunk in, and their account's ID. */
    const uploading = async (name) => {
        const { token } = await join(server, { name }, ownAddress());
        const object = twoChunks();
        const { body: { uploadId } } = await answer(await uploads.start(server, startBody(object), { ...bearer(token), ...ownAddress() }));
        assert.equal((await uploads.chunk(server, uploadId, 0, object.chunks[0], { headers: bearer(token) })).status, 200);
        return { token, object, uploadId, id: idNamed(server, name) };
    };

    for (const [how, go] of Object.entries(GOING)) {
        test(`${how} during a chunk: the upload can't be finished, nothing is stored, and what it had goes`, async () => {
            const { token, object, uploadId, id } = await uploading(`chunk, ${how}`);
            const stored = server.storedFiles();
            const last = object.chunks[1];
            const written = () => fs.statSync(path.join(server.tmpDir, uploadId)).size;
            const before = written();
            const req = http.request(`${server.baseUrl}/api/v4/upload/chunks/1`, {
                method: 'PUT', headers: { 'Dropgate-Upload': uploadId, 'Content-Length': last.length, 'Content-Digest': contentDigest(last), ...bearer(token) },
            });
            const answered = new Promise((resolve, reject) => {
                req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
                req.on('error', reject);
            });
            // Its first half is there before the account goes, and the rest comes after.
            await new Promise((resolve) => { req.write(last.subarray(0, last.length / 2), resolve); });
            // Seen in the file it's written to. Asking with the same chunk could get there first, and this one would be refused.
            await waitFor(() => written() > before, { what: 'the chunk to be on its way' });
            assert.ok((await go(id)).status < 300);
            req.end(last.subarray(last.length / 2));
            await answered;
            for (const next of [uploads.complete, uploads.status, uploads.resume]) assert.deepEqual(await answer(await next(server, uploadId, bearer(token))), AUTH_EXPIRED);
            assert.deepEqual(await answer(await uploads.chunk(server, uploadId, 1, last, { headers: bearer(token) })), AUTH_EXPIRED);
            assert.deepEqual(server.storedFiles(), stored);
            assert.ok(server.tempFiles().includes(uploadId));
            // Nobody carries it on, so it ends as any quiet upload does.
            await server.advanceClock(QUIET_MS);
            await waitFor(() => !server.tempFiles().includes(uploadId), { what: 'its temp file to go' });
            assert.deepEqual(server.storedFiles(), stored);
        });

        test(`${how} as a finish is on its way: it's refused, and nothing is stored`, async () => {
            const { token, object, uploadId, id } = await uploading(`complete, ${how}`);
            assert.equal((await uploads.chunk(server, uploadId, 1, object.chunks[1], { headers: bearer(token) })).status, 200);
            const stored = server.storedFiles();
            const { hostname, port } = new URL(server.baseUrl);
            const socket = net.connect(Number(port), hostname);
            await new Promise((resolve) => { socket.once('connect', resolve); });
            const answered = new Promise((resolve, reject) => {
                let text = '';
                socket.on('data', (d) => { text += d; });
                socket.on('close', () => resolve(text));
                socket.on('error', reject);
            });
            // Every header but the last line, which is what sends it.
            await new Promise((resolve) => {
                socket.write(`POST /api/v4/upload/complete HTTP/1.1\r\nHost: ${hostname}\r\nConnection: close\r\nContent-Length: 0\r\nDropgate-Upload: ${uploadId}\r\nAuthorization: Bearer ${token}\r\n`, resolve);
            });
            assert.ok((await go(id)).status < 300);
            socket.write('\r\n');
            const text = await answered;
            assert.match(text, /^HTTP\/1\.1 401 /);
            assert.match(text, /"code":"AUTH_EXPIRED"/);
            assert.deepEqual(server.storedFiles(), stored);
        });

        test(`${how} at the same moment as a finish: it's stored and says so, or refused with nothing stored`, async () => {
            for (let round = 0; round < 6; round++) {
                const { token, object, uploadId, id } = await uploading(`both, ${how}, ${round}`);
                await uploads.chunk(server, uploadId, 1, object.chunks[1], { headers: bearer(token) });
                const stored = server.storedFiles().length;
                const both = [() => uploads.complete(server, uploadId, bearer(token)), () => go(id)];
                const [finished] = round % 2 ? await Promise.all(both.map((ask) => ask())) : (await Promise.all(both.toReversed().map((ask) => ask()))).toReversed();
                const said = await answer(finished);
                if (said.status !== 201) assert.deepEqual(said, AUTH_EXPIRED);
                assert.equal(server.storedFiles().length, stored + (said.status === 201 ? 1 : 0));
            }
        });

        test(`${how} as a direct send opens its room: it's refused, with no room; one already open stays, and can't be opened again`, async () => {
            const { token } = await join(server, { name: `create, ${how}` }, ownAddress());
            const open = await openRoom(server, { credential: token, headers: ownAddress() });
            const waiting = await connect(server, { headers: ownAddress() });
            const { rooms } = await server.rendezvousHeld();
            assert.ok((await go(idNamed(server, `create, ${how}`))).status < 300);
            const roomId = randomBytes(16);
            waiting.send(msg.create({ roomId, credential: token }));
            assert.deepEqual(await waiting.next(), errorMessage(ERROR.AUTH_EXPIRED));
            await waiting.closed;
            assert.equal((await server.rendezvousHeld()).rooms, rooms);
            const receiver = await connect(server, { headers: ownAddress() });
            receiver.send(msg.joinByLink(roomId));
            assert.deepEqual(await receiver.next(), errorMessage(ERROR.NOT_FOUND));

            const again = await connect(server, { headers: ownAddress() });
            again.send(msg.create({ roomId: open.roomId, roomNonce: open.roomNonce, ownerKey: open.ownerKey, credential: token }));
            assert.deepEqual(await again.next(), errorMessage(ERROR.AUTH_EXPIRED));
            const { receiver: joined } = await joinRoom(server, open, { headers: ownAddress() });
            open.sender.close();
            await joined.closed;
        });
    }
});

test('admin-invite run again and again while the server writes loses nothing of either', async () => {
    const server = await startServer({ env: ENV });
    try {
        const boss = await join(server, { role: 'admin', name: 'Priya' }, ownAddress());
        const as = bearer(boss.token);
        await join(server, { name: 'Sam' }, ownAddress());
        const samId = idNamed(server, 'Sam');
        let running = true;
        const made = [];
        const names = [];
        const members = [];
        const writing = [
            async () => { made.push((await answer(await admin.invite(server, { role: 'user', name: `made ${made.length}` }, as))).body); },
            async () => {
                const name = `Sam ${names.length}`;
                assert.deepEqual((await answer(await admin.change(server, samId, { name }, as))).body, { id: samId, role: 'user', name, disabled: false, you: false });
                names.push(name);
            },
            async () => { members.push(await join(server, { name: `member ${members.length}` }, ownAddress())); },
        ].map(async (write) => {
            // A moment between writes, or on a slow disk the file is never free for the command.
            while (running) {
                await write();
                await sleep(10);
            }
        });
        const printed = [];
        try {
            for (let i = 0; i < 3; i++) {
                for (const { exitCode, stdout, stderr } of await Promise.all([server.command(['admin-invite']), server.command(['admin-invite'])])) {
                    assert.deepEqual({ exitCode, stderr }, { exitCode: 0, stderr: '' });
                    printed.push(/#([A-Za-z0-9_-]{43}) /.exec(stdout)[1]);
                }
            }
        } finally {
            running = false;
            await Promise.all(writing);
        }
        assert.ok(made.length > 0 && names.length > 0 && members.length > 0, `${made.length} invites, ${names.length} names, ${members.length} accounts`);
        const { accounts, invites } = (await answer(await admin.list(server, as))).body;
        assert.deepEqual(made.map(({ id }) => id).filter((id) => !invites.some((invite) => invite.id === id)), [], 'every invite the server made');
        assert.equal(invites.filter(({ role }) => role === 'admin').length, printed.length);
        assert.equal(accounts.find(({ id }) => id === samId).name, names.at(-1));
        assert.equal(accounts.length, members.length + 2);
        for (const secret of printed) assert.equal((await account.redeem(server, secret, ownAddress())).status, 201);
        for (const { number } of members.slice(-3)) await signInAgain(server, number, ownAddress());
    } finally {
        await server.stop();
    }
});

describe('requests that aren\'t what they should be', () => {
    let server;
    let boss;
    let samId;

    before(async () => {
        server = await startServer({ env: ENV });
        boss = await join(server, { role: 'admin', name: 'Priya' }, ownAddress());
        await join(server, { name: 'Sam' }, ownAddress());
        samId = idNamed(server, 'Sam');
    });
    after(() => server?.stop());

    const kept = () => ['accounts', 'invites'].map((table) => runSql(server, `SELECT * FROM ${table}`));
    /** A request with this body as it is, and these headers, each once for every value it has. */
    const send = (method, route, body, headers = {}) => new Promise((resolve, reject) => {
        const req = http.request(`${server.baseUrl}/api/v4${route}`, {
            method, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...bearer(boss.token), ...ownAddress(), ...headers },
        }, (res) => {
            let text = '';
            res.on('data', (d) => { text += d; });
            res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
        });
        req.on('error', reject);
        req.end(body);
    });

    const ROUTES = [['POST', '/account/sign-in'], ['POST', '/account/redeem'], ['POST', '/admin/invites'], ['PATCH', '/admin/account']];

    test('a body that isn\'t an object, or a field of the wrong type, is a typed error that changes nothing', async () => {
        const before = kept();
        const wrong = ['[]', '[{}]', '{}', '{"number":1234567890123456}', '{"number":["1234567890123456"]}', '{"number":{"$gt":""}}', '{"invite":{"length":43}}', '{"invite":true}',
            '{"role":["user"]}', '{"role":"user","name":["Sam"]}', '{"role":"user","name":{}}', '{"disabled":0}', '{"disabled":[]}', '{"name":false}'];
        for (const [method, route] of ROUTES) {
            for (const body of wrong) {
                const { status, body: said } = await send(method, route, body, { 'Dropgate-Account': samId });
                const expected = { '/account/sign-in': [401, 'SIGN_IN_FAILED'], '/account/redeem': [404, 'INVITE_INVALID'] }[route] ?? [400, 'INVALID_REQUEST'];
                assert.deepEqual([status, said.code], expected, `${method} ${route} ${body}`);
            }
            for (const body of ['null', '"text"', '7', '{', '']) {
                const { status, body: said } = await send(method, route, body, { 'Dropgate-Account': samId });
                assert.ok(status >= 400 && status < 500 && typeof said.code === 'string', `${method} ${route} ${JSON.stringify(body)}: ${status}`);
            }
        }
        assert.deepEqual(kept(), before);
    });

    test('a field that isn\'t the route\'s does nothing, whatever it\'s named', async () => {
        const extra = { id: 'x', accountId: 'x', number: '1234567890123456', number_hash: 'x', secret: 'x'.repeat(43), expiresAt: 9e15, lifetimeMs: 9e15, you: true, __proto__x: 1, constructor: { role: 'admin' } };
        for (const body of [extra, { ...extra, role: undefined }]) {
            assert.deepEqual(await send('PATCH', '/admin/account', JSON.stringify(body), { 'Dropgate-Account': samId }), INVALID);
            assert.deepEqual(await send('POST', '/admin/invites', JSON.stringify(body)), INVALID);
        }
        // A role named on the object's prototype isn't given.
        assert.deepEqual(await send('POST', '/admin/invites', '{"__proto__":{"role":"admin"}}'), INVALID);
        const { status, body: invite } = await send('POST', '/admin/invites', JSON.stringify({ ...extra, role: 'user' }));
        assert.equal(status, 201);
        assert.ok(invite.id !== 'x' && invite.secret !== extra.secret && invite.expiresAt < Date.now() + 8 * 24 * 60 * 60_000);
        const { body: made } = await send('POST', '/account/redeem', JSON.stringify({ ...extra, role: 'admin', name: 'Mallory', invite: invite.secret }));
        assert.deepEqual([made.role, made.name, made.number === extra.number], ['user', null, false], 'the invite says who it makes');
        const { body: changed } = await send('PATCH', '/admin/account', JSON.stringify({ ...extra, name: 'Samira' }), { 'Dropgate-Account': samId });
        assert.deepEqual(changed, { id: samId, role: 'user', name: 'Samira', disabled: false, you: false });
    });

    test('a body too long to read is refused before anything looks at it', async () => {
        const before = kept();
        const long = JSON.stringify({ number: '1'.repeat(1024 * 1024), invite: 'x', role: 'user', name: 'Long' });
        for (const [method, route] of ROUTES) assert.deepEqual(await send(method, route, long, { 'Dropgate-Account': samId }), TOO_LARGE, `${method} ${route}`);
        assert.deepEqual(kept(), before);
    });

    test('a header sent twice is never read as either', async () => {
        const { body: invite } = await send('POST', '/admin/invites', '{"role":"user"}');
        const before = kept();
        assert.equal((await send('DELETE', '/admin/account', '', { 'Dropgate-Account': [samId, samId] })).body.code, 'NOT_FOUND');
        assert.equal((await send('PATCH', '/admin/account', '{"disabled":true}', { 'Dropgate-Account': [samId, 'x'] })).body.code, 'NOT_FOUND');
        assert.equal((await send('DELETE', '/admin/invite', '', { 'Dropgate-Invite': [invite.id, invite.id] })).body.code, 'NOT_FOUND');
        assert.deepEqual(kept(), before);
        // Of two sign-ins, only the first counts: a good one second never makes up for it.
        const made = randomBytes(32).toString('base64url');
        assert.deepEqual(await send('GET', '/account', '', { Authorization: [`Bearer ${made}`, `Bearer ${boss.token}`] }), AUTH_EXPIRED);
    });
});

test('guesses from an address reach its limit, while someone signed in there uploads on', async () => {
    const server = await startServer({ env: ENV });
    try {
        const shared = ownAddress();
        const { token } = await join(server, {}, shared);
        const unused = await inviteTo(server);
        const headers = { ...bearer(token), ...shared };
        let guessing = true;
        const guesses = [];
        const guesser = Promise.all([0, 1].map(async (kind) => {
            for (let i = 0; guessing || i < 2 * MAX_FAILED_TRIES; i++) {
                const res = kind ? await account.redeem(server, randomBytes(32).toString('base64url'), shared) : await account.signIn(server, String(i).padStart(16, '0'), shared);
                guesses.push((await answer(res)).body.code);
            }
        }));
        try {
            for (let i = 0; i < 5; i++) {
                const object = twoChunks();
                const { status, body: { uploadId } } = await answer(await uploads.start(server, startBody(object), headers));
                assert.equal(status, 201);
                for (const [index, chunk] of object.chunks.entries()) assert.equal((await uploads.chunk(server, uploadId, index, chunk, { headers })).status, 200);
                assert.equal((await uploads.complete(server, uploadId, headers)).status, 201);
            }
        } finally {
            guessing = false;
            await guesser;
        }
        assert.equal(guesses.filter((code) => code !== 'RATE_LIMITED').length, MAX_FAILED_TRIES);
        assert.deepEqual([...new Set(guesses)].sort(), ['INVITE_INVALID', 'RATE_LIMITED', 'SIGN_IN_FAILED']);
        // Neither the right number nor a good invite gets past it, and neither is used up.
        assert.equal((await answer(await account.redeem(server, unused, shared))).body.code, 'RATE_LIMITED');
        assert.equal((await account.redeem(server, unused, ownAddress())).status, 201);
        assert.equal((await withAccounts(server, (accounts) => accounts.listAccounts())).length, 2);
    } finally {
        await server.stop();
    }
});
