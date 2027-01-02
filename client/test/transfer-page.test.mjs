// The transfer window's page (src/transfer.js), with a stand-in for core and
// for main (helpers/transfer-page.mjs):
// - a transfer cancelled at any step from the moment the page is told of it
//   ends cancelled, once, with nothing of it left going;
// - quitting tells a direct transfer's other device, and waits for what the
//   server is still to be told of an upload.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DropgateError, deferred, settled, transferPage } from './helpers/transfer-page.mjs';

const SERVER = { url: 'https://dropgate.test', allowInsecure: false };
const OPTIONS = { lifetime: { value: 24, unit: 'hours' }, maxDownloads: 1, encrypt: true };
const FILES = [{ handle: randomUUID(), name: 'Secret plans é.bin', size: 1000 }];
const UPLOAD_LINK = `${SERVER.url}/0b7e3c51-9d2a-4f6e-8a1c-000000000001#${'k'.repeat(43)}`;

/** Every operation core was given is over: none was started, or each was cancelled. */
const nothingGoing = (page) => page.operations.every((op) => op.cancelled || op.options.signal?.aborted);

test('a hosted upload or download cancelled before core has it never starts, and ends cancelled', async () => {
    for (const kind of ['Upload', 'Download']) {
        const ready = deferred();
        const page = await transferPage({ ready: ready.promise });
        const id = randomUUID();
        if (kind === 'Download') {
            ready.resolve();
            page.send('Metadata', { id, call: randomUUID(), link: UPLOAD_LINK });
            await settled();
        }
        page.send(kind, kind === 'Upload' ? { id, server: SERVER, options: OPTIONS, files: FILES } : { id, output: randomUUID(), asZip: false });
        page.send('Cancel', { id });
        ready.resolve();
        await settled();
        assert.ok(nothingGoing(page), `${kind}: what core still runs`);
        assert.deepEqual(page.all('finished'), [[id, { status: 'cancelled' }]], kind);
    }
});

test('a direct send cancelled at each step ends cancelled, once, with nothing left open', async () => {
    const steps = {
        'before the page is ready': async () => {},
        'while its room opens': async (page) => { page.holds.room = new Promise(() => {}); },
        'while it waits': async () => {},
        'while it runs': async (page) => { page.running = true; },
    };
    for (const [step, prepare] of Object.entries(steps)) {
        const ready = deferred();
        const page = await transferPage({ ready: ready.promise });
        await prepare(page);
        const id = randomUUID();
        page.send('DirectSend', { id, server: SERVER, direct: {}, files: FILES });
        if (step !== 'before the page is ready') {
            ready.resolve();
            await settled();
            if (page.running) page.operations.at(-1).publish({ status: 'transferring' });
        }
        page.send('Cancel', { id });
        ready.resolve();
        await settled();
        assert.ok(nothingGoing(page), `${step}: what core still runs`);
        assert.deepEqual(page.all('finished'), [[id, { status: 'cancelled' }]], step);
    }
});

test('a direct receive cancelled before its files are offered is answered so, once; after, it ends so', async () => {
    for (const step of ['starting', 'connecting', 'offered']) {
        const ready = deferred();
        const page = await transferPage({ ready: ready.promise });
        const id = randomUUID();
        const call = randomUUID();
        page.send('DirectLink', { id, link: `${SERVER.url}/p2p#${'s'.repeat(43)}` });
        page.send('DirectConnect', { id, call, direct: {} });
        if (step !== 'starting') ready.resolve();
        await settled();
        if (step === 'offered') page.operations.at(-1).offered({ files: [{ name: 'a.bin', size: 1, type: '' }], totalSize: 1, tooLarge: false });
        await settled();
        page.send('Cancel', { id });
        ready.resolve();
        await settled();
        assert.ok(nothingGoing(page), step);
        const offered = step === 'offered';
        assert.deepEqual(page.all('answer'), [[call, offered ? { files: [{ name: 'a.bin', size: 1 }] } : { status: 'cancelled' }]], step);
        assert.deepEqual(page.all('finished'), offered ? [[id, { status: 'cancelled' }]] : [], step);
    }
});

test('what a direct send gives out goes in its own message, and stops before the snapshot that says a recipient is accepted', async () => {
    const page = await transferPage();
    const id = randomUUID();
    page.send('DirectSend', { id, server: SERVER, direct: {}, files: FILES });
    await settled();
    const op = page.operations.at(-1);
    const { link } = op.shared;
    op.shared = { link, code: null };
    op.publish({ code: 'unavailable', lastCodeTry: 'failed' });
    op.publish({ percent: 0 });
    op.shared = { link: null, code: null };
    op.publish({ status: 'transferring' });
    assert.deepEqual(page.all('directShare'), [
        [id, { link, code: 'ABCD-1234', codeState: 'ready', lastTry: null }],
        [id, { link, code: null, codeState: 'unavailable', lastTry: 'failed' }],
        [id, null],
    ]);
    const kinds = page.told.filter(([name, , snapshot]) => name === 'directShare' || snapshot?.status === 'transferring').map(([name]) => name);
    assert.deepEqual(kinds.slice(-2), ['directShare', 'update']);
    for (const [, snapshot] of page.all('update')) assert.doesNotMatch(JSON.stringify(snapshot), /p2p|ABCD/, 'never in a snapshot');

    op.end({ status: 'cancelled', cancellation: { by: 'peer', declined: true } });
    await settled();
    assert.deepEqual(page.all('finished'), [[id, { status: 'cancelled', by: 'peer', declined: true }]]);
});

test('a server\'s own words never go with a direct transfer\'s failure, as they may name it or a file', async () => {
    const said = (status, message = 'files.example.com lost Secret.pdf') => new DropgateError({ code: 'SERVER_ERROR', message, status });
    // Any other status is core's own telling: an address that isn't a Dropgate server's answers 404.
    for (const [error, message] of [[said(503), 'SERVER_ERROR'], [said(429), 'SERVER_ERROR'], [said(404, "That isn't a Dropgate server."), "That isn't a Dropgate server."]]) {
        const opening = await transferPage();
        opening.holds.room = Promise.reject(error);
        opening.holds.room.catch(() => {});
        const id = randomUUID();
        opening.send('DirectSend', { id, server: SERVER, direct: {}, files: FILES });
        await settled();
        assert.deepEqual(opening.all('finished'), [[id, { status: 'error', message, code: 'SERVER_ERROR', begun: false }]], 'as it opens');

        const page = await transferPage();
        const call = randomUUID();
        page.send('DirectConnect', { id, call, direct: {}, server: SERVER, code: 'ABCD-1234' });
        await settled();
        page.operations.at(-1).end({ status: 'failed', error });
        await settled();
        assert.equal(page.all('answer')[0]?.[1].message, message, 'as it connects');
    }
});

test('files offered are taken into the output main granted, or turned down; files that can\'t be taken end it with why', async () => {
    const connect = async () => {
        const page = await transferPage();
        const id = randomUUID();
        page.send('DirectConnect', { id, call: randomUUID(), direct: {}, server: SERVER, code: 'ABCD-1234' });
        await settled();
        const op = page.operations.at(-1);
        op.offered({ files: [{ name: 'a.bin', size: 1, type: '' }], totalSize: 1, tooLarge: false });
        await settled();
        return { page, id, op };
    };
    const taken = await connect();
    assert.equal(taken.op.options.code, 'ABCD-1234');
    taken.page.send('DirectAccept', { id: taken.id, output: randomUUID(), asZip: false });
    await settled();
    assert.equal(typeof taken.op.accepted.sink, 'function');
    taken.op.end({ status: 'completed', value: { assurance: 'saved' } });
    await settled();
    assert.deepEqual(taken.page.all('finished'), [[taken.id, { status: 'success', assurance: 'saved' }]]);

    const declined = await connect();
    declined.page.send('DirectDecline', { id: declined.id });
    await settled();
    assert.equal(declined.op.declined, true);
    assert.deepEqual(declined.page.all('finished'), [[declined.id, { status: 'cancelled' }]]);

    const failed = await connect();
    failed.op.accept = async () => { throw new Error("The file couldn't be saved."); };
    failed.page.send('DirectAccept', { id: failed.id, output: randomUUID(), asZip: false });
    await settled();
    assert.equal(failed.op.cancelled, true);
    const [[, { status, message }]] = failed.page.all('finished');
    assert.deepEqual([status, message], ['error', "The file couldn't be saved."]);
});

test('quitting waits for an upload its server is still starting to be dropped there', async (t) => {
    const body = deferred();
    const asked = [];
    t.mock.method(globalThis, 'fetch', async (_url, { method }) => {
        asked.push(method);
        return new Response(method === 'POST' ? new ReadableStream({ start: (stream) => { body.promise.then(() => { stream.enqueue(new TextEncoder().encode('{}')); stream.close(); }); } }) : null);
    });
    const page = await transferPage();
    page.send('Upload', { id: randomUUID(), server: SERVER, options: OPTIONS, files: FILES });
    await settled();
    // As core does it: what the server started is dropped once its answer has been read.
    const { fetchFn } = page.clients.at(-1).options;
    const dropped = fetchFn(SERVER.url, { method: 'POST' }).then((answer) => answer.text()).then(() => fetchFn(SERVER.url, { method: 'DELETE' }));
    await settled();
    page.send('Quit', { call: 'quit' });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    assert.deepEqual(page.all('answer'), [], 'the answer is still on its way');
    body.resolve();
    await dropped;
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    assert.deepEqual(asked, ['POST', 'DELETE']);
    assert.deepEqual(page.all('answer'), [['quit', {}]]);
});

test('quitting tells a direct transfer\'s other device the app closed, whatever its step, and waits for every one', async () => {
    const page = await transferPage();
    const [running, opening, hosted] = [randomUUID(), randomUUID(), randomUUID()];
    page.send('DirectSend', { id: running, server: SERVER, direct: {}, files: FILES });
    await settled();
    page.holds.room = new Promise(() => {});
    page.send('DirectSend', { id: opening, server: SERVER, direct: {}, files: FILES });
    page.send('Upload', { id: hosted, server: SERVER, options: OPTIONS, files: FILES });
    await settled();
    const direct = page.operations.find(({ kind }) => kind === 'direct.send');
    const call = randomUUID();
    page.send('Quit', { call });
    await settled();
    assert.equal(direct.client.closing, true);
    assert.equal(direct.options.signal.aborted, false, "not a cancel: the other device is told the app closed");
    assert.deepEqual(new Set(page.all('finished').map(([id, { status }]) => `${id} ${status}`)), new Set([running, opening, hosted].map((id) => `${id} cancelled`)));
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.equal(page.told.at(-1)[0], 'answer', 'answered once each has ended');
});

test('a direct transfer whose pause limit is near says so once, whoever holds it, and not again while it reconnects held', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const page = await transferPage();
    const id = randomUUID();
    page.send('DirectSend', { id, server: SERVER, direct: {}, files: FILES });
    await settled();
    const op = page.operations.at(-1);
    const minutes = (n) => n * 60_000;
    const told = () => page.all('pauseEnding');
    const deadline = Date.now() + minutes(30);
    op.publish({ status: 'paused', pausedBy: 'peer', canPause: false, deadline });
    t.mock.timers.tick(minutes(25) - 1);
    assert.deepEqual(told(), [], 'before its last 5 minutes');
    t.mock.timers.tick(1);
    assert.deepEqual(told(), [[id, deadline]]);
    // The connection drops and comes back, still held: the same pause, told of already.
    op.publish({ status: 'reconnecting', pausedBy: 'peer', deadline: Date.now() + minutes(1) });
    op.publish({ status: 'paused', pausedBy: 'peer', deadline });
    t.mock.timers.tick(minutes(1));
    assert.equal(told().length, 1);

    // Resumed in time, the next pause is its own, and one called off says nothing.
    op.publish({ status: 'transferring', pausedBy: null, deadline: null });
    op.publish({ status: 'paused', pausedBy: 'self', deadline: Date.now() + minutes(30) });
    op.publish({ status: 'transferring', pausedBy: null, deadline: null });
    t.mock.timers.tick(minutes(60));
    assert.equal(told().length, 1);
    // No limit, no warning; a limit shorter than the 5 minutes is told of at once.
    op.publish({ status: 'paused', pausedBy: 'self', deadline: null });
    t.mock.timers.tick(minutes(600));
    assert.equal(told().length, 1);
    op.publish({ status: 'transferring', pausedBy: null, deadline: null });
    op.publish({ status: 'paused', pausedBy: 'self', deadline: Date.now() + minutes(1) });
    t.mock.timers.tick(0);
    assert.equal(told().length, 2);
});
