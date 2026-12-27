// Whether an upload is connected (public/js/upload-connection.js), with every
// snapshot, answer and time given to it.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { ASK_MS, followConnection } from '../public/js/upload-connection.js';

let clock;
let asked;
let changes;
let connection;

const DEADLINE = 300_000;
const piece = () => ({ status: 'uploading', phase: 'chunk', deadline: null, text: 'Uploading chunk 2 of 9...' });
const wait = () => ({ status: 'uploading', phase: 'retry-wait', deadline: DEADLINE, text: 'Chunk upload failed. Retrying in 1.0s...' });
const retry = () => ({ status: 'uploading', phase: 'retry', deadline: DEADLINE, text: 'Chunk upload failed. Retrying now...' });
const settled = () => new Promise((resolve) => { setImmediate(resolve); });
const says = (snapshot) => connection.follow(snapshot).reconnecting;
/** The server's answer to the last time it was asked. */
const answer = async (yes) => {
    asked.at(-1).resolve(yes);
    await settled();
};

beforeEach((t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    clock = 0;
    asked = [];
    changes = 0;
    connection = followConnection({
        ask: (signal) => new Promise((resolve) => {
            asked.push({ signal, resolve });
            signal.addEventListener('abort', () => resolve(false), { once: true });
        }),
        changed: () => { changes += 1; },
        now: () => clock,
    });
});

test('it asks nothing while the upload goes, or while it waits to try again', () => {
    assert.equal(says(piece()), false);
    assert.equal(says(wait()), true);
    assert.equal(says(wait()), true);
    assert.equal(asked.length, 0);
});

test("a try starting isn't a connection; the server's answer is, with the piece still going", async () => {
    says(piece());
    says(wait());
    const trying = retry();
    assert.equal(says(trying), true);
    assert.equal(changes, 0);
    await answer(true);
    assert.equal(changes, 1);
    assert.equal(says(trying), false);
    assert.equal(asked.length, 1, 'asked once');
});

test('tries that fail with no answer never say it is back', async () => {
    says(piece());
    for (let i = 0; i < 3; i++) {
        assert.equal(says(wait()), true);
        assert.equal(says(retry()), true);
        await answer(false);
    }
    assert.equal(changes, 0);
    says(wait());
    const trying = retry();
    says(trying);
    await answer(true);
    assert.equal(says(trying), false);
});

test('a piece that fails after the server answered says so once, not to and fro', async () => {
    says(piece());
    const shown = [];
    for (let i = 0; i < 3; i++) {
        shown.push(says(wait()));
        const trying = retry();
        says(trying);
        await answer(true);
        shown.push(says(trying));
    }
    assert.deepEqual(shown, [true, false, true, true, true, true]);
    assert.equal(says(piece()), false, 'the piece was taken');
    says(wait());
    const trying = retry();
    says(trying);
    await answer(true);
    assert.equal(says(trying), false, 'the next piece starts afresh');
});

test('while a try gets no answer, the server is asked again, one at a time', async (t) => {
    says(piece());
    says(wait());
    says(retry());
    t.mock.timers.tick(ASK_MS);
    await settled();
    assert.equal(asked.length, 2);
    assert.equal(asked[0].signal.aborted, true);
    await answer(false);
    t.mock.timers.tick(ASK_MS - 1);
    await settled();
    assert.equal(asked.length, 2, 'refused at once, it still waits');
    t.mock.timers.tick(1);
    await settled();
    assert.equal(asked.length, 3);
    says(wait());
    assert.equal(asked[2].signal.aborted, true);
    t.mock.timers.tick(ASK_MS * 3);
    await settled();
    assert.equal(asked.length, 3, 'none once the try has ended');
    assert.equal(changes, 0);
});

test('a pause that fails, told over and over in the same phase, asks nothing more', async () => {
    says(piece());
    says(wait());
    says(retry());
    assert.equal(says({ ...retry(), text: 'Pausing...' }), true);
    for (let i = 0; i < 20; i++) assert.equal(says({ ...retry(), text: 'Pausing failed. Retrying in 1.0s...' }), true);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].signal.aborted, true);
    assert.equal(says({ ...retry(), status: 'paused', text: 'Paused.' }), false);
});

test('a piece sent again is timed from when its try began, only if the server answered soon after', async () => {
    const taken = async (heardAfter, took) => {
        says(piece());
        says(wait());
        clock = 1_000;
        says(retry());
        clock += heardAfter;
        await answer(true);
        clock = 1_000 + took;
        return connection.follow(piece());
    };
    assert.deepEqual(await taken(100, 40_000), { reconnecting: false, since: 1_000 });
    assert.deepEqual(await taken(20_000, 40_000), { reconnecting: false });
    says(wait());
    says(retry());
    assert.deepEqual(connection.follow(piece()), { reconnecting: false }, 'no answer had come');
});

test('the finish: a deadline left from the last piece says nothing, and a new one does', async () => {
    says(piece());
    says(wait());
    says(retry());
    const finishing = { status: 'completing', phase: 'complete', deadline: DEADLINE, text: 'Finalising upload...' };
    assert.equal(says(finishing), false);
    assert.equal(says({ ...finishing, deadline: DEADLINE + 5 }), true);
    assert.equal(asked.length, 1);
});
