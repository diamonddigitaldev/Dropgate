// When the transfer host's two processes run (src/transfer-host.js), loaded
// in plain Node with a stand-in for Electron (helpers/main-process.mjs) and
// its clock mocked:
// - the transfer window starts with the first check or upload, and closes 30
//   seconds after the last of its work ends, unless more comes first;
// - the file service starts and stops with the transfer window, holding a
//   grant only while its upload runs or is paused, and the transfer window
//   gets its port once its page is ready;
// - quitting asks the transfer window to cancel everything, and waits at most
//   5 seconds for its answer;
// - core's account calls are passed on with their number or token, refused
//   with the chosen adapter gone, and a sign-out on its way holds quitting;
// - a finished upload's manage token stays in the transfer window (main knows
//   only which uploads have one) until its card goes, it's deleted, or the app
//   quits, and the transfer window stays while it holds one.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, mock, test } from 'node:test';
import { fakeMain } from './helpers/main-process.mjs';

const require = createRequire(import.meta.url);
const { ENGINE, INTERFACE_UNAVAILABLE, TRANSFERS } = require('../src/constants.js');

const SERVER = { url: 'https://dropgate.test', allowInsecure: false };
const OPTIONS = { lifetime: { value: 24, unit: 'hours' }, maxDownloads: 1, encrypt: true };
const FILES = [{ path: '/secret/plans.bin', name: 'plans.bin', size: 1, mtimeMs: 1 }];

// One left with a window of its own would hold the run for its 30 seconds idle.
const hosts = [];
afterEach(() => {
    for (const host of hosts.splice(0)) host.close();
});

function setUp(network) {
    const main = fakeMain();
    const finished = [];
    const { createTransferHost } = main.load('../src/transfer-host.js');
    const host = createTransferHost({
        kit: main.kit,
        appInfo: { name: 'Dropgate Client', version: '4.0.0' },
        onUpdate: () => {},
        onPauseEnding: () => {},
        onFinished: (id, outcome) => finished.push([id, outcome]),
        ...(network ? { network } : {}),
    });
    hosts.push(host);
    /** The transfer window's page, ready: main hands it the port and its work. */
    const ready = async (win) => main.invoke(ENGINE.READY, main.transferPage(win.webContents));
    const answer = (win, channel, value = {}) => {
        const [, { call }] = win.webContents.sent.findLast(([sent]) => sent === channel);
        return main.invoke(ENGINE.ANSWER, main.transferPage(win.webContents), call, value);
    };
    const finish = (win, id) => main.invoke(ENGINE.FINISHED, main.transferPage(win.webContents), id, { status: 'cancelled' });
    return { main, host, finished, ready, answer, finish };
}

test('the transfer window closes 30 seconds after the last of its work ends, and more work before then keeps it', async (t) => {
    t.after(() => mock.timers.reset());
    mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal(TRANSFERS.WINDOW_IDLE_MS, 30_000);
    const { main, host, ready, answer, finish } = setUp();

    // A check starts it, and the file service with it.
    const checking = host.check(SERVER);
    const [win] = main.windows;
    await ready(win);
    assert.equal(main.processes.length, 1);
    await answer(win, ENGINE.CHECK, { ok: true });
    await checking;
    mock.timers.tick(29_000);
    assert.equal(win.destroyed, false);

    // An upload just in time keeps it.
    const id = randomUUID();
    host.upload(id, SERVER, OPTIONS, FILES);
    mock.timers.tick(5_000);
    assert.equal(win.destroyed, false);

    // Running, even for long, it stays.
    mock.timers.tick(10 * 60_000);
    assert.equal(win.destroyed, false);

    // It ends: 30 seconds later the window closes, and the file service with it.
    await finish(win, id);
    mock.timers.tick(29_999);
    assert.deepEqual([win.destroyed, main.processes[0].killed], [false, false]);
    mock.timers.tick(1);
    assert.deepEqual([win.destroyed, main.processes[0].killed], [true, true]);
});

test('an upload is sent unencrypted only on a plain "not": with no word on it, it\'s encrypted', async () => {
    const { main, host, ready } = setUp();
    const { encrypt, ...unsaid } = OPTIONS;
    for (const options of [OPTIONS, unsaid, { ...unsaid, encrypt: undefined }, { ...unsaid, encrypt: null }, { ...unsaid, encrypt: false }]) host.upload(randomUUID(), SERVER, options, FILES);
    const [win] = main.windows;
    await ready(win);
    const sent = win.webContents.sent.filter(([channel]) => channel === ENGINE.UPLOAD).map(([, { options }]) => options);
    assert.deepEqual(sent, [true, true, true, true, false].map((word) => ({ ...unsaid, encrypt: word })));
    assert.equal(encrypt, true);
    host.close();
});

test('the file service lives with the transfer window, holding a grant only while its upload runs, and the window gets its port once ready', async (t) => {
    t.after(() => mock.timers.reset());
    mock.timers.enable({ apis: ['setTimeout'] });
    const { main, host, ready, finish } = setUp();
    const first = randomUUID();
    host.upload(first, SERVER, OPTIONS, FILES);
    const [win] = main.windows;
    const [service] = main.processes;
    assert.equal(win.webContents.sent.filter(([channel]) => channel === ENGINE.PORT).length, 0, 'no port before its page is ready');
    await ready(win);
    const sent = win.webContents.sent.map(([channel]) => channel);
    assert.ok(sent.indexOf(ENGINE.PORT) >= 0 && sent.indexOf(ENGINE.PORT) < sent.indexOf(ENGINE.UPLOAD), 'the port, then the upload that reads through it');

    const second = randomUUID();
    host.upload(second, SERVER, OPTIONS, FILES);
    assert.equal(main.processes.length, 1, 'one file service for both');
    await finish(win, first);
    await finish(win, second);
    assert.deepEqual(service.messages.map((m) => m.type), ['port', 'grant-read', 'grant-read', 'revoke', 'revoke'], 'each grant revoked as its upload ends');
    assert.equal(service.killed, false, 'it stays while the transfer window does');
    host.close();
    assert.equal(service.killed, true);
});

test('an account call goes to the transfer window with its secret, and its answer is checked: what it gives, or why it couldn\'t', async () => {
    const { host, main, ready, answer } = setUp();
    const signIn = { token: 'token-one', expiresAt: 1_900_000_000_000, role: 'user', name: null };
    const signing = host.account(SERVER, 'sign-in', { number: '1234567890123456' });
    const [win] = main.windows;
    await ready(win);
    const [, sent] = win.webContents.sent.findLast(([channel]) => channel === ENGINE.ACCOUNT);
    assert.deepEqual({ ...sent, call: null }, { call: null, server: SERVER, action: 'sign-in', number: '1234567890123456' });
    await answer(win, ENGINE.ACCOUNT, signIn);
    assert.deepEqual(await signing, signIn);
    // One main refuses is an answer too: nothing waits on it for good.
    for (const wrong of [{}, { ...signIn, token: 'two words' }, { ...signIn, role: 'owner' }, { ...signIn, name: '' }, { ...signIn, expiresAt: -1 }, { ...signIn, number: '1234567890123456' }, { ...signIn, token: 'x'.repeat(8_195) }, { message: 'No.' }]) {
        const refused = host.account(SERVER, 'sign-in', { number: '1234567890123456' });
        await assert.rejects(answer(win, ENGINE.ACCOUNT, wrong), /Expected/, JSON.stringify(wrong));
        const { code, message } = await refused;
        assert.equal(code, null);
        assert.match(message, /^Expected/);
    }

    for (const [action, value] of [['session', { role: 'admin', name: 'Will', expiresAt: 5 }], ['rotate', { number: '9999888877776666', token: 'token-new', expiresAt: 5 }], ['sign-out', {}],
        ['session', { message: 'Too many attempts.', code: 'RATE_LIMITED', retryAfterMs: 1_000 }]]) {
        const asked = host.account(SERVER, action, { token: 'token-one' });
        await answer(win, ENGINE.ACCOUNT, value);
        assert.deepEqual(await asked, value, action);
    }
    // The transfer window going is an answer too.
    const lost = host.account(SERVER, 'session', { token: 'token-one' });
    win.destroy();
    assert.deepEqual(await lost, { code: null, message: 'The transfer window stopped.' });
});

test('with the chosen adapter gone, no account call is made', async () => {
    const { host, main } = setUp({ refusal: () => 'Ethernet isn\'t connected.', whenSettled: async () => {} });
    assert.deepEqual(await host.account(SERVER, 'sign-in', { number: '1234567890123456' }), { code: INTERFACE_UNAVAILABLE, message: 'Ethernet isn\'t connected.' });
    assert.deepEqual(main.windows, []);
});

test('an adapter gone while a server was asked is why it couldn\'t be; an answer that came is still used', async () => {
    let refusal = null;
    const { host, main, ready, answer } = setUp({ refusal: () => refusal, whenSettled: async () => {} });
    const lost = host.account(SERVER, 'session', { token: 'token-one' });
    const [win] = main.windows;
    await ready(win);
    refusal = 'Ethernet isn\'t connected.';
    await answer(win, ENGINE.ACCOUNT, { message: 'The server can\'t be reached.', code: 'SERVER_UNREACHABLE' });
    assert.deepEqual(await lost, { code: INTERFACE_UNAVAILABLE, message: 'Ethernet isn\'t connected.' });
    refusal = null;
    const given = host.account(SERVER, 'session', { token: 'token-one' });
    refusal = 'Ethernet isn\'t connected.';
    const session = { role: 'user', name: null, expiresAt: 5 };
    await answer(win, ENGINE.ACCOUNT, session);
    assert.deepEqual(await given, session);
});

for (const [action, given] of [['sign-out', {}], ['sign-in', { token: 'token-one', expiresAt: 5, role: 'user', name: null }], ['rotate', { number: '9999888877776666', token: 'token-new', expiresAt: 5 }]]) test(`a server asked for a ${action} holds quitting until it answers`, async () => {
    const { host, main, ready, answer } = setUp();
    const out = host.account(SERVER, action, action === 'sign-in' ? { number: '1234567890123456' } : { token: 'token-one' });
    const [win] = main.windows;
    await ready(win);
    assert.equal(host.busy, true);
    let quit = false;
    const quitting = host.quit().then(() => { quit = true; });
    await new Promise(setImmediate);
    assert.equal(quit, false);
    await answer(win, ENGINE.ACCOUNT, given);
    await out;
    assert.equal(host.busy, false);
    await answer(win, ENGINE.QUIT);
    await quitting;
    // Asking who is signed in holds nothing.
    void host.account(SERVER, 'session', { token: 'token-one' });
    assert.equal(host.busy, false);
    host.close();
});

test('quitting asks the transfer window to cancel everything there, and waits for its answer, or 5 seconds at most', async (t) => {
    t.after(() => mock.timers.reset());
    mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal(TRANSFERS.QUIT_WAIT_MS, 5_000);
    const { main, host, ready, answer } = setUp();

    // Nothing there: nothing to ask.
    await host.quit();
    assert.deepEqual(main.windows, []);

    host.upload(randomUUID(), SERVER, OPTIONS, FILES);
    const [win] = main.windows;
    await ready(win);
    let done = false;
    const quitting = host.quit().then(() => {
        done = true;
    });
    await new Promise(setImmediate);
    assert.ok(win.webContents.sent.some(([channel]) => channel === ENGINE.QUIT));
    await answer(win, ENGINE.QUIT);
    await quitting;
    assert.equal(done, true);

    // A transfer window that never answers is waited on 5 seconds, no more.
    let gaveUp = false;
    const waiting = host.quit().then(() => {
        gaveUp = true;
    });
    await Promise.resolve();
    mock.timers.tick(4_999);
    await Promise.resolve();
    assert.equal(gaveUp, false);
    mock.timers.tick(1);
    await waiting;
    assert.equal(gaveUp, true);
    host.close();
});

/** A host whose uploads end as the test says, with the finished uploads whose tokens were lost noted. */
function hostKeeping() {
    const main = fakeMain();
    const lost = [];
    const { createTransferHost } = main.load('../src/transfer-host.js');
    const host = createTransferHost({
        kit: main.kit,
        appInfo: { name: 'Dropgate Client', version: '4.0.0' },
        onUpdate: () => {},
        onPauseEnding: () => {},
        onFinished: () => {},
        onTokensLost: (ids) => lost.push(...ids),
    });
    /** Uploads started, and the transfer window's page ready. */
    const started = async (ids) => {
        for (const id of ids) host.upload(id, SERVER, OPTIONS, FILES);
        const win = main.windows.at(-1);
        const page = main.transferPage(win.webContents);
        await main.invoke(ENGINE.READY, page);
        return { win, page };
    };
    return { main, host, lost, started };
}

const LINK = 'https://dropgate.test/0b7e3c51-9d2a-4f6e-8a1c-000000000001#key';

test('a finished upload\'s manage token keeps the transfer window until its card goes or it\'s deleted; main knows only which are held', async (t) => {
    t.after(() => mock.timers.reset());
    mock.timers.enable({ apis: ['setTimeout'] });
    const { main, host, lost, started } = hostKeeping();
    const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
    const { win, page } = await started([first, second, third]);
    for (const id of [first, second]) await main.invoke(ENGINE.FINISHED, page, id, { status: 'success', link: LINK });
    await main.invoke(ENGINE.FINISHED, page, third, { status: 'cancelled' });
    assert.equal(host.keeping, true);

    // Held, the transfer window stays, however long.
    mock.timers.tick(10 * 60_000);
    assert.equal(win.destroyed, false);

    // A delete is asked of the transfer window: refused, the token stays; done, it's gone.
    const answer = async (value) => {
        await new Promise(setImmediate);
        const [, { call }] = win.webContents.sent.findLast(([channel]) => channel === ENGINE.DELETE);
        await main.invoke(ENGINE.ANSWER, page, call, value);
    };
    let deleting = host.delete(first);
    await answer({ message: 'The server closed the connection.' });
    assert.deepEqual(await deleting, { message: 'The server closed the connection.' });
    deleting = host.delete(first);
    await answer({});
    assert.deepEqual(await deleting, {});
    const none = { message: "This upload can't be deleted from here any more." };
    assert.deepEqual(await host.delete(first), none, 'once deleted, nothing to ask');
    assert.deepEqual(await host.delete(third), none, 'a cancelled one has none');
    assert.deepEqual(win.webContents.sent.filter(([channel]) => channel === ENGINE.DELETE).map(([, { id }]) => id), [first, first]);

    // The other's card is removed: forgotten there, and the window closes 30 seconds on.
    host.forget(second);
    assert.deepEqual(win.webContents.sent.at(-1), [ENGINE.FORGET, { id: second }]);
    assert.equal(host.keeping, false);
    mock.timers.tick(29_999);
    assert.equal(win.destroyed, false);
    mock.timers.tick(1);
    assert.equal(win.destroyed, true);
    host.forget(second);
    assert.equal(main.windows.length, 1, 'forgetting starts nothing');
    assert.deepEqual(lost, [], 'closed by main, nothing was lost');
});

test('quitting with a finished upload\'s token held asks the transfer window to forget it, and a transfer window that stops loses it: main is told of both', async (t) => {
    t.after(() => mock.timers.reset());
    mock.timers.enable({ apis: ['setTimeout'] });
    const { main, host, lost, started } = hostKeeping();
    const kept = randomUUID();
    const { win, page } = await started([kept]);
    await main.invoke(ENGINE.FINISHED, page, kept, { status: 'success', link: LINK });

    const quitting = host.quit();
    await new Promise(setImmediate);
    const [, { call }] = win.webContents.sent.findLast(([channel]) => channel === ENGINE.QUIT);
    assert.equal(host.keeping, false, 'quitting forgets them');
    assert.deepEqual(lost, [kept], 'main hears at once, as the app can be opened again while this waits');
    await main.invoke(ENGINE.ANSWER, page, call, {});
    await quitting;
    host.close();
    assert.deepEqual(lost, [kept], 'and only once');

    // One that stops by itself (its renderer gone) loses what it held.
    const again = randomUUID();
    const next = await started([again]);
    await main.invoke(ENGINE.FINISHED, next.page, again, { status: 'success', link: LINK });
    next.win.destroy();
    assert.deepEqual(lost, [kept, again]);
    assert.equal(host.keeping, false);
});

test('with the chosen adapter gone, a check, a list of files and a delete say why, asking nothing of the transfer window', async () => {
    const reason = "wg-amsterdam isn't connected.";
    const { main, host } = setUp({ refusal: () => reason, whenSettled: () => Promise.resolve() });
    assert.deepEqual(await host.check(SERVER), { ok: false, code: INTERFACE_UNAVAILABLE, message: reason });
    assert.deepEqual(await host.metadata(randomUUID(), LINK), { message: reason });
    assert.deepEqual(main.windows, [], 'nothing was started for them');
});

test('one that fails as the adapter goes says why, rather than blaming the server; one that answers isn\'t touched', async () => {
    const reason = "wg-amsterdam isn't connected.";
    let refusal = null;
    const { main, host, ready, answer } = setUp({ refusal: () => refusal, whenSettled: () => Promise.resolve() });
    const ok = host.check(SERVER);
    const [win] = main.windows;
    await ready(win);
    await answer(win, ENGINE.CHECK, { ok: true });
    assert.deepEqual(await ok, { ok: true });

    const failing = host.check(SERVER);
    await Promise.resolve();
    refusal = reason;
    await answer(win, ENGINE.CHECK, { ok: false, code: 'SERVER_UNREACHABLE', message: 'Could not reach the server.' });
    assert.deepEqual(await failing, { ok: false, code: INTERFACE_UNAVAILABLE, message: reason });
});

test('the transfer window\'s work waits until it\'s known whether the chosen adapter is there, with the session\'s proxy set', async () => {
    let settle;
    const { main, host, ready } = setUp({ refusal: () => null, whenSettled: () => new Promise((resolve) => { settle = resolve; }) });
    host.check(SERVER).catch(() => {});
    const [win] = main.windows;
    const answered = ready(win);
    await Promise.resolve();
    assert.deepEqual(win.webContents.sent.filter(([channel]) => channel === ENGINE.CHECK), [], 'nothing sent yet');
    settle();
    await answered;
    assert.equal(win.webContents.sent.filter(([channel]) => channel === ENGINE.CHECK).length, 1);
    win.destroy();
});

test('what an invite or an admin\'s call gives is checked too, and only reading the list holds nothing up', async () => {
    const { host, main, ready, answer } = setUp();
    const id = 'a'.repeat(22);
    const account = { id, role: 'user', name: null, disabled: false, you: false };
    const invite = { id, role: 'admin', name: 'Sam', expiresAt: 5 };
    const link = 'https://drop.test/invite#' + 'i'.repeat(43);
    const signIn = { token: 'token-one', expiresAt: 5, role: 'user', name: null };
    const session = { role: 'user', name: 'Sam', expiresAt: 5 };
    const rotated = { number: '9999888877776666', token: 'token-new', expiresAt: 5 };
    const cases = {
        session: [session, [{ ...session, token: 'token-one' }, { ...session, number: '9999888877776666' }]],
        rotate: [rotated, [{ ...rotated, number: '9999 8888' }, { ...rotated, number: '99998888777766665' }, { ...rotated, token: 'two words' }, { ...rotated, token: 'x'.repeat(8_195) }, { ...rotated, role: 'user' }]],
        redeem: [{ number: '9999888877776666', ...signIn }, [signIn, { number: '1', ...signIn }, { number: '9999888877776666' }]],
        accounts: [{ accounts: [account], invites: [invite] }, [{ accounts: [account] }, { accounts: [{ ...account, id: 'x' }], invites: [] }, { accounts: [{ ...account, number: '1' }], invites: [] },
            { accounts: [], invites: [{ ...invite, link }] }]],
        invite: [{ id, link, expiresAt: 5 }, [{ id, link: 'javascript:alert(1)', expiresAt: 5 }, { id, link: 'https://drop.test/', expiresAt: 5 }, { id, link }]],
        withdraw: [{}, [{ id }]],
        change: [account, [{}, { ...account, disabled: 1 }]],
        remove: [{}, [account]],
    };
    let win = null;
    for (const [action, [right, wrongs]] of Object.entries(cases)) {
        for (const value of [right, ...wrongs]) {
            const asked = host.account(SERVER, action, { token: 'token-one' });
            if (!win) {
                [win] = main.windows;
                await ready(win);
            }
            assert.equal(host.busy, !['session', 'accounts'].includes(action), action);
            if (value === right) {
                await answer(win, ENGINE.ACCOUNT, value);
                assert.deepEqual(await asked, value, action);
            } else {
                await assert.rejects(answer(win, ENGINE.ACCOUNT, value), /Expected/, action + JSON.stringify(value));
                assert.equal((await asked).code, null);
            }
        }
    }
    host.close();
});

/** A host recording everything it tells main, with its transfer window started and ready, and these direct transfers running there. */
async function hostRunning({ sends = 0 } = {}) {
    const main = fakeMain();
    const told = [];
    const tell = (name) => (...args) => { told.push([name, ...args]); };
    const { createTransferHost } = main.load('../src/transfer-host.js');
    const host = createTransferHost({
        kit: main.kit, appInfo: { name: 'Dropgate Client', version: '4.0.0' },
        onUpdate: tell('update'), onShare: tell('share'), onPauseEnding: tell('pause-ending'), onFinished: tell('finished'), onTokensLost: tell('tokens-lost'), onSaved: tell('saved'),
        onCredential: async (...args) => { told.push(['credential', ...args]); return 'a-token'; },
    });
    hosts.push(host);
    const ids = Array.from({ length: sends }, () => randomUUID());
    for (const id of ids) host.directSend(id, SERVER, {}, FILES);
    const win = main.windows.at(-1);
    const page = win && main.transferPage(win.webContents);
    if (page) await main.invoke(ENGINE.READY, page);
    return { main, host, told, ids, win, page };
}

test('the transfer window is hidden, shut off from Node and its preload\'s alone, goes nowhere, and isn\'t slowed down while it\'s hidden', async () => {
    const { main, win } = await hostRunning({ sends: 1 });
    const { show, webPreferences } = win.options;
    const { preload, session, ...rest } = webPreferences;
    assert.equal(show, false);
    assert.deepEqual(rest, { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false });
    assert.match(preload, /transfer-preload\.js$/);
    assert.equal(session, main.transferSession);
    assert.match(win.page, /transfer\.html$/);
    assert.equal(win.menuRemoved, true);
    const { listeners, opens } = win.webContents;
    for (const event of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
        let stopped = 0;
        listeners.get(event)({ preventDefault: () => { stopped++; } });
        assert.equal(stopped, 1, event);
    }
    assert.deepEqual(opens({ url: 'https://dropgate.test' }), { action: 'deny' });
});

test('a transfer window whose page crashes fails each transfer there, once, and a new one starts clean', async () => {
    const { main, host, told, ids, win, page } = await hostRunning({ sends: 2 });
    win.webContents.listeners.get('render-process-gone')();
    assert.equal(win.destroyed, true);
    const failed = { status: 'error', message: 'The transfer window stopped.' };
    assert.deepEqual(told, ids.map((id) => ['finished', id, failed]));
    // The crash told again, or a word from the page that has gone, changes nothing.
    win.webContents.listeners.get('render-process-gone')();
    for (const channel of [ENGINE.READY, ENGINE.UPDATE, ENGINE.FINISHED]) await assert.rejects(main.invoke(channel, page, ids[0], { status: 'cancelled' }), /Not the transfer window\./);
    assert.equal(told.length, 2);
    assert.equal(main.processes[0].killed, true);

    // The next has a file service of its own, and is sent its work only once its page is ready.
    const next = randomUUID();
    host.directSend(next, SERVER, {}, FILES);
    assert.deepEqual([main.windows.length, main.processes.length], [2, 2]);
    const again = main.windows[1];
    assert.deepEqual(again.webContents.sent, []);
    await main.invoke(ENGINE.READY, main.transferPage(again.webContents));
    assert.deepEqual(again.webContents.sent.map(([channel]) => channel), [ENGINE.PORT, ENGINE.DIRECT_SEND]);
    // The old page isn't the new window's, though its session is.
    await assert.rejects(main.invoke(ENGINE.READY, page), /Not the transfer window\./);
});

test('work waiting for a window that stopped before it was ready goes with it, and isn\'t sent to the next', async () => {
    const { main, host, told } = await hostRunning();
    const first = randomUUID();
    host.directSend(first, SERVER, {}, FILES);
    main.windows[0].destroy();
    assert.deepEqual(told.map(([what, id]) => [what, id]), [['finished', first]]);
    const second = randomUUID();
    host.directSend(second, SERVER, {}, FILES);
    const next = main.windows[1];
    await main.invoke(ENGINE.READY, main.transferPage(next.webContents));
    assert.deepEqual(next.webContents.sent.filter(([channel]) => channel === ENGINE.DIRECT_SEND).map(([, { id }]) => id), [second]);
});

test('main closing the transfer window tells of no failure, and answers each call waiting there', async () => {
    const { host, told, win } = await hostRunning({ sends: 1 });
    const check = assert.rejects(host.check(SERVER), /The transfer window stopped\./);
    host.close();
    assert.equal(win.destroyed, true);
    await check;
    assert.deepEqual(told, [], 'quitting: nobody is told it failed');
    // Asked again with nothing there, it's done at once.
    await host.close();
});

test('closing waits for the file service to go, 3 seconds at most, so nothing holds a partial file', async (t) => {
    t.after(() => mock.timers.reset());
    mock.timers.enable({ apis: ['setTimeout'] });
    const settled = async (promise) => {
        let done = false;
        promise.then(() => { done = true; });
        await new Promise(setImmediate);
        return () => done;
    };
    const first = await hostRunning({ sends: 1 });
    const byExit = await settled(first.host.close());
    assert.equal(byExit(), false);
    first.main.processes[0].emit('exit', 0);
    await new Promise(setImmediate);
    assert.equal(byExit(), true);

    const second = await hostRunning({ sends: 1 });
    const byTime = await settled(second.host.close());
    mock.timers.tick(2_999);
    await new Promise(setImmediate);
    assert.equal(byTime(), false);
    mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.equal(byTime(), true);
});

test('a direct transfer gives a sign-in to no other, ends once, and leaves no link to keep', async () => {
    const { main, host, told, ids: [id], page } = await hostRunning({ sends: 1 });
    await assert.rejects(main.invoke(ENGINE.CREDENTIAL, page, { id: randomUUID(), operation: 'direct.send', reason: 'required', begun: false }), /what a sign-in is for/);
    assert.deepEqual(await main.invoke(ENGINE.CREDENTIAL, page, { id, operation: 'direct.send', reason: 'required', begun: false }), { token: 'a-token' });
    await main.invoke(ENGINE.FINISHED, page, id, { status: 'success', assurance: 'saved' });
    assert.equal(host.keeping, false, 'nothing on a server to delete');
    await assert.rejects(main.invoke(ENGINE.FINISHED, page, id, { status: 'cancelled' }), /how an upload running finished/);
    for (const wrong of [undefined, 7, id]) await assert.rejects(main.invoke(ENGINE.ANSWER, page, wrong, {}), /Expected the answer to a call\./);
    assert.deepEqual(told.map(([what]) => what), ['credential', 'finished']);
});

test('an ID that isn\'t main\'s, or is already at work, starts nothing more', async () => {
    const { main, host, ids: [id], win } = await hostRunning({ sends: 1 });
    const sent = win.webContents.sent.length;
    const messages = main.processes[0].messages.length;
    const link = `https://dropgate.test/p2p#${'s'.repeat(43)}`;
    for (const wrong of ['x', undefined, id]) {
        for (const start of [
            () => host.directSend(wrong, SERVER, {}, FILES), () => host.upload(wrong, SERVER, OPTIONS, FILES), () => host.keepLink(wrong, link),
            () => host.download(wrong, '/downloads', {}), () => host.directConnect(wrong, {}, { server: SERVER, code: 'ABCD-1234' }), () => host.metadata(wrong, link),
        ]) await assert.rejects(async () => start(), /Expected a new (?:upload|download)\./);
    }
    for (const wrong of [randomUUID(), id]) assert.throws(() => host.directAccept(wrong, '/downloads', false, 1), /Expected files offered\./, 'nothing offered: none there, or a send');
    const kept = randomUUID();
    host.keepLink(kept, link);
    assert.throws(() => host.keepLink(kept, link), /Expected a new download\./);
    assert.deepEqual([win.webContents.sent.length, main.processes[0].messages.length], [sent + 1, messages], 'its link, and nothing else');
});

test('pause, resume, cancel and decline go to the transfer window for a transfer running there, and for no other', async () => {
    const { main, host, ids: [id], win, page } = await hostRunning({ sends: 1 });
    const sent = () => win.webContents.sent.slice(2).map(([channel, work]) => [channel, work.id]);
    const gone = randomUUID();
    host.cancel(gone);
    host.directDecline(gone);
    assert.deepEqual([await host.pause(gone), await host.resume(gone), sent()], [{}, {}, []]);
    for (const [ask, channel] of [[host.pause, ENGINE.PAUSE], [host.resume, ENGINE.RESUME]]) {
        const asked = ask(id);
        await main.invoke(ENGINE.ANSWER, page, win.webContents.sent.at(-1)[1].call, { message: 'Not now.' });
        assert.deepEqual([await asked, sent().at(-1)], [{ message: 'Not now.' }, [channel, id]]);
    }
    host.directDecline(id);
    host.cancel(id);
    assert.deepEqual(sent().slice(-2), [[ENGINE.DIRECT_DECLINE, id], [ENGINE.CANCEL, id]]);
});

test('where a direct download landed is told for its own output, while it runs or just after, and for nothing else', async () => {
    const { main, host, told, win, page } = await hostRunning({ sends: 1 });
    const id = randomUUID();
    const connecting = host.directConnect(id, {}, { server: SERVER, code: 'ABCD-1234' });
    await main.invoke(ENGINE.ANSWER, page, win.webContents.sent.at(-1)[1].call, { files: [{ name: 'a.bin', size: 1 }] });
    await connecting;
    host.directAccept(id, '/downloads', false, 1);
    const [service] = main.processes;
    const LANDED = path.resolve('/downloads/a.bin');
    const { output } = service.messages.at(-1);
    const saved = (change = {}) => service.emit('message', { type: 'saved', output, path: LANDED, ...change });
    const landed = () => told.filter(([what]) => what === 'saved');
    for (const wrong of [{ output: randomUUID() }, { path: 'a.bin' }, { type: 'other' }, { path: 7 }]) saved(wrong);
    assert.deepEqual(landed(), []);
    saved();
    await main.invoke(ENGINE.FINISHED, page, id, { status: 'success', assurance: 'saved' });
    assert.deepEqual(service.messages.at(-1), { type: 'revoke', output });
    // Its report was on its way as it ended.
    saved();
    assert.deepEqual(landed(), [['saved', id, LANDED], ['saved', id, LANDED]]);
    await new Promise((resolve) => { setImmediate(resolve); });
    saved();
    assert.equal(landed().length, 2, 'and none after');
});

test('a link whose card goes is forgotten, before the page is ready too; one never kept asks nothing', async () => {
    const link = `https://dropgate.test/p2p#${'s'.repeat(43)}`;
    const { main, host } = await hostRunning();
    const [early, late] = [randomUUID(), randomUUID()];
    host.forget(early);
    assert.equal(main.windows.length, 0, 'nothing is started for it');
    host.keepLink(early, link);
    host.forget(early);
    const [win] = main.windows;
    assert.deepEqual(win.webContents.sent, []);
    await main.invoke(ENGINE.READY, main.transferPage(win.webContents));
    host.keepLink(late, link);
    assert.ok(host.holds(late));
    host.forget(late);
    host.forget(late);
    assert.deepEqual(win.webContents.sent.slice(1).map(([channel, { id }]) => [channel, id]), [[ENGINE.DIRECT_LINK, early], [ENGINE.FORGET, early], [ENGINE.DIRECT_LINK, late], [ENGINE.FORGET, late]]);
    assert.deepEqual([host.holds(late), host.keeping], [false, false]);
});

test('with nothing kept or running, quitting asks nothing; with only a direct one cancelled, its server has nothing left to be told', async () => {
    const { main, host, told, ids: [id], win, page } = await hostRunning({ sends: 1 });
    assert.equal(host.busy, true);
    await main.invoke(ENGINE.FINISHED, page, id, { status: 'cancelled' });
    assert.equal(host.busy, false);
    const before = win.webContents.sent.length;
    await host.quit();
    assert.equal(win.webContents.sent.length, before);
    assert.deepEqual(told.map(([what]) => what), ['finished'], 'no links were lost');
});

test('the transfer window stays while anything is at work there, whatever else ends, and goes once an answer it couldn\'t give is refused', async (t) => {
    t.after(() => mock.timers.reset());
    mock.timers.enable({ apis: ['setTimeout'] });
    const { main, host, ids: [first, second], win, page } = await hostRunning({ sends: 2 });
    await main.invoke(ENGINE.FINISHED, page, first, { status: 'cancelled' });
    mock.timers.tick(600_000);
    assert.equal(win.destroyed, false, 'one still runs');
    const checking = host.check(SERVER);
    const check = win.webContents.sent.at(-1)[1].call;
    await main.invoke(ENGINE.FINISHED, page, second, { status: 'cancelled' });
    mock.timers.tick(600_000);
    assert.equal(win.destroyed, false, 'a server is being asked');
    await main.invoke(ENGINE.ANSWER, page, check, { ok: true });
    await checking;
    const connecting = host.directConnect(randomUUID(), {}, { server: SERVER, code: 'ABCD-1234' });
    await assert.rejects(main.invoke(ENGINE.ANSWER, page, win.webContents.sent.at(-1)[1].call, { files: [] }));
    assert.equal((await connecting).status, 'error');
    mock.timers.tick(29_999);
    assert.equal(win.destroyed, false);
    mock.timers.tick(1);
    assert.equal(win.destroyed, true);
});

test('the transfer window started for one question alone goes 30 seconds after its answer', async (t) => {
    t.after(() => mock.timers.reset());
    mock.timers.enable({ apis: ['setTimeout'] });
    const { main, host, ready, answer } = setUp();
    const checking = host.check(SERVER);
    const [win] = main.windows;
    await ready(win);
    await answer(win, ENGINE.CHECK, { ok: true });
    await checking;
    mock.timers.tick(30_000);
    assert.equal(win.destroyed, true);
});

test('a page that has gone by the time its network is settled is given nothing', async () => {
    let settle;
    const { main, host } = setUp({ refusal: () => null, whenSettled: () => new Promise((resolve) => { settle = resolve; }) });
    host.directSend(randomUUID(), SERVER, {}, FILES);
    const [win] = main.windows;
    const ready = main.invoke(ENGINE.READY, main.transferPage(win.webContents));
    win.destroy();
    settle();
    await assert.rejects(ready, /Not the transfer window\./);
    assert.deepEqual(win.webContents.sent, []);
});
