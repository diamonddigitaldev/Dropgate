// The transfer window's page (src/transfer.js), with a stand-in for core and
// for main (helpers/transfer-page.mjs):
// - a transfer cancelled at any step from the moment the page is told of it
//   ends cancelled, once, with nothing of it left going;
// - quitting tells a direct transfer's other device, and waits for what the
//   server is still to be told of an upload.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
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
    const [[, { status, message, begun }]] = failed.page.all('finished');
    assert.deepEqual([status, message, begun], ['error', "The file couldn't be saved.", true]);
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

const require = createRequire(import.meta.url);
const { TransferStats } = require('../src/dropgate-core.js');

/** A direct send running, its stand-in for core's operation, and what main has heard of it. */
async function sending(options) {
    const page = await transferPage(options);
    const id = randomUUID();
    page.send('DirectSend', { id, server: SERVER, direct: {}, files: FILES });
    await settled();
    return { page, id, op: page.operations.at(-1), updates: () => page.all('update').map(([, snapshot]) => snapshot) };
}

test('each kind of transfer tells main its own fields of core\'s snapshot, and no others', async () => {
    const { op, updates, page } = await sending();
    op.publish({ status: 'reconnecting', pausedBy: 'peer', stalled: true, peerAway: true, secret: 'x', phase: 'chunk' });
    assert.deepEqual(Object.keys(updates().at(-1)).sort(), ['canPause', 'deadline', 'fileIndex', 'pausedBy', 'peerAway', 'percent', 'processedBytes', 'stalled', 'status', 'text', 'totalBytes', 'totalFiles']);
    const id = randomUUID();
    page.send('Upload', { id, server: SERVER, options: OPTIONS, files: FILES });
    await settled();
    page.operations.at(-1).publish({ status: 'uploading', phase: 'chunk', pausedBy: 'peer', stalled: true });
    assert.deepEqual(updates().at(-1), { status: 'uploading', phase: 'chunk', deadline: null, reconnecting: false });
});

test('progress alone goes at most 4 times a second, its latest last; a change of step goes at once; and none follows the end', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
    const { op, updates, page } = await sending();
    op.publish({ status: 'transferring' });
    const from = updates().length;
    const percents = () => updates().slice(from).map(({ percent }) => percent);
    op.publish({ percent: 1 });
    t.mock.timers.tick(100);
    op.publish({ percent: 2 });
    assert.deepEqual(percents(), []);
    t.mock.timers.tick(149);
    assert.deepEqual(percents(), []);
    t.mock.timers.tick(1);
    assert.deepEqual(percents(), [2], 'the latest alone');
    t.mock.timers.tick(250);
    op.publish({ percent: 3 });
    assert.deepEqual(percents(), [2, 3], 'long enough since the last');
    op.publish({ percent: 4, stalled: true });
    assert.deepEqual(percents(), [2, 3, 4], 'a new step');
    t.mock.timers.tick(1_000);
    assert.deepEqual(percents(), [2, 3, 4], 'nothing old follows it');
    op.publish({ percent: 5 });
    op.publish({ percent: 6 });
    op.end({ status: 'completed', value: { assurance: 'saved' } });
    await settled();
    t.mock.timers.tick(60_000);
    assert.deepEqual([percents(), page.told.at(-1)[0]], [[2, 3, 4, 5], 'finished'], 'its end is the last word');
});

test('a direct transfer\'s speed and ETA come while its files move, fall with time alone, and go as it pauses or stalls', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
    const { op, updates } = await sending({ Stats: TransferStats });
    const total = 1_000_000;
    let done = 0;
    const move = (seconds) => {
        for (let i = 0; i < seconds; i++) {
            done += 1_000;
            op.publish({ status: 'transferring', stalled: false, pausedBy: null, processedBytes: done, totalBytes: total });
            t.mock.timers.tick(1_000);
        }
    };
    const speed = () => { const { rate, eta } = updates().at(-1); return [rate, eta]; };
    move(1);
    assert.deepEqual(speed(), [undefined, undefined], 'too soon to say');
    move(5);
    assert.deepEqual(speed(), [1_000, '14:32']);
    done += 1_000;
    op.publish({ processedBytes: done, fileIndex: 1 });
    assert.deepEqual(speed(), [1_000, '14:32'], 'kept as more comes');
    // Nothing new has come: what main has heard changes all the same.
    const before = updates().length;
    t.mock.timers.tick(3_000);
    assert.ok(updates().length > before && speed()[0] < 1_000, `it slows: ${speed()}`);
    const quiet = updates().length;
    for (const change of [{ stalled: true }, { status: 'paused', pausedBy: 'self' }]) {
        move(6);
        assert.deepEqual(speed(), [1_000, '14:32']);
        op.publish(change);
        assert.deepEqual(speed(), [undefined, undefined], JSON.stringify(change));
    }
    assert.ok(updates().length > quiet);
    const idle = updates().length;
    t.mock.timers.tick(10_000);
    assert.equal(updates().length, idle, 'nothing changes, and nothing is told');
});

test('pause and resume ask core, each its own, and answer with why it couldn\'t, unless the transfer had moved on', async () => {
    const { page, id, op, updates } = await sending();
    op.publish({ status: 'transferring' });
    const asked = [];
    let refusal = null;
    for (const name of ['pause', 'resume']) op[name] = async () => { asked.push(name); if (refusal) throw refusal; };
    const answer = async (what, to = id) => {
        const before = updates().length;
        const call = randomUUID();
        page.send(what, { id: to, call });
        await settled();
        assert.equal(page.all('answer').at(-1)[0], call);
        assert.equal(updates().length, before + (to === id ? 1 : 0), 'the card\'s buttons, as it is now');
        return page.all('answer').at(-1)[1];
    };
    assert.deepEqual([await answer('Pause'), await answer('Resume')], [{}, {}]);
    assert.deepEqual(asked, ['pause', 'resume']);
    refusal = new DropgateError({ code: 'SERVER_ERROR', message: 'Not now.' });
    assert.deepEqual([await answer('Pause'), await answer('Resume')], [{ message: 'Not now.' }, { message: 'Not now.' }]);
    refusal = new Error('');
    assert.deepEqual([await answer('Pause'), await answer('Resume')], [{ message: "It couldn't be paused." }, { message: "It couldn't be resumed." }]);
    refusal = new DropgateError({ code: 'PAUSE_UNAVAILABLE', message: 'Finishing.' });
    assert.deepEqual(await answer('Pause'), {});
    assert.deepEqual(await answer('Pause', randomUUID()), {}, 'one that isn\'t there');

    // It ended as it was asked: its end is told, and nothing of the pause.
    op.pause = async () => {
        op.publish({ status: 'completed' });
        op.end({ status: 'completed', value: { assurance: 'saved' } });
        await op.result;
        throw new Error('It is over.');
    };
    const call = randomUUID();
    page.send('Pause', { id, call });
    await settled();
    assert.deepEqual(page.all('answer').at(-1), [call, {}]);
    assert.deepEqual(page.told.filter(([name]) => name !== 'answer').at(-1), ['finished', id, { status: 'success', assurance: 'saved' }]);
});

test('a link is kept until it has connected or its card has gone, and goes to its own server', async () => {
    const link = (server) => `${server}/p2p#${'s'.repeat(43)}`;
    const page = await transferPage();
    const connect = async (id, by = {}) => {
        const call = randomUUID();
        const before = page.operations.length;
        page.send('DirectConnect', { id, call, direct: {}, ...by });
        await settled();
        return { op: page.operations[before], answer: page.all('answer').find(([asked]) => asked === call)?.[1] };
    };
    const gone = (answer) => assert.deepEqual([answer?.status, answer?.message], ['error', 'Paste the link again.']);
    gone((await connect(randomUUID())).answer);

    const id = randomUUID();
    for (const [server, allowInsecure] of [['http://192.168.1.2:52443', true], ['https://dropgate.test', false]]) {
        page.send('DirectLink', { id, link: link(server) });
        const { op } = await connect(id);
        assert.deepEqual([op.options.link, op.options.code], [link(server), undefined]);
        assert.deepEqual([page.clients.at(-1).options.server, page.clients.at(-1).options.allowInsecure], [server, allowInsecure]);
        // It failed before its files were offered: the link still works, and is tried again.
        op.end({ status: 'failed', error: new Error('The sender is busy.') });
        await settled();
    }
    const { op } = await connect(id);
    assert.equal(op.options.link, link('https://dropgate.test'));
    op.offered({ files: [{ name: 'a.bin', size: 1, type: '' }], totalSize: 1, tooLarge: false });
    await settled();
    assert.deepEqual(page.told.at(-1).slice(0, 2), ['update', id], 'main has its card only now, so it\'s told where it is');
    op.end({ status: 'failed', error: new Error('Lost.') });
    await settled();
    gone((await connect(id)).answer);

    page.send('DirectLink', { id, link: link('https://dropgate.test') });
    page.send('Forget', { id });
    gone((await connect(id)).answer);
    page.send('DirectLink', { id, link: link('https://dropgate.test') });
    page.send('Quit', { call: 'quit' });
    gone((await connect(id)).answer);
});

test('an offer that\'s too large for here ends it, with core\'s reason as the answer', async () => {
    const page = await transferPage();
    const [id, call] = [randomUUID(), randomUUID()];
    page.send('DirectConnect', { id, call, direct: {}, server: SERVER, code: 'ABCD-1234' });
    await settled();
    const op = page.operations.at(-1);
    op.offered({ files: [{ name: 'a.bin', size: 1, type: '' }], totalSize: 1, tooLarge: true });
    await settled();
    assert.deepEqual(page.all('answer'), [], 'until it has ended');
    op.end({ status: 'failed', error: new DropgateError({ code: 'FILE_TOO_LARGE', message: 'Too large.' }) });
    await settled();
    assert.deepEqual(page.all('answer').map(([asked, { status, message, code }]) => [asked, status, message, code]), [[call, 'error', 'Too large.', 'FILE_TOO_LARGE']]);
    assert.deepEqual(page.all('finished'), []);
});

test('a code that has run out is never said to be ready, and the same share isn\'t told of twice', async () => {
    const { page, id, op } = await sending();
    const { link } = op.shared;
    op.shared = { link, code: null };
    op.publish({ code: 'ready' });
    op.publish({ code: 'ready', percent: 1 });
    op.publish({ code: 'off' });
    op.shared = { link: null, code: null };
    op.publish({ status: 'transferring' });
    op.publish({ status: 'transferring', percent: 1 });
    assert.deepEqual(page.all('directShare').slice(1), [
        [id, { link, code: null, codeState: 'unavailable', lastTry: null }],
        [id, { link, code: null, codeState: 'off', lastTry: null }],
        [id, null],
    ]);
});

test('only the other device\'s cancel is said to be one, and whether it turned the files down', async () => {
    for (const [cancellation, outcome] of [
        [undefined, {}], [{ by: 'self' }, {}], [{ by: 'peer' }, { by: 'peer', declined: false }], [{ by: 'peer', declined: true }, { by: 'peer', declined: true }],
    ]) {
        const { page, id, op } = await sending();
        op.end({ status: 'cancelled', cancellation });
        await settled();
        assert.deepEqual(page.all('finished'), [[id, { status: 'cancelled', ...outcome }]], JSON.stringify(cancellation));
    }
});

test('cancelled before the page can start it, it ends at once, whatever it waits for', async () => {
    const page = await transferPage({ ready: new Promise(() => {}) });
    const [id, other, call] = [randomUUID(), randomUUID(), randomUUID()];
    page.send('DirectSend', { id, server: SERVER, direct: {}, files: FILES });
    page.send('DirectConnect', { id: other, call, direct: {}, server: SERVER, code: 'ABCD-1234' });
    for (const one of [id, other]) page.send('Cancel', { id: one });
    await settled();
    assert.deepEqual([page.all('finished'), page.all('answer')], [[[id, { status: 'cancelled' }]], [[call, { status: 'cancelled' }]]]);
});

test('once it has ended, nothing more is told of a direct transfer: no speed, and no warning of a pause', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
    const moving = await sending({ Stats: TransferStats });
    for (let done = 1_000; done <= 6_000; done += 1_000) {
        moving.op.publish({ status: 'transferring', processedBytes: done, totalBytes: 1_000_000 });
        t.mock.timers.tick(1_000);
    }
    const paused = await sending();
    paused.op.publish({ status: 'paused', pausedBy: 'self', deadline: Date.now() + 1_800_000 });
    for (const { op } of [moving, paused]) op.end({ status: 'cancelled', cancellation: { by: 'peer' } });
    await settled();
    const told = [moving, paused].map(({ page }) => page.told.length);
    t.mock.timers.tick(3_600_000);
    assert.deepEqual([moving, paused].map(({ page }) => page.told.length), told);
});

test('a speed goes only with an ETA: main takes the two together or not at all', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
    const { op, updates } = await sending({ Stats: class { update() {} read() { return { speed: 5, endsAt: null }; } } });
    op.publish({ status: 'transferring', processedBytes: 1, totalBytes: 2 });
    t.mock.timers.tick(5_000);
    for (const snapshot of updates()) assert.deepEqual([snapshot.rate, snapshot.eta], [undefined, undefined]);
});

test('a paused or stalled direct transfer is measured as waiting, so the time it stood still is never counted', async () => {
    const states = [];
    const { op } = await sending({ Stats: class { update(_key, { state }) { states.push(state); } read() { return { speed: null, endsAt: null }; } } });
    const said = (change) => { op.publish(change); return states.at(-1); };
    assert.deepEqual([said({ status: 'transferring' }), said({ stalled: true }), said({ stalled: false }), said({ status: 'paused' }), said({ status: 'reconnecting' }), said({ status: 'finalising' })],
        ['moving', 'waiting', 'moving', 'waiting', 'waiting', 'waiting']);
});

test('a failure says whether it had begun; a server\'s words stay with an upload\'s, and go from a direct one\'s', async () => {
    const error = new DropgateError({ code: 'SERVER_ERROR', message: 'The server said this.', status: 500 });
    const { page, id, op } = await sending();
    op.end({ status: 'failed', error });
    await settled();
    assert.deepEqual(page.all('finished'), [[id, { status: 'error', message: 'SERVER_ERROR', code: 'SERVER_ERROR', begun: true }]]);
    const hosted = randomUUID();
    page.send('Upload', { id: hosted, server: SERVER, options: OPTIONS, files: FILES });
    await settled();
    page.operations.at(-1).end({ status: 'failed', error });
    await settled();
    assert.deepEqual(page.all('finished').at(-1), [hosted, { status: 'error', message: 'The server said this.', code: 'SERVER_ERROR', begun: false }]);
});

test('quitting is answered only once a direct transfer has told its other device and ended', async () => {
    const { page, op } = await sending();
    const told = deferred();
    op.client.direct.appClosing = () => { told.promise.then(() => op.cancel()); };
    page.send('Quit', { call: 'quit' });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    assert.deepEqual(page.all('answer'), []);
    told.resolve();
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    assert.deepEqual([page.all('finished').length, page.all('answer')], [1, [['quit', {}]]]);
});
