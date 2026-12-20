// The account routes against the real server: an invite redeemed, signing in
// and out, who's signed in, a new number, and the limit on failed tries. How
// accounts themselves work is in accounts.test.mjs, and where a sign-in is
// needed in accounts-checks.test.mjs.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startServer, waitFor } from './helpers/harness.mjs';
import { answer } from './helpers/dgup4.mjs';
import { DAY_MS, MAX_FAILED_TRIES, TRY_MS, account, bearer, from, inviteTo, join, runSql, signInAgain, withAccounts } from './helpers/accounts.mjs';

// Behind one proxy, so a test can come from any address, and with no general
// limiter but in the test of it.
const ENV = { ENABLE_ACCOUNTS: 'true', TRUST_PROXY: '1', RATE_LIMIT_MAX_REQUESTS: '0' };
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const NUMBER = /^\d{16}$/;
/** A well-formed number that's nobody's, but for one chance in 10^16. */
const WRONG = '0000 0000 0000 0000';

const AUTH_REQUIRED = { status: 401, body: { code: 'AUTH_REQUIRED', error: 'Sign in first.' } };
const AUTH_EXPIRED = { status: 401, body: { code: 'AUTH_EXPIRED', error: 'Your sign-in has ended. Sign in again.' } };
const SIGN_IN_FAILED = { status: 401, body: { code: 'SIGN_IN_FAILED', error: 'No account has that number.' } };
const ACCOUNT_DISABLED = { status: 403, body: { code: 'ACCOUNT_DISABLED', error: "This account is disabled. Ask the server's admin." } };
const INVITE_INVALID = { status: 404, body: { code: 'INVITE_INVALID', error: 'This invite is invalid. Ask for a new one.' } };
const TOO_MANY = { status: 429, body: { code: 'RATE_LIMITED', error: 'Too many attempts. Try again later.' } };

let addresses = 0;
/** An address no other test has used, in a /56 of its own, so one test's failures never limit another's. */
const ownAddress = () => from(`2001:db8:${(++addresses).toString(16)}::1`);
const accountsIn = (server) => runSql(server, 'SELECT count(*) AS n FROM accounts')[0].n;
const output = (server) => server.output.stdout + server.output.stderr;

/** Fails this many tries from an address, cheaply: an invite that isn't one costs no hash. */
const fail = async (server, headers, times) => {
    for (let i = 0; i < times; i++) assert.deepEqual(await answer(await account.redeem(server, 'nope', headers)), INVITE_INVALID, `failure ${i + 1}`);
};

describe('with accounts on', () => {
    let server;

    before(async () => {
        server = await startServer({ env: ENV });
    });

    after(() => server?.stop());

    test('an invite makes an account once, with its role and name, signed in, and its number then signs in', async () => {
        const secret = await inviteTo(server, { role: 'admin', name: 'Priya' });
        const redeemed = await answer(await account.redeem(server, secret, ownAddress()));
        assert.equal(redeemed.status, 201);
        assert.deepEqual(Object.keys(redeemed.body).sort(), ['expiresAt', 'name', 'number', 'role', 'token']);
        const { number, token, expiresAt, role, name } = redeemed.body;
        assert.match(number, NUMBER);
        assert.match(token, TOKEN);
        assert.deepEqual([role, name], ['admin', 'Priya']);
        assert.deepEqual(await answer(await account.who(server, bearer(token))), { status: 200, body: { role, name, expiresAt } });

        const groups = number.match(/\d{4}/g);
        for (const typed of [number, groups.join(' '), groups.join('-')]) {
            const signedIn = await answer(await account.signIn(server, typed, ownAddress()));
            assert.equal(signedIn.status, 201);
            assert.deepEqual(Object.keys(signedIn.body).sort(), ['expiresAt', 'name', 'role', 'token'], 'the number isn\'t sent back');
            assert.match(signedIn.body.token, TOKEN);
            assert.notEqual(signedIn.body.token, token, 'a token of its own');
            assert.deepEqual([signedIn.body.role, signedIn.body.name], ['admin', 'Priya']);
            const days = (signedIn.body.expiresAt - Date.now()) / DAY_MS;
            assert.ok(days > 29.99 && days <= 30.01, `it lasts ${days} days`);
        }
        assert.deepEqual(await answer(await account.redeem(server, secret, ownAddress())), INVITE_INVALID, 'a second time');
    });

    test('a used, expired, withdrawn, unknown or malformed invite gets one answer, and makes no account', async () => {
        const used = await inviteTo(server);
        assert.equal((await account.redeem(server, used, ownAddress())).status, 201);
        const expired = await inviteTo(server, { lifetimeMs: -1 });
        const withdrawn = await inviteTo(server, { name: 'withdrawn' });
        assert.equal(runSql(server, "DELETE FROM invites WHERE name = 'withdrawn'").changes, 1);
        const held = accountsIn(server);
        const headers = ownAddress();
        const unknown = randomBytes(32).toString('base64url');
        for (const secret of [used, expired, withdrawn, unknown]) {
            assert.deepEqual(await answer(await account.redeem(server, secret, headers)), INVITE_INVALID, secret);
        }
        const other = ownAddress();
        for (const secret of [undefined, '', 'nope', `${unknown}=`, `/invite#${unknown}`, 42, null, [unknown], { secret: unknown }]) {
            assert.deepEqual(await answer(await account.redeem(server, secret, other)), INVITE_INVALID, JSON.stringify(secret));
        }
        assert.equal(accountsIn(server), held);
    });

    test('a wrong, malformed, empty or missing number gets one answer', async () => {
        const { number } = await join(server, {}, ownAddress());
        const headers = ownAddress();
        for (const typed of [WRONG, number.slice(0, 15), `${number}0`, 'not a number', '']) {
            assert.deepEqual(await answer(await account.signIn(server, typed, headers)), SIGN_IN_FAILED, JSON.stringify(typed));
        }
        const other = ownAddress();
        for (const typed of [undefined, null, Number(number), [number], { number }]) {
            assert.deepEqual(await answer(await account.signIn(server, typed, other)), SIGN_IN_FAILED, JSON.stringify(typed));
        }
    });

    test('a disabled account is told so with its right number, and its sign-ins have ended', async () => {
        const { number, token } = await join(server, { name: 'disabled one' }, ownAddress());
        runSql(server, "UPDATE accounts SET disabled = 1 WHERE name = 'disabled one'");
        assert.deepEqual(await answer(await account.signIn(server, number, ownAddress())), ACCOUNT_DISABLED);
        assert.deepEqual(await answer(await account.who(server, bearer(token))), AUTH_EXPIRED);
        // Enabled again, it signs in, but the old sign-in stays ended.
        runSql(server, "UPDATE accounts SET disabled = 0 WHERE name = 'disabled one'");
        assert.deepEqual(await answer(await account.who(server, bearer(token))), AUTH_EXPIRED);
        await signInAgain(server, number, ownAddress());
    });

    test('a role or name changed in the accounts file shows at the next request', async () => {
        const { token, expiresAt } = await join(server, { name: 'before' }, ownAddress());
        runSql(server, "UPDATE accounts SET name = 'after', role = 'admin' WHERE name = 'before'");
        assert.deepEqual(await answer(await account.who(server, bearer(token))), { status: 200, body: { role: 'admin', name: 'after', expiresAt } });
    });

    test('signing out ends that sign-in only', async () => {
        const { number, token } = await join(server, {}, ownAddress());
        const other = await signInAgain(server, number, ownAddress());
        const out = await account.signOut(server, bearer(token));
        assert.equal(out.status, 204);
        assert.equal(await out.text(), '');
        for (const again of [account.who, account.signOut, account.rotate]) assert.deepEqual(await answer(await again(server, bearer(token))), AUTH_EXPIRED);
        assert.equal((await account.who(server, bearer(other))).status, 200);
    });

    test('a new number comes once with a new token, and the old number and every other sign-in stop working', async () => {
        const { number, token } = await join(server, { role: 'admin', name: 'Rotating' }, ownAddress());
        const elsewhere = await signInAgain(server, number, ownAddress());
        const bystander = await join(server, {}, ownAddress());
        const rotated = await answer(await account.rotate(server, bearer(token)));
        assert.equal(rotated.status, 201);
        assert.deepEqual(Object.keys(rotated.body).sort(), ['expiresAt', 'number', 'token']);
        assert.match(rotated.body.number, NUMBER);
        assert.notEqual(rotated.body.number, number);

        assert.deepEqual(await answer(await account.signIn(server, number, ownAddress())), SIGN_IN_FAILED, 'the old number');
        for (const ended of [token, elsewhere]) assert.deepEqual(await answer(await account.who(server, bearer(ended))), AUTH_EXPIRED);
        assert.deepEqual(await answer(await account.who(server, bearer(rotated.body.token))), {
            status: 200, body: { role: 'admin', name: 'Rotating', expiresAt: rotated.body.expiresAt },
        });
        await signInAgain(server, rotated.body.number, ownAddress());
        assert.equal((await account.who(server, bearer(bystander.token))).status, 200, 'another account\'s sign-in carries on');
    });

    test('two devices asking for a new number at once: one gets it, and the other has been signed out', async () => {
        const { number, token } = await join(server, {}, ownAddress());
        const other = await signInAgain(server, number, ownAddress());
        const answers = await Promise.all([token, other].map(async (t) => answer(await account.rotate(server, bearer(t)))));
        const [won, lost] = answers.sort((a, b) => a.status - b.status);
        assert.equal(won.status, 201);
        assert.deepEqual(lost, AUTH_EXPIRED);
        await signInAgain(server, won.body.number, ownAddress());
    });

    test('a request with no bearer token is AUTH_REQUIRED, and one whose token isn\'t held is AUTH_EXPIRED', async () => {
        const { token } = await join(server, {}, ownAddress());
        for (const route of [account.who, account.signOut, account.rotate]) {
            for (const headers of [{}, { Authorization: '' }, { Authorization: token }, { Authorization: 'Bearer' }, { Authorization: `Basic ${token}` }, { Authorization: `Bearer ${token} x` }, { Authorization: `Bearer "${token}"` }]) {
                assert.deepEqual(await answer(await route(server, headers)), AUTH_REQUIRED, JSON.stringify(headers));
            }
            for (const held of ['abc', randomBytes(32).toString('base64url'), `${token}=`, token.slice(0, 42)]) {
                assert.deepEqual(await answer(await route(server, bearer(held))), AUTH_EXPIRED, held);
            }
        }
        assert.equal((await account.who(server, { Authorization: `bearer  ${token}` })).status, 200, 'the scheme in any case');
    });

    test('no answer may be cached, and there\'s nothing else under the account routes', async () => {
        const { token } = await join(server, {}, ownAddress());
        const answers = [
            await account.who(server, bearer(token)), await account.who(server), await account.signIn(server, WRONG, ownAddress()),
            await account.redeem(server, 'nope', ownAddress()), await account.rotate(server, bearer(token)),
        ];
        for (const res of answers) assert.equal(res.headers.get('Cache-Control'), 'no-store', `${res.url} ${res.status}`);
        for (const [method, route] of [['GET', '/sign-in'], ['GET', '/redeem'], ['GET', '/number'], ['DELETE', ''], ['POST', '/nothing-here']]) {
            assert.deepEqual(await answer(await fetch(`${server.baseUrl}/api/v4/account${route}`, { method })), { status: 404, body: { code: 'NOT_FOUND', error: 'There is nothing here.' } });
        }
    });

    test('a body that can\'t be read, or isn\'t JSON, is refused', async () => {
        const send = (body, type) => fetch(`${server.baseUrl}/api/v4/account/sign-in`, { method: 'POST', headers: { 'Content-Type': type, ...ownAddress() }, body });
        assert.deepEqual(await answer(await send('{"number": ', 'application/json')), { status: 400, body: { code: 'INVALID_REQUEST', error: "The request couldn't be read." } });
        const { number } = await join(server, {}, ownAddress());
        assert.deepEqual(await answer(await send(JSON.stringify({ number }), 'text/plain')), SIGN_IN_FAILED);
    });
});

describe('failed tries', () => {
    test('the 11th from an address in 15 minutes is refused, sign-ins and redeems together, and the wait is the oldest one\'s', async () => {
        const server = await startServer({ env: ENV, clock: true });
        try {
            const { number } = await join(server, {}, ownAddress());
            const guesser = from('203.0.113.10');
            assert.deepEqual(await answer(await account.signIn(server, WRONG, guesser)), SIGN_IN_FAILED);
            await server.advanceClock(TRY_MS - 5 * 60_000);
            for (let i = 0; i < 4; i++) assert.deepEqual(await answer(await account.signIn(server, WRONG, guesser)), SIGN_IN_FAILED);
            // Right ones don't count, and don't let anyone start again.
            for (let i = 0; i < 3; i++) await signInAgain(server, number, guesser);
            await fail(server, guesser, MAX_FAILED_TRIES - 5);

            // Even a right number or invite is refused, as it's never looked at.
            const unused = await inviteTo(server);
            for (const refused of [await account.signIn(server, WRONG, guesser), await account.signIn(server, number, guesser), await account.redeem(server, unused, guesser)]) {
                const wait = Number(refused.headers.get('Retry-After'));
                assert.ok(wait > 4 * 60 && wait <= 5 * 60, `Retry-After ${wait}`);
                assert.deepEqual(await answer(refused), TOO_MANY);
            }
            // Other addresses carry on.
            await signInAgain(server, number, from('203.0.113.11'));

            // Once the oldest is 15 minutes old there's one more try, and then the next oldest's wait.
            await server.advanceClock(5 * 60_000);
            await fail(server, guesser, 1);
            const refused = await account.redeem(server, unused, guesser);
            const wait = Number(refused.headers.get('Retry-After'));
            assert.ok(wait > 9 * 60 && wait <= 10 * 60, `Retry-After ${wait}`);
            assert.deepEqual(await answer(refused), TOO_MANY);
            await server.advanceClock(TRY_MS);
            assert.equal((await account.redeem(server, unused, guesser)).status, 201, 'none of it used the invite');
        } finally {
            await server.stop();
        }
    });

    describe('on one server', () => {
        let server;

        before(async () => {
            server = await startServer({ env: ENV, held: true });
        });

        after(() => server?.stop());

        test('many at once can\'t pass the limit', async () => {
            const headers = ownAddress();
            const answers = await Promise.all(Array.from({ length: 30 }, async () => {
                const res = await account.signIn(server, WRONG, headers);
                return { ...await answer(res), wait: res.headers.get('Retry-After') };
            }));
            const tried = answers.filter(({ status }) => status === 401);
            assert.equal(tried.length, MAX_FAILED_TRIES);
            for (const { wait, ...refused } of answers.filter(({ status }) => status !== 401)) {
                assert.deepEqual(refused, TOO_MANY);
                assert.ok(Number(wait) >= 1 && Number(wait) <= TRY_MS / 1000, `Retry-After ${wait}`);
            }
        });

        test('right ones never count, however many, one after another or at once', async () => {
            const headers = ownAddress();
            const { number } = await join(server, {}, headers);
            for (let i = 0; i < MAX_FAILED_TRIES + 2; i++) await signInAgain(server, number, headers);
            await Promise.all(Array.from({ length: MAX_FAILED_TRIES }, () => signInAgain(server, number, headers)));
            await fail(server, headers, MAX_FAILED_TRIES);
            assert.deepEqual(await answer(await account.redeem(server, 'nope', headers)), TOO_MANY);
        });

        test('an IPv6 address counts with its /56, and a disabled account\'s sign-in counts as a failure', async () => {
            await fail(server, from('2001:db8:ffff:100::1'), MAX_FAILED_TRIES);
            assert.deepEqual(await answer(await account.redeem(server, 'nope', from('2001:db8:ffff:1ff:9::9'))), TOO_MANY);
            await fail(server, from('2001:db8:ffff:200::1'), 1);

            const headers = ownAddress();
            const { number } = await join(server, { name: 'disabled two' }, headers);
            runSql(server, "UPDATE accounts SET disabled = 1 WHERE name = 'disabled two'");
            await fail(server, headers, MAX_FAILED_TRIES - 1);
            assert.deepEqual(await answer(await account.signIn(server, number, headers)), ACCOUNT_DISABLED);
            assert.deepEqual(await answer(await account.signIn(server, number, headers)), TOO_MANY);
        });

        test('no address is kept: nothing in memory is one', async () => {
            const addressesUsed = ['198.51.100.201', '2001:db8:abcd:7700::17'];
            for (const address of addressesUsed) await fail(server, from(address), 2);
            const snapshot = await server.heapSnapshot(path.join(server.dir, 'held.heapsnapshot'));
            const heap = fs.readFileSync(snapshot, 'utf8');
            fs.rmSync(snapshot);
            for (const address of addressesUsed) {
                for (const text of [address, address.toUpperCase(), Buffer.from(address).toString('hex'), Buffer.from(address).toString('base64')]) {
                    assert.ok(!heap.includes(text), `the server's memory holds ${text}`);
                }
            }
            // They're counted by a keyed hash (address-counts.test.mjs), under a secret of their own.
            const source = fs.readFileSync(path.join(server.dir, 'server.js'), 'utf8');
            assert.match(source, /const tryKeyOf = createCountKeys\(\);/);
            assert.match(source, /const key = tryKeyOf\(req\.ip\);/);
            assert.equal(source.match(/tryKeyOf/g).length, 2);
        });
    });

    test('more than 50 across every address log one warning, at most once in 15 minutes, naming nobody', async () => {
        const server = await startServer({ env: { ...ENV, LOG_LEVEL: 'WARN' }, clock: true });
        const warnings = () => output(server).split(/\r?\n/).filter((line) => /sign-in|invite/i.test(line)).map((line) => line.replace(/^\[[^\]]*\] /, ''));
        const WARNING = '[WARN] More than 50 sign-ins or invites failed in the last 15 minutes.';
        const failMany = async (times) => {
            for (let left = times; left > 0; left -= MAX_FAILED_TRIES) await fail(server, ownAddress(), Math.min(left, MAX_FAILED_TRIES));
        };
        try {
            await failMany(50);
            assert.deepEqual(warnings(), []);
            await failMany(1);
            await waitFor(() => warnings().length > 0, { what: 'the warning' });
            assert.deepEqual(warnings(), [WARNING]);
            await failMany(20);
            assert.deepEqual(warnings(), [WARNING], 'not for each one after');
            await server.advanceClock(TRY_MS);
            await failMany(50);
            assert.deepEqual(warnings(), [WARNING], 'the earlier ones are forgotten');
            await failMany(1);
            await waitFor(() => warnings().length > 1, { what: 'the next warning' });
            assert.deepEqual(warnings(), [WARNING, WARNING]);
        } finally {
            await server.stop();
        }
    });

    test('with 60 sign-ins at once, those past the hashes waiting are refused for a second and not counted, and /api/info answers meanwhile', async () => {
        const server = await startServer({ env: ENV });
        try {
            let answered = 0;
            const flood = Array.from({ length: 60 }, async () => {
                const headers = ownAddress();
                const res = await account.signIn(server, WRONG, headers);
                const given = { headers, wait: res.headers.get('Retry-After'), ...await answer(res) };
                if (given.status === 401) answered++;
                return given;
            });
            await waitFor(() => answered > 0, { intervalMs: 1, what: 'the first sign-in to be answered' });
            assert.equal((await fetch(`${server.baseUrl}/api/info`)).status, 200);
            assert.ok(answered < 18, `/api/info answered after ${answered} of them`);
            const answers = await Promise.all(flood);
            const tried = answers.filter(({ status }) => status === 401);
            assert.ok(tried.length >= 18, `2 hashing and 16 waiting get their answers (${tried.length})`);
            const refused = answers.filter(({ status }) => status !== 401);
            assert.ok(refused.length > 0, 'the rest are refused');
            for (const { status, body, wait } of refused) assert.deepEqual({ status, body, wait }, { ...TOO_MANY, wait: '1' });
            await fail(server, refused[0].headers, MAX_FAILED_TRIES);
            assert.deepEqual(await answer(await account.redeem(server, 'nope', refused[0].headers)), TOO_MANY);
        } finally {
            await server.stop();
        }
    });
});

test('the general limiter covers every account route', async () => {
    const server = await startServer({ env: { ...ENV, RATE_LIMIT_MAX_REQUESTS: '3' } });
    try {
        const { token } = await join(server, {}, ownAddress());
        const calls = {
            'sign-in': (headers) => account.signIn(server, WRONG, headers),
            redeem: (headers) => account.redeem(server, 'nope', headers),
            who: (headers) => account.who(server, { ...headers, ...bearer(token) }),
            'sign-out': (headers) => account.signOut(server, headers),
            number: (headers) => account.rotate(server, headers),
        };
        for (const [name, call] of Object.entries(calls)) {
            const headers = ownAddress();
            for (let i = 0; i < 3; i++) assert.notEqual((await call(headers)).status, 429, `${name} ${i + 1}`);
            assert.deepEqual(await answer(await call(headers)), { status: 429, body: { code: 'RATE_LIMITED', error: 'Too many requests. Try again later.' } }, name);
        }
    } finally {
        await server.stop();
    }
});

test('a sign-in lasts ACCOUNTS_SESSION_DAYS, and no longer than the server runs', async () => {
    const server = await startServer({ env: { ...ENV, ACCOUNTS_SESSION_DAYS: '2' }, clock: true });
    try {
        const { number, token, expiresAt } = await join(server, {}, ownAddress());
        const days = (expiresAt - Date.now()) / DAY_MS;
        assert.ok(days > 1.99 && days <= 2.01, `it lasts ${days} days`);
        await server.advanceClock(2 * DAY_MS - 60_000);
        assert.equal((await account.who(server, bearer(token))).status, 200);
        await server.advanceClock(60_000);
        assert.deepEqual(await answer(await account.who(server, bearer(token))), AUTH_EXPIRED);

        const next = await signInAgain(server, number, ownAddress());
        await server.restart();
        assert.deepEqual(await answer(await account.who(server, bearer(next))), AUTH_EXPIRED, 'after a restart');
        await signInAgain(server, number, ownAddress());
    } finally {
        await server.stop();
    }
});

test('the first admin\'s invite from the log, and one from admin-invite, are each redeemed once', async () => {
    const server = await startServer({ env: ENV });
    try {
        const logged = () => [...output(server).matchAll(/Open \/invite#([A-Za-z0-9_-]{43}) at/g)].map((m) => m[1]);
        await waitFor(() => logged().length === 1, { what: 'the first admin\'s invite' });
        const { stdout } = await server.command(['admin-invite']);
        const [, printed] = stdout.match(/^Open \/invite#([A-Za-z0-9_-]{43}) at/);

        const first = await answer(await account.redeem(server, logged()[0], ownAddress()));
        assert.equal(first.status, 201);
        assert.deepEqual([first.body.role, first.body.name], ['admin', null]);
        assert.deepEqual(await answer(await account.redeem(server, logged()[0], ownAddress())), INVITE_INVALID, 'a second time');
        const second = await answer(await account.redeem(server, printed, ownAddress()));
        assert.deepEqual([second.status, second.body.role], [201, 'admin'], 'the command\'s works with an admin there');
        assert.deepEqual(await answer(await account.redeem(server, printed, ownAddress())), INVITE_INVALID);

        await server.restart();
        await waitFor(() => output(server).split('is running').length > 2, { what: 'the second start' });
        assert.equal(logged().length, 1, 'nothing more once there\'s an admin');
        await signInAgain(server, first.body.number, ownAddress());
    } finally {
        await server.stop();
    }
});

test('the first admin\'s invite stops working once there\'s an admin another way', async () => {
    const server = await startServer({ env: ENV });
    try {
        const secret = () => output(server).match(/Open \/invite#([A-Za-z0-9_-]{43}) at/)?.[1];
        await waitFor(() => secret() !== undefined, { what: 'the first admin\'s invite' });
        await withAccounts(server, (accounts) => accounts.redeem(accounts.makeInvite({ role: 'admin' }).secret));
        assert.deepEqual(await answer(await account.redeem(server, secret(), ownAddress())), INVITE_INVALID);
    } finally {
        await server.stop();
    }
});

test('with accounts off, every account route is the API\'s 404, with a token or without', async () => {
    const server = await startServer({ env: { ENABLE_UPLOAD: 'true' } });
    try {
        for (const headers of [{}, bearer(randomBytes(32).toString('base64url'))]) {
            for (const res of [
                await account.signIn(server, WRONG, headers), await account.redeem(server, 'nope', headers), await account.who(server, headers),
                await account.signOut(server, headers), await account.rotate(server, headers),
            ]) {
                assert.equal(res.headers.get('Cache-Control'), 'no-store');
                assert.deepEqual(await answer(res), { status: 404, body: { code: 'NOT_FOUND', error: 'There is nothing here.' } }, res.url);
            }
        }
    } finally {
        await server.stop();
    }
});
