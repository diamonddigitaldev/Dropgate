// Main's registry of transfers (src/core/transfers.js): up to 3 run at once,
// the rest queued in the order added, a paused one taking no place; Restart
// Now's busy; quitting starting nothing more; what the window is sent of each;
// and the pacing that keeps each one's progress to 4 updates a second, a change
// of state going at once.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { Pacer, Transfers, view } = require('../src/core/transfers.js');
const { TRANSFERS } = require('../src/constants.js');

const SERVER = { url: 'https://dropgate.test', allowInsecure: false };
const OPTIONS = { lifetime: { value: 24, unit: 'hours' }, maxDownloads: 1, encrypt: true };
const RUNNING = { status: 'uploading', text: 'Uploading chunk 1 of 3…', percent: 10, canPause: true };
const PAUSED = { status: 'paused', text: 'Paused', percent: 10, canPause: true, deadline: 1_800_000_000_000 };
const DONE = { status: 'success', link: 'https://dropgate.test/0b7e3c51-9d2a-4f6e-8a1c-000000000001#key' };

/** A registry of 3 at once, recording what it starts and resumes in the transfer window. */
function registry() {
    const started = [];
    const resumed = [];
    const transfers = new Transfers({
        atOnce: TRANSFERS.AT_ONCE,
        start: (card) => started.push(card.id),
        resume: (card) => resumed.push(card.id),
    });
    /** n transfers added and started, in order. */
    const startMany = (n) => Array.from({ length: n }, () => {
        const { id } = transfers.add({ owner: null, files: [{ path: '/secret/plans.bin', name: 'plans.bin', size: 1 }], options: OPTIONS });
        transfers.start(id, SERVER);
        return id;
    });
    const states = (ids) => ids.map((id) => transfers.get(id)?.state ?? 'gone');
    return { transfers, started, resumed, startMany, states };
}

test('three run at once; the rest wait as queued, and start in the order added as places free', () => {
    assert.equal(TRANSFERS.AT_ONCE, 3);
    const { transfers, started, startMany, states } = registry();
    const ids = startMany(5);
    assert.deepEqual(states(ids), ['running', 'running', 'running', 'queued', 'queued']);
    assert.deepEqual(started, ids.slice(0, 3));
    assert.deepEqual(transfers.counts(), { running: 3, paused: 0, queued: 2, sharing: 0, downloading: 0, sending: 0, receiving: 0 });

    transfers.ended(ids[1], DONE);
    assert.deepEqual(states(ids), ['running', 'done', 'running', 'running', 'queued']);
    assert.deepEqual(started, [...ids.slice(0, 3), ids[3]], 'the fourth, first in line, took the place');
    transfers.ended(ids[0], DONE);
    assert.deepEqual(started, [...ids.slice(0, 3), ids[3], ids[4]]);
});

test('a paused one takes no place: the next queued starts, and resumed with every place taken, it waits as queued until one frees', () => {
    const { transfers, started, resumed, startMany, states } = registry();
    const ids = startMany(5);
    for (const id of ids.slice(0, 3)) transfers.updated(id, RUNNING);

    assert.equal(transfers.pause(ids[0]), true, 'a running one is paused in the transfer window');
    transfers.updated(ids[0], PAUSED);
    assert.deepEqual(states(ids), ['paused', 'running', 'running', 'running', 'queued']);
    assert.deepEqual(started.at(-1), ids[3]);

    assert.equal(transfers.resume(ids[0]), false, 'no place: not resumed yet');
    assert.deepEqual(states(ids), ['queued', 'running', 'running', 'running', 'queued']);
    // Its snapshot still says paused; it stays queued.
    transfers.updated(ids[0], PAUSED);
    assert.equal(transfers.get(ids[0]).state, 'queued');

    // A place frees: it was queued first, so it's resumed before the fifth starts.
    transfers.ended(ids[1], DONE);
    assert.deepEqual(resumed, [ids[0]]);
    assert.deepEqual(states(ids), ['running', 'done', 'running', 'running', 'queued']);
    transfers.ended(ids[2], DONE);
    assert.deepEqual(started.at(-1), ids[4]);
});

test('resumed with a place free, it keeps that place at once; paused again while queued to resume, it just stays paused', () => {
    const { transfers, startMany, states } = registry();
    const ids = startMany(4);
    transfers.updated(ids[0], PAUSED);
    assert.deepEqual(states(ids), ['paused', 'running', 'running', 'running']);
    assert.equal(transfers.resume(ids[0]), false);
    assert.equal(transfers.pause(ids[0]), false, 'nothing to ask the transfer window: it never resumed');
    assert.deepEqual(states(ids), ['paused', 'running', 'running', 'running']);

    transfers.ended(ids[3], DONE);
    assert.equal(transfers.resume(ids[0]), true, 'a place is free: resumed now');
    assert.equal(transfers.get(ids[0]).state, 'running');
    // While the server is asked, core still says paused ("Resuming…"): the place is kept.
    transfers.updated(ids[0], { ...PAUSED, text: 'Resuming…' });
    assert.equal(transfers.get(ids[0]).state, 'running');
    assert.equal(transfers.counts().running, 3);
    // The transfer window couldn't: once it has answered, its snapshot says paused, and the place goes.
    transfers.updated(ids[0], PAUSED);
    transfers.resumed(ids[0]);
    assert.equal(transfers.get(ids[0]).state, 'paused');
    // Asked again, it could: it runs on.
    assert.equal(transfers.resume(ids[0]), true);
    transfers.updated(ids[0], RUNNING);
    transfers.resumed(ids[0]);
    assert.equal(transfers.get(ids[0]).state, 'running');
});

test('busy (Restart Now asks) while any runs, is paused or is queued; a waiting one isn\'t', () => {
    const { transfers, startMany } = registry();
    const waiting = transfers.add({ owner: 1, files: [], options: OPTIONS });
    assert.equal(transfers.busy(), false);
    const [id] = startMany(1);
    assert.equal(transfers.busy(), true);
    transfers.updated(id, PAUSED);
    assert.equal(transfers.busy(), true, 'paused');
    transfers.ended(id, DONE);
    assert.equal(transfers.busy(), false);
    assert.equal(transfers.get(waiting.id).state, 'waiting');
});

test('one the transfer window never had can be taken back; one it has can\'t', () => {
    const { transfers, started, startMany } = registry();
    const ids = startMany(4);
    assert.equal(transfers.withdraw(ids[0]), null, 'running: cancelled in the transfer window instead');
    assert.equal(transfers.withdraw(ids[3]).id, ids[3]);
    assert.equal(transfers.has(ids[3]), false);
    assert.deepEqual(started, ids.slice(0, 3), 'withdrawn, it never started');
});

test('quitting starts nothing more, and takes back every transfer the transfer window never had', () => {
    const { transfers, started, startMany } = registry();
    const ids = startMany(5);
    const waiting = transfers.add({ owner: 1, files: [], options: OPTIONS });
    const dropped = transfers.close();
    assert.deepEqual(dropped.map((card) => card.id).sort(), [ids[3], ids[4], waiting.id].sort());
    transfers.ended(ids[0], DONE);
    assert.deepEqual(started, ids.slice(0, 3), 'no place given to anything after quitting');
    assert.deepEqual(transfers.list().map((card) => [card.id, card.state]), [[ids[0], 'done'], [ids[1], 'running'], [ids[2], 'running']]);
});

test('an ended one stays, with its link or its reason, until it\'s removed; a failed or cancelled one can wait again', () => {
    const { transfers, startMany, states } = registry();
    const ids = startMany(4);
    transfers.ended(ids[0], DONE);
    transfers.ended(ids[1], { status: 'error', error: 'The server closed the connection.' });
    // Cancelled while queued: it never started, and stays as cancelled.
    transfers.ended(ids[3], { status: 'cancelled' });
    assert.deepEqual(states(ids), ['done', 'failed', 'running', 'cancelled']);
    assert.equal(transfers.get(ids[0]).link, DONE.link);
    assert.equal(transfers.get(ids[1]).message, 'The server closed the connection.');
    assert.equal(transfers.ended(ids[0], { status: 'cancelled' }), null, 'it ends once');
    assert.equal(transfers.busy(), true, 'one still runs');
    assert.deepEqual(transfers.counts(), { running: 1, paused: 0, queued: 0, sharing: 0, downloading: 0, sending: 0, receiving: 0 }, 'ended ones are counted nowhere');
    assert.equal(transfers.withdraw(ids[3]), null, 'an ended one isn\'t taken back, it\'s removed');

    // Remove takes waiting and ended ones; one going stays.
    const removed = [];
    transfers.removed = (card) => removed.push(card.id);
    assert.deepEqual(transfers.remove([ids[0], ids[2]]).map((card) => card.id), [ids[0]]);
    assert.deepEqual(removed, [ids[0]]);
    assert.deepEqual(states(ids), ['gone', 'failed', 'running', 'cancelled']);

    // Tried again, it waits for the window that asked, as it was, with no link or reason left.
    assert.equal(transfers.retry(ids[2], 7), null, 'one running isn\'t tried again');
    transfers.get(ids[1]).options = { ...OPTIONS, encrypt: false };
    const again = transfers.retry(ids[1], 7);
    assert.equal(again.state, 'waiting');
    assert.equal(view(again).options.encrypt, null, 'whether it is encrypted is said again as it starts');
    again.options = { ...again.options, encrypt: false };
    const moved = transfers.setServer(again.id, { id: 'b', name: 'Two', host: 'two.test' }, { lifetime: { value: 1, unit: 'hours' }, maxDownloads: 1, allowFallback: false });
    assert.equal(view(moved).options.encrypt, null, 'whether it is encrypted is said again for each server');
    assert.equal(again.owner, 7);
    assert.equal(again.started, false);
    assert.equal(again.message, null);
    assert.deepEqual(again.files.map((file) => file.name), ['plans.bin']);
    transfers.start(ids[1], SERVER);
    assert.equal(transfers.get(ids[1]).state, 'running', 'started again, it takes a place');
});

test('files dropped onto a waiting one join it, each once; one that has started takes none', () => {
    const { transfers } = registry();
    const changed = [];
    transfers.changed = (card) => changed.push(card.id);
    const waiting = transfers.add({ owner: 1, files: [{ path: '/secret/a.bin', name: 'a.bin', size: 1 }], options: OPTIONS });
    assert.deepEqual(changed, [waiting.id], 'the window hears of a new one');
    const more = [{ path: '/secret/a.bin', name: 'a.bin', size: 1 }, { path: '/secret/b.bin', name: 'b.bin', size: 2 }, { path: '/secret/b.bin', name: 'b.bin', size: 2 }];
    assert.deepEqual(transfers.addFiles(waiting.id, more), { added: 1, skipped: 2 });
    assert.deepEqual(transfers.get(waiting.id).files.map((file) => file.name), ['a.bin', 'b.bin']);
    assert.equal(changed.length, 2);
    assert.deepEqual(transfers.addFiles(waiting.id, more.slice(0, 1)), { added: 0, skipped: 1 });
    assert.equal(changed.length, 2, 'nothing changed: nothing to send');

    transfers.start(waiting.id, SERVER);
    assert.equal(transfers.addFiles(waiting.id, more), null, 'started: its files are sealed');
    assert.equal(transfers.get(waiting.id).files.length, 2);
});

test('the window is sent a transfer\'s names and sizes and how it\'s going, never a path', () => {
    const { transfers, startMany } = registry();
    const [id] = startMany(1);
    transfers.updated(id, { ...RUNNING, phase: 'chunk', fileIndex: 0, processedBytes: 1 });
    const drawn = view(transfers.get(id));
    assert.deepEqual(drawn, {
        id, kind: 'upload', state: 'running', files: [{ name: 'plans.bin', size: 1 }], status: 'uploading',
        step: RUNNING.text, phase: 'chunk', percent: 10, fileIndex: 0, canPause: true, deadline: null, reconnecting: false, rate: null, eta: null,
        options: { lifetime: { value: 24, unit: 'hours' }, maxDownloads: 1, encrypt: true, allowFallback: false }, link: null, message: null, code: null, canDelete: false, server: null,
        movedFrom: null, asking: false, mode: 'standard', switched: null, putBack: false, limits: {}, share: null, signingIn: false,
    });
    assert.doesNotMatch(JSON.stringify(drawn), /secret/);
});

/** A pacer on a clock of its own, recording when each value is passed on. */
function paced() {
    let now = 0;
    const timers = [];
    const sent = [];
    const pacer = new Pacer(TRANSFERS.UPDATES_PER_SECOND, (key, value) => sent.push([now, key, value]), {
        now: () => now,
        setTimeout: (fn, ms) => {
            const timer = { at: now + ms, fn };
            timers.push(timer);
            return timer;
        },
        clearTimeout: (timer) => {
            if (timer) timer.fn = null;
        },
    });
    const advance = (ms) => {
        const until = now + ms;
        for (;;) {
            const due = timers.filter((t) => t.fn && t.at <= until).sort((a, b) => a.at - b.at)[0];
            if (!due) break;
            now = due.at;
            const { fn } = due;
            due.fn = null;
            fn();
        }
        now = until;
    };
    return { pacer, sent, advance };
}

test('each transfer\'s progress reaches the window at most 4 times a second, its latest last, and never after it\'s dropped', () => {
    assert.equal(TRANSFERS.UPDATES_PER_SECOND, 4);
    const { pacer, sent, advance } = paced();

    // Forty updates in one second, to each of two transfers.
    for (let i = 0; i < 40; i++) {
        pacer.push('a', i);
        pacer.push('b', i);
        advance(25);
    }
    advance(1000);
    for (const key of ['a', 'b']) {
        const times = sent.filter(([, k]) => k === key).map(([at]) => at);
        for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 250, `${key}: ${times[i - 1]} then ${times[i]}`);
        assert.ok(times.length <= 6, `${key}: ${times.length} in about 1.25 s`);
        assert.equal(sent.filter(([, k]) => k === key).at(-1)[2], 39, 'the latest is sent last');
    }
    assert.deepEqual(sent.slice(0, 2).map(([at, key, value]) => [at, key, value]), [[0, 'a', 0], [0, 'b', 0]], 'the first goes at once');

    pacer.push('a', 'x');
    pacer.push('a', 'y');
    pacer.drop('a');
    advance(1000);
    assert.notEqual(sent.at(-1)[2], 'y', 'nothing of a dropped transfer is sent');
});

test('a change of state goes at once, in place of any progress waiting, which never follows it', () => {
    const { pacer, sent, advance } = paced();
    pacer.push('a', 'added', { now: true });
    advance(1);
    pacer.push('a', 'queued', { now: true });
    pacer.push('a', 'running', { now: true });
    assert.deepEqual(sent, [[0, 'a', 'added'], [1, 'a', 'queued'], [1, 'a', 'running']], 'each at once, in order');

    advance(9);
    pacer.push('a', '10%');
    advance(10);
    assert.equal(sent.length, 3, 'progress waits its turn');
    pacer.push('a', 'done', { now: true });
    assert.deepEqual(sent.at(-1), [20, 'a', 'done']);
    advance(1000);
    assert.equal(sent.length, 4, 'nothing older follows it');

    // Progress after a change of state waits its turn from then.
    pacer.push('a', 'running', { now: true });
    pacer.push('a', '20%');
    advance(249);
    assert.equal(sent.at(-1)[2], 'running');
    advance(1);
    assert.deepEqual(sent.at(-1), [1270, 'a', '20%']);
});

test('only how far a transfer has got is progress: each other change is told as one of state', () => {
    const { transfers } = registry();
    const told = [];
    transfers.changed = (card, progress) => told.push([card.state, card.snapshot?.status ?? null, Boolean(progress)]);
    const { id } = transfers.add({ owner: 1, files: [{ path: '/secret/a.bin', name: 'a.bin', size: 1 }], options: OPTIONS });
    transfers.start(id, SERVER);
    assert.deepEqual(told.splice(0), [['waiting', null, false], ['queued', null, false], ['running', null, false]]);

    transfers.updated(id, RUNNING);
    transfers.updated(id, { ...RUNNING, text: 'Uploading chunk 2 of 3…', percent: 40 });
    assert.deepEqual(told.splice(0), [['running', 'uploading', false], ['running', 'uploading', true]]);
    // Its speed and ETA come and go as progress too.
    transfers.updated(id, { ...RUNNING, percent: 40, rate: 19_084_083, eta: '14:32' });
    assert.deepEqual([view(transfers.get(id)).rate, view(transfers.get(id)).eta], [19_084_083, '14:32'], 'the window is told');
    transfers.updated(id, { ...RUNNING, percent: 40 });
    assert.deepEqual([view(transfers.get(id)).rate, view(transfers.get(id)).eta], [null, null], 'neither is kept once it isn\'t known');
    assert.deepEqual(told.splice(0), [['running', 'uploading', true], ['running', 'uploading', true]]);

    // The connection goes, and comes back: the card says so at once.
    transfers.updated(id, { ...RUNNING, text: 'Reconnecting…', percent: 40, deadline: 1_800_000_000_000, reconnecting: true });
    assert.equal(view(transfers.get(id)).reconnecting, true, 'the window is told');
    transfers.updated(id, { ...RUNNING, text: 'Reconnecting…', percent: 40, deadline: 1_800_000_000_000, reconnecting: false });
    transfers.updated(id, { ...RUNNING, percent: 41, deadline: null });
    transfers.updated(id, { ...RUNNING, percent: 41, deadline: null, canPause: false });
    assert.deepEqual(told.splice(0).map(([, , progress]) => progress), [false, false, false, false]);

    transfers.pause(id);
    told.length = 0;
    transfers.updated(id, PAUSED);
    assert.deepEqual(told.splice(0), [['paused', 'paused', false]]);
    transfers.resume(id);
    transfers.updated(id, RUNNING);
    transfers.resumed(id);
    transfers.ended(id, DONE);
    assert.ok(told.every(([, , progress]) => !progress), JSON.stringify(told));
    assert.equal(told.at(-1)[0], 'done');
});

test('a waiting one takes new options and keeps the files chosen, in order; one that has started takes none', () => {
    const { transfers } = registry();
    const changed = [];
    transfers.changed = (card) => changed.push(card.id);
    const files = ['a.bin', 'b.bin', 'c.bin'].map((name, i) => ({ path: `/secret/${name}`, name, size: i + 1 }));
    const card = transfers.add({ owner: 1, files, options: { lifetime: { value: 24, unit: 'hours' }, maxDownloads: 1 } });
    changed.length = 0;

    assert.equal(transfers.setOptions(card.id, { lifetime: { value: 3, unit: 'days' }, maxDownloads: 10 }), card);
    assert.deepEqual(card.options, { lifetime: { value: 3, unit: 'days' }, maxDownloads: 10 });
    assert.equal(transfers.setOptions(card.id, { files: [0, 2] }), card);
    assert.deepEqual(card.files.map((file) => file.path), ['/secret/a.bin', '/secret/c.bin'], 'the files kept, with their paths');
    assert.deepEqual(card.options, { lifetime: { value: 3, unit: 'days' }, maxDownloads: 10 }, 'what it wasn\'t given stays');
    assert.equal(transfers.setOptions(card.id, { files: [2] }), null, 'no file it hasn\'t got');
    assert.equal(changed.length, 2, 'the window hears of each change');

    transfers.start(card.id, SERVER);
    assert.equal(transfers.setOptions(card.id, { maxDownloads: 5 }), null, 'started: its options are sealed');
    assert.equal(card.options.maxDownloads, 10);
});

test('a done upload can be deleted while the transfer window holds its token: then it says so, its link forgotten, and it can be removed', () => {
    const { transfers, startMany } = registry();
    const [done, other, failed] = startMany(3);
    transfers.ended(done, DONE);
    transfers.ended(other, DONE);
    transfers.ended(failed, { status: 'error', error: 'The server closed the connection.' });
    assert.deepEqual([done, other, failed].map((id) => view(transfers.get(id)).canDelete), [true, true, false]);

    assert.equal(transfers.deleted(failed), null, 'only a done one is deleted');
    assert.equal(transfers.deleted(done).state, 'deleted');
    assert.deepEqual([view(transfers.get(done)).link, view(transfers.get(done)).canDelete], [null, false]);
    assert.equal(transfers.deleted(done), null, 'once');
    assert.equal(transfers.retry(done, 1), null, 'nothing to try again');
    assert.equal(transfers.busy(), false, 'a deleted one is ended');

    // The transfer window stopped: the other can't be deleted from here any more.
    const changed = [];
    transfers.changed = (card) => changed.push(card.id);
    transfers.tokensLost([other, failed]);
    assert.deepEqual([view(transfers.get(other)).canDelete, changed], [false, [other]]);
    assert.equal(view(transfers.get(other)).link, DONE.link, 'its link still works');

    assert.deepEqual(transfers.remove([done, other]).map((card) => card.id), [done, other]);
});

/** A download as main makes one from a link: no files until its list is read, saved to the default folder. */
const addDownload = (transfers) => transfers.add({
    kind: 'download', owner: 1, server: SERVER, host: 'dropgate.test', files: [], options: null, saveTo: { folder: 'default', label: 'Downloads' },
});

test('a download reads its list of files, then waits; Save to changes until it starts; it runs with uploads, counted apart; done, it can be shown', () => {
    const { transfers, started, startMany } = registry();
    const card = addDownload(transfers);
    assert.equal(card.state, 'reading');
    assert.equal(transfers.read(card.id, { files: [{ name: 'Secret plans é.bin', size: 1000 }], encrypted: true }), card);
    assert.equal(transfers.read(card.id, { files: [], encrypted: false }), null, 'read once');
    assert.equal(card.state, 'waiting');
    // Not an upload's: no files dropped on, no upload options.
    assert.equal(transfers.addFiles(card.id, [{ path: '/secret/more.bin' }]), null);
    assert.equal(transfers.setOptions(card.id, { maxDownloads: 5 }), null);

    transfers.saveTo([card.id], { folder: 'a-folder-id', label: 'Projects' });
    assert.deepEqual(view(card).saveTo, { folder: 'a-folder-id', label: 'Projects' });

    // Two uploads run; the download takes the third place, and counts as one downloading.
    startMany(2);
    transfers.start(card.id, SERVER);
    assert.deepEqual(transfers.counts(), { running: 3, paused: 0, queued: 0, sharing: 0, downloading: 1, sending: 0, receiving: 0 });
    assert.equal(started.at(-1), card.id);
    transfers.saveTo([card.id], { folder: 'default', label: 'Downloads' });
    assert.deepEqual(view(card).saveTo, { folder: 'a-folder-id', label: 'Projects' }, 'started: its folder stays');

    transfers.saved(card.id, '/home/will/Projects/Secret plans é.bin');
    transfers.ended(card.id, { status: 'success' });
    const shown = view(card);
    assert.deepEqual([shown.kind, shown.state, shown.host, shown.encrypted, shown.canShow, shown.canDelete, shown.link], ['download', 'done', 'dropgate.test', true, true, false, null]);
    assert.doesNotMatch(JSON.stringify(shown), /home|will\//, 'never where it was saved');
    assert.deepEqual(transfers.remove([card.id]).map(({ id }) => id), [card.id]);
});

test('a bundle\'s download chooses its files and whether as one ZIP while it waits; saved as files it\'s in a folder of its own; a retry keeps the choice', () => {
    const { transfers } = registry();
    const card = addDownload(transfers);
    assert.equal(transfers.choose(card.id, { asZip: true }), null, 'nothing to choose while its list is read');
    transfers.read(card.id, { files: [{ name: 'a.bin', size: 1 }, { name: 'b.bin', size: 2 }, { name: 'c.bin', size: 3 }], encrypted: true });
    assert.deepEqual([view(card).chosen, view(card).asZip, view(card).inFolder], [null, false, true], 'all of them, as files, in a folder of their own');
    assert.equal(transfers.choose(card.id, { files: [0, 3] }), null, 'a file it hasn\'t');
    transfers.choose(card.id, { files: [0, 2], asZip: true });
    assert.deepEqual([view(card).chosen, view(card).asZip, view(card).inFolder], [[0, 2], true, false]);
    transfers.choose(card.id, { asZip: false });
    assert.deepEqual([view(card).chosen, view(card).inFolder], [[0, 2], true], 'the files stay as chosen');
    transfers.choose(card.id, { files: [1] });
    assert.equal(view(card).inFolder, false, 'one file: saved on its own');

    transfers.start(card.id, SERVER);
    assert.equal(transfers.choose(card.id, { files: [0, 1, 2] }), null, 'started: its choice is sealed');
    transfers.ended(card.id, { status: 'error', error: 'The server dropped this download.' });
    transfers.retry(card.id, card.owner);
    assert.deepEqual([card.state, view(card).chosen], ['waiting', [1]], 'tried again, as it was chosen');
    // All of them chosen is no choice.
    transfers.choose(card.id, { files: [0, 1, 2] });
    assert.equal(view(card).chosen, null);
});

test('a download whose list couldn\'t be read fails, with no Retry; one that failed with its list read can wait again; at once follows Settings', () => {
    const { transfers, started } = registry();
    const unread = addDownload(transfers);
    transfers.ended(unread.id, { status: 'error', error: 'The upload wasn\'t found. It may have expired.' });
    assert.equal(unread.state, 'failed');
    assert.equal(transfers.retry(unread.id, 1), null, 'nothing to download again');

    const read = addDownload(transfers);
    transfers.read(read.id, { files: [{ name: 'a.bin', size: 1 }], encrypted: false });
    transfers.start(read.id, SERVER);
    transfers.ended(read.id, { status: 'error', error: 'The connection was lost.' });
    assert.equal(transfers.retry(read.id, 1)?.state, 'waiting');

    // One at once: a second waits, and runs as soon as more are allowed.
    transfers.setAtOnce(1);
    const [first, second] = [addDownload(transfers), addDownload(transfers)];
    for (const { id } of [first, second]) {
        transfers.read(id, { files: [{ name: 'b.bin', size: 1 }], encrypted: false });
        transfers.start(id, SERVER);
    }
    assert.deepEqual([first.state, second.state], ['running', 'queued']);
    transfers.setAtOnce(2);
    assert.deepEqual([second.state, started.at(-1)], ['running', second.id]);
    // Removed while it reads: it goes, and nothing of it is left.
    const reading = addDownload(transfers);
    assert.deepEqual(transfers.remove([reading.id]).map(({ id }) => id), [reading.id]);
});

const directStatus = (status, change = {}) => ({ status, text: '', percent: 10, canPause: status === 'transferring', pausedBy: null, stalled: false, peerAway: false, ...change });
const SHARED = { link: `https://dropgate.test/p2p#${'s'.repeat(43)}`, code: 'ABCD-1234', codeState: 'ready', lastTry: null };

/** A direct send added and started. */
function sendDirect(transfers) {
    const { id } = transfers.add({ owner: null, files: [{ path: '/secret/plans.bin', name: 'plans.bin', size: 1 }], options: OPTIONS });
    transfers.setOptions(id, { mode: 'direct' });
    transfers.start(id, SERVER);
    return id;
}

test('a direct send waits in no place and isn\'t queued; accepted, it runs with every place taken, and the queued wait for it', () => {
    const { transfers, started, startMany, states } = registry();
    const hosted = startMany(4);
    const id = sendDirect(transfers);
    assert.equal(started.at(-1), id, 'started at once, with every place taken');
    for (const status of ['waiting', 'connecting', 'offered']) {
        transfers.updated(id, directStatus(status));
        assert.equal(transfers.get(id).state, 'sharing', status);
    }
    assert.deepEqual(transfers.counts(), { running: 3, paused: 0, queued: 1, sharing: 1, downloading: 0, sending: 0, receiving: 0 });
    assert.equal(transfers.busy(), true);

    transfers.updated(id, directStatus('transferring'));
    assert.deepEqual(transfers.counts(), { running: 4, paused: 0, queued: 1, sharing: 0, downloading: 0, sending: 1, receiving: 0 });
    transfers.ended(hosted[0], DONE);
    assert.deepEqual(states(hosted), ['done', 'running', 'running', 'queued'], 'its place counts: three still run');
    transfers.ended(hosted[1], DONE);
    assert.deepEqual(states(hosted), ['done', 'done', 'running', 'running']);
});

test('a direct transfer paused gives its place up, and resumed by either device it runs at once, never queued', () => {
    const { transfers, resumed, startMany, states } = registry();
    const id = sendDirect(transfers);
    transfers.updated(id, directStatus('transferring'));
    const hosted = startMany(3);
    assert.deepEqual(states(hosted), ['running', 'running', 'queued']);
    transfers.updated(id, directStatus('paused', { pausedBy: 'peer' }));
    assert.deepEqual(states([id, ...hosted]), ['paused', 'running', 'running', 'running'], 'the queued one took its place');
    assert.equal(transfers.pause(id), true, 'held by the other device, it can be held here too');
    assert.equal(transfers.resume(id), true, 'asked in the transfer window, with every place taken');
    assert.equal(transfers.get(id).state, 'paused', 'until it says it runs');
    // The other device resumed it.
    transfers.updated(id, directStatus('transferring'));
    assert.deepEqual(states([id, ...hosted]), ['running', 'running', 'running', 'running']);
    assert.deepEqual(resumed, []);
    // Held while it reconnects, it stays paused; otherwise reconnecting, it keeps its place.
    transfers.updated(id, directStatus('reconnecting', { pausedBy: 'self' }));
    assert.equal(transfers.get(id).state, 'paused');
    transfers.updated(id, directStatus('reconnecting', { peerAway: true }));
    assert.deepEqual([transfers.get(id).state, view(transfers.get(id)).peerAway], ['running', true]);
});

test("Share with Dropgate's own object stays on its upload to the end, and never reaches the page", () => {
    const { transfers } = registry();
    const share = { notice: { close() {} } };
    const { id } = transfers.add({ owner: null, share, files: [{ path: '/secret/plans.bin', name: 'plans.bin', size: 1 }], options: OPTIONS });
    assert.equal(view(transfers.get(id)).share, null);
    transfers.start(id, SERVER);
    const card = transfers.ended(id, { status: 'success', link: 'https://dropgate.test/abc' });
    assert.equal(card.share, share, 'main ends the share by it');
    assert.equal(view(card).share, null);
});

test('what a direct send gives out is on its card only until a recipient is accepted, or it ends', () => {
    const { transfers } = registry();
    const id = sendDirect(transfers);
    const share = () => view(transfers.get(id)).share;
    assert.equal(share(), null);
    transfers.shared(id, SHARED);
    transfers.updated(id, directStatus('connecting'));
    assert.deepEqual(share(), SHARED, 'someone connecting may still fail');
    transfers.shared(id, null);
    assert.equal(share(), null);
    transfers.shared(id, SHARED);
    transfers.updated(id, directStatus('transferring'));
    assert.equal(share(), null);
    transfers.shared(id, SHARED);
    assert.equal(share(), null, 'nor from then on');

    const other = sendDirect(transfers);
    transfers.shared(other, SHARED);
    transfers.ended(other, { status: 'cancelled', by: 'peer', declined: true });
    const ended = view(transfers.get(other));
    assert.deepEqual([ended.state, ended.share, ended.endedBy, ended.declined], ['cancelled', null, 'peer', true]);
    transfers.ended(id, { status: 'success', assurance: 'handed-off' });
    const done = view(transfers.get(id));
    assert.deepEqual([done.state, done.assurance, done.link, done.canDelete], ['done', 'handed-off', null, false], 'nothing on a server to delete');
});

test('a direct download connects, is offered its files, and runs once they are accepted; its link can be tried again only until then', () => {
    const { transfers, started, startMany } = registry();
    startMany(3);
    const add = (fields) => transfers.add({ kind: 'download', direct: true, owner: 1, server: SERVER, host: 'dropgate.test', files: [], options: null, saveTo: { folder: 'default', label: 'Downloads' }, ...fields });
    const { id } = add({});
    assert.equal(transfers.get(id).state, 'waiting', 'nothing is read of a server');
    transfers.start(id, SERVER);
    assert.deepEqual([started.at(-1), transfers.get(id).state, transfers.canAccept(id)], [id, 'sharing', false]);
    assert.equal(transfers.accept(id), null, 'nothing offered yet');

    // It failed before any offer: its link still works.
    transfers.ended(id, { status: 'error', error: 'The sender is busy.' });
    assert.ok(transfers.retry(id, 1));
    transfers.start(id, SERVER);
    transfers.offered(id, [{ name: 'a.bin', size: 1 }, { name: 'b.bin', size: 2 }]);
    transfers.updated(id, directStatus('offered'));
    assert.deepEqual([view(transfers.get(id)).offered, view(transfers.get(id)).files.length, transfers.counts().sharing], [true, 2, 1]);
    assert.ok(transfers.choose(id, { asZip: true }));
    assert.equal(transfers.choose(id, { files: [0] }), null, 'all its files or none');

    assert.equal(transfers.accept(id).id, id);
    // Its last word as an offer comes after.
    transfers.updated(id, directStatus('offered'));
    assert.deepEqual([transfers.get(id).state, transfers.counts().running, transfers.counts().downloading, transfers.counts().receiving], ['running', 4, 0, 1]);
    assert.equal(transfers.choose(id, { asZip: false }), null);
    transfers.ended(id, { status: 'error', error: 'The connection was lost.' });
    assert.equal(transfers.retry(id, 1), null, 'the link is spent');

    const byCode = add({ id: 'an-id-main-made', offered: true, files: [{ name: 'a.bin', size: 1 }] });
    assert.deepEqual([byCode.id, byCode.state, transfers.canAccept(byCode.id)], ['an-id-main-made', 'sharing', true]);
    transfers.ended(byCode.id, { status: 'cancelled' });
    assert.equal(transfers.retry(byCode.id, 1), null);
});

test('a direct one\'s pause, stall and other device gone reach the window at once; its progress is paced', () => {
    const told = [];
    const transfers = new Transfers({ atOnce: 3, start() {}, resume() {}, changed: (_card, progress) => told.push(progress) });
    const id = sendDirect(transfers);
    transfers.updated(id, directStatus('transferring'));
    for (const change of [{ stalled: true }, { stalled: true, peerAway: true }, { stalled: true, peerAway: true, pausedBy: 'peer' }]) {
        told.length = 0;
        transfers.updated(id, directStatus('transferring', change));
        assert.deepEqual(told, [false], JSON.stringify(change));
    }
    told.length = 0;
    transfers.updated(id, directStatus('transferring', { stalled: true, peerAway: true, pausedBy: 'peer', percent: 11 }));
    assert.deepEqual(told, [true]);
});

/** A registry telling of each change, and a card of each kind put in each state, past what led there. */
function everyState() {
    const told = [];
    const gone = [];
    const started = [];
    const transfers = new Transfers({ atOnce: 3, start: (card) => started.push(card.id), resume() {}, changed: (card) => told.push(card.id), removed: (card) => gone.push(card.id) });
    const STATES = ['reading', 'waiting', 'queued', 'sharing', 'running', 'paused', 'done', 'deleted', 'failed', 'cancelled'];
    /** One of a kind ('upload', 'download', 'direct-upload' or 'direct-download') in this state. */
    const one = (kind, state) => {
        const direct = kind.startsWith('direct-');
        const download = kind.endsWith('download');
        const card = transfers.add({
            kind: download ? 'download' : 'upload', owner: 1, server: SERVER, files: [{ path: '/secret/a.bin', name: 'a.bin', size: 1 }, { path: '/secret/b.bin', name: 'b.bin', size: 2 }], options: download ? null : structuredClone(OPTIONS),
            ...(download ? { direct, host: 'dropgate.test', saveTo: { folder: 'default', label: 'Downloads' } } : { mode: direct ? 'direct' : 'standard' }),
        });
        card.state = state;
        return card;
    };
    const KINDS = ['upload', 'download', 'direct-upload', 'direct-download'];
    /** What `act` changes: every kind and state it does anything to, as "kind state". What it leaves alone, it leaves as it was, and tells nobody. */
    const takes = (act) => {
        const taken = [];
        for (const kind of KINDS) {
            for (const state of STATES) {
                const card = one(kind, state);
                const before = JSON.stringify(card);
                told.length = 0;
                act(card);
                if (JSON.stringify(card) !== before) {
                    assert.ok(told.includes(card.id), `${kind} ${state}: a change is told`);
                    taken.push(`${kind} ${state}`);
                } else {
                    assert.deepEqual(told, [], `${kind} ${state}: no change, nothing told`);
                }
                card.state = 'done';
                transfers.remove([card.id]);
            }
        }
        return taken;
    };
    return { transfers, told, gone, started, one, takes };
}

test('each change is taken only by the kind of transfer it\'s for, in the states it can be made in, and told to the window', () => {
    const { transfers, takes } = everyState();
    const at = (kind, ...states) => states.map((state) => `${kind} ${state}`);
    const files = [{ name: 'c.bin', size: 3 }];
    assert.deepEqual(takes((card) => transfers.read(card.id, { files, encrypted: true })), [...at('download', 'reading'), ...at('direct-download', 'reading')]);
    assert.deepEqual(takes((card) => transfers.shared(card.id, { link: 'x' })), [...at('upload', 'sharing'), ...at('direct-upload', 'sharing')]);
    // Only a direct download connects to be offered anything: an upload says nothing of itself being direct but its mode.
    assert.deepEqual(takes((card) => transfers.offered(card.id, files)), at('direct-download', 'sharing'));
    assert.deepEqual(takes((card) => transfers.saveTo([card.id], { folder: 'x', label: 'X' })), [...at('download', 'reading', 'waiting'), ...at('direct-download', 'reading', 'waiting', 'sharing')]);
    assert.deepEqual(takes((card) => transfers.choose(card.id, { asZip: true })), [...at('download', 'waiting'), ...at('direct-download', 'waiting', 'sharing')]);
    assert.deepEqual(takes((card) => transfers.addFiles(card.id, [{ path: '/secret/c.bin', name: 'c.bin', size: 3 }])), [...at('upload', 'waiting'), ...at('direct-upload', 'waiting')]);
    assert.deepEqual(takes((card) => transfers.setOptions(card.id, { pauseLimitMs: 60_000 })), [...at('upload', 'waiting'), ...at('direct-upload', 'waiting')]);
    const other = { lifetime: { value: 1, unit: 'days' }, maxDownloads: 2, allowFallback: true };
    assert.deepEqual(takes((card) => transfers.setServer(card.id, { id: 's', name: 'Other', host: 'other.test' }, other)), [...at('upload', 'waiting'), ...at('direct-upload', 'waiting')]);
    assert.deepEqual(takes((card) => transfers.trying(card.id, 'Trying…')), [...at('upload', 'running'), ...at('direct-upload', 'running')]);
    const to = { savedServer: { id: 's' }, server: SERVER, options: {}, from: { id: 'f' } };
    assert.deepEqual(takes((card) => transfers.moveTo(card.id, to)), [...at('upload', 'running'), ...at('direct-upload', 'running')]);
    assert.deepEqual(takes((card) => transfers.hold(card.id, { ...to, ask: {} })), [...at('upload', 'running'), ...at('direct-upload', 'running')]);
    assert.deepEqual(takes((card) => transfers.deleted(card.id)), ['upload', 'download', 'direct-upload', 'direct-download'].map((kind) => `${kind} done`));
});

test('a transfer that has gone takes nothing and answers nothing', () => {
    const { transfers, told } = everyState();
    const gone = 'never-made';
    const file = { path: '/a', name: 'a', size: 1 };
    for (const answer of [
        transfers.read(gone, { files: [], encrypted: true }), transfers.choose(gone, {}), transfers.accept(gone), transfers.addFiles(gone, [file]), transfers.setOptions(gone, {}), transfers.trying(gone, ''),
        transfers.setServer(gone, {}, { lifetime: {} }), transfers.moveTo(gone, {}), transfers.hold(gone, {}), transfers.deleted(gone), transfers.retry(gone, 1), transfers.withdraw(gone), transfers.ended(gone, DONE),
    ]) assert.equal(answer, null);
    assert.deepEqual([transfers.pause(gone), transfers.resume(gone), transfers.canAccept(gone), transfers.remove([gone])], [false, false, false, []]);
    for (const nothing of [
        transfers.start(gone, SERVER), transfers.updated(gone, RUNNING), transfers.resumed(gone), transfers.shared(gone, SHARED), transfers.offered(gone, []), transfers.saveTo([gone], {}),
        transfers.signingIn(gone, true), transfers.saved(gone, '/a'), transfers.tokensLost([gone]),
    ]) assert.equal(nothing, undefined);
    assert.deepEqual([told, transfers.list()], [[], []]);
});

test('a direct one starts once, on the server it has or the one given, and never as the app quits', () => {
    const { transfers, started, one } = everyState();
    const mine = one('direct-upload', 'waiting');
    const other = { url: 'https://other.test', allowInsecure: false };
    transfers.start(mine.id, other);
    assert.deepEqual([mine.server, mine.state, mine.started], [SERVER, 'sharing', true], 'its own server stays');
    transfers.start(mine.id, other);
    assert.deepEqual(started, [mine.id], 'asked again, it isn\'t started twice');
    assert.equal(transfers.withdraw(mine.id), null, 'the transfer window has it');

    const late = transfers.add({ owner: 1, mode: 'direct', files: [], options: OPTIONS });
    transfers.close();
    assert.equal(transfers.has(late.id), false);
    assert.equal(transfers.has(mine.id), true, 'one that started is ended by the transfer window');
    const after = transfers.add({ owner: 1, mode: 'direct', files: [], options: OPTIONS });
    transfers.start(after.id, other);
    assert.deepEqual([after.state, started], ['waiting', [mine.id]]);
});

test('what a direct send gives out is copied, and a second offer changes nothing of the first', () => {
    const { transfers, told, one } = everyState();
    const sender = one('direct-upload', 'sharing');
    const given = { ...SHARED };
    transfers.shared(sender.id, given);
    given.code = 'WXYZ-9876';
    assert.equal(view(sender).share.code, 'ABCD-1234');
    const receiver = one('direct-download', 'sharing');
    transfers.offered(receiver.id, [{ name: 'a.bin', size: 1, path: '/secret' }]);
    assert.deepEqual(receiver.files, [{ name: 'a.bin', size: 1 }], 'a name and a size, and nothing more');
    told.length = 0;
    transfers.offered(receiver.id, [{ name: 'other.bin', size: 9 }]);
    assert.deepEqual([receiver.files, told], [[{ name: 'a.bin', size: 1 }], []]);
});

test('resume answers for each state: only a paused one is asked of the transfer window, and one already running is as asked', () => {
    const { transfers, one } = everyState();
    for (const kind of ['upload', 'direct-upload']) {
        for (const [state, answer] of [['waiting', false], ['queued', false], ['sharing', false], ['running', true], ['paused', true], ['done', false], ['cancelled', false]]) {
            const card = one(kind, state);
            assert.equal(transfers.resume(card.id), answer, `${kind} ${state}`);
            assert.equal(card.state, state === 'paused' && kind === 'upload' ? 'running' : state, `${kind} ${state}`);
            card.state = 'done';
        }
    }
    // Pause: one running, or a direct one held by the other device; one queued for its first start isn't the window's yet.
    for (const [kind, state, answer] of [['upload', 'running', true], ['upload', 'paused', false], ['upload', 'queued', false], ['direct-upload', 'paused', true], ['direct-download', 'paused', true], ['direct-upload', 'sharing', false], ['direct-upload', 'done', false]]) {
        const card = one(kind, state);
        assert.equal(transfers.pause(card.id), answer, `${kind} ${state}`);
        assert.equal(card.state, state);
        card.state = 'done';
    }
});

test('one that ends while it waits to resume leaves nothing of that behind, and tried again it starts from the beginning', () => {
    const { transfers, started, resumed, startMany, states } = registry();
    const ids = startMany(4);
    transfers.updated(ids[0], PAUSED);
    assert.equal(transfers.resume(ids[0]), false, 'queued: every place is taken');
    transfers.ended(ids[0], { status: 'error', error: 'It was paused too long.', code: 'PAUSED_TOO_LONG' });
    const card = transfers.get(ids[0]);
    assert.deepEqual([card.resumeWhenFree, card.resuming, view(card).code, view(card).message, view(card).link], [false, false, 'PAUSED_TOO_LONG', 'It was paused too long.', null]);
    assert.ok(transfers.retry(ids[0], 1));
    assert.equal(view(card).code, null);
    transfers.start(ids[0], SERVER);
    transfers.ended(ids[1], DONE);
    assert.deepEqual([states([ids[0]]), started.at(-1), resumed], [['running'], ids[0], []], 'started, not resumed');
    transfers.ended(ids[0], { status: 'error', error: 'No.' });
    assert.equal(view(card).code, null, 'a failure with no code says none');
    assert.equal(transfers.ended(ids[0], DONE), null, 'its one outcome stays');
    assert.equal(card.state, 'failed');
});

test('one taken back gives its turn to the next, and the window is told it has gone', () => {
    const { transfers, gone, one } = everyState();
    const waiting = one('direct-upload', 'waiting');
    assert.equal(transfers.withdraw(waiting.id), waiting);
    assert.deepEqual([transfers.has(waiting.id), gone], [false, [waiting.id]]);
    for (const state of ['done', 'failed', 'cancelled']) {
        const ended = one('upload', state);
        assert.equal(transfers.withdraw(ended.id), null, state);
        assert.ok(transfers.has(ended.id));
    }
    // Remove takes the ended and the waiting alone: a direct one sharing is cancelled instead.
    for (const state of ['queued', 'sharing', 'running', 'paused']) {
        const card = one('direct-upload', state);
        assert.deepEqual(transfers.remove([card.id]), [], state);
    }
});

test('an upload held for an answer gives its place up and waits on the next server, keeping the first it was for, and what to put back', () => {
    const { transfers, started, startMany, states } = registry();
    const ids = startMany(4);
    const card = transfers.get(ids[0]);
    card.savedServer = { id: 'first', name: 'First', host: 'first.test' };
    const was = { savedServer: card.savedServer, server: card.server, options: { ...card.options }, movedFrom: null };
    const ask = { kind: 'step-down' };
    const next = { id: 'next', name: 'Next', host: 'next.test' };
    assert.equal(transfers.hold(ids[0], { savedServer: next, server: { url: 'https://next.test', allowInsecure: false }, options: { maxDownloads: 5 }, from: was.savedServer, ask }), card);
    assert.deepEqual([states(ids), started.at(-1)], [['waiting', 'running', 'running', 'running'], ids[3]], 'its place goes to the one queued');
    assert.deepEqual([card.savedServer, card.server.url, card.options.maxDownloads, card.movedFrom, card.started, card.snapshot], [next, 'https://next.test', 5, was.savedServer, false, null]);
    assert.deepEqual(card.ask, { ...ask, restore: was });
    assert.deepEqual([view(card).asking, view(card).movedFrom], [true, was.savedServer]);
    // A check changing what servers can take leaves the one being asked about as it is, and a share's.
    const share = transfers.add({ owner: null, files: [], options: OPTIONS });
    const mine = transfers.add({ owner: 1, files: [], options: OPTIONS });
    const running = transfers.get(ids[1]);
    card.owner = running.owner = 1;
    transfers.switchModes(() => ({ mode: 'direct', why: 'over-limit' }));
    assert.deepEqual([card, share, running, mine].map(({ mode, switched }) => [mode, switched]), [['standard', null], ['standard', null], ['standard', null], ['direct', 'over-limit']]);
    // Moved again, it still says the first.
    transfers.start(ids[0]);
    transfers.ended(ids[1], DONE);
    assert.ok(transfers.hold(ids[0], { savedServer: was.savedServer, server: SERVER, options: {}, from: next, ask }));
    assert.deepEqual([card.movedFrom, card.ask.restore.movedFrom], [was.savedServer, was.savedServer]);
});

test('before its first snapshot a card says nothing of how it goes; each of its own fields is the page\'s alone', () => {
    const { transfers, one } = everyState();
    const upload = one('direct-upload', 'waiting');
    const empty = view(upload);
    for (const field of ['status', 'step', 'phase', 'percent', 'fileIndex', 'deadline', 'rate', 'eta', 'pausedBy', 'link', 'message', 'code', 'assurance', 'endedBy', 'share', 'movedFrom', 'switched']) assert.equal(empty[field], null, field);
    for (const field of ['canPause', 'reconnecting', 'stalled', 'peerAway', 'declined', 'canDelete', 'asking', 'putBack', 'signingIn']) assert.equal(empty[field], false, field);
    assert.deepEqual([empty.host, empty.canShow, empty.offered], [undefined, undefined, undefined], 'a download\'s own');
    upload.state = 'sharing';
    transfers.updated(upload.id, { ...directStatus('paused', { pausedBy: 'both', stalled: true }), deadline: 1_800_000_000_000, fileIndex: 0 });
    const { pausedBy, stalled, peerAway, deadline, fileIndex } = view(upload);
    assert.deepEqual([pausedBy, stalled, peerAway, deadline, fileIndex], ['both', true, false, 1_800_000_000_000, 0]);

    const download = one('direct-download', 'sharing');
    download.saveTo = undefined;
    assert.deepEqual([view(download).offered, view(download).saveTo, view(download).mode, view(download).share], [false, null, undefined, undefined]);
    transfers.offered(download.id, [{ name: 'a.bin', size: 1 }]);
    assert.equal(view(download).offered, true);
    transfers.accept(download.id);
    assert.equal(view(download).offered, false, 'accepted, it\'s no longer an offer');
    transfers.saved(download.id, '/downloads/a.bin');
    assert.equal(view(download).canShow, false, 'not until it\'s done');
    transfers.ended(download.id, { status: 'success', assurance: 'saved' });
    assert.deepEqual([view(download).canShow, JSON.stringify(view(download)).includes('/downloads')], [true, false]);
    const unsaved = one('download', 'done');
    assert.equal(view(unsaved).canShow, false);
});

test('each of a direct send\'s options changes alone, and its server is the one chosen last', () => {
    const { transfers, told, one } = everyState();
    const card = one('direct-upload', 'waiting');
    transfers.setOptions(card.id, { pauseLimitMs: 60_000 });
    transfers.setOptions(card.id, { reconnectMs: 30_000 });
    transfers.setOptions(card.id, { allowFallback: false });
    assert.deepEqual(view(card).limits, { pauseLimitMs: 60_000, reconnectMs: 30_000 });
    // It was going to SERVER: another chosen, that's where it starts.
    const other = { url: 'https://other.test', allowInsecure: false };
    transfers.setServer(card.id, { id: 'o', name: 'Other', host: 'other.test' }, { lifetime: { value: 1, unit: 'days' }, maxDownloads: 1, allowFallback: false });
    transfers.start(card.id, other);
    assert.deepEqual(card.server, other);

    // Standard by hand holds for the files it was chosen for: some taken out, a check may switch it again, and the window is told.
    const standard = one('upload', 'waiting');
    transfers.setOptions(standard.id, { mode: 'standard' });
    transfers.setOptions(standard.id, { files: [0, 1] });
    assert.equal(view(standard).putBack, true, 'the same files');
    transfers.setOptions(standard.id, { files: [0] });
    assert.equal(view(standard).putBack, false);
    const download = one('download', 'waiting');
    told.length = 0;
    const asked = [];
    transfers.switchModes((each) => { asked.push(each.id); return { mode: 'direct', why: 'over-limit' }; });
    assert.deepEqual([asked, told, download.mode], [[standard.id], [standard.id], undefined], 'an upload\'s alone');

    const receiver = one('direct-download', 'sharing');
    transfers.choose(receiver.id, { asZip: true });
    transfers.choose(receiver.id, {});
    assert.equal(receiver.asZip, true);
    const ended = one('direct-upload', 'sharing');
    transfers.ended(ended.id, { status: 'cancelled' });
    assert.deepEqual([view(ended).assurance, view(ended).endedBy], [null, null]);
});
