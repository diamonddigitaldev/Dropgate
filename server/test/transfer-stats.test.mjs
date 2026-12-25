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
        assert.equal(stats.read(now + 29 * SECOND).speed, speed);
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
        assert.ok(before < 2 * MB, `${before / MB} MB/s after 5 seconds`);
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
            const next = run(stats, 'a', { from: first.done, total, bytes: MB, at, ms: 2 * SECOND });
            assert.equal(stats.read(next.now).speed, 2 * MB);
        });
    }

    test("doesn't count bytes that were already there", () => {
        const stats = new TransferStats();
        const { now } = run(stats, 'a', { from: 800 * MB, total: 1_000 * MB, bytes: MB, ms: 2 * SECOND });
        assert.equal(stats.read(now).speed, 2 * MB);
    });

    test('is 0 when its connection says it has stalled, with no ETA', () => {
        const stats = new TransferStats();
        const { now, done } = run(stats, 'a', { total: 100 * MB, bytes: MB, ms: 5 * SECOND });
        stats.update('a', { done, total: 100 * MB, state: 'stalled' }, now);
        assert.deepEqual(stats.read(now), { speed: 0, endsAt: null });
    });

    test('is 0 once nothing has come for a while, though nothing said so, and is new when it moves again', () => {
        const stats = new TransferStats();
        const total = 1_000 * MB;
        const { now, done } = run(stats, 'a', { total, bytes: 0.1 * MB, every: 10, ms: 5 * SECOND });
        assert.equal(Math.round(stats.read(now + 2 * SECOND).speed / MB), 10);
        assert.deepEqual(stats.read(now + 4 * SECOND), { speed: 0, endsAt: null });
        const next = run(stats, 'a', { from: done, total, bytes: MB, at: now + 30 * SECOND, ms: 2 * SECOND });
        assert.equal(stats.read(next.now).speed, 2 * MB);
    });

    test('is 0 when it stops just after it started, and right as soon as it moves again', () => {
        const stats = new TransferStats();
        const total = 1_000 * MB;
        stats.update('a', { done: 5 * MB, total, state: 'moving' }, START);
        stats.update('a', { done: 10 * MB, total, state: 'moving' }, START + 100);
        assert.equal(stats.read(START + 2 * SECOND).speed, null);
        assert.equal(stats.read(START + 4 * SECOND).speed, 0);
        const next = run(stats, 'a', { from: 15 * MB, total, bytes: 5 * MB, every: SECOND, at: START + MINUTE, ms: SECOND });
        assert.equal(stats.read(next.now).speed, 5 * MB);
    });

    test('with large pieces, is 0 ten seconds after the last of one a second, and right as soon as it moves again', () => {
        const stats = new TransferStats();
        const total = 1_000 * MB;
        const { now, done } = run(stats, 'a', { total, bytes: 5 * MB, every: SECOND, ms: 10 * SECOND });
        assert.notEqual(stats.read(now + 9 * SECOND).speed, 0);
        assert.deepEqual(stats.read(now + 11 * SECOND), { speed: 0, endsAt: null });
        const next = run(stats, 'a', { from: done, total, bytes: 5 * MB, every: SECOND, at: now + 25 * SECOND, ms: SECOND });
        assert.equal(stats.read(next.now).speed, 5 * MB);
    });

    test('with pieces 20 seconds apart, is 0 a minute after the last', () => {
        const stats = new TransferStats();
        const { now } = run(stats, 'a', { total: 500 * MB, bytes: 5 * MB, every: 20 * SECOND, ms: 40 * SECOND });
        assert.notEqual(stats.read(now + 59 * SECOND).speed, 0);
        assert.equal(stats.read(now + 61 * SECOND).speed, 0);
    });

    test('keeps steady when small pieces come in bursts, seconds apart', () => {
        const stats = new TransferStats();
        const total = 1_000 * MB;
        let done = 0;
        for (let burst = 0; burst < 10; burst++) {
            // 8 MB in a fifth of a second, every 4 seconds: 2 MB/s.
            const at = START + burst * 4 * SECOND;
            for (let i = 0; i <= 200; i += 2) {
                done += (8 * MB) / 101;
                stats.update('a', { done, total, state: 'moving' }, at + i);
            }
            if (burst < 2) continue;
            for (let ms = 200; ms < 4 * SECOND; ms += 100) {
                const { speed } = stats.read(at + ms);
                assert.ok(speed >= MB && speed <= 4 * MB, `${speed / MB} MB/s, ${ms} ms into burst ${burst}`);
            }
        }
    });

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
        // Another transfer's bytes at the same speed push the estimate by exactly their time.
        stats.update('b', { done: 0, total: (off / SECOND) * MB, state: 'waiting' }, START);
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
        const { speed, endsAt } = stats.read(now);
        assert.equal(speed, 3 * MB);
        assert.equal(endsAt, START + 7 * MINUTE);
    });

    test('one that ends takes its speed and its bytes with it', () => {
        const { stats, now, b } = two();
        stats.end('a');
        const { speed, endsAt } = stats.read(now);
        assert.equal(speed, MB);
        assert.equal(endsAt, Math.ceil((now + ((total - b.done) / MB) * SECOND) / MINUTE) * MINUTE);
    });

    test('one reconnecting has no speed, and what it has left still counts', () => {
        const { stats, now, a } = two();
        stats.update('a', { done: a.done, total: 1_000 * MB, state: 'waiting' }, now);
        const { speed, endsAt } = stats.read(now);
        assert.equal(speed, MB);
        // 990 MB and 95 MB, at 1 MB/s.
        assert.equal(endsAt, START + 19 * MINUTE);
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
