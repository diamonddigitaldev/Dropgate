// The server's accounts (accounts.js), driven directly: account numbers and
// their hashes, invites, sign-ins, and what the accounts file holds. What the
// server does with them as it starts is in accounts-startup.test.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { createAccounts, makeAccountNumber } = require('../accounts.js');

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const folders = [];
const newFolder = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropgate-accounts-test-'));
    folders.push(dir);
    return dir;
};
after(() => {
    for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** Opens accounts for one test, on a clock it moves, closed when the test ends. */
const open = (t, { dataDir = newFolder(), clock = { now: Date.UTC(2030, 0, 1) }, ...opts } = {}) => {
    const accounts = createAccounts({ dataDir, now: () => clock.now, ...opts });
    let closed = false;
    const close = () => {
        if (!closed) accounts.close();
        closed = true;
    };
    t.after(close);
    return { ...accounts, close, dataDir, clock, file: path.join(dataDir, 'accounts.sqlite') };
};

/** Runs a query on the accounts file from outside, as another process would. */
const inFile = (file, query) => {
    const db = new Database(file);
    try {
        return query(db);
    } finally {
        db.close();
    }
};
const rows = (file, table) => inFile(file, (db) => db.prepare(`SELECT * FROM ${table}`).all());

/** Makes an account through an invite, as everyone gets one. */
const join = async (accounts, invite = { role: 'user' }) => accounts.redeem(accounts.makeInvite(invite).secret);

/** Counts the Argon2id hashes asked for, and the most that ran at once. */
const watchHashes = (t) => {
    const argon2 = crypto.argon2;
    const seen = { calls: [], running: 0, most: 0 };
    t.mock.method(crypto, 'argon2', (algorithm, parameters, done) => {
        seen.calls.push({ algorithm, ...parameters });
        seen.running++;
        seen.most = Math.max(seen.most, seen.running);
        return argon2(algorithm, parameters, (...result) => {
            seen.running--;
            done(...result);
        });
    });
    return seen;
};

describe('account numbers', () => {
    test('10,000 of them are 16 digits each, with no repeats, and every digit about as often in every place', () => {
        const made = Array.from({ length: 10_000 }, makeAccountNumber);
        assert.deepEqual(made.filter((number) => !/^[0-9]{16}$/.test(number)), []);
        assert.equal(new Set(made).size, made.length);
        for (let place = 0; place < 16; place++) {
            const counts = new Array(10).fill(0);
            for (const number of made) counts[number[place]]++;
            // 1,000 of each is expected, give or take 30.
            for (const [digit, count] of counts.entries()) assert.ok(count > 800 && count < 1200, `place ${place}: ${digit} came ${count} times`);
        }
    });

    test('a random byte of 250 or more is never used, as it would make some digits likelier', (t) => {
        const drawn = [Buffer.from([250, 251, 252, 253, 254, 255, 249, 0, 10, 21, 32, 43, 54, 65, 76, 87]), Buffer.from([98, 109, 250, 110, 121, 132, 143, 154, 165, 1, 1, 1, 1, 1, 1, 1])];
        t.mock.method(crypto, 'randomBytes', () => drawn.shift());
        assert.equal(makeAccountNumber(), '9001234567890123');
    });

    test('one is accepted with or without spaces or hyphens, and nothing else is', async (t) => {
        const accounts = open(t);
        const { number } = await join(accounts);
        assert.match(number, /^[0-9]{16}$/);
        const groups = number.match(/.{4}/g);
        for (const typed of [number, groups.join(' '), groups.join('-'), ` ${groups.join(' - ')}\n`]) {
            assert.equal((await accounts.signIn(typed)).refused, undefined, JSON.stringify(typed));
        }
        for (const typed of [number.slice(1), `${number}0`, groups.join('.'), `${number}a`, '', undefined, null, Number(number), [number], { number }]) {
            assert.deepEqual(await accounts.signIn(typed), { refused: 'SIGN_IN_FAILED' }, JSON.stringify(typed));
        }
    });

    test('Argon2id gives the hash RFC 9106 gives for its own example', () => {
        assert.equal(crypto.argon2Sync('argon2id', {
            message: Buffer.alloc(32, 1), nonce: Buffer.alloc(16, 2), secret: Buffer.alloc(8, 3), associatedData: Buffer.alloc(12, 4),
            memory: 32, passes: 3, parallelism: 4, tagLength: 32,
        }).toString('hex'), '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659');
    });

    test('an account kept with a known salt and hash signs in by its number, so a new Node.js can\'t change how numbers are hashed', async (t) => {
        const dataDir = newFolder();
        const made = open(t, { dataDir });
        made.close();
        // From the Argon2 reference implementation: printf %s <number> | argon2 0123456789abcdef -id -t 2 -k 19456 -p 1 -l 32 -r
        const salt = Buffer.from('0123456789abcdef');
        const vectors = {
            '1234567890123456': 'f197a5200577d1600c01dd8f429727ca51dba7ef142436b1c496279d7c27deb7',
            '0000000000000000': '23d548bf99facc1456a43c9be862f8fd1c032ee286973b7f0b1b5ab39bc5df7b',
        };
        inFile(made.file, (db) => {
            db.prepare("UPDATE server SET value = ? WHERE key = 'salt'").run(salt);
            for (const [number, hash] of Object.entries(vectors)) {
                db.prepare("INSERT INTO accounts (id, role, name, number_hash) VALUES (?, 'user', ?, ?)").run(number, number, Buffer.from(hash, 'hex'));
            }
        });
        const accounts = open(t, { dataDir });
        for (const number of Object.keys(vectors)) assert.equal((await accounts.signIn(number)).name, number);
        // "Not a number" is hashed as 16 zeros, and must not sign in to the account that has them.
        assert.deepEqual(await accounts.signIn('not a number'), { refused: 'SIGN_IN_FAILED' });
    });

    test('a wrong, malformed or missing number costs the same one hash as a right one, and gets the same answer', async (t) => {
        const accounts = open(t);
        const { number } = await join(accounts);
        const wrong = number.startsWith('0') ? `1${number.slice(1)}` : `0${number.slice(1)}`;
        const seen = watchHashes(t);
        const salt = rows(accounts.file, 'server').find(({ key }) => key === 'salt').value;
        for (const typed of [number, wrong, number.slice(1), 'abc', '', undefined]) {
            seen.calls.length = 0;
            const answer = await accounts.signIn(typed);
            if (typed === number) assert.equal(answer.refused, undefined);
            else assert.deepEqual(answer, { refused: 'SIGN_IN_FAILED' });
            assert.equal(seen.calls.length, 1, JSON.stringify(typed));
            const { algorithm, memory, passes, parallelism, tagLength, message, nonce } = seen.calls[0];
            assert.deepEqual({ algorithm, memory, passes, parallelism, tagLength }, { algorithm: 'argon2id', memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 });
            assert.equal(message.length, 16);
            assert.ok(salt.equals(nonce));
        }
    });

    test('a number another account already has is drawn again', async (t) => {
        const accounts = open(t);
        const argon2 = crypto.argon2;
        const first = await join(accounts);
        const taken = rows(accounts.file, 'accounts')[0].number_hash;
        let hashes = 0;
        t.mock.method(crypto, 'argon2', (algorithm, parameters, done) => {
            if (++hashes === 1) return setImmediate(done, null, taken);
            return argon2(algorithm, parameters, done);
        });
        const second = await join(accounts);
        assert.equal(hashes, 2);
        assert.equal(rows(accounts.file, 'accounts').length, 2);
        assert.notEqual(second.number, first.number);
        assert.equal((await accounts.signIn(second.number)).refused, undefined, 'the number given is the one kept');
    });

    test('of 40 sign-ins at once, 2 hash at a time, 16 wait their turn and the rest are refused unhashed, while files can still be read', async (t) => {
        const accounts = open(t);
        const { number } = await join(accounts);
        const seen = watchHashes(t);
        let answered = 0;
        const asked = Array.from({ length: 40 }, () => accounts.signIn(number).finally(() => { answered++; }));
        const answers = Promise.all(asked);
        // The same threads read files, such as an upload's: one is read before the hashes are through.
        await fs.promises.readFile(new URL(import.meta.url));
        assert.ok(seen.calls.length < 18, `${seen.calls.length} of 18 hashes had started once the file was read`);
        const results = await answers;
        assert.equal(answered, 40);
        assert.equal(seen.most, 2);
        assert.equal(seen.calls.length, 18);
        assert.equal(results.filter((result) => result.token).length, 18);
        for (const refused of results.slice(18)) assert.deepEqual(refused, { refused: 'RATE_LIMITED', retryAfterSeconds: 1 });
        // The queue is empty again.
        assert.ok((await accounts.signIn(number)).token);
    });

    test('a hash that fails fails its own sign-in, and the next still runs', async (t) => {
        const accounts = open(t);
        const { number } = await join(accounts);
        const argon2 = crypto.argon2;
        let hashes = 0;
        t.mock.method(crypto, 'argon2', (algorithm, parameters, done) => (++hashes <= 2 ? setImmediate(done, new Error('no memory')) : argon2(algorithm, parameters, done)));
        const results = await Promise.allSettled([1, 2, 3].map(() => accounts.signIn(number)));
        assert.deepEqual(results.map(({ status }) => status), ['rejected', 'rejected', 'fulfilled']);
        assert.ok(results[2].value.token);
    });

    test('how long one hash takes here', async (t) => {
        const accounts = open(t);
        const times = [];
        for (let i = 0; i < 12; i++) {
            const started = performance.now();
            await accounts.signIn('0000 0000 0000 0000');
            times.push(performance.now() - started);
        }
        times.sort((a, b) => a - b);
        t.diagnostic(`One account number's hash: median ${times[6].toFixed(1)} ms, ${times[0].toFixed(1)} to ${times[11].toFixed(1)} ms (${os.cpus()[0]?.model.trim()}, Node.js ${process.version}).`);
    });
});

describe('invites', () => {
    test('one makes an account with its role and name, signed in, and works once', async (t) => {
        const accounts = open(t);
        for (const [role, given, name] of [['user', ' Sam ', 'Sam'], ['admin', undefined, null], ['user', '  ', null]]) {
            const invite = accounts.makeInvite({ role, name: given });
            assert.match(invite.secret, /^[A-Za-z0-9_-]{43}$/);
            assert.match(invite.id, /^[A-Za-z0-9_-]{22}$/);
            assert.equal(invite.expiresAt, accounts.clock.now + 7 * DAY);
            const made = await accounts.redeem(invite.secret);
            assert.deepEqual({ ...made, number: '', token: '' }, { number: '', token: '', expiresAt: accounts.clock.now + 30 * DAY, role, name });
            const { accountId } = accounts.session(made.token);
            assert.deepEqual(accounts.account(accountId), { id: accountId, role, name, disabled: false });
            assert.equal((await accounts.signIn(made.number)).role, role);
            assert.deepEqual(await accounts.redeem(invite.secret), { refused: 'INVITE_INVALID' });
        }
        assert.equal(rows(accounts.file, 'accounts').length, 3);
        assert.deepEqual(rows(accounts.file, 'invites'), []);
    });

    test('redeemed twice at once, it makes one account', async (t) => {
        const accounts = open(t);
        const { secret } = accounts.makeInvite({ role: 'user' });
        const results = await Promise.all([accounts.redeem(secret), accounts.redeem(secret)]);
        assert.equal(results.filter(({ number }) => number).length, 1);
        assert.deepEqual(results.filter(({ refused }) => refused), [{ refused: 'INVITE_INVALID' }]);
        assert.equal(rows(accounts.file, 'accounts').length, 1);
    });

    test('it ends 7 days after it was made, and one that isn\'t there costs no hash', async (t) => {
        const accounts = open(t);
        const [early, late] = [accounts.makeInvite({ role: 'user' }), accounts.makeInvite({ role: 'user' })];
        accounts.clock.now += 7 * DAY - 1;
        assert.ok((await accounts.redeem(early.secret)).number);
        accounts.clock.now += 1;
        const seen = watchHashes(t);
        for (const secret of [late.secret, early.secret, 'A'.repeat(43), '', undefined, 7, `${late.secret}=`]) {
            assert.deepEqual(await accounts.redeem(secret), { refused: 'INVITE_INVALID' });
        }
        assert.equal(seen.calls.length, 0);
    });

    test('with too many hashes waiting, redeeming is refused and the invite still works after', async (t) => {
        const accounts = open(t);
        const { secret } = accounts.makeInvite({ role: 'user' });
        const signIns = Array.from({ length: 18 }, () => accounts.signIn('1'));
        assert.deepEqual(await accounts.redeem(secret), { refused: 'RATE_LIMITED', retryAfterSeconds: 1 });
        await Promise.all(signIns);
        assert.ok((await accounts.redeem(secret)).number);
    });

    test('expired ones leave the file within a minute, and at the next start', async (t) => {
        t.mock.timers.enable({ apis: ['setInterval'] });
        const accounts = open(t);
        accounts.makeInvite({ role: 'user', name: 'Swept' });
        accounts.clock.now += 7 * DAY;
        accounts.makeInvite({ role: 'user', name: 'Kept' });
        t.mock.timers.tick(MINUTE);
        assert.deepEqual(rows(accounts.file, 'invites').map(({ name }) => name), ['Kept']);
        accounts.close();
        accounts.clock.now += 7 * DAY;
        open(t, { dataDir: accounts.dataDir, clock: accounts.clock });
        assert.deepEqual(rows(accounts.file, 'invites'), []);
    });

    test('if expired ones can\'t be removed, it says so with no more than the error\'s code, and carries on', async (t) => {
        t.mock.timers.enable({ apis: ['setInterval'] });
        const logged = [];
        const accounts = open(t, { log: (...line) => logged.push(line) });
        const { secret } = accounts.makeInvite({ role: 'user', name: 'Swept' });
        inFile(accounts.file, (db) => db.exec("CREATE TRIGGER no_sweeping BEFORE DELETE ON invites BEGIN SELECT RAISE(ABORT, 'refused'); END"));
        accounts.clock.now += 7 * DAY;
        t.mock.timers.tick(MINUTE);
        assert.deepEqual(logged, [['error', "Expired invites couldn't be removed (SQLITE_CONSTRAINT_TRIGGER)."]]);
        assert.deepEqual(await accounts.redeem(secret), { refused: 'INVITE_INVALID' });
        // The next sweep tries again.
        inFile(accounts.file, (db) => db.exec('DROP TRIGGER no_sweeping'));
        t.mock.timers.tick(MINUTE);
        assert.deepEqual(rows(accounts.file, 'invites'), []);
        assert.equal(logged.length, 1);
    });

    test('a role that isn\'t one, or a name that\'s too long or has control characters, makes no invite', (t) => {
        const accounts = open(t);
        for (const invite of [{}, { role: 'owner' }, { role: 'Admin' }, { role: 'user', name: 'a'.repeat(65) }, { role: 'user', name: 'a\nb' },
            { role: 'user', name: 'a\u0000b' }, { role: 'user', name: 'a\u0085b' }, { role: 'user', name: '\ud800' }, { role: 'user', name: 7 }]) {
            assert.deepEqual(accounts.makeInvite(invite), { refused: 'INVALID_REQUEST' }, JSON.stringify(invite));
        }
        assert.deepEqual(rows(accounts.file, 'invites'), []);
        // Counted as a person counts them: an emoji is one character.
        assert.ok(accounts.makeInvite({ role: 'user', name: '🙂'.repeat(64) }).secret);
    });
});

describe('the first admin\'s invite', () => {
    test('it makes an admin, once, and the file never holds it', async (t) => {
        const accounts = open(t);
        const secret = accounts.makeFirstAdminInvite();
        assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
        assert.deepEqual(rows(accounts.file, 'invites'), []);
        const made = await accounts.redeem(secret);
        assert.equal(made.role, 'admin');
        assert.equal(made.name, null);
        assert.deepEqual(await accounts.redeem(secret), { refused: 'INVITE_INVALID' });
        assert.equal(accounts.makeFirstAdminInvite(), null, 'no more once there\'s an admin');
    });

    test('redeemed twice at once, it makes one admin', async (t) => {
        const accounts = open(t);
        const secret = accounts.makeFirstAdminInvite();
        const results = await Promise.all([accounts.redeem(secret), accounts.redeem(secret)]);
        assert.equal(results.filter(({ number }) => number).length, 1);
        assert.equal(rows(accounts.file, 'accounts').length, 1);
    });

    test('it ends after 24 hours, or at the next start', async (t) => {
        const accounts = open(t);
        const expired = accounts.makeFirstAdminInvite();
        accounts.clock.now += DAY;
        assert.deepEqual(await accounts.redeem(expired), { refused: 'INVITE_INVALID' });
        const left = accounts.makeFirstAdminInvite();
        accounts.clock.now += DAY - 1;
        accounts.close();
        const restarted = open(t, { dataDir: accounts.dataDir, clock: accounts.clock });
        assert.deepEqual(await restarted.redeem(left), { refused: 'INVITE_INVALID' });
        assert.ok((await restarted.redeem(restarted.makeFirstAdminInvite())).number);
    });

    test('it ends once there\'s an admin by another invite, even a disabled one; a user changes nothing', async (t) => {
        const accounts = open(t);
        await join(accounts);
        const secret = accounts.makeFirstAdminInvite();
        assert.ok(secret, 'a user isn\'t an admin');
        await join(accounts, { role: 'admin' });
        assert.deepEqual(await accounts.redeem(secret), { refused: 'INVITE_INVALID' });
        inFile(accounts.file, (db) => db.exec("UPDATE accounts SET disabled = 1 WHERE role = 'admin'"));
        assert.deepEqual(await accounts.redeem(secret), { refused: 'INVITE_INVALID' });
        assert.equal(accounts.makeFirstAdminInvite(), null);
    });
});

describe('sign-ins', () => {
    test('a token is 256 random bits, good until it has had its days, and unknown or malformed ones find nothing', async (t) => {
        for (const sessionDays of [1, 365]) {
            const accounts = open(t, { sessionDays });
            const { number } = await join(accounts);
            const { token, expiresAt } = await accounts.signIn(number);
            assert.match(token, /^[A-Za-z0-9_-]{43}$/);
            assert.equal(expiresAt, accounts.clock.now + sessionDays * DAY);
            assert.equal(accounts.session(token).expiresAt, expiresAt);
            for (const other of ['A'.repeat(43), `${token}A`, '', undefined, null, 7, [token]]) assert.equal(accounts.session(other), null);
            accounts.clock.now = expiresAt - 1;
            assert.ok(accounts.session(token));
            accounts.clock.now = expiresAt;
            assert.equal(accounts.session(token), null);
        }
    });

    test('what a token finds is its account, when it ends and who that is, and never the token', async (t) => {
        const accounts = open(t);
        const { token, expiresAt } = await join(accounts, { role: 'admin', name: 'Priya' });
        const found = accounts.session(token);
        assert.deepEqual(found, { accountId: found.accountId, expiresAt, role: 'admin', name: 'Priya' });
        assert.match(found.accountId, /^[A-Za-z0-9_-]{22}$/);
    });

    test('one that has ended is forgotten within a minute, and so is the first admin\'s invite: a clock put back revives neither', async (t) => {
        t.mock.timers.enable({ apis: ['setInterval'] });
        const accounts = open(t);
        const { token } = await join(accounts);
        const secret = accounts.makeFirstAdminInvite();
        const { now } = accounts.clock;
        accounts.clock.now += 30 * DAY;
        t.mock.timers.tick(MINUTE);
        accounts.clock.now = now;
        assert.equal(accounts.session(token), null);
        assert.deepEqual(await accounts.redeem(secret), { refused: 'INVITE_INVALID' });
    });

    test('an account holds 1,000 at once: one more ends its oldest, and nobody else\'s', async (t) => {
        const accounts = open(t);
        const [one, other] = [await join(accounts), await join(accounts)];
        // Hashed once, then answered at once, as 1,000 real hashes take a while.
        const { number_hash: hash } = rows(accounts.file, 'accounts').find(({ id }) => id === accounts.session(one.token).accountId);
        t.mock.method(crypto, 'argon2', (_algorithm, _parameters, done) => setImmediate(done, null, hash));
        const tokens = [one.token];
        while (tokens.length < 1000) tokens.push((await accounts.signIn(one.number)).token);
        const held = () => tokens.filter((token) => accounts.session(token)).length;
        assert.equal(held(), 1000);
        tokens.push((await accounts.signIn(one.number)).token);
        assert.equal(accounts.session(tokens[0]), null, 'the oldest');
        assert.equal(held(), 1000);
        // One signed out leaves room for another.
        accounts.signOut(tokens[5]);
        tokens.push((await accounts.signIn(one.number)).token);
        assert.ok(accounts.session(tokens[1]));
        assert.equal(held(), 1000);
        assert.ok(accounts.session(other.token));
    });

    test('asking for a new number with a sign-in that has ended costs no hash', async (t) => {
        const accounts = open(t);
        const { token } = await join(accounts);
        accounts.signOut(token);
        const seen = watchHashes(t);
        for (const ended of [token, 'A'.repeat(43), undefined]) assert.deepEqual(await accounts.rotateNumber(ended), { refused: 'AUTH_EXPIRED' });
        assert.equal(seen.calls.length, 0);
    });

    test('signing out ends that sign-in only, and a restart ends them all', async (t) => {
        const accounts = open(t);
        const { number, token } = await join(accounts);
        const other = await accounts.signIn(number);
        accounts.signOut(token);
        accounts.signOut(undefined);
        assert.equal(accounts.session(token), null);
        assert.ok(accounts.session(other.token));
        accounts.close();
        assert.equal(open(t, { dataDir: accounts.dataDir, clock: accounts.clock }).session(other.token), null);
    });

    test('a disabled account is told so, and isn\'t signed in', async (t) => {
        const accounts = open(t);
        const { number } = await join(accounts);
        inFile(accounts.file, (db) => db.exec('UPDATE accounts SET disabled = 1'));
        assert.deepEqual(await accounts.signIn(number), { refused: 'ACCOUNT_DISABLED' });
    });

    test('a new number replaces the old one and ends every sign-in but a fresh one for the device that asked', async (t) => {
        const accounts = open(t);
        const bystander = await join(accounts);
        const { number, token } = await join(accounts, { role: 'admin', name: 'Will' });
        const elsewhere = await accounts.signIn(number);
        const rotated = await accounts.rotateNumber(token);
        assert.deepEqual(Object.keys(rotated).sort(), ['expiresAt', 'number', 'token']);
        assert.match(rotated.number, /^[0-9]{16}$/);
        for (const ended of [token, elsewhere.token]) assert.equal(accounts.session(ended), null);
        assert.ok(accounts.session(rotated.token));
        assert.ok(accounts.session(bystander.token), 'another account\'s sign-in stays');
        assert.deepEqual(await accounts.signIn(number), { refused: 'SIGN_IN_FAILED' });
        assert.equal((await accounts.signIn(rotated.number)).name, 'Will');
        assert.deepEqual(await accounts.rotateNumber(token), { refused: 'AUTH_EXPIRED' });
    });

    test('two devices asking for a new number at once: one gets it, and the other\'s sign-in has ended', async (t) => {
        const accounts = open(t);
        const { number, token } = await join(accounts);
        const other = await accounts.signIn(number);
        const results = await Promise.all([accounts.rotateNumber(token), accounts.rotateNumber(other.token)]);
        assert.deepEqual(results.filter(({ refused }) => refused), [{ refused: 'AUTH_EXPIRED' }]);
        const [given] = results.filter((result) => result.number);
        assert.ok((await accounts.signIn(given.number)).token);
        assert.ok(accounts.session(given.token));
    });
});

/**
 * Another process that has the accounts file, runs `sql` with these values, and lets go a moment later.
 * Resolves once it has it; `closed` is how it ended.
 */
const holdFile = async (file, sql, ...values) => {
    const other = spawn(process.execPath, ['-e', `
        const db = new (require('better-sqlite3'))(process.argv[1]);
        db.exec('BEGIN IMMEDIATE');
        db.prepare(process.argv[2]).run(...process.argv.slice(3));
        console.log('held');
        setTimeout(() => { db.exec('COMMIT'); db.close(); }, 400);
    `, file, sql, ...values], { cwd: path.dirname(fileURLToPath(new URL('../accounts.js', import.meta.url))), stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(other, 'close');
    await once(other.stdout, 'data');
    return { closed };
};

test('a number is given while another process writes: each waits for the other, and neither is lost', async (t) => {
    const accounts = open(t);
    const { token } = await join(accounts);
    const invite = accounts.makeInvite({ role: 'user', name: 'Sam' });
    for (const [name, give] of [['Rotated', () => accounts.rotateNumber(token)], ['Redeemed', () => accounts.redeem(invite.secret)]]) {
        const { closed } = await holdFile(accounts.file, "INSERT INTO invites VALUES (?, randomblob(32), 'admin', ?, 9e15)", name, name);
        const { number } = await give();
        assert.deepEqual(await closed, [0, null]);
        assert.ok((await accounts.signIn(number)).token);
        assert.ok(rows(accounts.file, 'invites').some((row) => row.name === name));
    }
});

describe('managing accounts', () => {
    const idOf = (accounts, token) => accounts.session(token).accountId;
    const admin = { role: 'admin' };

    test('a change keeps what isn\'t given, null or an empty name removes it, and one that can\'t be used changes nothing', async (t) => {
        const accounts = open(t);
        await join(accounts, admin);
        const id = idOf(accounts, (await join(accounts, { role: 'user', name: 'Priya' })).token);
        for (const [changes, after] of [
            [{ name: '  Sam  ' }, { role: 'user', name: 'Sam', disabled: false }],
            [{ role: 'admin' }, { role: 'admin', name: 'Sam', disabled: false }],
            [{ name: null, role: 'user' }, { role: 'user', name: null, disabled: false }],
            [{ name: 'é'.repeat(64) }, { role: 'user', name: 'é'.repeat(64), disabled: false }],
            [{ name: ' ' }, { role: 'user', name: null, disabled: false }],
            [{ disabled: true, name: 'Priya' }, { role: 'user', name: 'Priya', disabled: true }],
            [{ disabled: false }, { role: 'user', name: 'Priya', disabled: false }],
        ]) {
            assert.deepEqual(accounts.changeAccount(id, changes), { id, ...after }, JSON.stringify(changes));
            assert.deepEqual(accounts.account(id), { id, ...after });
        }
        const before = accounts.account(id);
        for (const changes of [
            {}, { role: 'owner' }, { role: null }, { role: 'admin', name: 'x'.repeat(65) }, { name: 'a\u0000b' }, { name: 'a\nb' }, { name: 7 },
            { disabled: 1 }, { disabled: 'true' }, { disabled: null },
        ]) {
            assert.deepEqual(accounts.changeAccount(id, changes), { refused: 'INVALID_REQUEST' }, JSON.stringify(changes));
            assert.deepEqual(accounts.account(id), before);
        }
        for (const unknown of ['', 'nope', undefined]) {
            assert.deepEqual(accounts.changeAccount(unknown, { disabled: true }), { refused: 'NOT_FOUND' });
            assert.deepEqual(accounts.removeAccount(unknown), { refused: 'NOT_FOUND' });
        }
    });

    test('disabling or removing an account ends its sign-ins for good, and nobody else\'s', async (t) => {
        const accounts = open(t);
        const boss = await join(accounts, admin);
        const one = await join(accounts);
        const second = (await accounts.signIn(one.number)).token;
        const other = await join(accounts);
        const id = idOf(accounts, one.token);
        accounts.changeAccount(id, { disabled: true });
        // No use of either token in between, which would end them too.
        accounts.changeAccount(id, { disabled: false });
        assert.deepEqual([accounts.session(one.token), accounts.session(second)], [null, null]);
        const { token } = await accounts.signIn(one.number);
        // A change of name or role leaves a sign-in, which has the new one at once.
        accounts.changeAccount(id, { name: 'Sam', role: 'admin' });
        assert.deepEqual([accounts.session(token).name, accounts.session(token).role], ['Sam', 'admin']);
        assert.deepEqual(accounts.removeAccount(id), {});
        assert.equal(accounts.session(token), null);
        assert.deepEqual(await accounts.signIn(one.number), { refused: 'SIGN_IN_FAILED' });
        assert.ok(accounts.session(boss.token) && accounts.session(other.token));
    });

    test('the last admin not disabled can\'t be made a user, disabled or removed, and a disabled one doesn\'t count', async (t) => {
        const accounts = open(t);
        const [first, second] = [await join(accounts, admin), await join(accounts, admin)].map(({ token }) => idOf(accounts, token));
        await join(accounts);
        const refused = () => {
            const before = rows(accounts.file, 'accounts');
            for (const changes of [{ role: 'user' }, { disabled: true }, { role: 'user', disabled: true, name: 'Sam' }]) {
                assert.deepEqual(accounts.changeAccount(first, changes), { refused: 'LAST_ADMIN' }, JSON.stringify(changes));
            }
            assert.deepEqual(accounts.removeAccount(first), { refused: 'LAST_ADMIN' });
            assert.deepEqual(rows(accounts.file, 'accounts'), before);
        };
        accounts.changeAccount(second, { disabled: true });
        refused();
        assert.equal(accounts.changeAccount(first, { name: 'Priya', role: 'admin', disabled: false }).name, 'Priya', 'what leaves it an admin is fine');
        // The disabled one can go, or be made a user, as it isn't the last.
        assert.equal(accounts.changeAccount(second, { role: 'user' }).role, 'user');
        accounts.changeAccount(second, { role: 'admin', disabled: false });
        assert.equal(accounts.changeAccount(first, { role: 'user' }).role, 'user', 'with another admin it can');
        accounts.changeAccount(first, { role: 'admin' });
        assert.deepEqual(accounts.removeAccount(second), {});
        refused();
    });

    test('an admin removed, disabled or made a user takes every admin invite with them, even one being redeemed; users\' invites stay', async (t) => {
        for (const [how, act] of Object.entries({
            removed: (accounts, id) => accounts.removeAccount(id),
            disabled: (accounts, id) => accounts.changeAccount(id, { disabled: true }),
            demoted: (accounts, id) => accounts.changeAccount(id, { role: 'user' }),
        })) {
            const accounts = open(t);
            await join(accounts, admin);
            const id = idOf(accounts, (await join(accounts, admin)).token);
            const user = idOf(accounts, (await join(accounts)).token);
            const kept = accounts.makeInvite(admin);
            const forUser = accounts.makeInvite({ role: 'user' });
            // What leaves every admin one leaves the invites.
            accounts.changeAccount(id, { name: 'Sam' });
            accounts.changeAccount(user, { disabled: true });
            accounts.removeAccount(user);
            assert.equal(accounts.listInvites().length, 2, how);
            const redeeming = accounts.redeem(kept.secret);
            assert.equal(act(accounts, id).refused, undefined);
            assert.deepEqual(await redeeming, { refused: 'INVITE_INVALID' }, how);
            assert.deepEqual(accounts.listInvites().map((invite) => invite.id), [forUser.id], how);
            if (how === 'removed') continue;
            // Already no admin: whatever else is changed, a new invite stays.
            const later = accounts.makeInvite(admin);
            accounts.changeAccount(id, { role: 'user', disabled: true });
            accounts.removeAccount(id);
            assert.ok(accounts.listInvites().some((invite) => invite.id === later.id), how);
        }
    });

    test('removing an admin who\'s already disabled leaves the admin invites made since', async (t) => {
        const accounts = open(t);
        await join(accounts, admin);
        const id = idOf(accounts, (await join(accounts, admin)).token);
        accounts.changeAccount(id, { disabled: true });
        const { id: inviteId } = accounts.makeInvite(admin);
        assert.deepEqual(accounts.removeAccount(id), {});
        assert.deepEqual(accounts.listInvites().map((invite) => invite.id), [inviteId]);
    });

    test('if the admin invites can\'t be withdrawn, the admin isn\'t removed, disabled or made a user either', async (t) => {
        const accounts = open(t);
        await join(accounts, admin);
        const id = idOf(accounts, (await join(accounts, admin)).token);
        accounts.makeInvite(admin);
        inFile(accounts.file, (db) => db.exec("CREATE TRIGGER no_withdrawing BEFORE DELETE ON invites BEGIN SELECT RAISE(ABORT, 'refused'); END"));
        const before = accounts.account(id);
        for (const act of [() => accounts.removeAccount(id), () => accounts.changeAccount(id, { disabled: true }), () => accounts.changeAccount(id, { role: 'user' })]) {
            assert.throws(act, /refused/);
            assert.deepEqual(accounts.account(id), before);
        }
    });

    test('a refused change to the last admin leaves the admin invites', async (t) => {
        const accounts = open(t);
        const id = idOf(accounts, (await join(accounts, admin)).token);
        const { id: inviteId } = accounts.makeInvite(admin);
        assert.deepEqual([accounts.removeAccount(id), accounts.changeAccount(id, { disabled: true })], [{ refused: 'LAST_ADMIN' }, { refused: 'LAST_ADMIN' }]);
        assert.deepEqual(accounts.listInvites().map((invite) => invite.id), [inviteId]);
    });

    test('the last admin is looked for and changed in one step, whatever another process does', async (t) => {
        const accounts = open(t);
        const ids = [await join(accounts, admin), await join(accounts, admin)].map(({ token }) => idOf(accounts, token));
        // Another process has the file, disables the second admin, and lets go a moment later.
        const { closed } = await holdFile(accounts.file, 'UPDATE accounts SET disabled = 1 WHERE id = ?', ids[1]);
        assert.deepEqual(accounts.removeAccount(ids[0]), { refused: 'LAST_ADMIN' });
        assert.deepEqual(await closed, [0, null]);
        assert.equal(accounts.account(ids[0]).disabled, false);
    });

    test('an invite is listed until it\'s used, withdrawn or over, with no secret, and a withdrawn one makes no account', async (t) => {
        const accounts = open(t);
        const made = accounts.makeInvite({ role: 'admin', name: 'Priya' });
        const later = accounts.makeInvite({ role: 'user', lifetimeMs: 8 * DAY });
        const listed = [{ id: made.id, role: 'admin', name: 'Priya', expiresAt: made.expiresAt }, { id: later.id, role: 'user', name: null, expiresAt: later.expiresAt }];
        assert.deepEqual(accounts.listInvites(), listed.sort((a, b) => (a.id < b.id ? -1 : 1)));
        // Over, though the sweep hasn't removed it.
        accounts.clock.now = made.expiresAt;
        assert.deepEqual(accounts.listInvites().map(({ id }) => id), [later.id]);
        // Withdrawn while its redeem is hashing.
        const redeeming = accounts.redeem(later.secret);
        assert.equal(accounts.withdrawInvite(later.id), true);
        assert.deepEqual(await redeeming, { refused: 'INVITE_INVALID' });
        assert.deepEqual(accounts.listInvites(), []);
        assert.deepEqual(accounts.listAccounts(), []);
        for (const id of [later.id, '', 'nope']) assert.equal(accounts.withdrawInvite(id), false);
    });
});

describe('the accounts file', () => {
    test('it holds an ID, a role, a name, disabled or not and a hash for each account, and nothing else', async (t) => {
        const accounts = open(t);
        const pending = accounts.makeInvite({ role: 'admin', name: 'Ada' });
        const { number, token } = await join(accounts, { role: 'user', name: 'Sam' });
        assert.deepEqual(rows(accounts.file, 'server').map(({ key }) => key).sort(), ['format', 'salt']);
        const [account] = rows(accounts.file, 'accounts');
        assert.deepEqual(Object.keys(account), ['id', 'role', 'name', 'disabled', 'number_hash']);
        assert.match(account.id, /^[A-Za-z0-9_-]{22}$/);
        assert.equal(account.number_hash.length, 32);
        const [invite] = rows(accounts.file, 'invites');
        assert.deepEqual(Object.keys(invite), ['id', 'secret_hash', 'role', 'name', 'expires_at']);
        assert.ok(invite.secret_hash.equals(crypto.createHash('sha256').update(pending.secret).digest()));
        const tables = inFile(accounts.file, (db) => db.prepare('SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL').all());
        assert.deepEqual(tables.map(({ name }) => name).sort(), ['accounts', 'invites', 'server']);
        for (const { name, sql } of tables) assert.match(sql, /WITHOUT ROWID$/, `${name} must not hold the order its rows were added in`);

        const bytes = fs.readFileSync(accounts.file);
        for (const [what, secret] of Object.entries({ number, token, secret: pending.secret })) assert.equal(bytes.includes(secret), false, `the file holds the ${what}`);
        assert.ok(bytes.includes('Sam'), 'what it does hold can be found this way');
    });

    test('nothing of a used invite or a replaced number is left in it, or beside it', async (t) => {
        const accounts = open(t);
        const { secret, id } = accounts.makeInvite({ role: 'user', name: 'Someone' });
        const oldInvite = crypto.createHash('sha256').update(secret).digest();
        const { token } = await accounts.redeem(secret);
        const [{ number_hash: oldNumber }] = rows(accounts.file, 'accounts');
        await accounts.rotateNumber(token);
        const bytes = fs.readFileSync(accounts.file);
        for (const [what, gone] of Object.entries({ 'invite\'s hash': oldInvite, 'invite\'s ID': id, 'old number\'s hash': oldNumber })) {
            assert.equal(bytes.includes(gone), false, `the ${what} is still in the file`);
        }
        assert.deepEqual(fs.readdirSync(accounts.dataDir), ['accounts.sqlite']);
    });

    test('it and its salt stay across restarts, and only the server\'s own user can read it', async (t) => {
        const accounts = open(t);
        const { number } = await join(accounts);
        const before = rows(accounts.file, 'server');
        accounts.close();
        const restarted = open(t, { dataDir: accounts.dataDir });
        assert.deepEqual(rows(accounts.file, 'server'), before);
        assert.ok((await restarted.signIn(number)).token);
        if (process.platform !== 'win32') assert.equal(fs.statSync(accounts.file).mode & 0o777, 0o600);
        assert.notDeepEqual(rows(open(t).file, 'server'), before, 'each file has a salt of its own');
    });

    test('two processes can share it: an invite one made works in the other, and one writing makes the other wait', async (t) => {
        const accounts = open(t);
        const second = open(t, { dataDir: accounts.dataDir });
        assert.equal((await accounts.redeem(second.makeInvite({ role: 'admin' }).secret)).role, 'admin');

        // Another process has the file for a second.
        const child = spawn(process.execPath, ['-e', `
            const db = new (require('better-sqlite3'))(process.argv[1]);
            db.exec('BEGIN IMMEDIATE');
            process.stdout.write('held');
            setTimeout(() => { db.exec('COMMIT'); db.close(); }, 1000);
        `, accounts.file], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'] });
        const closed = once(child, 'close');
        await once(child.stdout, 'data');
        const started = performance.now();
        const { secret } = accounts.makeInvite({ role: 'user' });
        assert.ok(performance.now() - started > 200, 'it waited');
        assert.ok((await accounts.redeem(secret)).number);
        assert.deepEqual(await closed, [0, null]);
    });

    /** Another process that has the file again and again, for `held` ms, then leaves it free for `free` ms. Has it once this answers. */
    const holdFile = async (t, file, held, free) => {
        const child = spawn(process.execPath, ['-e', `
            const db = new (require('better-sqlite3'))(process.argv[1]);
            const [held, free] = process.argv.slice(2).map(Number);
            for (let first = true; ; first = false) {
                db.exec('BEGIN IMMEDIATE');
                if (first) require('node:fs').writeSync(1, 'held');
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, held);
                db.exec('COMMIT');
                // Counted, not slept, as a sleep can take far longer than it's asked to.
                for (const from = performance.now(); performance.now() - from < free;);
            }
        `, file, String(held), String(free)], { cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'] });
        const closed = once(child, 'close');
        t.after(async () => {
            child.kill();
            await closed;
        });
        await once(child.stdout, 'data');
    };

    test('a file that\'s free for only a moment at a time is still opened, and an invite made in it', async (t) => {
        const { file, dataDir, close } = open(t);
        close();
        // Longer than the 15 ms or so between tries on Windows, and too short for tries 100 ms apart.
        await holdFile(t, file, 975, 25);
        for (let i = 0; i < 3; i++) {
            const accounts = createAccounts({ dataDir });
            try {
                assert.ok(accounts.makeInvite({ role: 'admin' }).secret);
            } finally {
                accounts.close();
            }
        }
        assert.equal(rows(file, 'invites').length, 3);
    });

    test('a file that\'s never free is given up on after 5 seconds, with nothing changed', async (t) => {
        const { file, dataDir, close } = open(t);
        close();
        const before = fs.readFileSync(file);
        await holdFile(t, file, 60_000, 0);
        const started = performance.now();
        assert.throws(() => createAccounts({ dataDir }), { code: 'SQLITE_BUSY' });
        const took = performance.now() - started;
        assert.ok(took > 4900 && took < 10_000, `${took} ms`);
        assert.ok(fs.readFileSync(file).equals(before));
    });

    test('a file it can\'t read is refused by name, and left as it was', () => {
        const otherFormat = (file) => {
            createAccounts({ dataDir: path.dirname(file) }).close();
            inFile(file, (db) => db.exec("UPDATE server SET value = 2 WHERE key = 'format'"));
        };
        const noSalt = (file) => {
            createAccounts({ dataDir: path.dirname(file) }).close();
            inFile(file, (db) => db.exec("DELETE FROM server WHERE key = 'salt'"));
        };
        for (const [what, make] of Object.entries({
            'another format': otherFormat,
            'no salt': noSalt,
            'another program\'s database': (file) => inFile(file, (db) => db.exec('CREATE TABLE notes (text TEXT)')),
            'not a database': (file) => fs.writeFileSync(file, 'Not a database. '.repeat(100)),
        })) {
            const file = path.join(newFolder(), 'accounts.sqlite');
            make(file);
            const before = fs.readFileSync(file);
            assert.throws(() => createAccounts({ dataDir: path.dirname(file) }), {
                name: 'AccountsError', message: `Accounts can't start: This version can't read the accounts file. (${file})`,
            }, what);
            assert.ok(fs.readFileSync(file).equals(before), `${what}: the file was changed`);
        }
    });
});
