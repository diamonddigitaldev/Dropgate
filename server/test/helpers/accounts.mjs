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

/** The address runAccounts() comes from, but for its failures. */
export const ACCOUNTS_CLIENT_IP = '203.0.113.79';

/**
 * A run of everything the account routes do, for the privacy tests: an invite
 * redeemed, refused used and refused malformed; signing in, with a wrong
 * number and to a disabled account; who's signed in; the number rotated; and
 * signing out. Then failures up to an address's limit, and one past it. Gives
 * every number, token, secret, name, ID and address it used, none of which may
 * reach the server's output, and a token that still works. Needs TRUST_PROXY=1.
 */
export async function runAccounts(server) {
    const secrets = new Set();
    const note = (...values) => { for (const value of values) secrets.add(value); };
    const name = 'zq7 Réception desk';
    const guesser = '203.0.113.80';
    note(name, ACCOUNTS_CLIENT_IP, guesser);
    const headers = { ...from(ACCOUNTS_CLIENT_IP), 'User-Agent': 'DropgateTestAgent/1.0' };
    const drain = async (res) => { await res.arrayBuffer(); };
    const noteAccount = ({ number, token }) => note(token, number, number.replace(/(?=(?:\d{4})+$)\B/g, ' '));

    const invite = await inviteTo(server, { name });
    const made = await (await account.redeem(server, invite, headers)).json();
    note(invite);
    noteAccount(made);
    await drain(await account.redeem(server, invite, headers));
    await drain(await account.redeem(server, 'zq7notAnInvite', headers));
    note('zq7notAnInvite');
    const token = await signInAgain(server, made.number, headers);
    note(token);
    await drain(await account.signIn(server, '1234 5678 9012 3456', headers));
    note('1234 5678 9012 3456', '1234567890123456');
    await drain(await account.who(server, { ...headers, ...bearer(token) }));
    await drain(await account.who(server, { ...headers, ...bearer(randomBytes(32).toString('base64url')) }));
    const rotated = await (await account.rotate(server, { ...headers, ...bearer(token) })).json();
    noteAccount(rotated);
    await drain(await account.signOut(server, { ...headers, ...bearer(rotated.token) }));

    const disabled = await join(server, { name: 'zq7 disabled' }, headers);
    note('zq7 disabled');
    noteAccount(disabled);
    runSql(server, "UPDATE accounts SET disabled = 1 WHERE name = 'zq7 disabled'");
    await drain(await account.signIn(server, disabled.number, headers));

    for (let i = 0; i <= MAX_FAILED_TRIES; i++) await drain(await account.redeem(server, `zq7guess${i}`, from(guesser)));
    note('zq7guess');
    for (const { id } of runSql(server, 'SELECT id FROM accounts')) note(id);
    const last = await signInAgain(server, rotated.number, headers);
    note(last);
    return { secrets, token: last };
}
