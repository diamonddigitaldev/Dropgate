// Accounts, for the server's tests: the account routes called as a client
// would, and the accounts file reached from outside the running server.
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createAccounts } = require('../../accounts.js');
const Database = require('better-sqlite3');

export const DAY_MS = 24 * 60 * 60_000;
/** An address's failed sign-ins and redeems are counted for this long. */
export const TRY_MS = 15 * 60_000;
export const MAX_FAILED_TRIES = 10;

export const bearer = (token) => ({ Authorization: `Bearer ${token}` });
/** As a reverse proxy says who a request is from. Needs TRUST_PROXY=1. */
export const from = (address) => ({ 'X-Forwarded-For': address });

const post = (server, route, body, headers) => fetch(`${server.baseUrl}/api/v4/account${route}`, {
    method: 'POST',
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
});

/** The account routes. Each gives the fetch Response. */
export const account = {
    signIn: (server, number, headers = {}) => post(server, '/sign-in', { number }, headers),
    redeem: (server, invite, headers = {}) => post(server, '/redeem', { invite }, headers),
    who: (server, headers = {}) => fetch(`${server.baseUrl}/api/v4/account`, { headers }),
    signOut: (server, headers = {}) => post(server, '/sign-out', undefined, headers),
    rotate: (server, headers = {}) => post(server, '/number', undefined, headers),
};

const manage = (server, method, route, { body, ...headers }) => fetch(`${server.baseUrl}/api/v4/admin${route}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
});

/** The admin routes, with the asking admin's sign-in among `headers`. Each gives the fetch Response. */
export const admin = {
    list: (server, headers = {}) => manage(server, 'GET', '/accounts', headers),
    invite: (server, body, headers = {}) => manage(server, 'POST', '/invites', { ...headers, body }),
    withdraw: (server, id, headers = {}) => manage(server, 'DELETE', '/invite', { ...headers, ...(id === undefined ? {} : { 'Dropgate-Invite': id }) }),
    change: (server, id, body, headers = {}) => manage(server, 'PATCH', '/account', { ...headers, ...(id === undefined ? {} : { 'Dropgate-Account': id }), body }),
    remove: (server, id, headers = {}) => manage(server, 'DELETE', '/account', { ...headers, ...(id === undefined ? {} : { 'Dropgate-Account': id }) }),
};

/** Runs `use` on a running server's accounts from outside it, as its file allows. */
export async function withAccounts(server, use) {
    const accounts = createAccounts({ dataDir: server.dataDir });
    try {
        return await use(accounts);
    } finally {
        accounts.close();
    }
}

/** An invite's secret, made in the running server's accounts file. */
export const inviteTo = (server, options = {}) => withAccounts(server, (accounts) => accounts.makeInvite({ role: 'user', ...options }).secret);

/** Runs SQL on the running server's accounts file: the rows it gives, if it gives any. */
export function runSql(server, sql, ...values) {
    const db = new Database(path.join(server.dataDir, 'accounts.sqlite'));
    try {
        const statement = db.prepare(sql);
        return statement.reader ? statement.all(...values) : statement.run(...values);
    } finally {
        db.close();
    }
}

/** A new account, made from an invite over HTTP: { number, token, expiresAt, role, name }. */
export async function join(server, options = {}, headers = {}) {
    const res = await account.redeem(server, await inviteTo(server, options), headers);
    const body = await res.json();
    if (res.status !== 201) throw new Error(`Redeeming answered ${res.status}: ${JSON.stringify(body)}`);
    return body;
}

/** A fresh sign-in for an account: its token. */
export async function signInAgain(server, number, headers = {}) {
    const res = await account.signIn(server, number, headers);
    const body = await res.json();
    if (res.status !== 201) throw new Error(`Signing in answered ${res.status}: ${JSON.stringify(body)}`);
    return body.token;
}

/**
 * A running server as someone signed in sees it: the same server, whose
 * uploads (dgup4.mjs), core client (fixture.mjs) and direct sends
 * (rendezvous.mjs) all go with this token.
 */
export const signedInTo = (server, token) => Object.assign(Object.create(server), { signInToken: token });

/** The address runAccounts() comes from, but for its failures. */
export const ACCOUNTS_CLIENT_IP = '203.0.113.79';

/**
 * A run of everything accounts do, for the privacy tests. An admin makes
 * invites over HTTP: one is redeemed, then refused used; one is withdrawn, then
 * refused. A malformed one is refused, and so is a wrong number. The new
 * account is refused every admin route and rotates its number. Someone else
 * signs out and in again. The new account has its name, role and disabled
 * changed, and is removed. An unknown account and invite aren't found, and the
 * last admin is refused a change. Then an address fails up to its limit and
 * once past it. Needs TRUST_PROXY=1, and a server with no admin yet.
 *
 * Gives `secrets`, everything used that may never reach the server's output;
 * `neverKept`, those of them the accounts file may never hold; `gone`, what it
 * held and no longer may, by what each is; and `token`, a user's that still works.
 */
export async function runAccounts(server) {
    const neverKept = new Set(['203.0.113.80', ACCOUNTS_CLIENT_IP, 'DropgateTestAgent/1.0', 'zq7guess', 'zq7notAnInvite']);
    const named = new Set();
    const gone = {};
    const headers = { ...from(ACCOUNTS_CLIENT_IP), 'User-Agent': 'DropgateTestAgent/1.0' };
    const guesser = from('203.0.113.80');
    const read = async (res) => {
        const body = await res.text();
        return body ? JSON.parse(body) : null;
    };
    const as = (token) => ({ ...headers, ...bearer(token) });
    const noteToken = (token) => {
        neverKept.add(token);
        return token;
    };
    const noteAccount = (made) => {
        noteToken(made.token);
        neverKept.add(made.number).add(made.number.replace(/(?=(?:\d{4})+$)\B/g, ' '));
        return made;
    };
    const rowOf = (table, id) => runSql(server, `SELECT * FROM ${table} WHERE id = ?`, id)[0];
    /** An invite made over HTTP, with its row as the file has it. */
    const invite = async (token, options) => {
        const made = await read(await admin.invite(server, options, as(token)));
        neverKept.add(made.secret);
        named.add(made.id).add(options.name);
        return { ...made, row: rowOf('invites', made.id) };
    };

    const boss = noteAccount(await join(server, { role: 'admin', name: 'zq7 Réception desk' }, headers));
    named.add('zq7 Réception desk');
    const bossId = (await read(await admin.list(server, as(boss.token)))).accounts.find(({ you }) => you).id;

    // An invite redeemed, then used again; one withdrawn, then redeemed, and withdrawn again.
    const used = await invite(boss.token, { role: 'user', name: 'zq7 new starter' });
    const member = noteAccount(await read(await account.redeem(server, used.secret, headers)));
    await read(await account.redeem(server, used.secret, headers));
    await read(await account.redeem(server, 'zq7notAnInvite', headers));
    const withdrawn = await invite(boss.token, { role: 'admin', name: 'zq7 never came' });
    await read(await admin.withdraw(server, withdrawn.id, as(boss.token)));
    await read(await account.redeem(server, withdrawn.secret, headers));
    await read(await admin.withdraw(server, withdrawn.id, as(boss.token)));
    await read(await admin.invite(server, { role: 'zq7 owner', name: 'zq7 bad role' }, as(boss.token)));
    named.add('zq7 owner').add('zq7 bad role');
    Object.assign(gone, {
        'a used invite\'s ID': used.id, 'a used invite\'s hash': used.row.secret_hash,
        'a withdrawn invite\'s ID': withdrawn.id, 'a withdrawn invite\'s hash': withdrawn.row.secret_hash, 'a withdrawn invite\'s name': 'zq7 never came',
    });

    // The new account: who's signed in, a wrong number, one not held, every admin route refused, and a new number.
    const { accounts } = await read(await admin.list(server, as(boss.token)));
    const { id: memberId } = accounts.find(({ name }) => name === 'zq7 new starter');
    await read(await account.who(server, as(member.token)));
    await read(await account.who(server, as(noteToken(randomBytes(32).toString('base64url')))));
    neverKept.add('1234 5678 9012 3456').add('1234567890123456');
    await read(await account.signIn(server, '1234 5678 9012 3456', headers));
    for (const call of [
        admin.list(server, as(member.token)), admin.invite(server, { role: 'admin' }, as(member.token)), admin.withdraw(server, withdrawn.id, as(member.token)),
        admin.change(server, bossId, { disabled: true }, as(member.token)), admin.remove(server, bossId, as(member.token)),
    ]) await read(await call);
    gone['a replaced number\'s hash'] = rowOf('accounts', memberId).number_hash;
    const rotated = noteAccount(await read(await account.rotate(server, as(member.token))));

    // Someone who stays, who signs out and in again, and an invite that's left waiting.
    const stays = noteAccount(await read(await account.redeem(server, (await invite(boss.token, { role: 'user', name: 'zq7 Zoë' })).secret, headers)));
    await read(await account.signOut(server, as(stays.token)));
    const token = noteToken(await signInAgain(server, stays.number, headers));
    await invite(boss.token, { role: 'user', name: 'zq7 still waiting' });

    // An admin's changes to the new account, its removal, and the last admin's
    // refused. Nothing is written after that, as it would cover what's left.
    const change = async (id, changes) => read(await admin.change(server, id, changes, as(boss.token)));
    await change(memberId, { name: 'zq7 renamed once' });
    await change(memberId, { name: 'zq7 renamed twice', role: 'admin' });
    await change(memberId, { role: 'user', disabled: true });
    await read(await account.signIn(server, rotated.number, headers));
    await change(memberId, { disabled: false });
    noteToken(await signInAgain(server, rotated.number, headers));
    await change(memberId, { name: 'zq7 bad\nname' });
    const nobody = randomBytes(16).toString('base64url');
    await change(nobody, { disabled: true });
    named.add('zq7 renamed once').add('zq7 renamed twice').add('zq7 bad').add(nobody).add(memberId).add(bossId);
    gone['a removed account\'s hash'] = rowOf('accounts', memberId).number_hash;
    await read(await admin.remove(server, memberId, as(boss.token)));
    Object.assign(gone, { 'a removed account\'s ID': memberId, 'a removed account\'s name': 'zq7 renamed twice', 'a name it had before': 'zq7 renamed once', 'the name it was invited with': 'zq7 new starter' });
    for (const call of [admin.change(server, bossId, { role: 'user' }, as(boss.token)), admin.remove(server, bossId, as(boss.token))]) {
        const refused = await read(await call);
        // Anything else means the run didn't start on a server with no admin.
        if (refused?.code !== 'LAST_ADMIN') throw new Error(`The last admin's change answered ${JSON.stringify(refused)}.`);
    }

    for (let i = 0; i <= MAX_FAILED_TRIES; i++) await read(await account.redeem(server, `zq7guess${i}`, guesser));
    for (const { id } of runSql(server, 'SELECT id FROM accounts')) named.add(id);
    return { secrets: new Set([...neverKept, ...named]), neverKept, gone, token };
}
