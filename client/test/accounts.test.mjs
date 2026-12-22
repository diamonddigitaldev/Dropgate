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

test('with someone signed in, another sign-in is refused, and nothing is sent', async () => {
    const { accounts, signIns, one, calls } = signedIn({ answers: { 'sign-in': signInOf({ token: 'token-two', name: 'Jordan' }) } });
    assert.match((await accounts.signIn(one.id, NUMBER)).message, /already signed in/);
    assert.equal(signIns.get(one.url).token, 'token-one');
    assert.deepEqual(calls, []);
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
    assert.equal(accounts.numberDue, false);
    answers.rotate = () => answer.promise;
    const rotating = accounts.rotate(one.id);
    assert.equal(accounts.numberDue, true);
    answer.resolve({ number: NUMBER, token: 'token-two', expiresAt: Date.now() + 60_000 });
    await rotating;
    assert.equal(accounts.numberDue, true, 'another dialog may be in front of it');
    accounts.numberShown();
    assert.equal(accounts.numberDue, false);

    // The page set up anew has no number to show, given before or after.
    answers.rotate = () => ({ number: NUMBER, token: 'token-three', expiresAt: Date.now() + 60_000 });
    await accounts.rotate(one.id);
    assert.equal(accounts.numberDue, true);
    accounts.windowReady(7);
    assert.equal(accounts.numberDue, false);
    const late = later();
    answers.rotate = () => late.promise;
    const last = accounts.rotate(one.id);
    accounts.windowReady(7);
    late.resolve({ number: NUMBER, token: 'token-four', expiresAt: Date.now() + 60_000 });
    await last;
    assert.equal(accounts.numberDue, false);
});

test('an upload that ended while its sign-in was checked asks nobody', async () => {
    const { accounts, one, told } = signedIn({ answers: { session: ENDED } });
    assert.equal(await accounts.credential('upload', one.id, { reason: 'expired', fallback: false }, () => false), null);
    assert.deepEqual(told, [['changed']]);
});

const INVITE = 'i'.repeat(43);
const joined = (change) => ({ number: NUMBER, ...signInOf({ token: 'token-new', ...change }) });

test('redeeming an invite signs in to its new account, in place of one that has ended; the number is given once, and the invite kept nowhere', async () => {
    const { accounts, signIns, servers, one, calls } = signedIn({ answers: { redeem: joined({ name: null }), session: ENDED } });
    assert.deepEqual(await accounts.redeem(one.id, INVITE), { number: NUMBER });
    assert.deepEqual(calls, [['session', one.url, { token: 'token-one' }], ['redeem', one.url, { invite: INVITE }]]);
    assert.deepEqual(accounts.of(servers.list().servers).signIns, { [one.id]: { role: 'user', name: null } });
    assert.doesNotMatch(JSON.stringify([signIns.get(one.url), servers.list()]), new RegExp(`${INVITE}|${NUMBER}`));
});

test('an invite that fails says why, and changes nothing', async () => {
    const why = { message: 'This invite is invalid. Ask for a new one.', code: 'INVITE_INVALID' };
    const { accounts, signIns, one } = setUp({ answers: { redeem: why } });
    assert.deepEqual(await accounts.redeem(one.id, INVITE), why);
    assert.equal(signIns.get(one.url), null);
    assert.equal(accounts.numberDue, false);
});

test('an invite goes over plain HTTP only once the person said so, each time', async () => {
    const { accounts, plain, calls } = setUp({ answers: { redeem: joined() } });
    await assert.rejects(accounts.redeem(plain.id, INVITE), (error) => /plain HTTP/.test(error.message) && !error.message.includes(INVITE));
    assert.deepEqual(calls, []);
    assert.deepEqual(await accounts.redeem(plain.id, INVITE, { plainHttpAccepted: true }), { number: NUMBER });
});

test('an invite being redeemed keeps the window until its number is shown; one whose page has gone doesn\'t', async () => {
    const answer = later();
    const { accounts, one, answers } = setUp({ answers: { redeem: () => answer.promise } });
    const redeeming = accounts.redeem(one.id, INVITE);
    assert.equal(accounts.numberDue, true);
    answer.resolve(joined());
    await redeeming;
    assert.equal(accounts.numberDue, true);
    accounts.numberShown();
    assert.equal(accounts.numberDue, false);

    const late = later();
    answers.redeem = () => late.promise;
    accounts.signOut(one.id);
    const last = accounts.redeem(one.id, INVITE);
    await settled();
    accounts.windowReady(7);
    late.resolve(joined());
    assert.equal((await last).number, NUMBER, 'redeemed, though nobody sees its number');
    assert.equal(accounts.numberDue, false);
});

test('an invite\'s sign-in is what an upload waiting there needed, and the page\'s question for it goes', async () => {
    const { accounts, one, told } = setUp({ answers: { redeem: joined() } });
    const waiting = accounts.credential('upload', one.id, { reason: 'required', fallback: false }, running);
    await settled();
    assert.equal(told.some(([what]) => what === 'ask'), true);
    await accounts.redeem(one.id, INVITE);
    assert.equal(await waiting, 'token-new');
    assert.equal(told.some(([what]) => what === 'over'), true);
});

test('joining a server saves it only once its invite is redeemed', async () => {
    const { accounts, servers, signIns, calls, answers } = setUp({ answers: { redeem: { message: 'This invite is invalid. Ask for a new one.', code: 'INVITE_INVALID' } } });
    const url = 'https://new.test';
    const save = () => servers.add(url, null).server;
    assert.equal((await accounts.join(url, INVITE, accounts.page, save)).code, 'INVITE_INVALID');
    assert.equal(servers.list().servers.length, 2);
    assert.equal(signIns.get(url), null);

    answers.redeem = joined();
    assert.deepEqual(await accounts.join(url, INVITE, accounts.page, save), { number: NUMBER });
    assert.equal(servers.list().servers.length, 3);
    assert.equal(signIns.get(url).token, 'token-new');

    // The page that asked has gone, so nobody would see the number: the invite isn't used.
    const before = calls.length;
    const { page } = accounts;
    accounts.windowReady(7);
    assert.equal((await accounts.join('https://other.test', INVITE, page, save)).code, null);
    assert.equal(calls.length, before);
});

test('a number is given even where its server couldn\'t be saved, or was removed meanwhile, and its sign-in is ended', async () => {
    const { accounts, servers, signIns, one, calls, answers } = setUp({ answers: { redeem: joined() } });
    const fails = () => { throw new Error('The disk is full.'); };
    assert.deepEqual(await accounts.join('https://new.test', INVITE, accounts.page, fails), { number: NUMBER });
    assert.deepEqual(calls.at(-1), ['sign-out', 'https://new.test', { token: 'token-new' }]);
    assert.equal(accounts.numberDue, true);

    answers.redeem = () => {
        servers.remove(one.id);
        return joined();
    };
    assert.deepEqual(await accounts.redeem(one.id, INVITE), { number: NUMBER });
    assert.deepEqual(calls.at(-1), ['sign-out', one.url, { token: 'token-new' }]);
    assert.equal(signIns.get(one.url), null);
});

const ACCOUNT = { id: 'a'.repeat(22), role: 'admin', name: 'Will', disabled: false, you: true };

test('an admin\'s calls go with the sign-in kept, and nothing they give is', async () => {
    const lists = { accounts: [ACCOUNT, { ...ACCOUNT, id: 'b'.repeat(22), name: 'Sam', you: false }], invites: [] };
    const { accounts, signIns, one, calls } = signedIn({ answers: { accounts: lists } }, { role: 'admin' });
    const before = signIns.get(one.url);
    assert.deepEqual(await accounts.list(one.id), lists);
    await accounts.invite(one.id, { role: 'user', name: 'Sam' });
    await accounts.withdraw(one.id, 'c'.repeat(22));
    await accounts.change(one.id, 'b'.repeat(22), { disabled: true });
    await accounts.remove(one.id, 'b'.repeat(22), false);
    assert.deepEqual(calls.map(([action, , sent]) => [action, sent]), [
        ['accounts', { token: 'token-one' }], ['invite', { token: 'token-one', role: 'user', name: 'Sam' }], ['withdraw', { token: 'token-one', id: 'c'.repeat(22) }],
        ['change', { token: 'token-one', id: 'b'.repeat(22), disabled: true }], ['remove', { token: 'token-one', id: 'b'.repeat(22) }],
    ]);
    assert.deepEqual(signIns.get(one.url), before);
});

test('what an admin changes of their own account changes who is signed in here', async () => {
    const { accounts, signIns, one, answers, calls } = signedIn({ answers: { change: { ...ACCOUNT, name: 'William' } } }, { role: 'admin' });
    await accounts.change(one.id, ACCOUNT.id, { name: 'William' });
    assert.equal(signIns.get(one.url).name, 'William');
    answers.change = { ...ACCOUNT, role: 'user' };
    await accounts.change(one.id, ACCOUNT.id, { role: 'user' });
    assert.equal(signIns.get(one.url).role, 'user');
    answers.change = { ...ACCOUNT, disabled: true };
    await accounts.change(one.id, ACCOUNT.id, { disabled: true });
    assert.equal(signIns.get(one.url), null);

    signIns.set(one.url, signInOf({ role: 'admin' }));
    await accounts.remove(one.id, ACCOUNT.id, true);
    assert.equal(signIns.get(one.url), null);
    assert.equal(calls.some(([action]) => action === 'sign-out'), false, 'the server ended it itself');
});

test('an admin\'s call on a sign-in that has ended drops it and says so; on an account that\'s a user now, keeps it as a user\'s', async () => {
    const { accounts, signIns, one, told, answers } = signedIn({ answers: { accounts: { message: 'Only admins.', code: 'AUTH_DENIED' } } }, { role: 'admin' });
    assert.deepEqual(await accounts.list(one.id), { message: 'Only admins.', code: 'AUTH_DENIED', ended: false });
    assert.equal(signIns.get(one.url).role, 'user');
    answers.accounts = ENDED;
    assert.deepEqual(await accounts.list(one.id), { ...ENDED, ended: true });
    assert.equal(signIns.get(one.url), null);
    assert.deepEqual(told, [['changed']]);
    assert.equal((await accounts.list(one.id)).ended, true, 'and with nobody signed in, nothing is asked');
});

test('two new numbers at once each keep the window until they\'re shown', async () => {
    const { accounts, one, plain, signIns } = signedIn({ answers: { redeem: joined(), rotate: { number: NUMBER, token: 'token-two', expiresAt: Date.now() + 60_000 } } });
    await accounts.rotate(one.id);
    await accounts.redeem(plain.id, INVITE, { plainHttpAccepted: true });
    assert.notEqual(signIns.get(plain.url), null);
    accounts.numberShown();
    assert.equal(accounts.numberDue, true, 'the second is still to be shown');
    accounts.numberShown();
    assert.equal(accounts.numberDue, false);
});

test('joining a server someone is signed in to uses no invite, and leaves them signed in', async () => {
    const { accounts, one, signIns, calls } = signedIn({ answers: { redeem: joined(), session: { role: 'user', name: 'Will', expiresAt: Date.now() + 1e6 } } });
    assert.match((await accounts.join(one.url, INVITE, accounts.page, () => one)).message, /already signed in/);
    assert.deepEqual(calls.map(([action]) => action), ['session']);
    assert.equal(signIns.get(one.url).token, 'token-one');
});

test("an invite is used where the sign-in kept there has ended at the server", async () => {
    const { accounts, one, signIns } = signedIn({ answers: { redeem: joined(), session: ENDED } });
    assert.equal((await accounts.join(one.url, INVITE, accounts.page, () => one)).number, NUMBER);
    assert.equal(signIns.get(one.url).token, joined().token);
});

test('a sign-in asked for while an invite is redeemed there waits, and never takes the place of its account', async () => {
    const answer = later();
    const { accounts, one, signIns, calls } = setUp({ answers: { redeem: () => answer.promise, 'sign-in': signInOf({ token: 'token-other' }) } });
    const joining = accounts.join(one.url, INVITE, accounts.page, () => one);
    await settled();
    const signing = accounts.signIn(one.id, NUMBER);
    await settled();
    assert.deepEqual(calls.map(([action]) => action), ['redeem']);
    answer.resolve(joined());
    assert.equal((await joining).number, NUMBER);
    assert.match((await signing).message, /already signed in/);
    assert.match((await accounts.signIn(one.id, NUMBER)).message, /already signed in/, 'pressed again');
    assert.equal(signIns.get(one.url).token, joined().token);
});

test('a sign-in waiting for an invite that fails goes ahead', async () => {
    const { accounts, one, signIns } = setUp({ answers: { redeem: { message: 'No.', code: 'INVITE_INVALID' }, 'sign-in': signInOf() } });
    const joining = accounts.join(one.url, INVITE, accounts.page, () => one);
    assert.equal(await accounts.signIn(one.id, NUMBER), null);
    assert.equal((await joining).message, 'No.');
    assert.equal(signIns.get(one.url).token, 'token-one');
});

test("where the server can't say whether the sign-in kept there stands, an invite isn't used, and that is why", async () => {
    const why = { message: 'The request timed out.', code: 'TIMED_OUT' };
    const { accounts, one, signIns, calls } = signedIn({ answers: { redeem: joined(), session: why } });
    assert.deepEqual(await accounts.join(one.url, INVITE, accounts.page, () => one), why);
    assert.deepEqual(calls.map(([action]) => action), ['session']);
    assert.equal(signIns.get(one.url).token, 'token-one');
});

test('an invite is used after a sign-out while the server was asked about the sign-in', async () => {
    const checking = later();
    const { accounts, one, signIns } = signedIn({ answers: { redeem: joined(), session: () => checking.promise } });
    const joining = accounts.join(one.url, INVITE, accounts.page, () => one);
    await settled();
    accounts.signOut(one.id);
    checking.resolve({ role: 'user', name: 'Will', expiresAt: Date.now() + 1e6 });
    assert.equal((await joining).number, NUMBER);
    assert.equal(signIns.get(one.url).token, joined().token);
});

for (const code of ['AUTH_EXPIRED', 'AUTH_REQUIRED', 'ACCOUNT_DISABLED', 'CAPABILITY_UNSUPPORTED']) {
    test(`a server that answers ${code} has ended the sign-in kept for it: a check, Rotate and Manage Accounts each drop it`, async () => {
        const why = { message: 'No.', code };
        const ways = {
            session: (accounts, id) => accounts.checked(id, FOUND),
            rotate: async (accounts, id) => assert.equal((await accounts.rotate(id)).ended, true),
            accounts: async (accounts, id) => assert.equal((await accounts.list(id)).ended, true),
        };
        for (const [action, ask] of Object.entries(ways)) {
            const { accounts, one, signIns } = signedIn({ answers: { [action]: why } }, { role: 'admin' });
            await ask(accounts, one.id);
            assert.equal(signIns.get(one.url), null, action);
        }
    });
}

test("a server's address in another case is the same server: a sign-in there waits for its invite, and an invite for its new number", async () => {
    const LOUD = 'https://ONE.test';
    const answer = later();
    const first = setUp({ answers: { redeem: () => answer.promise, 'sign-in': signInOf({ token: 'token-other' }) } });
    const joining = first.accounts.join(LOUD, INVITE, first.accounts.page, () => first.one);
    await settled();
    const signing = first.accounts.signIn(first.one.id, NUMBER);
    await settled();
    assert.deepEqual(first.calls.map(([action]) => action), ['redeem']);
    answer.resolve(joined());
    assert.equal((await joining).number, NUMBER);
    assert.match((await signing).message, /already signed in/);

    const rotated = later();
    const { accounts, one, signIns, calls } = signedIn({ answers: { rotate: () => rotated.promise, session: ENDED, redeem: joined() } });
    const rotating = accounts.rotate(one.id);
    const other = accounts.join(LOUD, INVITE, accounts.page, () => one);
    await settled();
    rotated.resolve({ number: '9999888877776666', token: 'token-new', expiresAt: Date.now() + 5e6 });
    await rotating;
    assert.match((await other).message, /already signed in/);
    assert.equal(signIns.get(one.url).token, 'token-new');
    assert.ok(!calls.some(([action]) => action === 'redeem'), 'the invite is still good');
});

test('a sign-in waiting for one that broke goes ahead', async () => {
    let broken = true;
    const { accounts, one, signIns } = setUp({
        answers: {
            'sign-in': () => {
                if (!broken) return signInOf();
                broken = false;
                throw new Error('Broken.');
            },
        },
    });
    const first = accounts.signIn(one.id, NUMBER);
    const second = accounts.signIn(one.id, NUMBER);
    await assert.rejects(first, /Broken/);
    assert.equal(await second, null);
    assert.equal(signIns.get(one.url).token, 'token-one');
});

test('a number shown twice over never hides that the next one is still to be shown', async () => {
    const { accounts, one } = signedIn({ answers: { rotate: { number: NUMBER, token: 'token-two', expiresAt: Date.now() + 60_000 } } });
    accounts.numberShown();
    await accounts.rotate(one.id);
    assert.equal(accounts.numberDue, true);
});

test('an upload, and Manage Accounts, wait for the sign-ins kept to be read, rather than ask for another', async () => {
    const setup = signedIn({}, { role: 'admin' });
    await setup.signIns.written();
    const next = accountsOn(setup.servers, path.dirname(setup.signIns.file), { answers: { accounts: { accounts: [], invites: [] } } });
    const reading = next.accounts.load();
    const credential = next.accounts.credential('upload', setup.one.id, { reason: 'required', fallback: false }, running);
    const list = next.accounts.list(setup.one.id);
    await reading;
    assert.equal(await credential, 'token-one');
    assert.deepEqual(await list, { accounts: [], invites: [] });
    assert.ok(!next.told.some(([what]) => what === 'ask'), 'nobody is asked');
});
