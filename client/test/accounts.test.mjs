// Main's side of accounts (src/core/accounts.js): signing in and out,
// rotating, reading who is signed in again with each check, and the sign-in
// uploads wait for.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { NUMBER, accountsOn, signInOf } from './helpers/accounts.mjs';

const require = createRequire(import.meta.url);
const { Servers } = require('../src/core/servers.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dropgate-accounts-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let folders = 0;

const FOUND = { ok: true };
const ENDED = { message: 'The credential has expired.', code: 'AUTH_EXPIRED' };
const settled = () => new Promise(setImmediate);

/** Accounts on two saved servers: one on HTTPS, one on plain HTTP. */
function setUp(options) {
    let current = { servers: [], defaultServer: null };
    const servers = new Servers({ get: () => current, set: (changes) => { current = { ...current, ...changes }; } });
    const one = servers.add('https://one.test', null).server;
    const plain = servers.add('http://plain.test', null).server;
    const folder = path.join(root, String(++folders));
    fs.mkdirSync(folder);
    return { servers, one, plain, ...accountsOn(servers, folder, options) };
}
/** Signed in to the first server, with nothing told or asked yet. */
function signedIn(options, change) {
    const setup = setUp(options);
    setup.signIns.set(setup.one.url, signInOf(change));
    return setup;
}
/** A promise, and how to answer it. */
function later() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}
const running = () => true;

test('signing in keeps the sign-in, never the number; the page hears who, never the token', async () => {
    const { accounts, signIns, servers, one, calls } = setUp({ answers: { 'sign-in': signInOf() } });
    assert.equal(await accounts.signIn(one.id, NUMBER), null);
    assert.deepEqual(calls, [['sign-in', 'https://one.test', { number: NUMBER }]]);
    assert.equal(signIns.get(one.url).token, 'token-one');
    assert.deepEqual(accounts.of(servers.list().servers), { signIns: { [one.id]: { role: 'user', name: 'Will' } }, keyring: true });
});

test('one that fails says why, and keeps nothing', async () => {
    const why = { message: 'No account has that number.', code: 'SIGN_IN_FAILED' };
    const { accounts, signIns, one } = setUp({ answers: { 'sign-in': why } });
    assert.deepEqual(await accounts.signIn(one.id, NUMBER), why);
    assert.equal(signIns.get(one.url), null);
});

test('a server on plain HTTP takes a number only once the person said so, each time', async () => {
    const { accounts, plain, calls } = setUp({ answers: { 'sign-in': signInOf() } });
    await assert.rejects(accounts.signIn(plain.id, NUMBER), /plain HTTP/);
    assert.deepEqual(calls, []);
    assert.equal(await accounts.signIn(plain.id, NUMBER, { plainHttpAccepted: true }), null);
    await assert.rejects(accounts.signIn(plain.id, NUMBER), /plain HTTP/);
});

test('with no keyring, the page is told, once that is known', async () => {
    const { accounts, signIns, servers, one, told } = setUp({ keyring: false, answers: { 'sign-in': signInOf() } });
    assert.equal(accounts.of(servers.list().servers).keyring, true);
    await accounts.signIn(one.id, NUMBER);
    await signIns.written();
    await settled();
    assert.equal(accounts.of(servers.list().servers).keyring, false);
    assert.deepEqual(told, [['changed']]);
});

test('signing out forgets the sign-in and tells the server; a sign-in answered after its server went is ended there, and not kept', async () => {
    const { accounts, signIns, one, calls } = signedIn();
    assert.equal(accounts.signOut(one.id), true);
    assert.equal(signIns.get(one.url), null);
    assert.deepEqual(calls, [['sign-out', 'https://one.test', { token: 'token-one' }]]);
    assert.equal(accounts.signOut(one.id), false);
    assert.equal(calls.length, 1, 'nothing to tell it');

    const answer = later();
    const slow = setUp({ answers: { 'sign-in': () => answer.promise } });
    const signing = slow.accounts.signIn(slow.one.id, NUMBER);
    await settled();
    slow.servers.remove(slow.one.id);
    answer.resolve(signInOf());
    await signing;
    assert.equal(slow.signIns.get('https://one.test'), null);
    assert.deepEqual(slow.calls.at(-1), ['sign-out', 'https://one.test', { token: 'token-one' }]);
});

test('signing in again ends the sign-in before it', async () => {
    const { accounts, signIns, one, calls } = signedIn({ answers: { 'sign-in': signInOf({ token: 'token-two', name: 'Jordan' }) } });
    await accounts.signIn(one.id, NUMBER);
    assert.equal(signIns.get(one.url).token, 'token-two');
    assert.deepEqual(calls.at(-1), ['sign-out', 'https://one.test', { token: 'token-one' }]);
});

test('each check of a server signed in to reads who that is again: a new name shows, a sign-in that ended goes, and one it can\'t ask about stays', async () => {
    const setup = signedIn({ answers: { session: { role: 'user', name: 'Will', expiresAt: Date.now() + 1e6 } } });
    const { accounts, signIns, one, plain, calls, told, answers } = setup;
    await accounts.checked(plain.id, FOUND);
    await accounts.checked(one.id, { ok: false });
    assert.deepEqual(calls, [], 'nobody signed in there, or the server not reached');

    await accounts.checked(one.id, FOUND);
    assert.deepEqual([calls.length, told], [1, []], 'as it was: nothing to tell');
    answers.session = { role: 'admin', name: 'William', expiresAt: Date.now() + 1e6 };
    await accounts.checked(one.id, FOUND);
    assert.deepEqual([signIns.get(one.url).name, signIns.get(one.url).role, told], ['William', 'admin', [['changed']]]);
    answers.session = { message: 'Timed out.', code: 'TIMED_OUT' };
    await accounts.checked(one.id, FOUND);
    assert.equal(signIns.get(one.url).name, 'William');
    answers.session = ENDED;
    await accounts.checked(one.id, FOUND);
    assert.deepEqual([signIns.get(one.url), told.length], [null, 2]);
});

test('a check\'s answer about a sign-in that has gone since brings nothing back', async () => {
    const answer = later();
    const { accounts, signIns, one } = signedIn({ answers: { session: () => answer.promise } });
    const checking = accounts.checked(one.id, FOUND);
    await settled();
    accounts.signOut(one.id);
    answer.resolve({ role: 'user', name: 'Will', expiresAt: Date.now() + 1e6 });
    await checking;
    assert.equal(signIns.get(one.url), null);
});

test('rotating gives the new number once, and the sign-in goes on with its new token', async () => {
    const rotated = { number: '9999888877776666', token: 'token-new', expiresAt: Date.now() + 5e6 };
    const { accounts, signIns, one } = signedIn({ answers: { rotate: rotated } });
    assert.deepEqual(await accounts.rotate(one.id), { number: rotated.number });
    const { token, expiresAt, name } = signIns.get(one.url);
    assert.deepEqual({ token, expiresAt, name }, { token: 'token-new', expiresAt: rotated.expiresAt, name: 'Will' });
});

test('rotating with a sign-in that ended says so, and it goes; any other failure leaves it', async () => {
    const { accounts, signIns, one, answers } = signedIn({ answers: { rotate: { message: 'Timed out.', code: 'TIMED_OUT' } } });
    assert.deepEqual(await accounts.rotate(one.id), { message: 'Timed out.', code: 'TIMED_OUT', ended: false });
    assert.ok(signIns.get(one.url));
    answers.rotate = ENDED;
    assert.equal((await accounts.rotate(one.id)).ended, true);
    assert.equal(signIns.get(one.url), null);
    assert.equal((await accounts.rotate(one.id)).ended, true, 'and with none');
});

test('signed out while it rotates: the new number is still shown, and its new token ended', async () => {
    const answer = later();
    const { accounts, signIns, one, calls } = signedIn({ answers: { rotate: () => answer.promise } });
    const rotating = accounts.rotate(one.id);
    accounts.signOut(one.id);
    answer.resolve({ number: '9999888877776666', token: 'token-new', expiresAt: Date.now() + 5e6 });
    assert.deepEqual(await rotating, { number: '9999888877776666' });
    assert.equal(signIns.get(one.url), null);
    assert.deepEqual(calls.at(-1), ['sign-out', 'https://one.test', { token: 'token-new' }]);
});

test('a token found dead while its number is rotated was only replaced: the upload gets the new one, and nobody is signed out', async () => {
    const answer = later();
    const { accounts, signIns, one, told } = signedIn({ answers: { rotate: () => answer.promise, session: ENDED } });
    const rotating = accounts.rotate(one.id);
    const credential = accounts.credential('upload', one.id, { reason: 'expired', fallback: false }, running);
    await settled();
    answer.resolve({ number: '9999888877776666', token: 'token-new', expiresAt: Date.now() + 5e6 });
    await rotating;
    assert.equal(await credential, 'token-new');
    assert.equal(signIns.get(one.url).token, 'token-new');
    assert.deepEqual(told, []);
});

test('an upload is given the sign-in kept, with no question', async () => {
    const { accounts, one, calls, told } = signedIn();
    assert.equal(await accounts.credential('upload', one.id, { reason: 'required', fallback: false }, running), 'token-one');
    assert.deepEqual([calls, told], [[], []]);
});

test('with none, the window comes forward and asks once, for every upload waiting there; signed in, they all go on', async () => {
    const { accounts, one, told } = setUp({ answers: { 'sign-in': signInOf() } });
    const first = accounts.credential('first', one.id, { reason: 'required', fallback: false }, running);
    const second = accounts.credential('second', one.id, { reason: 'required', fallback: true }, running);
    await settled();
    assert.deepEqual(told, [
        ['waits', 'first', true], ['forward'], ['ask', 7, { id: one.id, reason: 'upload', fallback: false }],
        ['waits', 'second', true], ['forward'], ['ask', 7, { id: one.id, reason: 'upload', fallback: true }],
    ]);
    await accounts.signIn(one.id, NUMBER);
    assert.deepEqual(await Promise.all([first, second]), ['token-one', 'token-one']);
    assert.deepEqual(told.slice(6), [['waits', 'first', false], ['waits', 'second', false]]);
});

test('once it has ended, it is asked about again, as ended; one that still stands is given again', async () => {
    const { accounts, signIns, one, told, answers } = signedIn({ answers: { session: { role: 'user', name: 'Will', expiresAt: Date.now() + 1e6 } } });
    assert.equal(await accounts.credential('upload', one.id, { reason: 'expired', fallback: false }, running), 'token-one');
    answers.session = ENDED;
    const asked = accounts.credential('upload', one.id, { reason: 'expired', fallback: false }, running);
    await settled();
    assert.equal(signIns.get(one.url), null);
    assert.deepEqual(told.at(-1), ['ask', 7, { id: one.id, reason: 'expired', fallback: false }]);
    accounts.decline(one.id);
    assert.equal(await asked, null);
});

test('cancelled, or its window closed, every upload waiting there goes without; a window that sets itself up is asked again', async () => {
    const { accounts, one, plain, told } = setUp();
    const waiting = [one, plain].map(({ id }) => accounts.credential(`to ${id}`, id, { reason: 'required', fallback: false }, running));
    await settled();
    accounts.declineOwner(8);
    told.length = 0;
    accounts.windowReady(8);
    accounts.windowReady(7);
    assert.deepEqual(told.map(([what, , { id }]) => [what, id]), [['ask', one.id], ['ask', plain.id]]);
    accounts.decline(one.id);
    assert.equal(await waiting[0], null);
    told.length = 0;
    accounts.declineOwner(7);
    assert.equal(await waiting[1], null);
    // The window may only have hidden to the tray: its dialog goes.
    assert.deepEqual(told, [['waits', `to ${plain.id}`, false], ['over', 7, plain.id]]);
    told.length = 0;
    accounts.windowReady(7);
    assert.deepEqual(told, []);
});

test('an upload that ends while it waits is let go: the question changes with what is left, and goes with the last', async () => {
    const { accounts, one, told } = setUp();
    const first = accounts.credential('first', one.id, { reason: 'required', fallback: true }, running);
    const second = accounts.credential('second', one.id, { reason: 'required', fallback: false }, running);
    await settled();
    told.length = 0;
    accounts.release('first');
    assert.equal(await first, null);
    assert.deepEqual(told, [['waits', 'first', false], ['ask', 7, { id: one.id, reason: 'upload', fallback: false }]]);
    accounts.release('second');
    assert.equal(await second, null);
    assert.deepEqual(told.at(-1), ['over', 7, one.id]);
});

test('a run cancelled while its sign-in was checked asks for nothing more: the same upload, tried again, gets the next one', async () => {
    const checking = later();
    const { accounts, one } = signedIn({ answers: { session: () => checking.promise, 'sign-in': signInOf({ token: 'token-two' }) } });
    const first = accounts.credential('upload', one.id, { reason: 'expired', fallback: false }, running);
    await settled();
    accounts.release('upload');
    accounts.signOut(one.id);
    const second = accounts.credential('upload', one.id, { reason: 'required', fallback: false }, running);
    await settled();
    checking.resolve(ENDED);
    assert.equal(await first, null);
    await accounts.signIn(one.id, NUMBER);
    assert.equal(await second, 'token-two');
});

test('a server removed before the sign-ins were read is signed out of once they are', async () => {
    const setup = signedIn();
    await setup.signIns.written();
    const next = accountsOn(setup.servers, path.dirname(setup.signIns.file));
    const reading = next.accounts.load();
    assert.equal(next.accounts.signOut(setup.one.id), false);
    setup.servers.remove(setup.one.id);
    await reading;
    await settled();
    assert.deepEqual(next.calls, [['sign-out', setup.one.url, { token: 'token-one' }]]);
    assert.deepEqual(next.told, [['changed']]);
});

test('a number is rotating until the page has shown it; one that failed isn\'t, nor one whose page has gone', async () => {
    const answer = later();
    const { accounts, one, answers } = signedIn({ answers: { rotate: { message: 'No.', code: 'SERVER_UNREACHABLE' } } });
    await accounts.rotate(one.id);
    assert.equal(accounts.rotating, false);
    answers.rotate = () => answer.promise;
    const rotating = accounts.rotate(one.id);
    assert.equal(accounts.rotating, true);
    answer.resolve({ number: NUMBER, token: 'token-two', expiresAt: Date.now() + 60_000 });
    await rotating;
    assert.equal(accounts.rotating, true, 'another dialog may be in front of it');
    accounts.numberShown();
    assert.equal(accounts.rotating, false);

    // The page set up anew has no number to show, given before or after.
    answers.rotate = () => ({ number: NUMBER, token: 'token-three', expiresAt: Date.now() + 60_000 });
    await accounts.rotate(one.id);
    assert.equal(accounts.rotating, true);
    accounts.windowReady(7);
    assert.equal(accounts.rotating, false);
    const late = later();
    answers.rotate = () => late.promise;
    const last = accounts.rotate(one.id);
    accounts.windowReady(7);
    late.resolve({ number: NUMBER, token: 'token-four', expiresAt: Date.now() + 60_000 });
    await last;
    assert.equal(accounts.rotating, false);
});

test('an upload that ended while its sign-in was checked asks nobody', async () => {
    const { accounts, one, told } = signedIn({ answers: { session: ENDED } });
    assert.equal(await accounts.credential('upload', one.id, { reason: 'expired', fallback: false }, () => false), null);
    assert.deepEqual(told, [['changed']]);
});
