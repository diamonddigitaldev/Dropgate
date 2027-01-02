// Upload Mode: which way an upload waiting goes, by its server's last check
// (core/servers.js' modeInstead(), core/transfers.js' switchModes()), and what
// a direct send's card says and gives out (direct-send.js), with no page.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { NEEDS_ANY_INTERFACE, SWITCHED, directStatus, heldHere, refusedForAdapter, shareRows } from '../src/direct-send.js';

const require = createRequire(import.meta.url);
const { modeInstead } = require('../src/core/servers.js');
const { Transfers, view } = require('../src/core/transfers.js');

/** A check that found a Dropgate server taking both, with these changes to what it allows uploads and direct transfers. */
const found = ({ upload = {}, p2p = {}, ...change } = {}) => ({
    ok: true, baseUrl: 'https://one.test', serverVersion: '4.0.0',
    serverInfo: { name: 'Drop', version: '4.0.0', capabilities: { upload: { enabled: true, e2ee: true, maxSizeMB: 1, ...upload }, p2p: { enabled: true, codeLetters: 2, ...p2p } } },
    dgup: { compatible: true, message: '' }, dgdtp: { compatible: true, message: '' }, ...change,
});
const MB = 1024 * 1024;
const upload = ({ mode = 'standard', sizes = [1000], allowFallback = false } = {}) => ({ mode, files: sizes.map((size) => ({ size })), options: { allowFallback } });

test('a standard upload becomes direct over the upload limit, and where its server takes only direct ones', () => {
    assert.equal(modeInstead(upload(), found()), null);
    assert.equal(modeInstead(upload({ sizes: [MB] }), found()), null, 'the limit itself fits');
    assert.deepEqual(modeInstead(upload({ sizes: [MB, 1] }), found()), { mode: 'direct', why: 'over-limit' }, 'its files together');
    assert.equal(modeInstead(upload({ sizes: [MB * 100] }), found({ upload: { maxSizeMB: 0 } })), null, '0 is no limit');
    assert.deepEqual(modeInstead(upload(), found({ upload: { enabled: false } })), { mode: 'direct', why: null });
});

test('it stays standard with Allow Fallback on, on a server without direct transfers, and while nothing is known', () => {
    for (const capabilities of [{}, { upload: { enabled: false } }]) {
        assert.equal(modeInstead(upload({ sizes: [2 * MB], allowFallback: true }), found(capabilities)), null, 'the next server may take it');
        assert.equal(modeInstead(upload({ sizes: [2 * MB] }), found({ ...capabilities, p2p: { enabled: false } })), null);
        assert.equal(modeInstead(upload({ sizes: [2 * MB] }), found({ ...capabilities, dgdtp: { compatible: false, message: 'Update.' } })), null);
    }
    for (const check of [null, { ok: false, message: 'No.' }, { ok: true, baseUrl: 'https://one.test', serverInfo: null }]) assert.equal(modeInstead(upload({ sizes: [2 * MB] }), check), null);
});

test('it stays standard over the limit where it was put back by hand, but not where uploads are off; and with an adapter chosen', () => {
    const big = { ...upload({ sizes: [2 * MB] }), putBack: true };
    assert.equal(modeInstead(big, found()), null);
    assert.deepEqual(modeInstead(big, found({ upload: { enabled: false } })), { mode: 'direct', why: null });
    for (const capabilities of [{}, { upload: { enabled: false } }]) assert.equal(modeInstead(upload({ sizes: [2 * MB] }), found(capabilities), { adapterChosen: true }), null);
});

test('a direct one goes back to standard only where a check says direct transfers can\'t be made, and is never put back as its files fit', () => {
    const direct = upload({ mode: 'direct' });
    assert.equal(modeInstead(direct, found()), null);
    for (const change of [{ p2p: { enabled: false } }, { dgdtp: { compatible: false, message: 'Update.' } }]) {
        assert.deepEqual(modeInstead(direct, found(change)), { mode: 'standard', why: 'no-direct' });
    }
    for (const check of [null, { ok: false, message: 'No.' }, { ok: true, baseUrl: 'https://one.test', serverInfo: null }]) assert.equal(modeInstead(direct, check), null);
});

test('only a window\'s upload that\'s waiting is switched, and says why until its mode is chosen or it goes to another server', () => {
    const started = [];
    const transfers = new Transfers({ atOnce: 3, start: ({ id }) => started.push(id), resume: () => {} });
    const options = () => ({ lifetime: { value: 24, unit: 'hours' }, maxDownloads: 1, allowFallback: false });
    const add = (fields = {}) => transfers.add({ owner: 1, files: [{ path: 'a', name: 'a', size: 2 * MB }], options: options(), ...fields });
    const waiting = add();
    const share = add({ owner: null, share: true });
    const asked = add({ ask: { owner: 1 } });
    const running = add();
    transfers.start(running.id, { url: 'https://one.test' });
    transfers.switchModes((card) => modeInstead(card, found()));
    assert.deepEqual([waiting, share, asked, running].map(({ mode }) => mode), ['direct', 'standard', 'standard', 'standard']);
    assert.equal(view(waiting).switched, 'over-limit');
    transfers.switchModes((card) => modeInstead(card, found()));
    assert.equal(view(waiting).switched, 'over-limit', 'checked again, it still says why');

    transfers.setOptions(waiting.id, { mode: 'direct' });
    assert.equal(view(waiting).switched, null, 'chosen');
    transfers.setOptions(waiting.id, { mode: 'standard' });
    transfers.switchModes((card) => modeInstead(card, found()));
    assert.deepEqual([view(waiting).mode, view(waiting).switched, view(waiting).putBack], ['standard', null, true], 'chosen direct, then standard once');
    transfers.setOptions(waiting.id, { mode: 'direct' });
    assert.equal(view(waiting).putBack, false);
    transfers.setServer(waiting.id, { id: 'x', name: 'X', host: 'x.test' }, options());
    transfers.switchModes((card) => modeInstead(card, found({ p2p: { enabled: false } })));
    assert.deepEqual([view(waiting).mode, view(waiting).switched], ['standard', 'no-direct']);
    transfers.setServer(waiting.id, { id: 'y', name: 'Y', host: 'y.test' }, options());
    assert.equal(view(waiting).switched, null, 'another server');
    assert.deepEqual(started, [running.id], 'switching starts nothing');
    assert.deepEqual(Object.keys(SWITCHED).sort(), ['no-direct', 'over-limit'], 'the page has words for each');
});

const SAY = { timeLeft: () => '1:42', timeAt: () => '14:32' };
const send = (change) => ({ state: 'running', status: 'transferring', step: 'Sending…', files: [{}, {}, {}], fileIndex: 1, percent: 64.9, deadline: null, pausedBy: null, stalled: false, peerAway: false, signingIn: false, message: null, assurance: null, endedBy: null, declined: false, ...change });
const says = (change) => directStatus(send(change), SAY).text;

test('a direct send says each of its states in the words agreed for it', () => {
    assert.equal(says({ state: 'sharing', status: null, step: null }), 'Starting…');
    assert.equal(says({ state: 'sharing', status: null, step: null, signingIn: true }), 'Waiting for Sign-In…');
    assert.equal(says({ state: 'sharing', status: 'waiting' }), 'Waiting for the recipient…');
    assert.equal(says({ state: 'sharing', status: 'connecting', step: 'Connecting to the recipient…' }), 'Connecting to the recipient…');
    assert.equal(says({ state: 'sharing', status: 'offered' }), 'Waiting for them to accept…');
    assert.equal(says({}), 'Sending · 64% Complete · File 2 of 3');
    assert.equal(says({ files: [{}], fileIndex: 0 }), 'Sending · 64% Complete');
    assert.equal(says({ stalled: true }), 'Sending · 64% Complete · File 2 of 3 · Stalled');
    assert.equal(says({ status: 'finalising', step: 'Waiting for the recipient to finish saving…' }), 'Waiting for the recipient to finish saving…');
    for (const step of ['You paused the transfer.', 'The recipient paused the transfer.', 'Paused by both of you.']) {
        assert.equal(says({ state: 'paused', status: 'paused', step }), step);
        assert.equal(says({ state: 'paused', status: 'paused', step, deadline: 1 }), `${step} Ends at 14:32.`);
    }
    for (const state of ['running', 'paused']) {
        assert.equal(says({ state, status: 'reconnecting', deadline: 1 }), 'Reconnecting… 1:42 left.');
        assert.equal(says({ state, status: 'reconnecting', deadline: 1, peerAway: true }), 'Waiting for the recipient to come back. 1:42 left.');
    }
    assert.equal(says({ state: 'done', assurance: 'saved' }), 'The recipient has the files.');
    assert.equal(says({ state: 'done', assurance: 'handed-off' }), "Delivered to the recipient's browser.");
    assert.equal(says({ state: 'cancelled' }), 'Transfer cancelled.');
    assert.equal(says({ state: 'cancelled', endedBy: 'peer' }), 'The recipient cancelled the transfer.');
    assert.equal(says({ state: 'cancelled', endedBy: 'peer', declined: true }), 'The recipient declined the transfer.');
    assert.equal(says({ state: 'failed', message: 'The connection was lost.' }), 'The connection was lost.');
    assert.deepEqual(['self', 'both', 'peer', null].map((pausedBy) => heldHere({ pausedBy })), [true, true, false, false]);
});

const box = () => ({ input: { value: '' }, group: { classList: { add: () => {} } } });
const LINK = 'https://one.test/p2p#secret';

beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    globalThis.document = { createElement: () => ({ className: '', textContent: '' }) };
});
afterEach(() => {
    mock.timers.reset();
    delete globalThis.document;
});

/** A send's rows, as what each says, and how often the card was drawn again for them. */
function rowsOf() {
    const [code, link] = [box(), box()];
    let drawn = 0;
    let closed = 0;
    const said = [];
    link.closeQr = () => { closed++; };
    const rows = shareRows({ code, link, say: (text) => said.push(text) }, () => { drawn++; });
    const draw = (share, change = {}) => rows({ state: 'sharing', status: 'waiting', share: share && { link: LINK, code: null, codeState: 'ready', lastTry: null, ...share }, ...change })
        .map((row) => (row === code.group ? code.input.value : row === link.group ? 'link' : row.textContent));
    return { draw, code, link, said, drawn: () => drawn, closed: () => closed };
}

test('the code and link show while it waits, and are gone from the page once someone is let in', () => {
    const { draw, code, link, closed } = rowsOf();
    assert.deepEqual(draw({ code: 'ABCD-1234' }), ['ABCD-1234', 'link']);
    assert.equal(closed(), 0, 'its QR code stays open');
    assert.equal(link.input.value, LINK);
    assert.deepEqual(draw(null), []);
    assert.equal(closed(), 1, 'and its QR code goes with it');
    assert.deepEqual([code.input.value, link.input.value], ['', '']);
    draw({ code: 'ABCD-1234' });
    assert.deepEqual(draw({ code: 'ABCD-1234' }, { status: 'offered' }), [], 'offered, whatever is still given');
    assert.deepEqual([code.input.value, link.input.value], ['', '']);
});

test('a code used up says how its try ended beside the new one, and not when someone connected and left', () => {
    for (const [lastTry, note] of [['wrong', "Someone entered the wrong code. Here's a new one."], ['failed', "The connection failed. Here's a new code."], ['connected', null]]) {
        const { draw, said } = rowsOf();
        draw({ code: 'ABCD-1234' });
        assert.deepEqual(draw({ code: null, codeState: 'unavailable' }, { status: 'connecting' }), ['link']);
        assert.deepEqual(draw({ code: 'EFGH-5678', lastTry }), ['EFGH-5678', ...(note ? [note] : []), 'link'], lastTry);
        assert.deepEqual(draw({ code: 'EFGH-5678', lastTry }), ['EFGH-5678', ...(note ? [note] : []), 'link'], 'and goes on saying it');
        assert.deepEqual(said, note ? [note] : [], 'read out once');
        // Tried again as a new transfer: nothing of the last one's.
        draw(null, { state: 'waiting', status: null });
        assert.equal(said.at(-1) ?? '', '', 'nor left for a screen reader');
        assert.deepEqual(draw({ code: 'JKLM-9012', lastTry: null }), ['JKLM-9012', 'link']);
    }
});

test('no code free says so after 2 s without one, and stops as one comes; with codes off, nothing is said of them', () => {
    const NONE = 'No code is free yet. Share the link, or wait for a code.';
    const { draw, drawn } = rowsOf();
    assert.deepEqual(draw({ codeState: 'unavailable' }), ['link']);
    mock.timers.tick(1_999);
    assert.deepEqual(draw({ codeState: 'unavailable' }), ['link']);
    assert.equal(drawn(), 0);
    mock.timers.tick(1);
    assert.equal(drawn(), 1);
    assert.deepEqual(draw({ codeState: 'unavailable' }), [NONE, 'link']);
    assert.deepEqual(draw({ code: 'ABCD-1234' }), ['ABCD-1234', 'link']);
    // A moment without one, between two codes: never said.
    draw({ codeState: 'unavailable' });
    mock.timers.tick(1_000);
    draw({ code: 'EFGH-5678' });
    mock.timers.tick(5_000);
    assert.equal(drawn(), 1);

    const off = rowsOf();
    assert.deepEqual(off.draw({ codeState: 'off' }), ['link']);
    mock.timers.tick(10_000);
    assert.equal(off.drawn(), 0);
});

test('a send says what it can with nothing to go on, and only one refused for the adapter offers the way to its setting', () => {
    assert.equal(says({ percent: null, fileIndex: null }), 'Sending · 0% Complete');
    assert.equal(says({ status: 'reconnecting' }), 'Reconnecting…');
    assert.equal(says({ state: 'failed' }), 'The transfer stopped.');
    for (const [change, refused] of [[{ state: 'failed', code: NEEDS_ANY_INTERFACE }, true], [{ state: 'failed', code: 'PEER_CLOSED' }, false], [{ state: 'cancelled', code: NEEDS_ANY_INTERFACE }, false]]) {
        assert.equal(refusedForAdapter(send(change)), refused, JSON.stringify(change));
    }
});

test('a try still going says nothing yet of how it ended, and the code that comes meanwhile is kept for when it waits again', () => {
    const { draw, said } = rowsOf();
    draw({ code: 'ABCD-1234' });
    // The next code is here already, while the try with the last still connects.
    assert.deepEqual(draw({ code: 'EFGH-5678', lastTry: null }, { status: 'connecting' }), ['EFGH-5678', 'link']);
    assert.deepEqual(said, []);
    assert.deepEqual(draw({ code: 'EFGH-5678', lastTry: 'failed' }), ['EFGH-5678', "The connection failed. Here's a new code.", 'link']);
    assert.deepEqual(draw({ code: 'EFGH-5678', lastTry: 'failed' }, { status: 'connecting' }), ['EFGH-5678', 'link'], 'not while someone connects');
    // Used up in its turn: what was said of the one before goes.
    draw({ code: null, codeState: 'unavailable', lastTry: null }, { status: 'connecting' });
    assert.equal(said.at(-1), '');
    assert.deepEqual(draw({ code: 'JKLM-9012', lastTry: 'connected' }), ['JKLM-9012', 'link']);
});

test('someone offered the files who then leaves was the last code\'s, and a transfer running gives out nothing', () => {
    const { draw } = rowsOf();
    draw({ code: 'ABCD-1234' });
    assert.deepEqual(draw({ code: null, codeState: 'unavailable' }, { status: 'offered' }), []);
    assert.deepEqual(draw({ code: 'EFGH-5678', lastTry: 'failed' }), ['EFGH-5678', "The connection failed. Here's a new code.", 'link']);
    assert.deepEqual(draw({ code: 'EFGH-5678' }, { state: 'running' }), []);
});

test('no code said to be free is taken back as someone connects, and counted afresh once it waits again', () => {
    const NONE = 'No code is free yet. Share the link, or wait for a code.';
    const { draw, drawn } = rowsOf();
    draw({ codeState: 'unavailable' });
    mock.timers.tick(2_000);
    assert.deepEqual(draw({ codeState: 'unavailable' }), [NONE, 'link']);
    assert.deepEqual(draw({ codeState: 'unavailable' }, { status: 'connecting' }), ['link']);
    assert.deepEqual(draw({ codeState: 'unavailable' }), ['link'], 'not at once');
    mock.timers.tick(2_000);
    assert.equal(drawn(), 2);
    assert.deepEqual(draw({ codeState: 'unavailable' }), [NONE, 'link']);
    // Ended, or accepted, while there was none: nothing is drawn for it later.
    for (const over of [[null, { state: 'cancelled', status: 'cancelled' }], [null, { state: 'running', status: 'transferring' }]]) {
        draw({ codeState: 'unavailable' });
        draw(...over);
        mock.timers.tick(10_000);
        assert.equal(drawn(), 2);
    }
});
