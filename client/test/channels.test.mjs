// Every channel main answers, as the handlers are registered in the app: the
// window's (window-channels.js) and the transfer window's (transfer-host.js),
// loaded in plain Node with a stand-in for Electron and the kit's own
// kit.ipc.handle() (helpers/main-process.mjs).
//
// - Each is answered in one session only: the window's page is refused every
//   engine channel, and the transfer window's page every window channel.
// - A payload of the wrong kind, an unsafe number, a path where a handle or an
//   ID goes, or a handle or an upload main never made (or made for another
//   window, or that has ended) is refused before anything is done: nothing
//   reaches the transfer host, the handles, the registry of transfers, the
//   clipboard or main's callbacks.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { NUMBER, accountsOn, signInOf } from './helpers/accounts.mjs';
import { fakeMain } from './helpers/main-process.mjs';

const require = createRequire(import.meta.url);
const { ENGINE, ENGINE_PUSHES, IPC, PUSHES, TRANSFERS } = require('../src/constants.js');
const { Handles } = require('../src/core/handles.js');
const { ServerChecks, Servers } = require('../src/core/servers.js');
const { Transfers, view } = require('../src/core/transfers.js');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dropgate-channels-'));
after(() => fs.rmSync(folder, { recursive: true, force: true }));
const FILE = path.join(folder, 'Secret plans é.bin');
fs.writeFileSync(FILE, Buffer.alloc(1000, 1));

const WINDOW_CHANNELS = Object.values(IPC).filter((channel) => !PUSHES.includes(channel));
const ENGINE_CHANNELS = Object.values(ENGINE).filter((channel) => !ENGINE_PUSHES.includes(channel));
const OPTIONS = { lifetime: { value: 24, unit: 'hours' }, maxDownloads: 1, encrypt: true };
const SERVER = { url: 'https://dropgate.test', allowInsecure: false };
/** A saved server, as core/servers.js keeps it, and the settings with it saved as the default. */
const saved = (change = {}) => ({ id: randomUUID(), url: 'https://dropgate.test', name: 'dropgate.test', lifetime: { value: 24, unit: 'hours' }, maxDownloads: 1, allowFallback: false, ...change });
const savedAsDefault = (server) => ({ servers: [server], defaultServer: server.id });
const SETTINGS = savedAsDefault(saved());
/** A server check that found a Dropgate server. */
const FOUND = {
    ok: true, baseUrl: 'https://dropgate.test', serverVersion: '4.0.0',
    serverInfo: { name: 'Example Drop', version: '4.0.0', capabilities: { upload: { enabled: true, e2ee: true, maxLifetimeHours: 6, maxFileDownloads: 5 } } },
    dgup: { compatible: true, message: 'Compatible.' },
    dgdtp: { compatible: true, message: 'Compatible.' },
};
/** A folder the window chose with the system's picker, by the ID main made for it. */
const CHOSEN = randomUUID();
const SNAPSHOT = {
    status: 'uploading', phase: 'chunk', text: 'Uploading chunk 1 of 3…', percent: 33.3,
    processedBytes: 5_242_880, totalBytes: 12_000_000, fileIndex: 0, totalFiles: 1, canPause: true, deadline: null, reconnecting: false,
};

/**
 * Both sets of channels, answered as main answers them, with everything they
 * act on recording what it's asked to do in `work`.
 */
function setUp({ settings = SETTINGS, check = { ok: true }, answers = {} } = {}) {
    const main = fakeMain({ settings });
    const work = [];
    // The kit's settings, as main's server list reads and writes them.
    let current = structuredClone(settings);
    const servers = new Servers({ get: () => current, set: (changes) => { current = { ...current, ...changes }; return current; } });
    const checks = new ServerChecks();
    const record = (name, answer) => (...args) => {
        work.push([name, ...args]);
        return answer;
    };
    const handles = new Handles();
    for (const method of ['add', 'revoke', 'dropOwner']) {
        const real = handles[method].bind(handles);
        handles[method] = (...args) => {
            work.push([`handles.${method}`, ...args]);
            return real(...args);
        };
    }
    const transfers = new Transfers({ atOnce: 3, start: record('run'), resume: record('resumeQueued') });
    const transferHost = {
        check: record('host.check', Promise.resolve(check)),
    };

    const { accounts, signIns, calls, told } = accountsOn(servers, fs.mkdtempSync(path.join(folder, 'profile-')), { answers });
    const networkHost = { on: true, refused: null };
    Object.assign(networkHost, {
        state: () => ({ connection: { on: networkHost.on } }),
        refusal: () => networkHost.refused,
        checkAgain: record('network.checkAgain', { answered: true }),
        setInterface: async () => networkHost.state(),
    });

    const { answerWindowChannels } = main.load('../src/window-channels.js');
    answerWindowChannels({
        kit: main.kit,
        handles,
        transfers,
        servers,
        checks,
        accounts,
        host: () => transferHost,
        network: () => networkHost,
        adapterChosen: () => networkHost.chosen === true,
        windowReady: record('windowReady'),
        start: record('start'),
        pause: record('pause', Promise.resolve({})),
        resume: record('resume', Promise.resolve({})),
        cancel: record('cancel'),
        delete: record('delete', Promise.resolve({})),
        busy: record('busy', false),
        failed: record('failed'),
        copyLink: record('copyLink', Promise.resolve()),
        copyCode: record('copyCode', Promise.resolve()),
        numberShown: () => accounts.numberShown(),
        copyNumber: record('copyNumber', Promise.resolve()),
        addDownload: record('addDownload', { id: randomUUID() }),
        connectByCode: record('connectByCode', Promise.resolve({ id: randomUUID() })),
        cancelCode: record('cancelCode'),
        decline: record('decline'),
        saveTo: record('saveTo'),
        show: record('show'),
        chooseFolder: record('chooseFolder', Promise.resolve(null)),
        chose: (_owner, chosen) => chosen === CHOSEN,
        defaultFolder: record('defaultFolder', { path: folder, label: 'Downloads', chosen: false }),
        setDefaultFolder: record('setDefaultFolder', { path: folder, label: 'Downloads', chosen: false }),
    });

    const { createTransferHost } = main.load('../src/transfer-host.js');
    const host = createTransferHost({
        kit: main.kit,
        appInfo: { name: 'Dropgate Client', version: '4.0.0' },
        onUpdate: record('onUpdate'),
        onShare: record('onShare'),
        onPauseEnding: record('onPauseEnding'),
        onFinished: record('onFinished'),
        onCredential: record('onCredential', Promise.resolve('token-one')),
    });
    return { main, accounts, answers, signIns, calls, told, work, handles, transfers, host, servers, checks, networkHost, stored: () => current };
}

/** Each payload, invoked on a channel from a page, is refused with this message, and nothing is done. */
async function refusesAll({ main, work, transfers }, channel, page, payloads, message) {
    for (const args of payloads) {
        const before = { work: work.length, transfers: transfers.list().length };
        await assert.rejects(main.invoke(channel, page, ...args), message, `${channel} with ${describe(args)}`);
        assert.deepEqual(work.slice(before.work), [], `what was done for ${channel} with ${describe(args)}`);
        assert.equal(transfers.list().length, before.transfers, `main's transfers after ${channel} with ${describe(args)}`);
    }
}

const describe = (args) => {
    try {
        return JSON.stringify(args, (_key, value) => (typeof value === 'number' && !Number.isFinite(value) ? String(value) : value)).slice(0, 120);
    } catch {
        return String(args);
    }
};

test('every channel is answered through the kit: the window\'s in the UI session, and the transfer window\'s in its own session only', async () => {
    const { main } = setUp();
    assert.deepEqual([...main.handlers.keys()].sort(), [...WINDOW_CHANNELS, ...ENGINE_CHANNELS].sort());

    const window = main.windowPage();
    const transfer = main.transferPage();
    for (const channel of ENGINE_CHANNELS) {
        await assert.rejects(main.invoke(channel, window), /is answered for the app's own page only/, `${channel} from the window's page`);
    }
    for (const channel of WINDOW_CHANNELS) {
        await assert.rejects(main.invoke(channel, transfer), /is answered for the app's own page only/, `${channel} from the transfer page`);
        // Nor a page that isn't the app's own, in the UI session.
        await assert.rejects(main.invoke(channel, { sender: window.sender, senderFrame: { url: 'https://dropgate.test/' } }), /is answered for the app's own page only/);
    }
    // Each page is answered on its own.
    assert.equal(await main.invoke(IPC.TRANSFER_BUSY, window), false);
});

test('the window\'s page is refused every engine channel, and the transfer page every window channel, before anything is done', async () => {
    const setup = setUp();
    const { main, work, host } = setup;
    host.upload(randomUUID(), SERVER, OPTIONS, [{ path: FILE, name: 'Secret plans é.bin', size: 1000, mtimeMs: 1 }]);
    const start = work.length;
    for (const channel of ENGINE_CHANNELS) {
        await assert.rejects(main.invoke(channel, main.windowPage(), randomUUID(), SNAPSHOT));
    }
    for (const channel of WINDOW_CHANNELS) {
        await assert.rejects(main.invoke(channel, main.transferPage(main.windows[0].webContents), [FILE]));
    }
    assert.deepEqual(work.slice(start), []);
});

test('files:add takes absolute paths only, the whole list or nothing', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    await refusesAll(setup, IPC.FILES_ADD, page, [
        [], [FILE], [null], [{ 0: FILE }], [[FILE, 'notes.txt']], [[FILE, 42]], [[FILE, `${FILE}\0.txt`]],
        [[FILE, 'x'.repeat(40_000)]], [Array(10_001).fill(FILE)],
    ], /Expected a list of paths\./);

    const { files, folders } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE, folder]);
    assert.deepEqual([files.map((f) => Object.keys(f).sort()), folders], [[['handle', 'name', 'size']], 1]);
});

test('file:revoke takes a handle this window holds', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const other = setup.main.windowPage();
    const { files: [mine] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE]);
    const { files: [theirs] } = await setup.main.invoke(IPC.FILES_ADD, other, [FILE]);
    await refusesAll(setup, IPC.FILE_REVOKE, page, [[], [42], ['not a handle'], [FILE], [{ handle: mine.handle }]], /Expected a file\./);
    await refusesAll(setup, IPC.FILE_REVOKE, page, [[randomUUID()], [theirs.handle]], /Expected a file handed to this window\./);
    await setup.main.invoke(IPC.FILE_REVOKE, page, mine.handle);
    assert.deepEqual(setup.work.at(-1), ['handles.revoke', page.sender.id, mine.handle]);
});

test('server:check takes a server\'s address, never a path, another scheme, an account number or an invite\'s secret', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    await refusesAll(setup, IPC.SERVER_CHECK, page, [
        [], [42], [''], ['   '], [['https://dropgate.test']], [`https://${'x'.repeat(2_050)}`], [FILE], ['/etc/passwd'],
        ['C:\\Users\\will\\file.bin'], ['C:/Users/will/file.bin'], ['\\\\server\\share\\file.bin'], ['file:///etc/passwd'],
        ['javascript:alert(1)'], ['ftp://dropgate.test'], ['http:/dropgate.test'], ['dropgate.test/a b'],
    ], /Expected a server address\./);
    // Whole, cut short, or with something round it: each would be the host of a request's URL.
    const number = '1234-5678-9012-3456';
    const secret = 'aB_dEfGh-jKlMnOpQrStUvWxYz0123456789aBcDeFg';
    await refusesAll(setup, IPC.SERVER_CHECK, page, [
        [number], [number.replaceAll('-', '')], [`https://${number}`], [`${number}/`], [`${number}:443`],
        [secret], [secret.slice(0, -1)], [secret.slice(0, 32)], [`${secret}A`], [`http://${secret}/`], [`${secret.slice(1)}#`],
        [number.slice(0, -1)], [`${number}7`], [`${number}.`], [`${number},`], [`x@${number}`], [`https://a:b@${number}`], [number.replace('-', '%2D')],
        [number.replaceAll('-', '\u2013')], [`${secret}.`], [`(${secret})`],
        [`account-${number}`], [`${number}x`], [`No.${number}`], [`drop.example.com${secret}`], [`${secret.slice(0, 20)}\u200b${secret.slice(20)}`],
        [number.replaceAll('-', '_')], [`(${number}.)`], [`${number}.\u201d`], [`${secret}...`], [`${number}.:443`], [`https://${number}./x`], [`${secret}.:443`],
        [`${secret.slice(0, 31)}_`], [`${secret.slice(0, 31)}-`], [number.slice(0, 14)], [number.slice(5)],
        [number.replace(/\d/g, (digit) => String.fromCharCode(0xFF10 + Number(digit)))],
    ], /Expected a server address\./);

    for (const [typed, server] of [
        ['https://dropgate.test', { url: 'https://dropgate.test', allowInsecure: false }],
        ['  dropgate.test  ', { url: 'dropgate.test', allowInsecure: false }],
        ['localhost:3000', { url: 'localhost:3000', allowInsecure: false }],
        ['http://192.168.1.2:52443', { url: 'http://192.168.1.2:52443', allowInsecure: true }],
        ['a-home-server-of-31-characters-', { url: 'a-home-server-of-31-characters-', allowInsecure: false }],
        ['http://[2001:1234:5678:9012::1]:52443', { url: 'http://[2001:1234:5678:9012::1]:52443', allowInsecure: true }],
        ['https://[2001:1234:5678:9012::1]', { url: 'https://[2001:1234:5678:9012::1]', allowInsecure: false }],
        ['https://[2001:1234:5678:9012::1]/', { url: 'https://[2001:1234:5678:9012::1]/', allowInsecure: false }],
        ['http://[::1]', { url: 'http://[::1]', allowInsecure: true }],
        ['192-168-100-200', { url: '192-168-100-200', allowInsecure: false }],
        ['https://192.168.100.200:52443', { url: 'https://192.168.100.200:52443', allowInsecure: false }],
        ['1234-5678-9012-3456.example.com', { url: '1234-5678-9012-3456.example.com', allowInsecure: false }],
    ]) {
        await setup.main.invoke(IPC.SERVER_CHECK, page, typed);
        assert.deepEqual(setup.work.at(-1), ['host.check', server], typed);
    }
});

test('transfer:add-upload takes handles this window holds, and nothing else: its options are the default server\'s settings for new uploads', async () => {
    const setup = setUp({ settings: savedAsDefault(saved({ lifetime: { value: 0.5, unit: 'hours' }, maxDownloads: 3 })) });
    const page = setup.main.windowPage();
    const { files: [mine] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE]);
    const { files: [theirs] } = await setup.main.invoke(IPC.FILES_ADD, setup.main.windowPage(), [FILE]);
    const upload = (change) => ({ files: [mine.handle], ...change });

    await refusesAll(setup, IPC.TRANSFER_ADD_UPLOAD, page, [
        [], [[mine.handle]], [upload({ files: [] })], [upload({ files: mine.handle })], [upload({ files: [FILE] })],
        [upload({ files: ['not a handle'] })], [upload({ files: [42] })], [upload({ files: [mine.handle, mine.handle] })],
        [upload({ options: OPTIONS })],
    ], /Expected files to upload\./);
    // Its server, if given, is a saved one, by its ID: never an address.
    await refusesAll(setup, IPC.TRANSFER_ADD_UPLOAD, page, [
        [upload({ server: 'https://elsewhere.test' })], [upload({ server: randomUUID() })], [upload({ server: FILE })], [upload({ server: null })],
    ], /Expected a saved server\./);
    await refusesAll(setup, IPC.TRANSFER_ADD_UPLOAD, page, [[upload({ files: [randomUUID()] })], [upload({ files: [mine.handle, theirs.handle] })]],
        /Expected files handed to this window\./);

    const { id } = await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, upload());
    const [server] = setup.stored().servers;
    assert.deepEqual(setup.transfers.get(id), {
        id,
        kind: 'upload',
        owner: page.sender.id,
        files: [{ path: FILE, name: 'Secret plans é.bin', size: 1000, mtimeMs: fs.statSync(FILE).mtimeMs }],
        savedServer: { id: server.id, name: 'dropgate.test', host: 'dropgate.test' },
        options: { lifetime: { value: 0.5, unit: 'hours' }, maxDownloads: 3, allowFallback: false },
        state: 'waiting',
        started: false,
        snapshot: null,
        resumeWhenFree: false,
        resuming: false,
        link: null,
        message: null,
        deletable: false,
        // A direct one's, unused here.
        mode: 'standard',
        switched: null,
        putBack: false,
        limits: {},
        offered: false,
        accepted: false,
        gives: null,
        assurance: null,
        endedBy: null,
        declined: false,
    });

    // Unlimited is a lifetime of 0, whatever value was kept beside it.
    const unlimited = setUp({ settings: savedAsDefault(saved({ lifetime: { value: 24, unit: 'unlimited' } })) });
    const unlimitedPage = unlimited.main.windowPage();
    const { files: [file] } = await unlimited.main.invoke(IPC.FILES_ADD, unlimitedPage, [FILE]);
    const made = await unlimited.main.invoke(IPC.TRANSFER_ADD_UPLOAD, unlimitedPage, { files: [file.handle] });
    assert.deepEqual(unlimited.transfers.get(made.id).options.lifetime, { value: 0, unit: 'unlimited' });

    // With no server saved, a new server's: 24 hours, 1 download.
    const none = setUp({ settings: { servers: [], defaultServer: null } });
    const nonePage = none.main.windowPage();
    const { files: [alone] } = await none.main.invoke(IPC.FILES_ADD, nonePage, [FILE]);
    const waiting = await none.main.invoke(IPC.TRANSFER_ADD_UPLOAD, nonePage, { files: [alone.handle] });
    assert.deepEqual(none.transfers.get(waiting.id).options, { lifetime: { value: 24, unit: 'hours' }, maxDownloads: 1, allowFallback: false });
    assert.equal(none.transfers.get(waiting.id).savedServer, null);
});

test('transfer:add-upload on a saved server given, by its ID, takes that server\'s settings for new uploads', async () => {
    const [first, second] = [saved({ url: 'https://one.test', name: 'One' }), saved({ url: 'http://two.test:8080', name: 'Two', lifetime: { value: 3, unit: 'days' }, maxDownloads: 0 })];
    const setup = setUp({ settings: { servers: [first, second], defaultServer: first.id } });
    const page = setup.main.windowPage();
    const { files: [file] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE]);
    const { id } = await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [file.handle], server: second.id });
    const card = setup.transfers.get(id);
    assert.deepEqual([card.savedServer, card.options], [{ id: second.id, name: 'Two', host: 'two.test:8080' }, { lifetime: { value: 3, unit: 'days' }, maxDownloads: 0, allowFallback: false }]);
    assert.equal(card.server, undefined, 'where it goes is read from its saved server as it starts');
    assert.deepEqual(setup.work.filter(([name]) => name === 'host.check'), [], 'nothing asked of any server');
});

test('server:add takes a server\'s address, checks it in the transfer window, and saves it once it answers as a Dropgate server, under the address it was found at', async () => {
    const setup = setUp({ settings: { servers: [], defaultServer: null }, check: FOUND });
    const page = setup.main.windowPage();
    await refusesAll(setup, IPC.SERVER_ADD, page, [
        [], ['https://dropgate.test'], [{ url: FILE }], [{ url: 'file:///etc/passwd' }], [{ url: 'https://dropgate.test', name: 'Mine' }], [{ url: '' }],
    ], /Expected a server address./);
    assert.deepEqual(setup.stored().servers, [], 'nothing refused was saved');

    const added = await setup.main.invoke(IPC.SERVER_ADD, page, { url: 'dropgate.test' });
    assert.deepEqual(setup.work.at(-1), ['host.check', { url: 'dropgate.test', allowInsecure: false }]);
    assert.deepEqual(added.check, FOUND, 'the page is told what the check found');
    // Its name, its address as found, and a new server's settings within its limits (6 hours here): nothing else the check found.
    assert.deepEqual(added.server, { id: added.server.id, url: 'https://dropgate.test', name: 'Example Drop', lifetime: { value: 6, unit: 'hours' }, maxDownloads: 1, allowFallback: false });
    assert.deepEqual(setup.stored(), { servers: [added.server], defaultServer: added.server.id }, 'the first saved is the default');
    assert.deepEqual({ servers: added.servers, defaultServer: added.defaultServer }, setup.stored());
    assert.deepEqual(added.checks, { [added.server.id]: FOUND }, 'what its check found, in memory');

    // Saved already, by its address: given back as it is, never twice.
    const again = await setup.main.invoke(IPC.SERVER_ADD, page, { url: 'https://dropgate.test' });
    assert.equal(again.server.id, added.server.id);
    assert.equal(setup.stored().servers.length, 1);

    // A server that couldn't be reached, or isn't a Dropgate server, isn't saved: the page is told why.
    // Nor one the transfer window says was found at an address that isn't one.
    for (const check of [{ ok: false, code: 'NETWORK', message: 'fetch failed' }, { ...FOUND, serverInfo: null }, { ok: true }, { ...FOUND, baseUrl: FILE }, { ...FOUND, baseUrl: 'file:///etc' }, { ...FOUND, baseUrl: 42 }]) {
        const elsewhere = setUp({ settings: { servers: [], defaultServer: null }, check });
        const answer = await elsewhere.main.invoke(IPC.SERVER_ADD, elsewhere.main.windowPage(), { url: 'https://elsewhere.test' });
        assert.deepEqual([answer.check, answer.server, answer.servers], [check, undefined, []], JSON.stringify(check));
    }
});

test('server:add saves a plain-HTTP server only once the person said to (plainHttpAccepted), kept on its entry; loopback and HTTPS need no word, and keep none', async () => {
    const found = (baseUrl) => ({ ...FOUND, baseUrl });
    const add = async (url, request = {}) => {
        const setup = setUp({ settings: { servers: [], defaultServer: null }, check: found(url) });
        const answer = await setup.main.invoke(IPC.SERVER_ADD, setup.main.windowPage(), { url, ...request });
        return { setup, answer };
    };

    // Plain HTTP to another machine, with no word: checked, and not saved.
    const plain = await add('http://192.168.1.2:52443');
    assert.deepEqual([plain.answer.server, plain.setup.stored().servers], [undefined, []]);
    assert.deepEqual(plain.answer.check, found('http://192.168.1.2:52443'), 'the page is told what the check found');

    // Save Anyway: saved, with the flag, and nothing else new.
    const accepted = await add('http://192.168.1.2:52443', { plainHttpAccepted: true });
    assert.deepEqual(accepted.setup.stored().servers, [{
        id: accepted.answer.server.id, url: 'http://192.168.1.2:52443', name: 'Example Drop', lifetime: { value: 6, unit: 'hours' }, maxDownloads: 1, allowFallback: false, plainHttpAccepted: true,
    }]);

    // Loopback by name, and HTTPS: saved with no word, and no flag, even if one's sent.
    for (const url of ['http://localhost:52443', 'http://127.0.0.1:52443', 'http://[::1]:52443', 'https://dropgate.test']) {
        for (const request of [{}, { plainHttpAccepted: true }]) {
            const { setup, answer } = await add(url, request);
            assert.equal(answer.server?.url, url, `${url} ${JSON.stringify(request)}`);
            assert.equal(Object.hasOwn(setup.stored().servers[0], 'plainHttpAccepted'), false, `${url} ${JSON.stringify(request)}`);
        }
    }

    // The word is true or left out.
    const setup = setUp({ settings: { servers: [], defaultServer: null }, check: found('http://192.168.1.2:52443') });
    await refusesAll(setup, IPC.SERVER_ADD, setup.main.windowPage(), [
        [{ url: 'http://192.168.1.2:52443', plainHttpAccepted: false }], [{ url: 'http://192.168.1.2:52443', plainHttpAccepted: 'yes' }],
    ], /Expected a server address./);

    // Saved already with no flag: added again with the word, it keeps it.
    const old = saved({ url: 'http://192.168.1.2:52443' });
    const again = setUp({ settings: savedAsDefault(old), check: found('http://192.168.1.2:52443') });
    const answer = await again.main.invoke(IPC.SERVER_ADD, again.main.windowPage(), { url: 'http://192.168.1.2:52443', plainHttpAccepted: true });
    assert.deepEqual([answer.server.id, again.stored().servers], [old.id, [{ ...old, plainHttpAccepted: true }]]);
});

test('transfer:start holds the page\'s word on encryption to the server\'s: a plain-HTTP server is encrypted to only with its flag, loopback always', async () => {
    const accepted = saved({ url: 'http://192.168.1.2:52443', name: 'Accepted', plainHttpAccepted: true });
    const [unflagged, local] = [saved({ url: 'http://192.168.1.3:52443', name: 'Unflagged' }), saved({ url: 'http://127.0.0.1:52443', name: 'Local' })];
    const setup = setUp({ settings: { servers: [accepted, unflagged, local], defaultServer: accepted.id } });
    const page = setup.main.windowPage();
    const { files: [file] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE]);
    const add = async (server) => (await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [file.handle], server })).id;
    const ids = [await add(accepted.id), await add(unflagged.id), await add(local.id)];
    for (const server of [accepted, unflagged, local]) setup.checks.set(server.id, { ...FOUND, baseUrl: server.url });

    await refusesAll(setup, IPC.TRANSFER_START, page, [[{ ids: [ids[0]], encrypt: false, server: accepted.id }]], /192\.168\.1\.2:52443 was checked again since: Try again\./);
    await refusesAll(setup, IPC.TRANSFER_START, page, [[{ ids: [ids[1]], encrypt: true, server: unflagged.id }]], /192\.168\.1\.3:52443 was checked again since: Try again\./);
    await refusesAll(setup, IPC.TRANSFER_START, page, [[{ ids: [ids[2]], encrypt: false, server: local.id }]], /127\.0\.0\.1:52443 was checked again since: Try again\./);
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [ids[0]], encrypt: true, server: accepted.id });
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [ids[1]], encrypt: false, server: unflagged.id });
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [ids[2]], encrypt: true, server: local.id });
    assert.deepEqual(ids.map((id) => setup.transfers.get(id).options.encrypt), [true, false, true]);
});

test('network:check-ip asks through main: a default server with no good check is checked first, once, its row told; with a good one, or the switch off, or its adapter gone, no server is asked', async () => {
    const first = saved({ url: 'https://one.test' });
    const asked = (setup) => setup.work.filter(([name]) => name === 'host.check');
    const again = (setup) => setup.work.filter(([name]) => name === 'network.checkAgain');
    const answering = { settings: { servers: [first], defaultServer: first.id }, check: FOUND };

    // Never checked: it is, and then the External IP's asked.
    const setup = setUp(answering);
    const page = setup.main.windowPage();
    assert.deepEqual(await setup.main.invoke(IPC.NETWORK_CHECK_IP, page), { answered: true });
    assert.deepEqual(asked(setup), [['host.check', { url: 'https://one.test', allowInsecure: false }]]);
    assert.deepEqual(setup.checks.get(first.id), FOUND);
    assert.equal(page.sender.sent.at(-1)[0], IPC.SERVERS_CHANGED, 'its row says what it found');
    assert.equal(again(setup).length, 1);

    // A good check to read: no server's asked again.
    await setup.main.invoke(IPC.NETWORK_CHECK_IP, page);
    assert.equal(asked(setup).length, 1);
    assert.equal(again(setup).length, 2);

    // Its last check failed: checked again.
    setup.checks.set(first.id, { ok: false });
    await setup.main.invoke(IPC.NETWORK_CHECK_IP, page);
    assert.equal(asked(setup).length, 2);

    // The switch off, or the adapter gone: no server is asked.
    const off = setUp(answering);
    off.networkHost.on = false;
    await off.main.invoke(IPC.NETWORK_CHECK_IP, off.main.windowPage());
    assert.deepEqual(asked(off), []);
    const gone = setUp(answering);
    gone.networkHost.refused = "wg0 isn't connected.";
    await gone.main.invoke(IPC.NETWORK_CHECK_IP, gone.main.windowPage());
    assert.deepEqual(asked(gone), []);

    // Only the app's own window may ask.
    await assert.rejects(setup.main.invoke(IPC.NETWORK_CHECK_IP, setup.main.transferPage()));
});

test('server:test checks a saved server, by its ID, at its saved address; main keeps what it found in memory only, and every list answer says it until the server goes', async () => {
    const [first, second] = [saved({ url: 'https://one.test' }), saved({ url: 'http://two.test' })];
    const setup = setUp({ settings: { servers: [first, second], defaultServer: first.id }, check: FOUND });
    const page = setup.main.windowPage();
    await refusesAll(setup, IPC.SERVER_TEST, page, [
        [], [first.id], [{ id: FILE }], [{ id: randomUUID() }], [{ id: 'not an ID' }], [{ id: first.id, url: 'https://elsewhere.test' }], [{ url: 'https://one.test' }],
    ], /Expected a saved server./);

    const tested = await setup.main.invoke(IPC.SERVER_TEST, page, { id: second.id });
    assert.deepEqual(setup.work.at(-1), ['host.check', { url: 'http://two.test', allowInsecure: true }], 'its saved address, never one from the page');
    assert.deepEqual(tested, { check: FOUND, servers: [first, second], defaultServer: first.id, checks: { [second.id]: FOUND }, signIns: {}, keyring: true });
    assert.deepEqual(setup.stored(), { servers: [first, second], defaultServer: first.id }, 'nothing a check found is written');
    for (const [channel, request] of [[IPC.SERVER_MOVE, { id: second.id, by: -1 }], [IPC.SERVER_SET_DEFAULT, { id: second.id }], [IPC.SERVER_SET_OPTIONS, { id: first.id, options: { maxDownloads: 2 } }]]) {
        assert.deepEqual((await setup.main.invoke(channel, page, request)).checks, { [second.id]: FOUND }, channel);
    }
    // A removed server's check goes with it.
    assert.deepEqual((await setup.main.invoke(IPC.SERVER_REMOVE, page, { id: second.id })).checks, {});
    assert.equal(setup.checks.get(second.id), null);

    // Nor is one kept for a server removed while it was checked.
    let answer;
    const slow = setUp({ settings: { servers: [first], defaultServer: first.id }, check: new Promise((resolve) => { answer = resolve; }) });
    const slowPage = slow.main.windowPage();
    const testing = slow.main.invoke(IPC.SERVER_TEST, slowPage, { id: first.id });
    await slow.main.invoke(IPC.SERVER_REMOVE, slowPage, { id: first.id });
    answer(FOUND);
    assert.deepEqual(await testing, { check: FOUND, servers: [], defaultServer: null, checks: {}, signIns: {}, keyring: true });
    assert.equal(slow.checks.get(first.id), null);
});

test('server:remove, server:move, server:set-default and server:set-options take a saved server, by its ID, and main changes the list', async () => {
    const [first, second, third] = [saved({ url: 'https://one.test' }), saved({ url: 'https://two.test' }), saved({ url: 'http://three.test' })];
    const setup = setUp({ settings: { servers: [first, second, third], defaultServer: first.id } });
    const page = setup.main.windowPage();
    const ids = (list) => list.servers.map((server) => server.id);
    const known = [[], [first.id], [{ id: FILE }], [{ id: randomUUID() }], [{ id: 'not an ID' }], [{ id: first.id, url: 'https://one.test' }]];
    await refusesAll(setup, IPC.SERVER_REMOVE, page, known, /Expected a saved server./);
    await refusesAll(setup, IPC.SERVER_SET_DEFAULT, page, known, /Expected a saved server./);
    await refusesAll(setup, IPC.SERVER_MOVE, page, [
        [{ id: first.id }], [{ id: first.id, by: 2 }], [{ id: first.id, by: 0 }], [{ id: first.id, by: '1' }], [{ id: randomUUID(), by: 1 }], [{ id: first.id, by: 1, to: 2 }],
    ], /Expected a saved server, and which way it moves./);
    await refusesAll(setup, IPC.SERVER_SET_OPTIONS, page, [[{ id: first.id }], [{ id: randomUUID(), options: { maxDownloads: 2 } }]], /Expected a saved server./);
    await refusesAll(setup, IPC.SERVER_SET_OPTIONS, page, [
        [{ id: first.id, options: {} }], [{ id: first.id, options: { url: 'https://elsewhere.test' } }], [{ id: first.id, options: { name: 'Mine' } }],
    ], /Expected a server's settings for new uploads./);
    await refusesAll(setup, IPC.SERVER_SET_OPTIONS, page, [
        [{ id: first.id, options: { lifetime: { value: -1, unit: 'hours' } } }], [{ id: first.id, options: { lifetime: { value: 1, unit: 'weeks' } } }],
    ], /Expected a file lifetime./);
    await refusesAll(setup, IPC.SERVER_SET_OPTIONS, page, [[{ id: first.id, options: { maxDownloads: 1.5 } }], [{ id: first.id, options: { maxDownloads: -1 } }]],
        /Expected a download limit./);
    await refusesAll(setup, IPC.SERVER_SET_OPTIONS, page, [[{ id: first.id, options: { allowFallback: 'yes' } }]], /Expected whether to allow fallback./);
    assert.deepEqual(setup.stored(), { servers: [first, second, third], defaultServer: first.id }, 'nothing refused was saved');

    assert.deepEqual(ids(await setup.main.invoke(IPC.SERVER_MOVE, page, { id: first.id, by: -1 })), [first.id, second.id, third.id], "the first can't go up");
    assert.deepEqual(ids(await setup.main.invoke(IPC.SERVER_MOVE, page, { id: first.id, by: 1 })), [second.id, first.id, third.id]);
    assert.deepEqual(ids(await setup.main.invoke(IPC.SERVER_MOVE, page, { id: third.id, by: 1 })), [second.id, first.id, third.id], "the last can't go down");
    assert.equal((await setup.main.invoke(IPC.SERVER_SET_DEFAULT, page, { id: third.id })).defaultServer, third.id);
    const changed = await setup.main.invoke(IPC.SERVER_SET_OPTIONS, page, { id: second.id, options: { lifetime: { value: 3, unit: 'days' }, maxDownloads: 0, allowFallback: true } });
    assert.deepEqual(changed.servers[0], { ...second, lifetime: { value: 3, unit: 'days' }, maxDownloads: 0, allowFallback: true });
    // The default removed: its place goes to the first left.
    const left = await setup.main.invoke(IPC.SERVER_REMOVE, page, { id: third.id });
    assert.deepEqual([ids(left), left.defaultServer], [[second.id, first.id], second.id]);
    assert.deepEqual(setup.stored(), { servers: left.servers, defaultServer: left.defaultServer });
});

/** Two saved servers, the second on plain HTTP. */
const pair = () => [saved(), saved({ url: 'http://plain.test', name: 'plain.test' })];

test('account:sign-in takes a saved server and an account number\'s 16 digits; plain HTTP only with the person\'s word; the answer says who, never the token or the number', async () => {
    const [one, plain] = pair();
    const setup = setUp({ settings: { servers: [one, plain], defaultServer: one.id }, answers: { 'sign-in': signInOf() } });
    const page = setup.main.windowPage();
    await refusesAll(setup, IPC.ACCOUNT_SIGN_IN, page, [
        [], [NUMBER], [{ id: one.id }], [{ id: randomUUID(), number: NUMBER }], [{ id: one.url, number: NUMBER }], [{ id: one.id, number: 1234567890123456 }],
        [{ id: one.id, number: '1234 5678 9012 3456' }], [{ id: one.id, number: '123456789012345' }], [{ id: one.id, number: '12345678901234567' }],
        [{ id: one.id, number: NUMBER, plainHttpAccepted: 'yes' }], [{ id: one.id, number: NUMBER, url: 'https://elsewhere.test' }],
    ], /^Error: Expected a saved server, and an account number\.$/);
    await assert.rejects(setup.main.invoke(IPC.ACCOUNT_SIGN_IN, page, { id: plain.id, number: NUMBER }), (error) => /plain HTTP/.test(error.message) && !error.message.includes(NUMBER));
    assert.deepEqual(setup.calls, [], 'nothing asked of any server');

    const answer = await setup.main.invoke(IPC.ACCOUNT_SIGN_IN, page, { id: one.id, number: NUMBER });
    assert.deepEqual([answer.message, answer.signIns, answer.keyring], [undefined, { [one.id]: { role: 'user', name: 'Will' } }, true]);
    assert.doesNotMatch(JSON.stringify([answer, setup.stored()]), /token-one|1234567890123456/);
    await setup.main.invoke(IPC.ACCOUNT_SIGN_IN, page, { id: plain.id, number: NUMBER, plainHttpAccepted: true });
    assert.deepEqual(setup.calls.map(([action, url]) => [action, url]), [['sign-in', one.url], ['sign-in', plain.url]]);
});

test('account:sign-in, account:rotate and account:sign-out say why they couldn\'t, or the list as it is now; a new number goes to the page once', async () => {
    const [one] = pair();
    const answers = { 'sign-in': { message: 'Too many attempts.', code: 'RATE_LIMITED', retryAfterMs: 60_000 } };
    const setup = setUp({ settings: savedAsDefault(one), answers });
    const page = setup.main.windowPage();
    for (const channel of [IPC.ACCOUNT_SIGN_OUT, IPC.ACCOUNT_ROTATE, IPC.ACCOUNT_DECLINE]) {
        await refusesAll(setup, channel, page, [[], [one.id], [{ id: randomUUID() }], [{ id: one.id, token: 'token-one' }]], /Expected a saved server\./);
    }
    const failed = await setup.main.invoke(IPC.ACCOUNT_SIGN_IN, page, { id: one.id, number: NUMBER });
    assert.deepEqual([failed.message, failed.code, failed.retryAfterMs, failed.signIns], ['Too many attempts.', 'RATE_LIMITED', 60_000, {}]);

    setup.signIns.set(one.url, signInOf());
    answers.rotate = { number: '9999888877776666', token: 'token-new', expiresAt: Date.now() + 1e6 };
    const rotated = await setup.main.invoke(IPC.ACCOUNT_ROTATE, page, { id: one.id });
    assert.equal(rotated.number, '9999888877776666');
    assert.doesNotMatch(JSON.stringify(rotated), /token-new/);
    assert.deepEqual((await setup.main.invoke(IPC.ACCOUNT_SIGN_OUT, page, { id: one.id })).signIns, {});
    assert.deepEqual(setup.calls.at(-1), ['sign-out', one.url, { token: 'token-new' }]);
});

test('account:copy-number takes an account number, and nothing else', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    await refusesAll(setup, IPC.ACCOUNT_COPY_NUMBER, page, [[], ['1234 5678 9012 3456'], [1234567890123456], ['https://dropgate.test'], [{ number: NUMBER }]], /Expected an account number\./);
    await setup.main.invoke(IPC.ACCOUNT_COPY_NUMBER, page, NUMBER);
    assert.deepEqual(setup.work.at(-1), ['copyNumber', NUMBER]);
});

test('account:number-shown says the new number is on screen, so its window may close', async () => {
    const [one] = pair();
    const setup = setUp({ settings: { servers: [one], defaultServer: one.id } });
    setup.signIns.set(one.url, signInOf());
    setup.answers.rotate = { number: NUMBER, token: 'token-new', expiresAt: Date.now() + 60_000 };
    const page = setup.main.windowPage();
    await setup.main.invoke(IPC.ACCOUNT_ROTATE, page, { id: one.id });
    assert.equal(setup.accounts.numberDue, true);
    await setup.main.invoke(IPC.ACCOUNT_NUMBER_SHOWN, page);
    assert.equal(setup.accounts.numberDue, false);
});

test('server:remove signs out of the server too', async () => {
    const [one, plain] = pair();
    const setup = setUp({ settings: { servers: [one, plain], defaultServer: one.id } });
    setup.signIns.set(one.url, signInOf());
    setup.signIns.set(plain.url, signInOf({ token: 'token-two' }));
    const left = await setup.main.invoke(IPC.SERVER_REMOVE, setup.main.windowPage(), { id: one.id });
    assert.deepEqual(Object.keys(left.signIns), [plain.id]);
    assert.equal(setup.signIns.get(one.url), null);
    assert.deepEqual(setup.calls, [['sign-out', one.url, { token: 'token-one' }]]);
});

test('engine:credential is for an upload running there, and says why it asks; main says which server, and gives the token alone', async () => {
    const setup = setUp();
    const { main, host } = setup;
    const id = randomUUID();
    host.upload(id, SERVER, OPTIONS, [{ path: FILE, name: 'Secret plans é.bin', size: 1000, mtimeMs: 1 }]);
    const page = main.transferPage(main.windows[0].webContents);
    const asked = { id, operation: 'hosted.upload', reason: 'required', begun: false };
    await refusesAll(setup, ENGINE.CREDENTIAL, page, [
        [], [id], [{ ...asked, id: randomUUID() }], [{ ...asked, operation: 'direct.send' }], [{ ...asked, reason: 'curious' }], [{ ...asked, begun: 1 }], [{ ...asked, server: SERVER }], [{ id }],
    ], /Expected what a sign-in is for\./);
    assert.deepEqual(await main.invoke(ENGINE.CREDENTIAL, page, asked), { token: 'token-one' });
    assert.deepEqual(setup.work.at(-1), ['onCredential', id, { reason: 'required', begun: false }]);
    // A download running there needs none.
    const download = randomUUID();
    const reading = host.metadata(download, `${SERVER.url}/abc#key`);
    await main.invoke(ENGINE.READY, page);
    const [, { call }] = main.windows[0].webContents.sent.findLast(([channel]) => channel === ENGINE.METADATA);
    await main.invoke(ENGINE.ANSWER, page, call, { files: [{ name: 'plans.bin', size: 1 }], encrypted: true });
    await reading;
    host.download(download, folder);
    await refusesAll(setup, ENGINE.CREDENTIAL, page, [[{ ...asked, id: download }]], /Expected what a sign-in is for\./);
    // Ended while it waited: it's given nothing.
    const late = main.invoke(ENGINE.CREDENTIAL, page, asked);
    await main.invoke(ENGINE.FINISHED, page, id, { status: 'cancelled' });
    assert.equal(await late, null);
});

test('transfer:add-files adds files this window holds to its own upload waiting, each once; one started takes none', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const other = setup.main.windowPage();
    const SECOND = path.join(folder, 'Second.bin');
    fs.writeFileSync(SECOND, Buffer.alloc(10, 2));
    const { files: [first, second] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE, SECOND]);
    const { files: [theirs] } = await setup.main.invoke(IPC.FILES_ADD, other, [SECOND]);
    const { id } = await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [first.handle] });
    const { id: theirUpload } = await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, other, { files: [theirs.handle] });

    await refusesAll(setup, IPC.TRANSFER_ADD_FILES, page, [
        [], [{ id }], [{ id, files: [] }], [{ id, files: [FILE] }], [{ id, files: [second.handle, second.handle] }], [{ id: FILE, files: [second.handle] }],
        [{ id: randomUUID(), files: [second.handle] }], [{ id: theirUpload, files: [second.handle] }], [{ id, files: [second.handle], extra: 1 }],
    ], /Expected files to add to an upload of this window's\./);
    await refusesAll(setup, IPC.TRANSFER_ADD_FILES, page, [[{ id, files: [theirs.handle] }]], /Expected files handed to this window\./);

    assert.deepEqual(await setup.main.invoke(IPC.TRANSFER_ADD_FILES, page, { id, files: [first.handle, second.handle] }), { added: 1, skipped: 1 });
    assert.deepEqual(setup.transfers.get(id).files.map((file) => file.name), ['Secret plans é.bin', 'Second.bin']);
    setup.transfers.start(id, SERVER);
    assert.deepEqual(await setup.main.invoke(IPC.TRANSFER_ADD_FILES, page, { id, files: [second.handle] }), { started: true });
    assert.equal(setup.transfers.get(id).files.length, 2);
});

test('transfer:remove takes uploads main made, removing those waiting or ended; transfer:retry one failed or cancelled', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const { files: [file] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE]);
    const add = async () => (await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [file.handle] })).id;
    const [waiting, running, failed] = [await add(), await add(), await add()];
    setup.transfers.start(running, SERVER);
    setup.transfers.start(failed, SERVER);
    setup.transfers.ended(failed, { status: 'error', error: 'The server closed the connection.' });

    await refusesAll(setup, IPC.TRANSFER_REMOVE, page, [
        [], [waiting], [{ ids: waiting }], [{ ids: [] }], [{ ids: [waiting, waiting] }], [{ ids: [FILE] }], [{ ids: [randomUUID()] }], [{ ids: [waiting], extra: 1 }],
    ], /Expected uploads\./);
    await refusesAll(setup, IPC.TRANSFER_RETRY, page, [[], [{ id: randomUUID() }], [{ id: FILE }]], /Expected an upload\./);
    await refusesAll(setup, IPC.TRANSFER_RETRY, page, [[{ id: waiting }], [{ id: running }]], /Expected an upload or a download that failed or was cancelled\./);

    await setup.main.invoke(IPC.TRANSFER_RETRY, page, { id: failed });
    assert.equal(setup.transfers.get(failed).state, 'waiting');
    setup.transfers.ended(running, { status: 'cancelled' });
    // One that isn't waiting or ended stays; here, all three can go.
    await setup.main.invoke(IPC.TRANSFER_REMOVE, page, { ids: [waiting, running, failed] });
    assert.deepEqual(setup.transfers.list(), []);
});

test('transfer:set-options takes a lifetime, a download limit and the files kept, for an upload of this window\'s waiting, and nothing else', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const other = setup.main.windowPage();
    const SECOND = path.join(folder, 'Second.bin');
    fs.writeFileSync(SECOND, Buffer.alloc(10, 2));
    const { files: [first, second] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE, SECOND]);
    const { id } = await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [first.handle, second.handle] });
    const { files: [theirs] } = await setup.main.invoke(IPC.FILES_ADD, other, [FILE]);
    const { id: theirUpload } = await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, other, { files: [theirs.handle] });
    const started = (await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [first.handle] })).id;
    setup.transfers.start(started, SERVER);
    const share = setup.transfers.add({ owner: null, share: {}, server: SERVER, files: [], options: OPTIONS });
    share.ask = { owner: page.sender.id };
    const before = structuredClone(setup.transfers.get(id).options);

    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [
        [], [{ id }], [{ options: { maxDownloads: 2 } }], [{ id: FILE, options: { maxDownloads: 2 } }], [{ id: randomUUID(), options: { maxDownloads: 2 } }],
        [{ id: theirUpload, options: { maxDownloads: 2 } }], [{ id: started, options: { maxDownloads: 2 } }], [{ id: share.id, options: { maxDownloads: 2 } }],
        [{ id, options: { maxDownloads: 2 }, extra: 1 }],
    ], /Expected an upload of this window's waiting to start\./);
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [
        [{ id, options: {} }], [{ id, options: null }], [{ id, options: 'all' }], [{ id, options: { encrypt: false } }],
        [{ id, options: { server: SETTINGS.defaultServer, maxDownloads: 2 } }],
    ], /Expected an upload's options\./);
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [
        [{ id, options: { server: 'https://elsewhere.test' } }], [{ id, options: { server: randomUUID() } }], [{ id, options: { server: FILE } }],
    ], /Expected a saved server\./);
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [
        [{ id, options: { lifetime: 24 } }], [{ id, options: { lifetime: { value: 24 } } }], [{ id, options: { lifetime: { value: 24, unit: 'weeks' } } }],
        [{ id, options: { lifetime: { value: 0, unit: 'hours' } } }], [{ id, options: { lifetime: { value: -1, unit: 'hours' } } }],
        [{ id, options: { lifetime: { value: Infinity, unit: 'days' } } }], [{ id, options: { lifetime: { value: 2 ** 53, unit: 'days' } } }],
        [{ id, options: { lifetime: { value: 7, unit: 'unlimited' } } }], [{ id, options: { lifetime: { value: '24', unit: 'hours' } } }],
    ], /Expected a file lifetime\./);
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [
        [{ id, options: { maxDownloads: -1 } }], [{ id, options: { maxDownloads: 1.5 } }], [{ id, options: { maxDownloads: 2 ** 53 } }], [{ id, options: { maxDownloads: '5' } }],
    ], /Expected a download limit\./);
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [59_000, 604_801_000, 60_500, -1, null, '60000', Infinity].map((pauseLimitMs) => [{ id, options: { pauseLimitMs } }]), /Expected a pause limit\./);
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [0, 9_000, 3_601_000, 10_500, null, '10000'].map((reconnectMs) => [{ id, options: { reconnectMs } }]), /Expected a reconnect time\./);
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [
        [{ id, options: { files: [] } }], [{ id, options: { files: [2] } }], [{ id, options: { files: [1, 0] } }], [{ id, options: { files: [0, 0] } }],
        [{ id, options: { files: [-1] } }], [{ id, options: { files: [0.5] } }], [{ id, options: { files: [first.handle] } }], [{ id, options: { files: [FILE] } }],
        [{ id, options: { files: 0 } }],
    ], /Expected the files it keeps\./);
    assert.deepEqual(setup.transfers.get(id).options, before, 'nothing refused changed it');
    assert.deepEqual(setup.transfers.get(id).limits, {}, 'nor its limits');
    assert.deepEqual(await setup.main.invoke(IPC.DIRECT_LIMITS, page), { pauseLimitMs: { min: 60_000, max: 604_800_000 }, reconnectMs: { min: 10_000, max: 3_600_000 } });
    for (const limits of [{ pauseLimitMs: 0, reconnectMs: 10_000 }, { pauseLimitMs: 604_800_000, reconnectMs: 3_600_000 }]) {
        await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id, options: limits });
        assert.deepEqual(setup.transfers.get(id).limits, limits);
    }

    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id, options: { lifetime: { value: 3, unit: 'days' }, maxDownloads: 10, files: [1] } });
    assert.deepEqual(setup.transfers.get(id).options, { lifetime: { value: 3, unit: 'days' }, maxDownloads: 10, allowFallback: false });
    assert.deepEqual(setup.transfers.get(id).files.map((file) => file.name), ['Second.bin']);
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id, options: { lifetime: { value: 0, unit: 'unlimited' } } });
    assert.deepEqual(setup.transfers.get(id).options, { lifetime: { value: 0, unit: 'unlimited' }, maxDownloads: 10, allowFallback: false });
});

test('an upload\'s "To" is a saved server, by its ID: it takes that server\'s settings, starts there, and main holds the page\'s word on encryption to each server\'s last check', async () => {
    const one = saved({ url: 'https://one.test', name: 'One' });
    const two = saved({ url: 'http://two.test', name: 'Two', lifetime: { value: 30, unit: 'minutes' }, maxDownloads: 4, plainHttpAccepted: true });
    const setup = setUp({ settings: { servers: [one, two], defaultServer: one.id } });
    const page = setup.main.windowPage();
    const { files: [file] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE]);
    const add = async () => (await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [file.handle] })).id;
    const [first, second] = [await add(), await add()];
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id: first, options: { maxDownloads: 5 } });

    // Picked: it takes that server's settings for new uploads, whatever it had.
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id: first, options: { server: two.id } });
    assert.deepEqual([setup.transfers.get(first).savedServer, setup.transfers.get(first).options],
        [{ id: two.id, name: 'Two', host: 'two.test' }, { lifetime: { value: 30, unit: 'minutes' }, maxDownloads: 4, allowFallback: false }]);
    assert.deepEqual(view(setup.transfers.get(first)).server, { id: two.id, name: 'Two', host: 'two.test' });
    assert.deepEqual(setup.work.filter(([name]) => name === 'host.check'), [], 'picking it asks no server anything: the page asks for its check');

    // Each starts on its own server, read from the saved list.
    setup.checks.set(two.id, { ...FOUND, baseUrl: 'http://two.test', serverInfo: { ...FOUND.serverInfo, capabilities: { upload: { ...FOUND.serverInfo.capabilities.upload, e2ee: false } } } });
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [first], encrypt: false, server: two.id });
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [second], encrypt: true, server: one.id });
    assert.deepEqual(setup.work.filter(([name]) => name === 'start'), [
        ['start', first, { url: 'http://two.test', allowInsecure: true }],
        ['start', second, { url: 'https://one.test', allowInsecure: false }],
    ]);
    // Started, its server is sealed.
    setup.transfers.start(first, setup.transfers.get(first).server);
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [[{ id: first, options: { server: one.id } }]], /Expected an upload of this window's waiting to start\./);

    // With a check of its server in main's memory, the page's word on encryption must agree with it.
    const plain = await add();
    const secure = await add();
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id: plain, options: { server: two.id } });
    setup.checks.set(one.id, FOUND);
    setup.checks.set(two.id, { ...FOUND, baseUrl: 'http://two.test' });
    await refusesAll(setup, IPC.TRANSFER_START, page, [[{ ids: [secure], encrypt: false, server: one.id }]], /one\.test was checked again since: Try again\./);
    // Plain HTTP, accepted: encrypted too.
    await refusesAll(setup, IPC.TRANSFER_START, page, [[{ ids: [plain], encrypt: false, server: two.id }], [{ ids: [plain, secure], encrypt: false, server: two.id }]], /two\.test was checked again since: Try again\./);
    assert.equal(setup.transfers.get(secure).state, 'waiting');
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [secure], encrypt: true, server: one.id });
    assert.equal(setup.transfers.get(secure).options.encrypt, true);
});

test('server:remove is refused while an upload uses the server, waiting or going; an ended one doesn\'t hold it, and tried again goes to the default; those made with none saved go to the first added', async () => {
    const one = saved({ url: 'https://one.test', name: 'One' });
    const two = saved({ url: 'https://two.test', name: 'Two', maxDownloads: 4 });
    const setup = setUp({ settings: { servers: [one, two], defaultServer: one.id }, check: FOUND });
    const page = setup.main.windowPage();
    const { files: [file] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE]);
    const add = async (server) => (await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [file.handle], server })).id;
    const [waiting, running, failed, onOne] = [await add(two.id), await add(two.id), await add(two.id), await add(one.id)];
    setup.transfers.start(running, SERVER);
    setup.transfers.start(failed, SERVER);
    setup.transfers.ended(failed, { status: 'error', error: 'The server closed the connection.' });
    const savedIds = () => setup.servers.list().servers.map(({ id }) => id);

    await assert.rejects(setup.main.invoke(IPC.SERVER_REMOVE, page, { id: two.id }), /An upload uses this server\./, 'one waiting and one going');
    await setup.main.invoke(IPC.TRANSFER_REMOVE, page, { ids: [waiting] });
    await assert.rejects(setup.main.invoke(IPC.SERVER_REMOVE, page, { id: two.id }), /An upload uses this server\./, 'one going');
    setup.transfers.ended(running, { status: 'cancelled' });
    assert.deepEqual(savedIds(), [one.id, two.id], 'kept while it was refused');

    // Ended, they don't hold it; one waiting on another server doesn't either.
    await setup.main.invoke(IPC.SERVER_REMOVE, page, { id: two.id });
    assert.deepEqual(savedIds(), [one.id]);
    assert.equal(setup.transfers.get(onOne).savedServer.id, one.id);
    await setup.main.invoke(IPC.TRANSFER_RETRY, page, { id: failed });
    assert.deepEqual([setup.transfers.get(failed).savedServer.id, setup.transfers.get(failed).options.maxDownloads], [one.id, 1], 'tried again: on the default, with its settings');

    const none = setUp({ settings: { servers: [], defaultServer: null }, check: FOUND });
    const nonePage = none.main.windowPage();
    const { files: [alone] } = await none.main.invoke(IPC.FILES_ADD, nonePage, [FILE]);
    const { id } = await none.main.invoke(IPC.TRANSFER_ADD_UPLOAD, nonePage, { files: [alone.handle] });
    const { server } = await none.main.invoke(IPC.SERVER_ADD, nonePage, { url: 'https://dropgate.test' });
    assert.deepEqual(none.transfers.get(id).savedServer, { id: server.id, name: 'Example Drop', host: 'dropgate.test' });
    assert.deepEqual(none.transfers.get(id).options, { lifetime: { value: 6, unit: 'hours' }, maxDownloads: 1, allowFallback: false }, 'the new server\'s settings, within its limits');
});

test('transfer:delete takes one upload main made, by its ID', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const { id } = setup.transfers.add({ owner: null, files: [], options: OPTIONS });
    await refusesAll(setup, IPC.TRANSFER_DELETE, page, [
        [], [id], [{ id: 42 }], [{ id: FILE }], [{ id: randomUUID() }], [{ id, manageToken: 'x'.repeat(43) }], [{ ids: [id] }],
    ], /Expected an upload\./);
    assert.deepEqual(await setup.main.invoke(IPC.TRANSFER_DELETE, page, { id }), {});
    assert.deepEqual(setup.work.at(-1), ['delete', id]);
});

test('transfer:start takes uploads waiting that this window made, or a share it was asked about, and checks them all first', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const other = setup.main.windowPage();
    const add = async (from) => {
        const { files: [file] } = await setup.main.invoke(IPC.FILES_ADD, from, [FILE]);
        return (await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, from, { files: [file.handle] })).id;
    };
    const mine = await add(page);
    const theirs = await add(other);
    const started = await add(page);
    setup.transfers.start(started, SERVER);
    const share = (owner) => {
        const card = setup.transfers.add({ owner: null, share: {}, server: SERVER, files: [], options: OPTIONS });
        card.ask = { owner };
        return card.id;
    };
    const asked = share(page.sender.id);
    const askedOfOther = share(other.sender.id);
    const { id: server } = setup.transfers.get(mine).savedServer;
    setup.work.length = 0;

    await refusesAll(setup, IPC.TRANSFER_START, page, [
        [], [[mine]], [{ ids: mine }], [{ ids: [] }], [{ ids: [mine, mine] }], [{ ids: [FILE] }], [{ ids: [randomUUID()] }],
        [{ ids: [mine, theirs] }], [{ ids: [started] }], [{ ids: [askedOfOther] }], [{ ids: [mine], server: 'https://elsewhere.test' }],
        [{ ids: [mine], encrypt: 'yes', server }], [{ ids: [mine], encrypt: null, server }],
        // Its word on encryption, and the saved server it's of, by its ID: both, or neither.
        [{ ids: [mine], encrypt: true }], [{ ids: [mine], server }], [{ ids: [mine], encrypt: true, server: 'https://elsewhere.test' }],
    ], /Expected uploads waiting to start\./);
    // The window's own: it says whether they're end-to-end encrypted, as it found the server.
    await refusesAll(setup, IPC.TRANSFER_START, page, [[{ ids: [mine] }], [{ ids: [mine, asked] }]], /Expected whether to encrypt\./);

    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [mine, asked], encrypt: true, server });
    assert.deepEqual(setup.work.slice(-2), [['start', mine, SERVER], ['start', asked, SERVER]]);
    assert.equal(setup.transfers.get(mine).options.encrypt, true);
    assert.equal(setup.transfers.get(asked).options.encrypt, OPTIONS.encrypt, "a share's is the share's");

    // A share asked about alone needs no word on encryption: it decided its own.
    const alone = share(page.sender.id);
    setup.transfers.get(alone).options = { ...OPTIONS, encrypt: false };
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [alone] });
    assert.equal(setup.transfers.get(alone).options.encrypt, false);

    // With no server saved, a window's own upload has nowhere to go: refused before any starts.
    const unset = setUp({ settings: { servers: [], defaultServer: null } });
    const unsetPage = unset.main.windowPage();
    const { files: [file] } = await unset.main.invoke(IPC.FILES_ADD, unsetPage, [FILE]);
    const { id } = await unset.main.invoke(IPC.TRANSFER_ADD_UPLOAD, unsetPage, { files: [file.handle] });
    await refusesAll(unset, IPC.TRANSFER_START, unsetPage, [[{ ids: [id], encrypt: false, server: randomUUID() }]], /No server\. Add one in Settings › Servers\./);
});

test('transfer:pause, transfer:resume and transfer:cancel take one upload main made, by its ID', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const { id } = setup.transfers.add({ owner: null, files: [], options: OPTIONS });
    for (const channel of [IPC.TRANSFER_PAUSE, IPC.TRANSFER_RESUME, IPC.TRANSFER_CANCEL]) {
        await refusesAll(setup, channel, page, [
            [], [id], [{ id: 42 }], [{ id: FILE }], [{ id: randomUUID() }], [{ id: id.toUpperCase() }], [{ id, extra: true }], [{ ids: [id] }],
        ], /Expected an upload\./);
    }
    await setup.main.invoke(IPC.TRANSFER_PAUSE, page, { id });
    await setup.main.invoke(IPC.TRANSFER_RESUME, page, { id });
    await setup.main.invoke(IPC.TRANSFER_CANCEL, page, { id });
    assert.deepEqual(setup.work.slice(-3), [['pause', id], ['resume', id], ['cancel', id]]);
});

test('transfers:list gives every transfer as the window draws it: names and sizes, never a path', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const { files: [file] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE]);
    const { id } = await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [file.handle] });
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [id], encrypt: true, server: setup.transfers.get(id).savedServer.id });
    setup.transfers.start(id, SERVER);
    setup.transfers.updated(id, SNAPSHOT);
    const list = await setup.main.invoke(IPC.TRANSFERS_LIST, page);
    assert.deepEqual(list, [{
        id, kind: 'upload', state: 'running', files: [{ name: 'Secret plans é.bin', size: 1000 }], status: 'uploading',
        step: SNAPSHOT.text, phase: 'chunk', percent: 33.3, fileIndex: 0, canPause: true, deadline: null, reconnecting: false, rate: null, eta: null,
        options: { lifetime: { value: 24, unit: 'hours' }, maxDownloads: 1, encrypt: true, allowFallback: false }, link: null, message: null, code: null, canDelete: false,
        server: { id: SETTINGS.defaultServer, name: 'dropgate.test', host: 'dropgate.test' }, movedFrom: null, asking: false, mode: 'standard', switched: null, putBack: false, limits: {}, share: null, signingIn: false,
    }]);
    assert.doesNotMatch(JSON.stringify(list), new RegExp(path.basename(folder)), 'no folder in what the window gets');
});

test('link:copy takes a link to the web, and upload:finished why an upload never started', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    await refusesAll(setup, IPC.LINK_COPY, page, [
        [], [42], [FILE], ['file:///etc/passwd'], ['javascript:alert(1)'], ['https://dropgate.test/a b'], [`https://dropgate.test/${'x'.repeat(9_000)}`],
        [{ link: 'https://dropgate.test/abc' }],
    ], /Expected a link\./);
    await refusesAll(setup, IPC.UPLOAD_FINISHED, page, [
        [], ['No files selected.'], [{ status: 'success', link: 'https://dropgate.test/abc' }], [{ status: 'error' }],
        [{ status: 'error', error: 42 }], [{ status: 'error', error: 'x'.repeat(1_001) }], [{ status: 'error', error: 'No files selected.', path: FILE }],
    ], /Expected why the upload never started\./);

    await setup.main.invoke(IPC.LINK_COPY, page, 'https://dropgate.test/abc#key');
    await setup.main.invoke(IPC.UPLOAD_FINISHED, page, { status: 'error', error: 'No files selected.' });
    assert.deepEqual(setup.work.slice(-2), [['copyLink', 'https://dropgate.test/abc#key'], ['failed', { status: 'error', error: 'No files selected.' }]]);
});

test('code:copy takes a code as its card shows it, and nothing else', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    await refusesAll(setup, IPC.CODE_COPY, page, [[], [42], ['ABCD1234'], ['abcd-1234'], ['ABCI-1234'], ['ABCD-12345'], [' ABCD-1234'], [{ code: 'ABCD-1234' }]], /Expected a code\./);
    await setup.main.invoke(IPC.CODE_COPY, page, 'ABCD-1234');
    assert.deepEqual(setup.work.at(-1), ['copyCode', 'ABCD-1234']);
});

test('an upload takes the other mode as it\'s added, given files, moved or given options its server can\'t take, and one switched since its Upload was pressed isn\'t started', async () => {
    const [both, hostedOnly, directOnly] = ['https://both.test', 'https://hosted.test', 'https://direct.test'].map((url) => saved({ url }));
    const setup = setUp({ settings: { servers: [both, hostedOnly, directOnly], defaultServer: directOnly.id } });
    const found = (upload, p2p) => ({ ...FOUND, serverInfo: { ...FOUND.serverInfo, capabilities: { upload: { ...FOUND.serverInfo.capabilities.upload, maxSizeMB: 1, ...upload }, p2p: { enabled: true, ...p2p } } } });
    setup.checks.set(both.id, found({}, {}));
    setup.checks.set(hostedOnly.id, found({}, { enabled: false }));
    setup.checks.set(directOnly.id, found({ enabled: false }, {}));
    const page = setup.main.windowPage();
    const { files: [small] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE]);
    const big = path.join(folder, 'Big é.bin');
    fs.writeFileSync(big, Buffer.alloc(1024 * 1024 + 1));
    const { files: [large] } = await setup.main.invoke(IPC.FILES_ADD, page, [big]);
    const { id } = await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [small.handle] });
    const now = () => [setup.transfers.get(id).mode, setup.transfers.get(id).switched];
    const set = (options) => setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id, options });
    assert.deepEqual(now(), ['direct', null], 'its server takes only direct ones');
    await set({ server: hostedOnly.id });
    assert.deepEqual(now(), ['standard', 'no-direct']);
    await set({ mode: 'direct' });
    assert.deepEqual(now(), ['standard', 'no-direct'], 'chosen where it can\'t be');
    await set({ server: both.id });
    assert.deepEqual(now(), ['standard', null]);
    await set({ allowFallback: true });
    await setup.main.invoke(IPC.TRANSFER_ADD_FILES, page, { id, files: [large.handle] });
    assert.deepEqual(now(), ['standard', null], 'over the limit, with Allow Fallback on');
    await set({ allowFallback: false });
    assert.deepEqual(now(), ['direct', 'over-limit']);
    // Put back by hand, it stays, so its own Allow Fallback can be turned on.
    await set({ mode: 'standard' });
    assert.deepEqual(now(), ['standard', null]);
    await set({ maxDownloads: 1 });
    assert.deepEqual(now(), ['standard', null]);
    // With other files it's as new.
    await set({ files: [0, 1] });
    assert.deepEqual(now(), ['standard', null], 'the same files');
    const another = path.join(folder, 'Another é.bin');
    fs.writeFileSync(another, 'More');
    const { files: [more] } = await setup.main.invoke(IPC.FILES_ADD, page, [another]);
    await setup.main.invoke(IPC.TRANSFER_ADD_FILES, page, { id, files: [more.handle] });
    assert.deepEqual(now(), ['direct', 'over-limit']);
    // Direct by hand, one press puts it back too, and a new check leaves it.
    await set({ mode: 'direct' });
    assert.deepEqual(now(), ['direct', null]);
    await set({ mode: 'standard' });
    await set({ maxDownloads: 1 });
    assert.deepEqual(now(), ['standard', null], 'chosen direct, then standard once');
    // Moved, it's as new too; but never switched with an adapter chosen, which no direct one can use, until there's none.
    setup.networkHost.chosen = true;
    await set({ server: hostedOnly.id });
    await set({ server: both.id });
    assert.deepEqual(now(), ['standard', null]);
    setup.networkHost.chosen = false;
    await setup.main.invoke(IPC.NETWORK_SET_INTERFACE, page, { name: null });
    assert.deepEqual(now(), ['direct', 'over-limit']);
    // Small ones, chosen direct and then standard by hand, are still switched once they're over it.
    await set({ files: [0] });
    await set({ mode: 'standard' });
    assert.deepEqual(now(), ['standard', null]);
    await set({ mode: 'direct' });
    await set({ mode: 'standard' });
    await setup.main.invoke(IPC.TRANSFER_ADD_FILES, page, { id, files: [large.handle] });
    assert.deepEqual(now(), ['direct', 'over-limit']);
    // The page pressed Upload on a standard one, giving its word on encryption.
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [id], encrypt: true, server: setup.transfers.get(id).savedServer.id });
    assert.equal(setup.transfers.get(id).state, 'waiting');
    assert.deepEqual(now(), ['direct', 'over-limit'], 'it waits, and still says why');
    await set({ files: [0] });
    assert.deepEqual(now(), ['direct', 'over-limit'], 'fitting again doesn\'t switch it back');
});

test('transfer:start starts the uploads still in the mode the page saw them in, and leaves one a check has just switched waiting, saying why', async () => {
    const one = saved({ url: 'https://one.test' });
    const setup = setUp({ settings: { servers: [one], defaultServer: one.id } });
    const page = setup.main.windowPage();
    const big = path.join(folder, 'Big enough é.bin');
    fs.writeFileSync(big, Buffer.alloc(1024 * 1024 + 1));
    const add = async (file) => {
        const { files: [added] } = await setup.main.invoke(IPC.FILES_ADD, page, [file]);
        return (await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [added.handle] })).id;
    };
    /** Another check of the server ends, as main keeps it: those it can't take in their mode are switched. */
    const checked = async (upload, p2p) => {
        setup.checks.set(one.id, { ...FOUND, serverInfo: { ...FOUND.serverInfo, capabilities: { upload, p2p: { enabled: p2p } } } });
        await setup.main.invoke(IPC.NETWORK_SET_INTERFACE, page, { name: null });
    };
    const start = (ids, encrypt) => setup.main.invoke(IPC.TRANSFER_START, page, { ids, ...(encrypt === undefined ? {} : { encrypt, server: one.id }) });
    const uploads = (maxSizeMB) => ({ ...FOUND.serverInfo.capabilities.upload, maxSizeMB });
    const started = () => setup.work.filter(([name]) => name === 'start').map(([, id]) => id);
    const card = (id) => { const { state, mode, switched } = setup.transfers.get(id); return [state, mode, switched]; };

    // Upload All read three as standard, and one is over the limit by the check that ended since.
    await checked(uploads(0), true);
    const [first, over, last] = [await add(FILE), await add(big), await add(FILE)];
    assert.deepEqual([first, over, last].map((id) => card(id)[1]), ['standard', 'standard', 'standard']);
    await checked(uploads(1), true);
    assert.equal(await start([first, over, last], true), null, 'its card says why');
    assert.deepEqual(started(), [first, last]);
    assert.deepEqual(card(over), ['waiting', 'direct', 'over-limit']);

    // The other way: two read as direct, and the server takes none now.
    const small = await add(FILE);
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id: small, options: { mode: 'direct' } });
    await checked(uploads(1), false);
    await start([over, small]);
    assert.deepEqual(started(), [first, last]);
    for (const id of [over, small]) assert.deepEqual(card(id), ['waiting', 'standard', 'no-direct']);

    // Uploads turned off, which is all such a server says of them: its card has no reason of its own, so the answer says it.
    await checked(uploads(0), true);
    const [plain, falls] = [await add(FILE), await add(FILE)];
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id: falls, options: { allowFallback: true } });
    await checked({ enabled: false }, true);
    assert.deepEqual(await start([plain, falls], true), { message: 'File uploads are disabled on this server.' });
    assert.deepEqual(started(), [first, last, falls], 'one that can fall back still goes');
    assert.deepEqual(card(plain), ['waiting', 'direct', null]);
});

test('the transfer window\'s channels take its own page only, an upload running there, and core\'s shapes, with safe numbers', async () => {
    const setup = setUp();
    const { main, work, host } = setup;
    const id = randomUUID();
    host.upload(id, SERVER, OPTIONS, [{ path: FILE, name: 'Secret plans é.bin', size: 1000, mtimeMs: 1 }]);
    const [win] = main.windows;
    const page = main.transferPage(win.webContents);

    // Another page in the transfer session isn't the transfer window.
    for (const channel of ENGINE_CHANNELS) {
        await refusesAll(setup, channel, main.transferPage(), [[id, SNAPSHOT]], /Not the transfer window\./);
    }
    assert.deepEqual(await main.invoke(ENGINE.READY, page), { appInfo: { name: 'Dropgate Client', version: '4.0.0' } });

    const snapshot = (change) => ({ ...SNAPSHOT, ...change });
    await refusesAll(setup, ENGINE.UPDATE, page, [[randomUUID(), SNAPSHOT], [FILE, SNAPSHOT], [42, SNAPSHOT]],
        /Expected a snapshot of an upload running\./);
    await refusesAll(setup, ENGINE.UPDATE, page, [
        [id], [id, null], [id, 'uploading'], [id, snapshot({ status: 'done' })], [id, snapshot({ processedBytes: 2 ** 53 })],
        [id, snapshot({ totalBytes: -1 })], [id, snapshot({ fileIndex: 0.5 })], [id, snapshot({ percent: 101 })], [id, snapshot({ percent: NaN })],
        [id, snapshot({ deadline: 1.5 })], [id, snapshot({ reconnecting: 'yes' })], [id, snapshot({ text: 42 })], [id, snapshot({ text: 'x'.repeat(1_001) })],
        [id, snapshot({ canPause: 'yes' })], [id, snapshot({ fileName: 'Secret plans é.bin' })], [id, snapshot({ path: FILE })],
        // A speed and an ETA come together, or not at all.
        [id, snapshot({ rate: 1024 })], [id, snapshot({ eta: '14:32' })], [id, snapshot({ rate: 1.5, eta: '14:32' })], [id, snapshot({ rate: -1, eta: '14:32' })],
        [id, snapshot({ rate: null, eta: null })], [id, snapshot({ rate: 1024, eta: 42 })], [id, snapshot({ rate: 1024, eta: 'x'.repeat(33) })],
    ], /Expected a snapshot of an upload running\./);

    await refusesAll(setup, ENGINE.PAUSE_ENDING, page, [[randomUUID(), Date.now()]], /Expected a deadline of an upload running\./);
    await refusesAll(setup, ENGINE.PAUSE_ENDING, page, [
        [id], [id, NaN], [id, 1.5], [id, 2 ** 60], [id, -1], [id, 0], [id, String(Date.now())],
    ], /Expected a deadline of an upload running\./);

    await refusesAll(setup, ENGINE.FINISHED, page, [[randomUUID(), { status: 'cancelled' }]], /Expected how an upload running finished\./);
    await refusesAll(setup, ENGINE.FINISHED, page, [
        [id], [id, { status: 'success' }], [id, { status: 'success', link: 'file:///etc/passwd' }], [id, { status: 'success', link: 42 }],
        [id, { status: 'error' }], [id, { status: 'error', message: 42 }], [id, { status: 'completed' }],
        [id, { status: 'cancelled', link: 'https://dropgate.test/abc' }], [id, { status: 'error', message: 'x', path: FILE }],
    ], /Expected how an upload running finished\./);

    const checking = host.check(SERVER);
    const [, { call }] = win.webContents.sent.find(([channel]) => channel === ENGINE.CHECK);
    await refusesAll(setup, ENGINE.ANSWER, page, [[randomUUID(), { ok: true }], ['call', { ok: true }], [FILE, { ok: true }]],
        /Expected the answer to a call\./);
    await refusesAll(setup, ENGINE.ANSWER, page, [[call], [call, 'ok'], [call, { ok: 'yes' }], [call, { ok: true, path: FILE }]],
        /Expected the answer to a call\./);

    // Nothing above reached main's callbacks, or revoked the upload's read grant.
    assert.deepEqual(work, []);
    assert.deepEqual(main.processes[0].messages.map((m) => m.type), ['port', 'grant-read']);

    // And each, well formed, goes through.
    await main.invoke(ENGINE.ANSWER, page, call, { ok: false, code: null, message: 'Unreachable.' });
    assert.deepEqual(await checking, { ok: false, code: null, message: 'Unreachable.' });
    await main.invoke(ENGINE.UPDATE, page, id, SNAPSHOT);
    await main.invoke(ENGINE.UPDATE, page, id, snapshot({ rate: 1024, eta: '14:32' }));
    await main.invoke(ENGINE.PAUSE_ENDING, page, id, 1_800_000_000_000);
    await main.invoke(ENGINE.FINISHED, page, id, { status: 'cancelled' });
    assert.deepEqual(work, [['onUpdate', id, SNAPSHOT], ['onUpdate', id, snapshot({ rate: 1024, eta: '14:32' })], ['onPauseEnding', id, 1_800_000_000_000], ['onFinished', id, { status: 'cancelled' }]]);
    assert.deepEqual(main.processes[0].messages.at(-1).type, 'revoke');

    // An upload that has ended is unknown from then on.
    await refusesAll(setup, ENGINE.UPDATE, page, [[id, SNAPSHOT]], /Expected a snapshot of an upload running\./);
    await refusesAll(setup, ENGINE.FINISHED, page, [[id, { status: 'cancelled' }]], /Expected how an upload running finished\./);
    // Its idle timer would hold the test open.
    host.close();
});

const UPLOAD_ID = 'f5aa7a2f-ce3a-4deb-b92f-2da74b6b9bae';
const SECRET = 'CPuytR72dDo2WhXGdB6x6aXlPcJu7Ec0tYvcUn5GL0k';

test('transfer:add-download takes a link to an upload, as Dropgate makes it, and main is told only where it points beside the link to pass on', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const link = `https://dropgate.test/${UPLOAD_ID}#${SECRET}`;
    await refusesAll(setup, IPC.TRANSFER_ADD_DOWNLOAD, page, [
        [], [link], [{ link: 42 }], [{ link, files: [0] }], [{ link: FILE }], [{ link: 'C:\\Users\\will\\file.bin' }], [{ link: `file:///${UPLOAD_ID}` }],
        [{ link: `ftp://dropgate.test/${UPLOAD_ID}` }], [{ link: 'javascript:alert(1)' }], [{ link: 'https://dropgate.test/' }],
        [{ link: 'https://dropgate.test/not-an-upload' }], [{ link: `https://dropgate.test/${UPLOAD_ID}/content` }], [{ link: `https://dropgate.test/b/${UPLOAD_ID}` }],
        [{ link: `https://dropgate.test/${UPLOAD_ID}?x=1#${SECRET}` }],
        [{ link: `https://user:pass@dropgate.test/${UPLOAD_ID}` }], [{ link: `https://dropgate.test/${UPLOAD_ID}#${SECRET.slice(1)}` }],
        [{ link: `https://dropgate.test/${UPLOAD_ID}#${SECRET}=` }], [{ link: `https://dropgate.test/${UPLOAD_ID}#${'x'.repeat(9_000)}` }],
        [{ link: `https://dropgate.test/${UPLOAD_ID} #${SECRET}` }],
    ], /Expected a link to an upload\./);

    await setup.main.invoke(IPC.TRANSFER_ADD_DOWNLOAD, page, { link });
    await setup.main.invoke(IPC.TRANSFER_ADD_DOWNLOAD, page, { link: `http://192.168.1.2:52443/${UPLOAD_ID.toUpperCase()}` });
    assert.deepEqual(setup.work.slice(-2), [
        ['addDownload', page.sender.id, { link, server: { url: 'https://dropgate.test', allowInsecure: false }, host: 'dropgate.test' }],
        ['addDownload', page.sender.id, { link: `http://192.168.1.2:52443/${UPLOAD_ID.toUpperCase()}`, server: { url: 'http://192.168.1.2:52443', allowInsecure: true }, host: '192.168.1.2:52443' }],
    ]);
});

/** A download of this window's, its list read, waiting. */
function waitingDownload(setup, owner, files = [{ name: 'Secret plans é.bin', size: 1000 }]) {
    const card = setup.transfers.add({ kind: 'download', owner, server: SERVER, host: 'dropgate.test', files: [], options: null, saveTo: { folder: 'default', label: 'Downloads' } });
    setup.transfers.read(card.id, { files, encrypted: true });
    return card.id;
}

test('transfer:save-to takes downloads of this window\'s not started, and the default folder or one this window chose, never a path', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const other = setup.main.windowPage();
    const mine = waitingDownload(setup, page.sender.id);
    const theirs = waitingDownload(setup, other.sender.id);
    const started = waitingDownload(setup, page.sender.id);
    setup.transfers.start(started, SERVER);
    const upload = setup.transfers.add({ owner: page.sender.id, files: [], options: OPTIONS }).id;
    setup.work.length = 0;

    await refusesAll(setup, IPC.TRANSFER_SAVE_TO, page, [
        [], [{ ids: [mine] }], [{ folder: 'default' }], [{ ids: mine, folder: 'default' }], [{ ids: [], folder: 'default' }], [{ ids: [mine, mine], folder: 'default' }],
        [{ ids: [theirs], folder: 'default' }], [{ ids: [started], folder: 'default' }], [{ ids: [upload], folder: 'default' }], [{ ids: [randomUUID()], folder: 'default' }],
        [{ ids: [mine], folder: 'default', path: folder }],
    ], /Expected downloads of this window's waiting to start\./);
    await refusesAll(setup, IPC.TRANSFER_SAVE_TO, page, [
        [{ ids: [mine], folder }], [{ ids: [mine], folder: FILE }], [{ ids: [mine], folder: randomUUID() }], [{ ids: [mine], folder: null }], [{ ids: [mine], folder: 42 }],
    ], /Expected a folder this window chose\./);

    await setup.main.invoke(IPC.TRANSFER_SAVE_TO, page, { ids: [mine], folder: CHOSEN });
    await setup.main.invoke(IPC.TRANSFER_SAVE_TO, page, { ids: [mine], folder: 'default' });
    assert.deepEqual(setup.work, [['saveTo', [mine], CHOSEN, page.sender.id], ['saveTo', [mine], 'default', page.sender.id]]);
});

test('transfer:show takes a finished download that was saved; folder:set-default a folder this window chose, or null; folder:choose and folder:default nothing', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const id = waitingDownload(setup, page.sender.id);
    await refusesAll(setup, IPC.TRANSFER_SHOW, page, [[], [id], [{ id: FILE }], [{ id: randomUUID() }], [{ id, path: FILE }]], /Expected an upload\./);
    await refusesAll(setup, IPC.TRANSFER_SHOW, page, [[{ id }]], /Expected a finished download\./);
    setup.transfers.start(id, SERVER);
    setup.transfers.saved(id, path.join(folder, 'Secret plans é.bin'));
    setup.transfers.ended(id, { status: 'success' });
    setup.work.length = 0;
    await setup.main.invoke(IPC.TRANSFER_SHOW, page, { id });
    assert.deepEqual(setup.work, [['show', id]]);

    await refusesAll(setup, IPC.FOLDER_SET_DEFAULT, page, [
        [], [CHOSEN], [{ folder }], [{ folder: FILE }], [{ folder: randomUUID() }], [{ folder: 'default' }], [{}], [{ folder: CHOSEN, path: folder }],
    ], /Expected a folder this window chose\./);
    assert.deepEqual(await setup.main.invoke(IPC.FOLDER_SET_DEFAULT, page, { folder: CHOSEN }), { path: folder, label: 'Downloads', chosen: false });
    await setup.main.invoke(IPC.FOLDER_SET_DEFAULT, page, { folder: null });
    assert.deepEqual(setup.work.slice(-2), [['setDefaultFolder', page.sender.id, CHOSEN], ['setDefaultFolder', page.sender.id, null]]);

    assert.equal(await setup.main.invoke(IPC.FOLDER_CHOOSE, page), null);
    assert.deepEqual(setup.work.at(-1), ['chooseFolder', page.sender]);
    await setup.main.invoke(IPC.FOLDER_DEFAULT, page);
    assert.deepEqual(setup.work.at(-1), ['defaultFolder']);
});

test('transfer:start takes downloads with no word on encryption, a link to several files among them', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const one = waitingDownload(setup, page.sender.id);
    const several = waitingDownload(setup, page.sender.id, [{ name: 'a.bin', size: 1 }, { name: 'b.bin', size: 2 }]);
    setup.work.length = 0;
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [one, several] });
    assert.deepEqual(setup.work, [['start', one, SERVER], ['start', several, SERVER]]);
});

test('transfer:set-options on a download takes the files it saves, in order, and whether as one ZIP: this window\'s, waiting, and nothing else', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const other = setup.main.windowPage();
    const files = [{ name: 'a.bin', size: 1 }, { name: 'b.bin', size: 2 }, { name: 'c.bin', size: 3 }];
    const mine = waitingDownload(setup, page.sender.id, files);
    const theirs = waitingDownload(setup, other.sender.id, files);
    const started = waitingDownload(setup, page.sender.id, files);
    setup.transfers.start(started, SERVER);
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [
        [{ id: theirs, options: { asZip: true } }], [{ id: started, options: { asZip: true } }], [{ id: mine }], [{ id: mine, options: {} }],
        [{ id: mine, options: { asZip: 'yes' } }], [{ id: mine, options: { files: [] } }], [{ id: mine, options: { files: [2, 0] } }],
        [{ id: mine, options: { files: [0, 0] } }], [{ id: mine, options: { files: [3] } }], [{ id: mine, options: { files: [0.5] } }],
        [{ id: mine, options: { files: [0], folder: FILE } }], [{ id: mine, options: { maxDownloads: 3 } }], [{ id: mine, options: { asZip: true }, path: FILE }],
    ], /Expected (a download|the files it saves|whether it's saved as one ZIP)/);
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id: mine, options: { files: [0, 2], asZip: true } });
    assert.deepEqual(view(setup.transfers.get(mine)).chosen, [0, 2]);
    assert.equal(view(setup.transfers.get(mine)).asZip, true);
    assert.equal(view(setup.transfers.get(mine)).inFolder, false);
    // All of them again is no choice at all; as files, a bundle is saved in a folder of its own.
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id: mine, options: { files: [0, 1, 2], asZip: false } });
    assert.equal(view(setup.transfers.get(mine)).chosen, null);
    assert.equal(view(setup.transfers.get(mine)).inFolder, true);
    // One file of several, as files: saved on its own, in no folder of its own.
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id: mine, options: { files: [1] } });
    assert.equal(view(setup.transfers.get(mine)).inFolder, false);
    assert.deepEqual(view(setup.transfers.get(started)).chosen, null, 'one started keeps its choice');
});

test('the transfer window answers a metadata read with a list of files or why not, and finishes a download with no link', async () => {
    const setup = setUp();
    const { main, work, host } = setup;
    const id = randomUUID();
    const reading = host.metadata(id, `https://dropgate.test/${UPLOAD_ID}#${SECRET}`);
    const [win] = main.windows;
    const page = main.transferPage(win.webContents);
    // Not sent until its page is ready; then the link goes, with the call.
    assert.equal(win.webContents.sent.find(([channel]) => channel === ENGINE.METADATA), undefined);
    await main.invoke(ENGINE.READY, page);
    const [, { call, link }] = win.webContents.sent.find(([channel]) => channel === ENGINE.METADATA);
    assert.equal(link, `https://dropgate.test/${UPLOAD_ID}#${SECRET}`);

    const file = { name: 'Secret plans é.bin', size: 1000 };
    await refusesAll(setup, ENGINE.ANSWER, page, [
        [call, {}], [call, { files: [], encrypted: true }], [call, { files: [file] }], [call, { files: [file], encrypted: 'yes' }],
        [call, { files: [{ name: '', size: 1 }], encrypted: true }], [call, { files: [{ name: 'x'.repeat(256), size: 1 }], encrypted: true }],
        [call, { files: [{ name: 'a', size: -1 }], encrypted: true }], [call, { files: [{ name: 'a', size: 1, path: FILE }], encrypted: true }],
        [call, { files: [file], encrypted: true, link: 'https://dropgate.test/' }], [call, { message: 42 }],
    ], /Expected the answer to a call\./);
    await main.invoke(ENGINE.ANSWER, page, call, { files: [file], encrypted: true });
    assert.deepEqual(await reading, { files: [file], encrypted: true });
    assert.equal(host.holds(id), true, 'the transfer window holds its link');

    // Its download: the folder to the file service as an output, the output alone to the transfer window.
    host.download(id, folder);
    const grant = main.processes[0].messages.find((m) => m.type === 'grant-output');
    assert.deepEqual(Object.keys(grant).sort(), ['folder', 'output', 'shape', 'type']);
    assert.equal(grant.folder, folder);
    const [, download] = win.webContents.sent.find(([channel]) => channel === ENGINE.DOWNLOAD);
    assert.deepEqual(download, { id, output: grant.output, asZip: false });
    await refusesAll(setup, ENGINE.FINISHED, page, [[id, { status: 'success', link: `https://dropgate.test/${UPLOAD_ID}` }]], /Expected how an upload running finished\./);
    await main.invoke(ENGINE.FINISHED, page, id, { status: 'success' });
    assert.deepEqual(work.at(-1), ['onFinished', id, { status: 'success' }]);
    assert.deepEqual(main.processes[0].messages.at(-1), { type: 'revoke', output: grant.output });

    // A link that couldn't be read is kept by no one.
    const unread = randomUUID();
    const failing = host.metadata(unread, `https://dropgate.test/${UPLOAD_ID}`);
    const [, second] = win.webContents.sent.filter(([channel]) => channel === ENGINE.METADATA).at(-1);
    await main.invoke(ENGINE.ANSWER, page, second.call, { message: 'The upload wasn\'t found. It may have expired.' });
    assert.deepEqual(await failing, { message: 'The upload wasn\'t found. It may have expired.' });
    assert.equal(host.holds(unread), false);
    host.forget(id);
    host.close();
});

test('a bundle\'s download: its files chosen go to the transfer window by index, and its folder to the file service as files (how many) or one ZIP', async () => {
    const setup = setUp();
    const { main, host } = setup;
    const [asFiles, asZip, oneOfThem] = [randomUUID(), randomUUID(), randomUUID()];
    const reads = [asFiles, asZip, oneOfThem].map((id) => host.metadata(id, `https://dropgate.test/${UPLOAD_ID}#${SECRET}`));
    const [win] = main.windows;
    const page = main.transferPage(win.webContents);
    await main.invoke(ENGINE.READY, page);
    const files = [{ name: 'a.bin', size: 1 }, { name: 'b.bin', size: 2 }, { name: 'c.bin', size: 3 }];
    for (const [, { call }] of win.webContents.sent.filter(([channel]) => channel === ENGINE.METADATA)) await main.invoke(ENGINE.ANSWER, page, call, { files, encrypted: true });
    await Promise.all(reads);

    host.download(asFiles, folder, { files: null, asZip: false }, 3);
    host.download(asZip, folder, { files: [0, 2], asZip: true }, 3);
    host.download(oneOfThem, folder, { files: [1], asZip: false }, 3);
    const grants = main.processes[0].messages.filter((m) => m.type === 'grant-output');
    const sent = win.webContents.sent.filter(([channel]) => channel === ENGINE.DOWNLOAD).map(([, download]) => download);
    assert.deepEqual(grants.map(({ shape, count }) => ({ shape, count })), [{ shape: 'files', count: 3 }, { shape: 'zip', count: undefined }, { shape: 'file', count: undefined }]);
    assert.deepEqual(grants[1].count === undefined && Object.keys(grants[1]).sort(), ['folder', 'output', 'shape', 'type'], 'a ZIP has no count');
    assert.deepEqual(sent, [
        { id: asFiles, output: grants[0].output, asZip: false },
        { id: asZip, output: grants[1].output, files: [0, 2], asZip: true },
        { id: oneOfThem, output: grants[2].output, files: [1], asZip: false },
    ]);
    for (const id of [asFiles, asZip, oneOfThem]) await main.invoke(ENGINE.FINISHED, page, id, { status: 'cancelled' });
    host.close();
});

test('where a download landed is taken from the file service for an output main granted, as an absolute path', () => {
    const { savedOf } = require('../src/core/payloads.js');
    const output = randomUUID();
    const granted = (o) => o === output;
    const where = path.join(folder, 'Secret plans é.bin');
    for (const message of [null, { type: 'saved', output }, { type: 'saved', output: randomUUID(), path: where }, { type: 'saved', output, path: 'relative.bin' },
        { type: 'saved', output, path: `${where}\0` }, { type: 'saved', output, path: where, name: 'Secret plans é.bin' }, { type: 'grant-output', output, path: where }]) {
        assert.throws(() => savedOf(message, granted), /Expected where a download was saved\./, JSON.stringify(message));
    }
    assert.deepEqual(savedOf({ type: 'saved', output, path: where }, granted), { output, path: where });
});

test('the page\'s settings changes go through the kit: never the saved servers or the downloads folder, transfers at once from 1 to 6, and main hears each', () => {
    const { MAIN_ONLY_SETTINGS, SETTINGS_CHECKS, SETTINGS_DEFAULTS } = require('../src/constants.js');
    const { DIRECT_CHECKS } = require('../src/core/direct-settings.js');
    // main.js gives the kit both, and hears each change; the kit's own store, run with them here, does the refusing.
    const source = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
    assert.match(source, /mainOnly: \[\.\.\.MAIN_ONLY_SETTINGS\],\s+checks: \{ \.\.\.SETTINGS_CHECKS, \.\.\.DIRECT_CHECKS \},/);
    assert.match(source, /kit\.settings\.onChange\(\(changes\) => \{\s+if \(Object\.hasOwn\(changes, 'transfersAtOnce'\)\) transfers\.setAtOnce\(atOnceSetting\(\)\);/);
    const kitStore = require(path.join(path.dirname(require.resolve('@diamonddigitaldev/electron-kit/package.json')), 'main', 'store.js'));
    const file = new Map();
    const settings = kitStore.createSettings({
        defaults: SETTINGS_DEFAULTS, mainOnly: [...MAIN_ONLY_SETTINGS], checks: { ...SETTINGS_CHECKS, ...DIRECT_CHECKS },
        open: () => ({ get: (key) => structuredClone(file.get(key)), set: (key, value) => file.set(key, structuredClone(value)), delete: (key) => file.delete(key) }),
    });
    const stored = () => structuredClone(file.get(kitStore.STORE_KEY));
    for (const [bad, message] of [
        [{ downloadFolder: folder }, /"downloadFolder" can't be changed from the page\./], [{ downloadFolder: null }, /"downloadFolder" can't be changed from the page\./],
        [{ servers: [] }, /"servers" can't be changed from the page\./], [{ defaultServer: randomUUID() }, /"defaultServer" can't be changed from the page\./],
        [{ navCollapsed: true, downloadFolder: folder }, /"downloadFolder" can't be changed from the page\./],
        [{ transfersAtOnce: 0 }, /"transfersAtOnce" doesn't take that value\./], [{ transfersAtOnce: 7 }, /"transfersAtOnce" doesn't take that value\./],
        ...[59_000, 604_801_000, 60_500, -1].map((ms) => [{ directPauseLimitMs: ms }, /"directPauseLimitMs" doesn't take that value\./]),
        ...[0, 9_000, 3_601_000, 10_500].map((ms) => [{ directReconnectMs: ms }, /"directReconnectMs" doesn't take that value\./]),
        [{ directPauseLimitMs: null }, /"directPauseLimitMs" takes a number\./], [{ directStun: 'no' }, /"directStun" takes/],
        [{ transfersAtOnce: 2.5 }, /"transfersAtOnce" doesn't take that value\./], [{ transfersAtOnce: '3' }, /"transfersAtOnce" takes a number\./],
        [null, /an object of settings/], [[], /an object of settings/],
    ]) {
        assert.throws(() => settings.set(bad, { from: 'page' }), message, JSON.stringify(bad));
    }
    assert.equal(stored(), undefined, 'nothing refused was stored');
    assert.equal(settings.set({ transfersAtOnce: 5, navCollapsed: true }, { from: 'page' }).transfersAtOnce, 5);
    // Main changes its own; the range holds for main too.
    assert.equal(settings.set({ downloadFolder: folder }).downloadFolder, folder);
    assert.throws(() => settings.set({ transfersAtOnce: 9 }), /doesn't take that value/);
    assert.deepEqual([stored().transfersAtOnce, stored().navCollapsed, stored().downloadFolder], [5, true, folder]);
    for (const n of [1, 6]) assert.equal(SETTINGS_CHECKS.transfersAtOnce(n), true);
});

const INVITE = 'i'.repeat(43);
const ITEM = 'a'.repeat(22);

test('account:redeem takes a saved server and an invite, as a link, a path or its secret; the answer gives the number once, never the token or the invite', async () => {
    const [one, plain] = pair();
    const setup = setUp({ settings: { servers: [one, plain], defaultServer: one.id }, answers: { redeem: { number: NUMBER, ...signInOf() } } });
    const page = setup.main.windowPage();
    await refusesAll(setup, IPC.ACCOUNT_REDEEM, page, [
        [], [INVITE], [{ id: one.id }], [{ id: randomUUID(), invite: INVITE }], [{ id: one.id, invite: 5 }], [{ id: one.id, invite: 'i'.repeat(42) }], [{ id: one.id, invite: `${one.url}/invite?${INVITE}` }],
        [{ id: one.id, invite: INVITE, plainHttpAccepted: false }], [{ id: one.id, invite: INVITE, url: one.url }],
    ], /^Error: Expected a saved server, and an invite\.$/);
    await assert.rejects(setup.main.invoke(IPC.ACCOUNT_REDEEM, page, { id: plain.id, invite: INVITE }), (error) => /plain HTTP/.test(error.message) && !error.message.includes(INVITE));
    assert.deepEqual(setup.calls, []);

    for (const invite of [`${one.url}/invite#${INVITE}`, `/invite#${INVITE}`, INVITE]) {
        const answer = await setup.main.invoke(IPC.ACCOUNT_REDEEM, page, { id: one.id, invite });
        assert.deepEqual([answer.number, answer.signIns], [NUMBER, { [one.id]: { role: 'user', name: 'Will' } }]);
        assert.doesNotMatch(JSON.stringify(answer), /token-one|iiii/);
        assert.equal(setup.calls.findLast(([action]) => action === 'redeem')[2].invite, invite);
        await setup.main.invoke(IPC.ACCOUNT_SIGN_OUT, page, { id: one.id });
    }
    assert.doesNotMatch(JSON.stringify(setup.stored()), /iiii/);
    await setup.main.invoke(IPC.ACCOUNT_REDEEM, page, { id: plain.id, invite: INVITE, plainHttpAccepted: true });
});

test('server:add with an invite saves the server only once it is redeemed there, and never the invite', async () => {
    const setup = setUp({ settings: { servers: [], defaultServer: null }, check: FOUND, answers: { redeem: { message: 'This invite is invalid. Ask for a new one.', code: 'INVITE_INVALID' } } });
    const page = setup.main.windowPage();
    await refusesAll(setup, IPC.SERVER_ADD, page, [
        [{ url: 'https://dropgate.test', invite: 'short' }], [{ url: 'https://dropgate.test', invite: null }], [{ url: 'https://dropgate.test', invite: `/invite#${INVITE}` }], [{ invite: INVITE }],
    ], /Expected a server address\./);

    const refused = await setup.main.invoke(IPC.SERVER_ADD, page, { url: 'https://dropgate.test', invite: INVITE });
    assert.deepEqual([refused.server, refused.number, refused.refused.code, refused.servers], [undefined, undefined, 'INVITE_INVALID', []]);
    assert.deepEqual(setup.stored(), { servers: [], defaultServer: null });

    setup.answers.redeem = { number: NUMBER, ...signInOf() };
    const added = await setup.main.invoke(IPC.SERVER_ADD, page, { url: 'https://dropgate.test', invite: INVITE });
    assert.deepEqual([added.number, added.server.url, added.signIns], [NUMBER, 'https://dropgate.test', { [added.server.id]: { role: 'user', name: 'Will' } }]);
    assert.doesNotMatch(JSON.stringify([added, setup.stored()]), /iiii|token-one/);
    assert.deepEqual(setup.calls.map(([action, url, sent]) => [action, url, sent]), Array(2).fill(['redeem', 'https://dropgate.test', { invite: INVITE }]));
    assert.doesNotMatch(JSON.stringify(setup.work), /iiii/, 'the check is asked with the address alone');
});

test('server:add with an invite uses none once the page that asked has gone: nobody would see the number', async () => {
    let answer;
    const setup = setUp({ settings: { servers: [], defaultServer: null }, check: new Promise((resolve) => { answer = resolve; }), answers: { redeem: { number: NUMBER, ...signInOf() } } });
    const adding = setup.main.invoke(IPC.SERVER_ADD, setup.main.windowPage(), { url: 'https://dropgate.test', invite: INVITE });
    setup.accounts.windowReady(1);
    answer(FOUND);
    const { refused, number, servers } = await adding;
    assert.deepEqual([refused.message, number, servers], ['The window was reloaded.', undefined, []]);
    assert.deepEqual(setup.calls, []);
});

test('Manage Accounts\' channels take a saved server, and IDs and changes of the right kind; each answers what the server gave, with the list', async () => {
    const [one] = pair();
    const account = { id: ITEM, role: 'user', name: 'Sam', disabled: false, you: false };
    const invite = { id: ITEM, link: `${one.url}/invite#${INVITE}`, expiresAt: 5 };
    const setup = setUp({ settings: savedAsDefault(one), answers: { accounts: { accounts: [account], invites: [] }, invite, change: account } });
    setup.signIns.set(one.url, signInOf({ role: 'admin' }));
    const page = setup.main.windowPage();
    const { id } = one;
    await refusesAll(setup, IPC.ACCOUNTS_LIST, page, [[], [id], [{ id: randomUUID() }], [{ id, token: 'token-one' }]], /Expected a saved server\./);
    await refusesAll(setup, IPC.ACCOUNTS_INVITE, page, [
        [], [{ id }], [{ id: randomUUID(), role: 'user', name: null }], [{ id, role: 'owner', name: null }], [{ id, role: 'user', name: '' }], [{ id, role: 'user', name: 'x'.repeat(257) }], [{ id, role: 'user' }],
    ], /Expected a saved server, and who to invite\./);
    await refusesAll(setup, IPC.ACCOUNTS_WITHDRAW, page, [[], [{ id }], [{ id, invite: '../accounts' }], [{ id: randomUUID(), invite: ITEM }]], /Expected a saved server, and an invite\./);
    await refusesAll(setup, IPC.ACCOUNTS_CHANGE, page, [
        [], [{ id, account: ITEM }], [{ id, account: ITEM, changes: {} }], [{ id, account: 'x', changes: { name: 'A' } }], [{ id: randomUUID(), account: ITEM, changes: { name: 'A' } }],
        [{ id, account: ITEM, changes: { disabled: 'yes' } }], [{ id, account: ITEM, changes: { role: 'owner' } }], [{ id, account: ITEM, changes: { token: 'x' } }],
    ], /Expected a saved server, and what changes of an account\./);
    await refusesAll(setup, IPC.ACCOUNTS_REMOVE, page, [[], [{ id, account: ITEM }], [{ id, account: 'x', you: false }], [{ id, account: ITEM, you: 'yes' }], [{ id: randomUUID(), account: ITEM, you: false }]], /Expected a saved server, and an account\./);
    assert.deepEqual(setup.calls, []);

    const ask = (channel, request) => setup.main.invoke(channel, page, { id, ...request });
    assert.deepEqual((await ask(IPC.ACCOUNTS_LIST)).accounts, [account]);
    assert.deepEqual((await ask(IPC.ACCOUNTS_INVITE, { role: 'admin', name: null })).invite, invite);
    assert.deepEqual((await ask(IPC.ACCOUNTS_CHANGE, { account: ITEM, changes: { name: null, disabled: true } })).account, account);
    assert.equal((await ask(IPC.ACCOUNTS_WITHDRAW, { invite: ITEM })).message, undefined);
    assert.deepEqual((await ask(IPC.ACCOUNTS_REMOVE, { account: ITEM, you: true })).signIns, {});
    assert.deepEqual(setup.calls.map(([action]) => action), ['accounts', 'invite', 'change', 'withdraw', 'remove']);
    const ended = await ask(IPC.ACCOUNTS_LIST);
    assert.deepEqual([ended.ended, ended.accounts], [true, undefined]);
});

const DIRECT_LINK = `https://dropgate.test/p2p#${SECRET}`;

test('a direct transfer\'s link goes to main as a download\'s does, said to be direct, and only as Dropgate makes it', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    await refusesAll(setup, IPC.TRANSFER_ADD_DOWNLOAD, page, [
        [{ link: 'https://dropgate.test/p2p' }], [{ link: `https://dropgate.test/P2P#${SECRET}` }], [{ link: `https://dropgate.test/p2p/#${SECRET}` }],
        [{ link: `https://dropgate.test/p2p?x=1#${SECRET}` }], [{ link: `https://user@dropgate.test/p2p#${SECRET}` }], [{ link: `${DIRECT_LINK}=` }],
        [{ link: 'https://dropgate.test/p2p#ABCD-1234' }], [{ link: DIRECT_LINK, direct: true }],
    ], /Expected a link to an upload\./);
    await setup.main.invoke(IPC.TRANSFER_ADD_DOWNLOAD, page, { link: DIRECT_LINK });
    assert.deepEqual(setup.work.at(-1), ['addDownload', page.sender.id, { link: DIRECT_LINK, server: SERVER, host: 'dropgate.test', direct: true }]);
});

test('Retry on a direct download connects again at once, and on an uploaded one waits for Download', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const add = (direct) => setup.transfers.add({ kind: 'download', direct, owner: page.sender.id, server: SERVER, host: 'dropgate.test', files: [], options: null }).id;
    const [straight, hosted] = [add(true), add(false)];
    setup.transfers.read(hosted, { files: [{ name: 'a.bin', size: 1 }], encrypted: true });
    for (const id of [straight, hosted]) setup.transfers.ended(id, { status: 'error', error: 'No.' });
    const before = setup.work.length;
    await setup.main.invoke(IPC.TRANSFER_RETRY, page, { id: hosted });
    assert.deepEqual([setup.transfers.get(hosted).state, setup.work.slice(before)], ['waiting', []]);
    await setup.main.invoke(IPC.TRANSFER_RETRY, page, { id: straight });
    assert.deepEqual(setup.work.slice(before), [['start', straight, SERVER]]);
});

test('transfer:connect-code takes a code on a saved server, transfer:cancel-code nothing, and transfer:decline files offered to this window', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const server = SETTINGS.defaultServer;
    await refusesAll(setup, IPC.TRANSFER_CONNECT_CODE, page, [
        [], ['ABCD-1234'], [{ code: 'ABCD-1234' }], [{ server }], [{ server: randomUUID(), code: 'ABCD-1234' }], [{ server: SERVER.url, code: 'ABCD-1234' }],
        [{ server, code: 1234 }], [{ server, code: 'ABCD1' }], [{ server, code: 'ABCI-1234' }], [{ server, code: 'ABCD-12345' }], [{ server, code: DIRECT_LINK }],
        [{ server, code: 'ABCD-1234', id: randomUUID() }],
    ], /Expected a saved server, and a code\./);
    for (const code of ['ABCD-1234', 'abcd1234']) {
        await setup.main.invoke(IPC.TRANSFER_CONNECT_CODE, page, { server, code });
        assert.deepEqual(setup.work.at(-1), ['connectByCode', page.sender.id, { server: SERVER, host: 'dropgate.test', code }]);
    }
    await refusesAll(setup, IPC.TRANSFER_CANCEL_CODE, page, [['ABCD-1234'], [null], [{}]], /Expected nothing\./);
    await setup.main.invoke(IPC.TRANSFER_CANCEL_CODE, page);
    assert.deepEqual(setup.work.at(-1), ['cancelCode', page.sender.id]);

    const add = (fields) => setup.transfers.add({ kind: 'download', direct: true, owner: page.sender.id, server: SERVER, host: 'dropgate.test', files: [], options: null, ...fields }).id;
    const files = [{ name: 'a.bin', size: 1 }];
    const waiting = add({});
    const theirs = add({ owner: 999, offered: true, files });
    const mine = add({ offered: true, files });
    await refusesAll(setup, IPC.TRANSFER_DECLINE, page, [[], [mine], [{ ids: [mine] }], [{ id: waiting }], [{ id: theirs }], [{ id: randomUUID() }], [{ id: mine, why: 'x' }]], /Expected files offered to this window\./);
    await setup.main.invoke(IPC.TRANSFER_DECLINE, page, { id: mine });
    assert.deepEqual(setup.work.at(-1), ['decline', mine]);

    // Its choices, and Download, are this window's until it's accepted: while it connects too.
    const connecting = add({});
    setup.transfers.get(connecting).state = 'sharing';
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id: connecting, options: { asZip: true } });
    assert.equal(setup.transfers.get(connecting).asZip, true);
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [[{ id: theirs, options: { asZip: true } }]], /Expected a download of this window's waiting to start\./);
    await setup.main.invoke(IPC.TRANSFER_SAVE_TO, page, { ids: [mine], folder: 'default' });
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id: mine, options: { asZip: true } });
    assert.equal(setup.transfers.get(mine).asZip, true);
    await refusesAll(setup, IPC.TRANSFER_START, page, [[{ ids: [theirs] }]], /Expected uploads waiting to start\./);
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [mine] });
    assert.deepEqual(setup.work.at(-1), ['start', mine, SERVER]);
    setup.transfers.accept(mine);
    await refusesAll(setup, IPC.TRANSFER_DECLINE, page, [[{ id: mine }]], /Expected files offered to this window\./);
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [[{ id: mine, options: { asZip: false } }]], /Expected a download of this window's waiting to start\./);
    await refusesAll(setup, IPC.TRANSFER_START, page, [[{ ids: [mine] }]], /Expected uploads waiting to start\./);
});

test('an upload in direct mode starts with no word on encryption, on its saved server, and never moves to another', async () => {
    const setup = setUp();
    const page = setup.main.windowPage();
    const { files: [file] } = await setup.main.invoke(IPC.FILES_ADD, page, [FILE]);
    const { id } = await setup.main.invoke(IPC.TRANSFER_ADD_UPLOAD, page, { files: [file.handle] });
    await refusesAll(setup, IPC.TRANSFER_SET_OPTIONS, page, [[{ id, options: { mode: 'p2p' } }], [{ id, options: { mode: null } }], [{ id, options: { mode: true } }]], /Expected how it goes\./);
    await setup.main.invoke(IPC.TRANSFER_SET_OPTIONS, page, { id, options: { mode: 'direct', allowFallback: true } });
    assert.equal(setup.transfers.get(id).mode, 'direct');
    // A server that can't take a hosted upload says nothing of a direct one here: core asks it.
    setup.checks.set(SETTINGS.defaultServer, { ok: false, code: 'SERVER_UNREACHABLE', message: 'Unreachable.' });
    await setup.main.invoke(IPC.TRANSFER_START, page, { ids: [id] });
    assert.deepEqual(setup.work.at(-1), ['start', id, SERVER]);
    assert.equal(setup.transfers.get(id).fallFrom, undefined);
});

const DIRECT_SNAPSHOT = {
    status: 'transferring', text: 'Sending file 1 of 1…', percent: 33.3, processedBytes: 333, totalBytes: 1000, fileIndex: 0, totalFiles: 1, canPause: true, deadline: null, pausedBy: null, stalled: false, peerAway: false,
};
const SHARE = { link: DIRECT_LINK, code: 'ABCD-1234', codeState: 'ready', lastTry: null };

test('a direct send\'s messages are checked both ways: its own snapshot, what it gives out apart from it, its own sign-in and its own outcome', async () => {
    const setup = setUp();
    const { main, work, host } = setup;
    const id = randomUUID();
    const hosted = randomUUID();
    const file = { path: FILE, name: 'Secret plans é.bin', size: 1000, mtimeMs: 1 };
    host.directSend(id, SERVER, { pauseLimitMs: 60_000 }, [file]);
    host.upload(hosted, SERVER, OPTIONS, [file]);
    const { webContents } = main.windows[0];
    const page = main.transferPage(webContents);
    await main.invoke(ENGINE.READY, page);

    // What it's sent: a grant for each file, never its path.
    const [, sent] = webContents.sent.find(([channel]) => channel === ENGINE.DIRECT_SEND);
    assert.deepEqual(sent, { id, server: SERVER, direct: { pauseLimitMs: 60_000 }, files: [{ handle: sent.files[0].handle, name: file.name, size: 1000 }] });
    assert.doesNotMatch(JSON.stringify(sent), new RegExp(path.basename(folder)));

    const snapshot = (change) => ({ ...DIRECT_SNAPSHOT, ...change });
    await refusesAll(setup, ENGINE.UPDATE, page, [
        [id, SNAPSHOT], [hosted, DIRECT_SNAPSHOT], [id, snapshot({ status: 'uploading' })], [id, snapshot({ status: 'elsewhere' })], [id, snapshot({ pausedBy: 'them' })], [id, snapshot({ stalled: 1 })],
        [id, snapshot({ peerAway: null })], [id, snapshot({ link: DIRECT_LINK })], [id, snapshot({ code: 'ready' })], [id, snapshot({ phase: 'chunk' })], [id, snapshot({ reconnecting: true })], [id, snapshot({ path: FILE })],
    ], /Expected a snapshot of an upload running\./);
    const share = (change) => ({ ...SHARE, ...change });
    await refusesAll(setup, ENGINE.DIRECT_SHARE, page, [
        [], [id], [id, undefined], [id, DIRECT_LINK], [randomUUID(), SHARE], [hosted, SHARE], [id, share({ link: `https://dropgate.test/${UPLOAD_ID}#${SECRET}` })], [id, share({ link: null })],
        [id, share({ code: 'abcd-1234' })], [id, share({ code: 'ABCD1234' })], [id, share({ code: null })], [id, share({ codeState: 'off' })], [id, share({ codeState: 'gone', code: null })],
        [id, share({ lastTry: 'near' })], [id, share({ address: '192.0.2.1' })], [id, { link: DIRECT_LINK }],
    ], /Expected what a direct send running gives out\./);
    const asked = { id, operation: 'direct.send', reason: 'required', begun: false };
    await refusesAll(setup, ENGINE.CREDENTIAL, page, [[{ ...asked, operation: 'hosted.upload' }], [{ ...asked, id: hosted }], [{ ...asked, operation: 'direct.receive' }]], /Expected what a sign-in is for\./);
    await refusesAll(setup, ENGINE.FINISHED, page, [
        [id, { status: 'success' }], [id, { status: 'success', link: DIRECT_LINK }], [id, { status: 'success', assurance: 'probably' }], [hosted, { status: 'success', assurance: 'saved' }],
        [id, { status: 'cancelled', by: 'self', declined: false }], [id, { status: 'cancelled', by: 'peer' }], [id, { status: 'cancelled', by: 'peer', declined: 'yes' }], [hosted, { status: 'cancelled', by: 'peer', declined: true }],
        [id, { status: 'cancelled', declined: true }],
    ], /Expected how an upload running finished\./);
    assert.deepEqual(work, []);

    assert.deepEqual(await main.invoke(ENGINE.CREDENTIAL, page, asked), { token: 'token-one' });
    for (const given of [SHARE, share({ code: null, codeState: 'unavailable', lastTry: 'failed' }), share({ code: null, codeState: 'off' }), null]) {
        await main.invoke(ENGINE.DIRECT_SHARE, page, id, given);
        assert.deepEqual(work.at(-1), ['onShare', id, given]);
    }
    for (const status of ['waiting', 'connecting', 'offered', 'transferring', 'paused', 'reconnecting', 'finalising', 'completed', 'cancelled', 'failed']) await main.invoke(ENGINE.UPDATE, page, id, snapshot({ status }));
    await main.invoke(ENGINE.UPDATE, page, id, snapshot({ pausedBy: 'both', rate: 1024, eta: '14:32' }));
    await main.invoke(ENGINE.FINISHED, page, id, { status: 'success', assurance: 'handed-off' });
    assert.deepEqual(work.at(-1), ['onFinished', id, { status: 'success', assurance: 'handed-off' }]);
    await main.invoke(ENGINE.FINISHED, page, hosted, { status: 'cancelled' });
    assert.equal(host.keeping, false, 'nothing is left on a server to delete');
    await host.close();
});

test('quitting straight after a hosted transfer is cancelled still asks the transfer window, whose request telling its server may be going', async () => {
    const setup = setUp();
    const { main, host } = setup;
    const page = main.transferPage(null);
    const id = randomUUID();
    host.upload(id, SERVER, OPTIONS, [{ path: FILE, name: 'Secret plans é.bin', size: 1000, mtimeMs: 1 }]);
    const { webContents } = main.windows[0];
    await main.invoke(ENGINE.READY, { ...page, sender: webContents });
    await main.invoke(ENGINE.FINISHED, { ...page, sender: webContents }, id, { status: 'cancelled' });
    assert.equal(host.busy, true);
    const quit = host.quit();
    const asked = webContents.sent.findLast(([channel]) => channel === ENGINE.QUIT);
    assert.ok(asked, 'the transfer window is asked');
    await main.invoke(ENGINE.ANSWER, { ...page, sender: webContents }, asked[1].call, {});
    await quit;
    assert.equal(host.busy, false);
    await host.close();
});

test('a quit the transfer window has not answered in time leaves it to be asked again; answered, it is not', async (t) => {
    // From the start: the timer that closes the idle transfer window would otherwise be a real one, and hold the test open.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { main, host } = setUp();
    const page = main.transferPage(null);
    const id = randomUUID();
    host.upload(id, SERVER, OPTIONS, [{ path: FILE, name: 'Secret plans é.bin', size: 1000, mtimeMs: 1 }]);
    const { webContents } = main.windows[0];
    const from = { ...page, sender: webContents };
    await main.invoke(ENGINE.READY, from);
    await main.invoke(ENGINE.FINISHED, from, id, { status: 'cancelled' });
    const asked = () => webContents.sent.filter(([channel]) => channel === ENGINE.QUIT);

    const late = host.quit();
    t.mock.timers.tick(TRANSFERS.QUIT_WAIT_MS);
    await late;
    assert.equal(asked().length, 1);
    assert.equal(host.busy, true, 'its server may still be untold');

    const again = host.quit();
    assert.equal(asked().length, 2, 'the next quit asks again');
    await main.invoke(ENGINE.ANSWER, from, asked()[1][1].call, {});
    await again;
    assert.equal(host.busy, false);
    await host.quit();
    assert.equal(asked().length, 2, 'every server told, nothing more is asked');
    t.mock.timers.reset();
    await host.close();
});

test('a direct receive\'s messages are checked both ways: its link kept there until it connects, a code passed on once, the offer, and the output', async () => {
    const setup = setUp();
    const { main, work, host } = setup;
    const id = randomUUID();
    host.keepLink(id, DIRECT_LINK);
    const { webContents } = main.windows[0];
    const page = main.transferPage(webContents);
    await main.invoke(ENGINE.READY, page);
    const sent = (channel) => webContents.sent.findLast(([name]) => name === channel)?.[1];
    assert.deepEqual(sent(ENGINE.DIRECT_LINK), { id, link: DIRECT_LINK });
    await assert.rejects(host.directConnect(randomUUID(), {}), /Paste the link again\./, 'a link that was never handed over');

    // An offer or an end that can't be read fails its connecting: nothing waits on it for good.
    const files = [{ name: 'a.bin', size: 1 }, { name: 'b.bin', size: 2 }];
    for (const unread of [
        undefined, {}, { files: [] }, { files, link: DIRECT_LINK }, { files, encrypted: true }, { files: [{ name: 'a.bin', size: -1 }] }, { files: [{ ...files[0], path: FILE }] },
        { message: 'No.' }, { status: 'success', assurance: 'saved' }, { status: 'error' }, { status: 'cancelled', by: 'someone', declined: false },
    ]) {
        const trying = host.directConnect(randomUUID(), {}, { server: SERVER, code: 'ABCD-1234' });
        await refusesAll(setup, ENGINE.ANSWER, page, [[sent(ENGINE.DIRECT_CONNECT).call, unread]], /Expected (the answer to a call|how an upload running finished)\./);
        assert.equal((await trying).status, 'error', JSON.stringify(unread));
        assert.deepEqual(sent(ENGINE.CANCEL), { id: sent(ENGINE.DIRECT_CONNECT).id }, 'what it was at is stopped');
    }

    const connecting = host.directConnect(id, {});
    const { call, ...asked } = sent(ENGINE.DIRECT_CONNECT);
    assert.deepEqual(asked, { id, direct: {} }, 'the link is there already');
    await main.invoke(ENGINE.ANSWER, page, call, { files });
    assert.deepEqual(await connecting, { files });
    assert.equal(host.keeping, false, 'connected, its link is spent');
    await refusesAll(setup, ENGINE.DIRECT_SHARE, page, [[id, SHARE], [id, null]], /Expected what a direct send running gives out\./);
    await refusesAll(setup, ENGINE.CREDENTIAL, page, [[{ id, operation: 'direct.send', reason: 'required', begun: false }]], /Expected what a sign-in is for\./);

    host.directAccept(id, folder, true, 2);
    const { output, ...accepted } = sent(ENGINE.DIRECT_ACCEPT);
    assert.deepEqual(accepted, { id, asZip: true });
    assert.deepEqual(main.processes[0].messages.at(-1), { type: 'grant-output', output, folder, shape: 'zip' });
    assert.throws(() => host.directAccept(id, folder, false, 2), /Expected files offered\./, 'once');
    await main.invoke(ENGINE.FINISHED, page, id, { status: 'success', assurance: 'saved' });
    assert.deepEqual(work.at(-1), ['onFinished', id, { status: 'success', assurance: 'saved' }]);

    // By a code, which ends without an offer: the answer is all that's told of it.
    const byCode = randomUUID();
    const trying = host.directConnect(byCode, {}, { server: SERVER, code: 'ABCD-1234' });
    const { call: second, ...withCode } = sent(ENGINE.DIRECT_CONNECT);
    assert.deepEqual(withCode, { id: byCode, direct: {}, server: SERVER, code: 'ABCD-1234' });
    await main.invoke(ENGINE.ANSWER, page, second, { status: 'error', message: "That code didn't work.", code: 'CODE_REJECTED' });
    assert.deepEqual(await trying, { status: 'error', message: "That code didn't work.", code: 'CODE_REJECTED' });
    await refusesAll(setup, ENGINE.FINISHED, page, [[byCode, { status: 'cancelled' }]], /Expected how an upload running finished\./);
    await host.close();
});
