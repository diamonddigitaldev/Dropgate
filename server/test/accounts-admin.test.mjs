// The admin routes against the real server: accounts listed, changed and
// removed, and invites made and withdrawn. Who may, what each answers, and that
// a server is never left with no admin. How accounts themselves work is in
// accounts.test.mjs, and the account routes in accounts-api.test.mjs.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startServer } from './helpers/harness.mjs';
import { answer } from './helpers/dgup4.mjs';
import { DAY_MS, account, admin, bearer, from, join, runSql, signInAgain } from './helpers/accounts.mjs';

// Behind one proxy, so a test can come from any address, and with no general
// limiter but in the test of it.
const ENV = { ENABLE_ACCOUNTS: 'true', TRUST_PROXY: '1', RATE_LIMIT_MAX_REQUESTS: '0' };
const ID = /^[A-Za-z0-9_-]{22}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;

const AUTH_REQUIRED = { status: 401, body: { code: 'AUTH_REQUIRED', error: 'Sign in first.' } };
const AUTH_EXPIRED = { status: 401, body: { code: 'AUTH_EXPIRED', error: 'Your sign-in has ended. Sign in again.' } };
const AUTH_DENIED = { status: 403, body: { code: 'AUTH_DENIED', error: 'Only an admin can do this.' } };
const LAST_ADMIN = { status: 409, body: { code: 'LAST_ADMIN', error: 'A server needs at least one admin.' } };
const INVALID = { status: 400, body: { code: 'INVALID_REQUEST', error: 'A field of the request is missing or wrong.' } };
const NO_ACCOUNT = { status: 404, body: { code: 'NOT_FOUND', error: 'The server has no such account.' } };
const NO_INVITE = { status: 404, body: { code: 'NOT_FOUND', error: 'The server has no such invite.' } };
const NO_ROUTE = { status: 404, body: { code: 'NOT_FOUND', error: 'There is nothing here.' } };
const INVITE_INVALID = { status: 404, body: { code: 'INVITE_INVALID', error: 'This invite is invalid. Ask for a new one.' } };

/** Everything the accounts file has of accounts and invites. */
const kept = (server) => ['accounts', 'invites'].map((table) => runSql(server, `SELECT * FROM ${table}`));
const byId = (list) => [...list].sort((a, b) => (a.id < b.id ? -1 : 1));

/** Each admin route, as a call that would work for an admin. */
const everyRoute = (server, { accountId, inviteId }) => ({
    list: (headers) => admin.list(server, headers),
    invite: (headers) => admin.invite(server, { role: 'user' }, headers),
    withdraw: (headers) => admin.withdraw(server, inviteId, headers),
    change: (headers) => admin.change(server, accountId, { name: 'Changed' }, headers),
    remove: (headers) => admin.remove(server, accountId, headers),
});

describe('the admin routes', () => {
    let server;
    let boss;
    let bossId;
    let as;

    before(async () => {
        server = await startServer({ env: ENV });
    });
    after(() => server?.stop());

    // Each test starts with one admin, Priya, and no invites.
    beforeEach(async () => {
        runSql(server, 'DELETE FROM accounts');
        runSql(server, 'DELETE FROM invites');
        boss = await join(server, { role: 'admin', name: 'Priya' });
        as = bearer(boss.token);
        bossId = runSql(server, 'SELECT id FROM accounts')[0].id;
    });

    const idNamed = (name) => runSql(server, 'SELECT id FROM accounts WHERE name = ?', name)[0].id;
    const listed = async () => (await answer(await admin.list(server, as))).body;
    const working = async (token) => (await account.who(server, bearer(token))).status === 200;

    test('only an admin may use any of them: no token, one not held and a user\'s each get their own answer, before anything asked is looked at', async () => {
        const user = await join(server, { name: 'Sam' });
        const { body: invite } = await answer(await admin.invite(server, { role: 'user' }, as));
        const ended = (await join(server)).token;
        await account.signOut(server, bearer(ended));
        const before = kept(server);
        const good = everyRoute(server, { accountId: bossId, inviteId: invite.id });
        const bad = {
            'a bad invite': (headers) => admin.invite(server, { role: 'owner' }, headers),
            'an unknown invite': (headers) => admin.withdraw(server, 'nope', headers),
            'a bad change': (headers) => admin.change(server, undefined, {}, headers),
            'an unknown account': (headers) => admin.remove(server, 'nope', headers),
        };
        for (const [headers, expected] of [
            [{}, AUTH_REQUIRED], [{ Authorization: boss.token }, AUTH_REQUIRED], [{ Authorization: `Basic ${boss.token}` }, AUTH_REQUIRED],
            [bearer(randomBytes(32).toString('base64url')), AUTH_EXPIRED], [bearer(ended), AUTH_EXPIRED], [bearer(user.token), AUTH_DENIED],
        ]) {
            for (const [name, call] of Object.entries({ ...good, ...bad })) {
                const res = await call(headers);
                assert.equal(res.headers.get('Cache-Control'), 'no-store');
                assert.deepEqual(await answer(res), expected, `${name} with ${JSON.stringify(headers)}`);
            }
        }
        assert.deepEqual(kept(server), before);
    });

    test('the list is every account and waiting invite, with these fields and no others, the asking admin\'s marked', async () => {
        await join(server);
        await join(server, { name: 'Sam' });
        runSql(server, "UPDATE accounts SET disabled = 1 WHERE name = 'Sam'");
        const { body: made } = await answer(await admin.invite(server, { role: 'admin', name: 'Zoë' }, as));
        const res = await admin.list(server, as);
        assert.equal(res.headers.get('Cache-Control'), 'no-store');
        const { status, body } = await answer(res);
        assert.equal(status, 200);
        assert.deepEqual(body, {
            accounts: byId([
                { id: bossId, role: 'admin', name: 'Priya', disabled: false, you: true },
                { id: runSql(server, 'SELECT id FROM accounts WHERE name IS NULL')[0].id, role: 'user', name: null, disabled: false, you: false },
                { id: idNamed('Sam'), role: 'user', name: 'Sam', disabled: true, you: false },
            ]),
            invites: [{ id: made.id, role: 'admin', name: 'Zoë', expiresAt: made.expiresAt }],
        });
    });

    test('an invite has a secret of 32 random bytes, for 7 days, and makes an account with its role and name', async () => {
        const secrets = new Set();
        for (const [body, role, name] of [[{ role: 'user' }, 'user', null], [{ role: 'user', name: null }, 'user', null], [{ role: 'admin', name: '  Zoë ' }, 'admin', 'Zoë']]) {
            const res = await admin.invite(server, body, as);
            assert.equal(res.headers.get('Cache-Control'), 'no-store');
            const made = await answer(res);
            assert.equal(made.status, 201);
            assert.deepEqual(Object.keys(made.body).sort(), ['expiresAt', 'id', 'secret']);
            assert.match(made.body.id, ID);
            assert.match(made.body.secret, SECRET);
            assert.equal(Buffer.from(made.body.secret, 'base64url').length, 32);
            const days = (made.body.expiresAt - Date.now()) / DAY_MS;
            assert.ok(days > 6.99 && days <= 7.01, `it lasts ${days} days`);
            secrets.add(made.body.secret);
            const redeemed = await answer(await account.redeem(server, made.body.secret));
            assert.deepEqual([redeemed.status, redeemed.body.role, redeemed.body.name], [201, role, name]);
        }
        assert.equal(secrets.size, 3);
        assert.deepEqual((await listed()).invites, [], 'a used one isn\'t listed');
    });

    test('an invite with a role that isn\'t one, or a name that can\'t be used, isn\'t made', async () => {
        for (const body of [undefined, {}, [], { role: 'owner' }, { role: 'Admin' }, { role: 1 }, { role: 'user', name: 'x'.repeat(65) }, { role: 'user', name: 'a\u0007b' }, { role: 'user', name: ['Sam'] }]) {
            assert.deepEqual(await answer(await admin.invite(server, body, as)), INVALID, JSON.stringify(body));
        }
        assert.deepEqual((await listed()).invites, []);
    });

    test('a withdrawn invite is gone and makes no account; one that isn\'t there, or isn\'t named, is 404', async () => {
        const [one, other] = [await admin.invite(server, { role: 'user' }, as), await admin.invite(server, { role: 'user' }, as)];
        const [{ body: withdrawn }, { body: stays }] = [await answer(one), await answer(other)];
        const res = await admin.withdraw(server, withdrawn.id, as);
        assert.deepEqual([res.status, res.headers.get('Cache-Control'), await res.text()], [204, 'no-store', '']);
        assert.deepEqual((await listed()).invites.map(({ id }) => id), [stays.id]);
        assert.deepEqual(await answer(await account.redeem(server, withdrawn.secret)), INVITE_INVALID);
        for (const id of [withdrawn.id, undefined, '', 'nope', stays.secret, bossId]) {
            assert.deepEqual(await answer(await admin.withdraw(server, id, as)), NO_INVITE, String(id));
        }
        assert.equal((await account.redeem(server, stays.secret)).status, 201);
    });

    test('a change answers with the account as it is then, and takes effect at its next request', async () => {
        const { token } = await join(server, { name: 'Sam' });
        const id = idNamed('Sam');
        for (const [body, after] of [
            [{ name: ' Samira ' }, { role: 'user', name: 'Samira', disabled: false }],
            [{ role: 'admin' }, { role: 'admin', name: 'Samira', disabled: false }],
            [{ name: null }, { role: 'admin', name: null, disabled: false }],
        ]) {
            const res = await admin.change(server, id, body, as);
            assert.equal(res.headers.get('Cache-Control'), 'no-store');
            assert.deepEqual(await answer(res), { status: 200, body: { id, ...after, you: false } }, JSON.stringify(body));
            const who = (await answer(await account.who(server, bearer(token)))).body;
            assert.deepEqual([who.role, who.name], [after.role, after.name]);
        }
        assert.equal((await admin.list(server, bearer(token))).status, 200, 'an admin now');
        assert.equal((await answer(await admin.change(server, bossId, { name: 'Boss' }, as))).body.you, true);
        assert.equal((await admin.change(server, id, { role: 'user' }, as)).status, 200);
        assert.deepEqual(await answer(await admin.list(server, bearer(token))), AUTH_DENIED, 'and no longer one');
    });

    test('a change with nothing in it, or anything wrong, changes nothing; an account that isn\'t there, or isn\'t named, is 404', async () => {
        await join(server, { name: 'Sam' });
        const id = idNamed('Sam');
        const before = kept(server);
        for (const body of [undefined, {}, [], { id: 'x' }, { role: 'owner' }, { role: null }, { name: 'x'.repeat(65) }, { name: 'a\u0000b' }, { name: 5 }, { disabled: 'true' }, { disabled: 1 }, { role: 'admin', disabled: null }]) {
            assert.deepEqual(await answer(await admin.change(server, id, body, as)), INVALID, JSON.stringify(body));
        }
        for (const unknown of [undefined, '', 'nope', randomBytes(16).toString('base64url')]) {
            assert.deepEqual(await answer(await admin.change(server, unknown, { disabled: true }, as)), NO_ACCOUNT, String(unknown));
            assert.deepEqual(await answer(await admin.remove(server, unknown, as)), NO_ACCOUNT, String(unknown));
        }
        assert.deepEqual(kept(server), before);
    });

    test('disabling an account ends its sign-ins at once and stops new ones, until it\'s enabled again', async () => {
        const { number, token } = await join(server, { name: 'Sam' });
        const second = await signInAgain(server, number);
        const other = await join(server);
        const id = idNamed('Sam');
        assert.equal((await answer(await admin.change(server, id, { disabled: true }, as))).body.disabled, true);
        assert.equal((await answer(await account.signIn(server, number))).body.code, 'ACCOUNT_DISABLED');
        // Enabled again before either token is used: they're still ended.
        assert.equal((await answer(await admin.change(server, id, { disabled: false }, as))).body.disabled, false);
        for (const ended of [token, second]) assert.deepEqual(await answer(await account.who(server, bearer(ended))), AUTH_EXPIRED);
        assert.ok(await working(await signInAgain(server, number)));
        assert.ok(await working(other.token) && await working(boss.token));
    });

    test('removing an account ends its sign-ins at once, and its number is nobody\'s', async () => {
        const { number, token } = await join(server, { name: 'Sam' });
        const other = await join(server);
        const res = await admin.remove(server, idNamed('Sam'), as);
        assert.deepEqual([res.status, res.headers.get('Cache-Control'), await res.text()], [204, 'no-store', '']);
        assert.deepEqual(await answer(await account.who(server, bearer(token))), AUTH_EXPIRED);
        assert.equal((await answer(await account.signIn(server, number))).body.code, 'SIGN_IN_FAILED');
        assert.deepEqual((await listed()).accounts.map(({ name }) => name).sort(), ['Priya', null]);
        assert.ok(await working(other.token) && await working(boss.token));
    });

    test('the last admin can\'t be made a user, disabled or removed, with a disabled admin not counting, and stays signed in', async () => {
        await join(server, { role: 'admin', name: 'Sam' });
        await join(server);
        assert.equal((await admin.change(server, idNamed('Sam'), { disabled: true }, as)).status, 200);
        const before = kept(server);
        for (const body of [{ role: 'user' }, { disabled: true }, { name: 'Boss', role: 'user' }]) {
            assert.deepEqual(await answer(await admin.change(server, bossId, body, as)), LAST_ADMIN, JSON.stringify(body));
        }
        assert.deepEqual(await answer(await admin.remove(server, bossId, as)), LAST_ADMIN);
        assert.deepEqual(kept(server), before);
        assert.ok(await working(boss.token));
        // With another admin working, an admin may remove their own account.
        assert.equal((await admin.change(server, idNamed('Sam'), { disabled: false }, as)).status, 200);
        assert.equal((await admin.remove(server, bossId, as)).status, 204);
        assert.deepEqual(await answer(await admin.list(server, as)), AUTH_EXPIRED);
    });

    test('an admin who is removed can\'t come back by an admin invite they kept', async () => {
        const sam = await join(server, { role: 'admin', name: 'Sam' });
        const { body: kept } = await answer(await admin.invite(server, { role: 'admin' }, bearer(sam.token)));
        const { body: forUser } = await answer(await admin.invite(server, { role: 'user' }, as));
        assert.equal((await admin.remove(server, idNamed('Sam'), as)).status, 204);
        assert.deepEqual(await answer(await account.redeem(server, kept.secret)), INVITE_INVALID);
        assert.deepEqual((await listed()).invites.map(({ id }) => id), [forUser.id]);
    });

    test('two admins removing each other at once leave one', async () => {
        const sam = await join(server, { role: 'admin', name: 'Sam' });
        const samId = idNamed('Sam');
        const statuses = (await Promise.all([admin.remove(server, samId, as), admin.remove(server, bossId, bearer(sam.token))])).map(({ status }) => status);
        assert.deepEqual(statuses.sort(), [204, 401], 'whoever was removed is signed out');
        assert.equal(runSql(server, "SELECT id FROM accounts WHERE role = 'admin'").length, 1);
    });

    test('an ID is taken only from its header, never from the URL or the body', async () => {
        await join(server, { name: 'Sam' });
        const id = idNamed('Sam');
        const { body: invite } = await answer(await admin.invite(server, { role: 'user' }, as));
        const before = kept(server);
        for (const [method, route, body] of [
            ['DELETE', `/account/${id}`], ['PATCH', `/account/${id}`, { disabled: true }], ['DELETE', `/accounts/${id}`], ['DELETE', `/invite/${invite.id}`], ['DELETE', `/invites/${invite.id}`],
            ['DELETE', `/account?id=${id}`], ['PATCH', `/account?id=${id}`, { id, disabled: true }], ['DELETE', `/invite?id=${invite.id}`, { id: invite.id }],
        ]) {
            const res = await fetch(`${server.baseUrl}/api/v4/admin${route}`, {
                method, headers: { ...as, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
            });
            assert.equal((await answer(res)).status, 404, `${method} ${route.replace(id, '<id>').replace(invite.id, '<id>')}`);
        }
        assert.deepEqual(kept(server), before);
    });
});

test('the general limiter covers every admin route, whoever asks', async () => {
    const server = await startServer({ env: { ...ENV, RATE_LIMIT_MAX_REQUESTS: '2' } });
    try {
        const { token } = await join(server, { role: 'admin' }, from('2001:db8:1::1'));
        for (const [i, [name, call]] of Object.entries(everyRoute(server, { accountId: 'nope', inviteId: 'nope' })).entries()) {
            const headers = { ...from(`2001:db8:${i + 2}00::1`), ...bearer(token) };
            for (let n = 0; n < 2; n++) assert.notEqual((await call(headers)).status, 429, name);
            assert.deepEqual(await answer(await call(headers)), { status: 429, body: { code: 'RATE_LIMITED', error: 'Too many requests. Try again later.' } }, name);
        }
    } finally {
        await server.stop();
    }
});

test('with accounts off, none of them is there', async () => {
    const server = await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0' } });
    try {
        for (const [name, call] of Object.entries(everyRoute(server, { accountId: 'nope', inviteId: 'nope' }))) {
            const res = await call(bearer(randomBytes(32).toString('base64url')));
            assert.equal(res.headers.get('Cache-Control'), 'no-store', name);
            assert.deepEqual(await answer(res), NO_ROUTE, name);
        }
    } finally {
        await server.stop();
    }
});
