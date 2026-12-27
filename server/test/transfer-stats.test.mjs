// The stats box's sums (public/js/transfer-stats.js): the speed, the ETA and
// what the Encryption tile says. Every time is given, so nothing waits and the
// machine's own clock is never read.
import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { TransferStats, encryptionOf, formatEta } from '../public/js/transfer-stats.js';

const KB = 1024;
const MB = 1024 * KB;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
// On a minute, so what's rounded up is easy to read.
const START = Date.UTC(2027, 0, 13, 14, 0, 0);

/** Moves `key` on by `bytes` each `every` ms, from `from`, for `ms`; gives the time and bytes it got to. */
function run(stats, key, { from = 0, total, bytes, every = 500, at = START, ms }) {
    let done = from;
    let now = at;
    stats.update(key, { done, total, state: 'moving' }, now);
    while (now < at + ms) {
        now += every;
        done += bytes;
        stats.update(key, { done, total, state: 'moving' }, now);
    }
    return { now, done };
}

describe('the speed', () => {
    test('is the average of the last few seconds, not the last jump', () => {
        const stats = new TransferStats();
        const total = 1_000 * MB;
        let done = 0;
        let now = START;
        stats.update('a', { done, total, state: 'moving' }, now);
        for (const mb of [1, 3, 0.5, 3.5, 2, 2, 1, 3, 2, 2]) {
            now += SECOND;
            done += mb * MB;
            stats.update('a', { done, total, state: 'moving' }, now);
        }
        assert.equal(stats.read(now).speed, 2 * MB);
    });

    test('follows a change of pace within the window, with what came before it forgotten', () => {
        const stats = new TransferStats();
        const total = 10_000 * MB;
        const { now, done } = run(stats, 'a', { total, bytes: 10 * MB, ms: 60 * SECOND });
        assert.equal(stats.read(now).speed, 20 * MB);
        const next = run(stats, 'a', { from: done, total, bytes: MB, at: now, ms: 6 * SECOND });
        assert.equal(stats.read(next.now).speed, 2 * MB);
    });

    test("holds between an upload's pieces, however far apart they are", () => {
        const stats = new TransferStats();
        const { now } = run(stats, 'a', { total: 500 * MB, bytes: 5 * MB, every: 20 * SECOND, ms: 40 * SECOND });
        const speed = stats.read(now).speed;
        assert.equal(speed, 0.25 * MB);
        assert.equal(stats.read(now + 19 * SECOND).speed, speed);
    });

    test('falls as an upload slows down, never to 0 while its pieces still come', () => {
        const stats = new TransferStats();
        const total = 500 * MB;
        const { now, done } = run(stats, 'a', { total, bytes: 5 * MB, every: SECOND, ms: 10 * SECOND });
        assert.equal(stats.read(now).speed, 5 * MB);
        // At 1 MB/s from here, the next piece takes 5 seconds.
        let before = Infinity;
        for (let ms = 0; ms <= 5 * SECOND; ms += 500) {
            const { speed, endsAt } = stats.read(now + ms);
            assert.ok(speed >= MB && speed <= before, `${speed} after ${ms} ms`);
            assert.notEqual(endsAt, null);
            before = speed;
        }
        assert.ok(before < 3 * MB, `${before / MB} MB/s after 5 seconds`);
        stats.update('a', { done: done + 5 * MB, total, state: 'moving' }, now + 5 * SECOND);
        assert.ok(stats.read(now + 5 * SECOND).speed >= MB);
        stats.update('a', { done: done + 10 * MB, total, state: 'moving' }, now + 10 * SECOND);
        assert.equal(stats.read(now + 10 * SECOND).speed, MB);
    });

    test("isn't known until something has been measured", () => {
        const stats = new TransferStats();
        assert.deepEqual(stats.read(START), { speed: null, endsAt: null });
        stats.update('a', { done: 0, total: 5 * MB, state: 'moving' }, START);
        assert.deepEqual(stats.read(START + 10 * SECOND), { speed: null, endsAt: null });
        // Two reports at the same moment are no time to divide by.
        stats.update('a', { done: MB, total: 5 * MB, state: 'moving' }, START);
        assert.deepEqual(stats.read(START), { speed: null, endsAt: null });
    });

    for (const [why, state] of [['a pause', 'waiting'], ['a stall', 'stalled']]) {
        test(`counts neither the time nor the bytes from before ${why}`, () => {
            const stats = new TransferStats();
            const total = 1_000 * MB;
            const first = run(stats, 'a', { total, bytes: 10 * MB, ms: 5 * SECOND });
            stats.update('a', { done: first.done, total, state }, first.now);
            // Short enough that it could pass for a gap between two pieces.
            const at = first.now + 4 * SECOND;
            stats.update('a', { done: first.done, total, state: 'moving' }, at);
            assert.equal(stats.read(at).speed, null);
            const next = run(stats, 'a', { from: first.done, total, bytes: MB, at, ms: 3 * SECOND });
            assert.equal(stats.read(next.now).speed, 2 * MB);
        });
    }

    test("doesn't count bytes that were already there", () => {
        const stats = new TransferStats();
        const { now } = run(stats, 'a', { from: 800 * MB, total: 1_000 * MB, bytes: MB, ms: 3 * SECOND });
        assert.equal(stats.read(now).speed, 2 * MB);
    });

    test('is 0 when its connection says it has stalled, with no ETA', () => {
        const stats = new TransferStats();
        const { now, done } = run(stats, 'a', { total: 100 * MB, bytes: MB, ms: 5 * SECOND });
        stats.update('a', { done, total: 100 * MB, state: 'stalled' }, now);
        assert.deepEqual(stats.read(now), { speed: 0, endsAt: null });
    });

    /** `count` pieces of `mb` MB, one each `apart` seconds from `from`; or each in `parts`, `step` ms apart. */
    const pieces = (count, apart, mb, { from = 0, parts = 1, step = 0 } = {}) => Array.from({ length: count * parts }, (_, i) => ({
        at: (from + Math.floor(i / parts) * apart) * SECOND + (i % parts) * step,
        mb: mb / parts,
    }));

    const DASH = 'a dash';
    // Every way pieces come. For each: the transfers' pieces, then from and to which second the speed is between which
    // MB/s, or that or a dash, or only a dash.
    for (const [what, transfers, expected] of [
        ['5 MB a second, then nothing', [pieces(21, 1, 5)], [[0, 3, 4.5, 5.5, DASH], [3, 20.9, 4.5, 5.5], [21, 50, 0, 5, DASH], [30, 49, DASH], [50.5, 90, 0, 0]]],
        ['5 MB every 2 seconds', [pieces(41, 2, 5)], [[0, 4.5, 2, 3, DASH], [4.5, 80, 2, 3]]],
        ['5 MB every 20 seconds', [pieces(6, 20, 5)], [[0, 21, 0.24, 0.26, DASH], [21, 119, 0.24, 0.26]]],
        ['5 MB every 40 seconds', [pieces(6, 40, 5)], [[0, 41, 0.12, 0.13, DASH], [41, 239, 0.12, 0.13]]],
        ['5 MB every 20 seconds or so', [[0, 14, 40, 58, 80].map((at) => ({ at: at * SECOND, mb: 5 }))], [[0, 15, 0.1, 0.5, DASH], [15, 95, 0.1, 0.5]]],
        ['an upload with its first piece still going', [[{ at: 0, mb: 0 }, ...pieces(4, 40, 5, { from: 40 })]], [[0, 40, DASH], [41, 199, 0.12, 0.13]]],
        ['an upload whose first piece never lands', [[{ at: 0, mb: 0 }]], [[0, 120, DASH]]],
        ['small pieces in bursts 4 seconds apart', [pieces(12, 4, 8, { parts: 101, step: 2 })], [[0, 4.5, 1, 3, DASH], [4.5, 47, 1, 3]]],
        ['a ZIP of small files, 5 to a piece, 8 seconds apart', [pieces(8, 8, 5, { parts: 5, step: 1 })], [[0, 8.3, 0.5, 0.8, DASH], [8.3, 63, 0.5, 0.8]]],
        ['the same, each burst taking longer', [pieces(8, 8, 5, { parts: 5, step: 30 })], [[0, 8.4, 0.5, 0.8, DASH], [8.4, 63, 0.5, 0.8]]],
        ['a ZIP of 100 small files to a piece, a second to write, 8 seconds apart', [pieces(8, 8, 5, { parts: 100, step: 10 })], [[0, 9.5, 0.4, 0.9, DASH], [9.5, 63, 0.4, 0.9]]],
        ['the same, 35 seconds apart', [pieces(6, 35, 5, { parts: 100, step: 10 })], [[0, 36.5, 0.1, 0.2, DASH], [36.5, 209, 0.1, 0.2]]],
        ['small pieces, then nothing', [pieces(51, 0.2, 0.2)], [[0, 3, 0.8, 1.2, DASH], [3, 10, 0.8, 1.2], [10, 40, 0, 1.2, DASH], [20, 39, DASH], [40.5, 90, 0, 0]]],
        ['a short pause, a little more, then nothing', [[...pieces(26, 0.2, 0.2), ...pieces(11, 0.2, 0.2, { from: 9 })]], [[0, 41, 0, 1.2, DASH], [26, 40, DASH], [41.5, 90, 0, 0]]],
        ['8 seconds of nothing, then as before', [[...pieces(11, 1, 5), ...pieces(12, 1, 5, { from: 18 })]], [[18, 21, 4.5, 5.5, DASH], [21, 29, 4.5, 5.5]]],
        ['25 seconds of nothing, then as before', [[...pieces(11, 1, 5), ...pieces(12, 1, 5, { from: 35 })]], [[35, 38, 4.5, 5.5, DASH], [38, 46, 4.5, 5.5]]],
        ['a minute of nothing, then as before', [[...pieces(11, 1, 5), ...pieces(12, 1, 5, { from: 70 })]], [[41, 69, 0, 0], [70.2, 73, 4.5, 5.5, DASH], [73, 81, 4.5, 5.5]]],
        ['a minute of nothing with large pieces far apart, then as before', [[...pieces(5, 10, 5), ...pieces(5, 10, 5, { from: 100 })]], [[71, 99, 0, 0], [100.2, 111, 0.4, 0.6, DASH], [111, 149, 0.4, 0.6]]],
        ['two pieces together, then nothing', [pieces(1, 1, 10, { parts: 2, step: 100 })], [[0, 90, DASH]]],
        ['one piece, then nothing', [pieces(1, 1, 5)], [[0, 90, DASH]]],
        ['5 MB/s, then 1 MB/s', [[...pieces(11, 1, 5), ...pieces(5, 5, 5, { from: 15 })]], [[10, 15, 0.8, 5.5], [21, 35, 0.8, 1.2]]],
        ['5 MB/s, then a third of 1 MB/s', [[...pieces(11, 1, 5), ...pieces(5, 15, 5, { from: 25 })]], [[10, 41, 0.3, 5.5, DASH], [41, 99, 0.3, 0.4]]],
        ['1 MB/s, then 5 MB/s', [[...pieces(4, 5, 5), ...pieces(10, 1, 5, { from: 16 })]], [[16, 22, 0.8, 5.5], [22, 25, 4.5, 5.5]]],
        ['two at once, one of them slow', [pieces(6, 20, 5), pieces(600, 0.2, 0.2)], [[3, 21, 0.9, 1.3], [21, 119, 1.2, 1.3]]],
        ['two at once, one of them stopping', [pieces(21, 1, 5), pieces(401, 0.2, 0.2)], [[10, 20, 5.5, 6.5], [51, 80, 0.8, 1.2]]],
    ]) {
        test(`is right all the way through: ${what}`, () => {
            const stats = new TransferStats();
            const done = transfers.map(() => 0);
            const coming = transfers.flatMap((all, key) => all.map((piece) => ({ ...piece, key }))).sort((a, b) => a.at - b.at);
            for (let ms = 0; ms <= expected.at(-1)[1] * SECOND; ms += 50) {
                while (coming.length > 0 && coming[0].at <= ms) {
                    const { at, mb, key } = coming.shift();
                    done[key] += mb * MB;
                    stats.update(key, { done: done[key], total: 4_000 * MB, state: 'moving' }, START + at);
                }
                const { speed } = stats.read(START + ms);
                for (const [from, to, least, most, or] of expected) {
                    if (ms < from * SECOND || ms > to * SECOND) continue;
                    const right = speed === null ? least === DASH || or === DASH : speed >= least * MB && speed <= most * MB;
                    assert.ok(right, `${speed === null ? 'a dash' : `${speed / MB} MB/s`} at ${ms / SECOND} seconds`);
                }
            }
        });
    }

    test('is never negative when a piece is sent again', () => {
        const stats = new TransferStats();
        const total = 100 * MB;
        const { now, done } = run(stats, 'a', { total, bytes: MB, ms: 4 * SECOND });
        stats.update('a', { done: done - 5 * MB, total, state: 'moving' }, now + 100);
        assert.equal(stats.read(now + 100).speed, 2 * MB);
        const next = run(stats, 'a', { from: done - 5 * MB, total, bytes: MB, at: now + 100, ms: 3 * SECOND });
        const { speed } = stats.read(next.now);
        assert.ok(speed > 1.5 * MB && speed < 2.1 * MB, `${speed / MB} MB/s`);
    });
});

describe('the ETA', () => {
    /** One transfer at 1 MB/s with `left` ms to go, read at START. */
    function withLeft(left) {
        const stats = new TransferStats();
        const total = 10 * MB + (left / SECOND) * MB;
        run(stats, 'a', { total, bytes: MB, every: SECOND, at: START - 10 * SECOND, ms: 10 * SECOND });
        return stats;
    }

    test('is rounded up to the minute', () => {
        assert.equal(withLeft(31 * MINUTE + SECOND).read(START).endsAt, START + 32 * MINUTE);
        assert.equal(withLeft(31 * MINUTE).read(START).endsAt, START + 31 * MINUTE);
    });

    /** Paces one transfer so its estimate is `off` ms from the first, a while later. */
    function estimateMoves(left, off) {
        const stats = withLeft(left);
        const before = stats.read(START).endsAt;
        // More bytes at the same speed push the estimate by exactly their time.
        stats.update('a', { done: 10 * MB, total: 10 * MB + ((left + off) / SECOND) * MB, state: 'moving' }, START);
        return { before, after: stats.read(START).endsAt };
    }

    test('stays put while the estimate wobbles by a minute, or a twentieth of what is left', () => {
        const near = estimateMoves(10 * MINUTE + SECOND, MINUTE - SECOND);
        assert.equal(near.after, near.before);
        const far = estimateMoves(100 * MINUTE, 5 * MINUTE);
        assert.equal(far.after, far.before);
    });

    test('moves once the estimate is further off than that', () => {
        assert.equal(estimateMoves(10 * MINUTE, 2 * MINUTE).after, START + 12 * MINUTE);
        assert.equal(estimateMoves(100 * MINUTE, 7 * MINUTE).after, START + 107 * MINUTE);
    });

    test('is never in the past', () => {
        const stats = withLeft(30 * SECOND);
        assert.equal(stats.read(START).endsAt, START + MINUTE);
        // It slowed down: a little was still left when that minute came.
        const total = 40 * MB;
        let now = START;
        for (let done = 11; done <= 34; done++) stats.update('a', { done: done * MB, total, state: 'moving' }, now += 2.7 * SECOND);
        assert.ok(now > START + MINUTE);
        assert.equal(stats.read(now).endsAt, START + 2 * MINUTE);
    });

    test("isn't known while it's paused or reconnecting", () => {
        const stats = withLeft(10 * MINUTE);
        assert.notEqual(stats.read(START).endsAt, null);
        stats.update('a', { done: 10 * MB, total: 610 * MB, state: 'waiting' }, START);
        assert.deepEqual(stats.read(START), { speed: null, endsAt: null });
    });

    test('is a new one after a pause, not the one shown before it', () => {
        const stats = new TransferStats();
        const total = 610 * MB;
        const first = run(stats, 'a', { total, bytes: MB, every: SECOND, at: START - 10 * SECOND, ms: 10 * SECOND });
        assert.equal(stats.read(START).endsAt, START + 10 * MINUTE);
        // 45 seconds is a wobble while it runs; after a pause it's the time it was paused.
        stats.update('a', { done: first.done, total, state: 'waiting' }, START);
        const next = run(stats, 'a', { from: first.done, total, bytes: MB, every: SECOND, at: START + 45 * SECOND, ms: 5 * SECOND });
        assert.equal(stats.read(next.now).endsAt, START + 11 * MINUTE);
    });
});

describe('several at once', () => {
    const total = 100 * MB;
    /** Two transfers at 2 MB/s and 1 MB/s, together, for 5 seconds. */
    function two() {
        const stats = new TransferStats();
        const a = run(stats, 'a', { total, bytes: MB, ms: 5 * SECOND });
        const b = run(stats, 'b', { total, bytes: 0.5 * MB, ms: 5 * SECOND });
        return { stats, now: a.now, a, b };
    }

    test('are one speed, and one ETA for everything left', () => {
        const { stats, now } = two();
        const { speed, endsAt } = stats.read(now);
        assert.equal(speed, 3 * MB);
        // 185 MB left at 3 MB/s: 1:01.7 from 14:00:05.
        assert.equal(endsAt, START + 2 * MINUTE);
    });

    test('one that starts part-way adds what it has left', () => {
        const { stats, now } = two();
        stats.read(now);
        stats.update('c', { done: 0, total: 1_000 * MB, state: 'moving' }, now);
        assert.deepEqual(stats.read(now), { speed: 3 * MB, endsAt: null });
        // Once its own speed is known too: 1,173 MB left at 4 MB/s, from 14:00:08.
        const later = now + 3 * SECOND;
        for (const [key, from, bytes, of] of [['a', 10 * MB, MB, total], ['b', 5 * MB, 0.5 * MB, total], ['c', 0, 0.5 * MB, 1_000 * MB]]) {
            run(stats, key, { from, total: of, bytes, at: now, ms: 3 * SECOND });
        }
        const { speed, endsAt } = stats.read(later + 200);
        assert.equal(speed, 4 * MB);
        assert.equal(endsAt, START + 6 * MINUTE);
    });

    /** Each transfer's pieces, each at a second and of some MB, and the total each is; read once a second. */
    function* readThrough(transfers, seconds) {
        const stats = new TransferStats();
        const done = transfers.map(() => 0);
        for (let s = 0; s <= seconds; s++) {
            for (const [key, { pieces, mb }] of transfers.entries()) {
                for (const piece of pieces.filter(({ at }) => at === s)) {
                    done[key] += piece.mb * MB;
                    stats.update(key, { done: done[key], total: mb * MB, state: 'moving' }, START + s * SECOND);
                }
            }
            const now = START + s * SECOND + 500;
            const left = transfers.reduce((sum, { mb }, key) => sum + mb * MB - done[key], 0);
            yield { s, left, now, ...stats.read(now) };
        }
    }
    const each = (from, to, apart, mb) => Array.from({ length: Math.floor((to - from) / apart) + 1 }, (_, i) => ({ at: from + i * apart, mb }));

    test('has no ETA while the faster one is quiet, not one hours away', () => {
        const fast = { mb: 4_000, pieces: [...each(0, 20, 1, 5), ...each(90, 120, 1, 5)] };
        const slow = { mb: 100, pieces: each(0, 120, 1, 0.1) };
        for (const { s, now, speed, endsAt } of readThrough([fast, slow], 120)) {
            if (endsAt !== null) assert.ok(endsAt - now < 60 * MINUTE, `${(endsAt - now) / MINUTE} minutes away at ${s} seconds`);
            if (s >= 3) assert.notEqual(speed, null, `the other's speed at ${s} seconds`);
            if (s >= 26 && s < 90) assert.equal(endsAt, null, `at ${s} seconds`);
            if ((s >= 3 && s <= 20) || s >= 93) assert.notEqual(endsAt, null, `at ${s} seconds`);
        }
    });

    test('has no ETA from when a second one starts on a slow link until its speed is known, and then a fair one', () => {
        // 1 MB/s, all for one and then shared by two.
        const first = { mb: 300, pieces: [...each(0, 30, 5, 5), ...each(40, 200, 10, 5)] };
        const second = { mb: 300, pieces: each(35, 200, 10, 5) };
        for (const { s, left, now, endsAt } of readThrough([first, second], 200)) {
            if (s >= 35 && s < 45) assert.equal(endsAt, null, `at ${s} seconds`);
            if (s < 46) continue;
            const real = (left / MB) * SECOND;
            assert.ok(endsAt !== null && endsAt - now > real * 0.7 && endsAt - now < real * 1.4, `${endsAt && (endsAt - now) / real} of what it should be at ${s} seconds`);
        }
    });

    test('one that ends takes its speed and its bytes with it', () => {
        const { stats, now, b } = two();
        stats.end('a');
        const { speed, endsAt } = stats.read(now);
        assert.equal(speed, MB);
        assert.equal(endsAt, Math.ceil((now + ((total - b.done) / MB) * SECOND) / MINUTE) * MINUTE);
    });

    test('has no ETA while one is reconnecting, nor until its speed is known again', () => {
        const { stats, now, a } = two();
        stats.update('a', { done: a.done, total: 1_000 * MB, state: 'waiting' }, now);
        assert.deepEqual(stats.read(now), { speed: MB, endsAt: null });
        // It's back 10 seconds on, and the other never stopped.
        const back = now + 10 * SECOND;
        const { done } = run(stats, 'b', { from: 5 * MB, total, bytes: 0.5 * MB, at: now, ms: 10 * SECOND });
        stats.update('a', { done: a.done, total: 1_000 * MB, state: 'moving' }, back);
        assert.deepEqual(stats.read(back + 300), { speed: MB, endsAt: null });
        run(stats, 'b', { from: done, total, bytes: 0.5 * MB, at: back, ms: 3 * SECOND });
        run(stats, 'a', { from: a.done, total: 1_000 * MB, bytes: MB, at: back, ms: 3 * SECOND });
        // 984 MB and 82 MB left at 3 MB/s, from 14:00:18.
        const { speed, endsAt } = stats.read(back + 3 * SECOND + 200);
        assert.equal(speed, 3 * MB);
        assert.equal(endsAt, START + 7 * MINUTE);
    });

    test('all reconnecting leaves neither known', () => {
        const { stats, now, a, b } = two();
        stats.update('a', { done: a.done, total, state: 'waiting' }, now);
        stats.update('b', { done: b.done, total, state: 'waiting' }, now);
        assert.deepEqual(stats.read(now), { speed: null, endsAt: null });
    });

    test('nothing is left over for the next one once all have ended', () => {
        const { stats, now } = two();
        stats.read(now);
        stats.end('a');
        stats.end('b');
        assert.deepEqual(stats.read(now), { speed: null, endsAt: null });
        stats.update('c', { done: 0, total, state: 'moving' }, now);
        assert.deepEqual(stats.read(now), { speed: null, endsAt: null });
    });
});

describe('the ETA as text', () => {
    const own = process.env.TZ;
    afterEach(() => {
        if (own === undefined) delete process.env.TZ;
        else process.env.TZ = own;
    });
    /** Local times in `zone`, as the viewer's device would write them. */
    const eta = (zone, end, now, locale = 'en-GB') => {
        process.env.TZ = zone;
        return formatEta(new Date(end).getTime(), new Date(now).getTime(), locale);
    };

    test('is in 24 hours, on a device set to 12 too', () => {
        for (const locale of ['en-GB', 'en-US']) {
            assert.equal(eta('UTC', '2027-01-13T14:32Z', '2027-01-13T14:00Z', locale), '14:32');
            assert.equal(eta('UTC', '2027-01-13T00:05Z', '2027-01-13T00:01Z', locale), '00:05');
        }
    });

    test("is in the viewer's own time zone", () => {
        assert.equal(eta('Australia/Sydney', '2027-01-13T02:32Z', '2027-01-13T02:00Z'), '13:32');
        assert.equal(eta('America/New_York', '2027-01-13T15:32Z', '2027-01-13T15:00Z'), '10:32');
    });

    test("follows the device to another time zone, in the device's own language", () => {
        process.env.TZ = 'UTC';
        assert.equal(formatEta(Date.parse('2027-01-13T02:32Z'), Date.parse('2027-01-13T02:00Z')), '02:32');
        process.env.TZ = 'Australia/Sydney';
        assert.equal(formatEta(Date.parse('2027-01-13T02:32Z'), Date.parse('2027-01-13T02:00Z')), '13:32');
        process.env.TZ = 'Europe/London';
        assert.equal(formatEta(Date.parse('2027-01-13T02:32Z'), Date.parse('2027-01-13T02:00Z')), '02:32');
    });

    test('has the day from midnight on', () => {
        assert.equal(eta('UTC', '2027-01-15T23:59Z', '2027-01-15T23:50Z'), '23:59');
        assert.equal(eta('UTC', '2027-01-16T00:00Z', '2027-01-15T23:50Z'), 'Sat 00:00');
        assert.equal(eta('UTC', '2027-01-16T00:20Z', '2027-01-15T23:50Z'), 'Sat 00:20');
    });

    test('is the date a week or more away, over New Year too', () => {
        assert.equal(eta('UTC', '2027-01-02T10:00Z', '2026-12-27T09:00Z'), 'Sat 10:00');
        assert.equal(eta('UTC', '2027-01-03T10:00Z', '2026-12-27T09:00Z'), '3 Jan');
    });

    test("is right when the clocks change before it, either way", () => {
        // London goes forward at 01:00 on 28 March 2027, and back at 02:00 on 31 October.
        assert.equal(eta('Europe/London', '2027-03-28T01:30Z', '2027-03-28T00:30Z'), '02:30');
        assert.equal(eta('Europe/London', '2027-10-31T01:30Z', '2027-10-31T00:30Z'), '01:30');
        // Six days off by the calendar, though that week is an hour short, and seven, though it's an hour long.
        assert.equal(eta('Europe/London', '2027-04-01T22:30Z', '2027-03-26T00:30Z'), 'Thu 23:30');
        assert.equal(eta('Europe/London', '2027-11-05T00:10Z', '2027-10-29T22:50Z'), '5 Nov');
    });
});

test('the Encryption tile says how it really is, each with an icon of its own', () => {
    assert.deepEqual(encryptionOf({ encrypted: true, plainHttp: false }), { text: 'End-to-End', icon: 'lock', tone: 'good' });
    assert.deepEqual(encryptionOf({ encrypted: true, plainHttp: true }), { text: 'End-to-End', icon: 'gpp_maybe', tone: 'warn' });
    for (const plainHttp of [false, true]) {
        assert.deepEqual(encryptionOf({ encrypted: false, plainHttp }), { text: 'None', icon: 'no_encryption', tone: 'bad' });
    }
});
