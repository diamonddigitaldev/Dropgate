// A direct transfer received (direct-receive.js), with no page: what its card
// says at each step, the files its sender offers, and the code boxes, which are
// the web pages' own.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { offeredFiles, receiveStatus } from '../src/direct-receive.js';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

test('the code boxes are the web pages\' own: one script, one stylesheet, the same boxes and the same hint', () => {
    assert.equal(read('client/src/code-input.js'), read('server/public/js/code-input.js'), 'copy server/public/js/code-input.js over client/src/code-input.js');
    assert.equal(read('client/src/styles/code-input.css'), read('server/public/css/code-input.css'), 'copy server/public/css/code-input.css over client/src/styles/code-input.css');
    const [app, web] = [read('client/src/index.html'), read('server/views/partials/code-entry.ejs')];
    /** One element's markup, its own ID and the blanks between tags aside. */
    const part = (source, pattern) => source.match(pattern)?.[0].replace(/\s+/g, ' ').replaceAll('> <', '><');
    for (const [what, pattern] of [['the boxes', /<div class="code-cells"[\s\S]*?<\/div>/], ['the status line', /<div id="code-status"[\s\S]*?<\/div>/], ['the hint', /<div id="code-hint"[\s\S]*?<\/div>/]]) {
        assert.ok(part(web, pattern), `${what}, on the web pages`);
        assert.equal(part(app, pattern), part(web, pattern), what);
    }
    const attributes = (source) => Object.fromEntries([...source.match(/<input id="code-?[iI]nput"[\s\S]*?>/)[0].matchAll(/([a-z-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value]).filter(([name]) => !['id', 'autocomplete'].includes(name)));
    assert.deepEqual(attributes(app), attributes(web), "the input's attributes");
});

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
    assert.deepEqual(says({ state: 'waiting', status: null }), ['Ready to Connect', 'ready']);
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
});
