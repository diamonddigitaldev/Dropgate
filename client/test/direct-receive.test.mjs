// A direct transfer received (direct-receive.js), with no page: what its card
// says at each step, and the files its sender offers.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { offeredFiles, receiveStatus } from '../src/direct-receive.js';

const FILES = [{ name: 'one.bin', size: 1 }, { name: 'two.bin', size: 2 }, { name: 'three.bin', size: 3 }];
/** What a receive's card says, with these changes to one that's moving. */
const says = (change, { declinedHere = false } = {}) => {
    const { text, tone } = receiveStatus(
        { state: 'running', status: 'transferring', step: null, files: FILES, percent: 31.9, fileIndex: 1, deadline: null, pausedBy: null, stalled: false, peerAway: false, endedBy: null, message: null, offered: false, ...change },
        { timeLeft: () => '1:42', timeAt: () => '14:32', declinedHere },
    );
    return [text, tone];
};

test('each step of a receive says what it is, naming the sender', () => {
    assert.deepEqual(says({ state: 'waiting', status: null }), ['Connecting to the sender…', 'running'], 'a link connects as it is added');
    assert.deepEqual(says({ state: 'sharing', status: 'connecting', step: 'Connecting…' }), ['Connecting to the sender…', 'running']);
    assert.deepEqual(says({ state: 'sharing', status: 'offered', offered: true, step: 'Connected. Waiting for you to accept.' }), ['The sender is waiting.', 'ready']);
    assert.deepEqual(says({ status: 'offered', step: 'Connected. Waiting for you to accept.' }), ['Starting…', 'running'], 'accepted, and nothing has come yet');
    assert.deepEqual(says({}), ['Receiving · 31% Complete · File 2 of 3', 'running']);
    assert.deepEqual(says({ files: FILES.slice(0, 1), fileIndex: 0 }), ['Receiving · 31% Complete', 'running']);
    assert.deepEqual(says({ stalled: true }), ['Receiving · 31% Complete · File 2 of 3 · Stalled', 'warning']);
    assert.deepEqual(says({ status: 'finalising', step: 'Saving…' }), ['Saving…', 'running']);
});

test('held, or with the other device away, it says whose doing it is and until when', () => {
    assert.deepEqual(says({ state: 'paused', status: 'paused', step: 'The sender paused the transfer.' }), ['The sender paused the transfer.', 'warning']);
    assert.deepEqual(says({ state: 'paused', status: 'paused', step: 'You paused the transfer.', deadline: 1 }), ['You paused the transfer. Ends at 14:32.', 'warning']);
    assert.deepEqual(says({ status: 'reconnecting', deadline: 1 }), ['Reconnecting… 1:42 left.', 'warning']);
    assert.deepEqual(says({ status: 'reconnecting', deadline: 1, peerAway: true }), ['Waiting for the sender to come back. 1:42 left.', 'warning']);
});

test('ended, it says by whom, or core\'s reason', () => {
    assert.deepEqual(says({ state: 'cancelled' }), ['Transfer cancelled.', 'muted']);
    assert.deepEqual(says({ state: 'cancelled' }, { declinedHere: true }), ['You declined the transfer.', 'muted']);
    for (const declinedHere of [false, true]) assert.deepEqual(says({ state: 'cancelled', endedBy: 'peer' }, { declinedHere }), ['The sender cancelled the transfer.', 'muted'], 'whoever was first');
    assert.deepEqual(says({ state: 'failed', message: "Couldn't reconnect to the sender." }), ["Couldn't reconnect to the sender.", 'danger']);
});

test('before its first percentage, or with no reason given, it says what it can', () => {
    assert.deepEqual(says({ percent: null }), ['Receiving · 0% Complete · File 2 of 3', 'running']);
    assert.deepEqual(says({ status: null }), ['Starting…', 'running']);
    assert.deepEqual(says({ state: 'failed' }), ['The transfer stopped.', 'danger']);
    assert.deepEqual(says({ status: 'reconnecting' }), ['Reconnecting…', 'warning']);
});

/** Just enough of a page to make elements in. */
before(() => {
    globalThis.document = { createElement: (tag) => ({ tag, className: '', textContent: '', children: [], append(...made) { this.children.push(...made); } }) };
});
after(() => {
    delete globalThis.document;
});

test('the files offered are listed by name and size, five of them, then how many more', () => {
    const listed = (count) => offeredFiles(Array.from({ length: count }, (_, i) => ({ name: `<b>${i + 1}</b>.bin`, size: i })), (size) => `${size} bytes`)
        .children.map((row) => (row.children.length > 0 ? row.children.map(({ textContent }) => textContent) : row.textContent));
    assert.deepEqual(listed(2), [['<b>1</b>.bin', '0 bytes'], ['<b>2</b>.bin', '1 bytes']], 'a name is only text');
    assert.equal(listed(5).length, 5);
    assert.deepEqual(listed(12).slice(4), [['<b>5</b>.bin', '4 bytes'], 'and 7 more']);
    const long = `${'a'.repeat(300)}.bin`;
    const [row] = offeredFiles([{ name: long, size: 1 }], String).children;
    assert.equal(row.children[0].title, long, 'a name cut short is whole on hover');
});
