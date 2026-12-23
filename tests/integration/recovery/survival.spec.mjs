// How long a data channel survives with the network gone, in each browser
// engine. What these pin is what recovery relies on: Chromium and WebKit keep
// the association through a minute without UDP and come back on an ICE
// restart, while Firefox's dies at its own "failed". If a browser update
// changes that, the test says so rather than recovery quietly getting worse.
//
// Two pages in contexts of their own, one data channel between them with data
// flowing, and every packet through the test's UDP relay (helpers/relay.mjs),
// which drops everything both ways for the outage, then lets it through again.
// Nothing else is touched. Where a test restarts ICE, it does so as recovery's
// first tier will: the receiver makes the offer, starting once ICE or the
// connection says "failed", then again at 1, 2, 4, 8 and 15 s.
//
// Each outage runs in real time. The bounds are the measured times with room
// for a slow runner. WebKit hides its addresses behind mDNS names the relay
// can't reach, so it connects by the server-reflexive candidates the tests'
// own STUN server gives (helpers/stun.mjs), as the direct transfer tests do.
import { expect, test } from '@playwright/test';
import { UdpRelay } from '../helpers/relay.mjs';
import { startStunServer } from '../helpers/stun.mjs';
import { startBlankPage, survivalPair, waitFor } from '../helpers/survival.mjs';

const MiB = 1048576;
const OUTAGE_MS = 60_000;

let blank;
test.beforeAll(async () => {
    blank = await startBlankPage();
});
test.afterAll(async () => {
    await blank?.close();
});

/** Each test's relay, pair and STUN server, closed after it. */
let relay;
let pair;
let stun;
test.afterEach(async () => {
    await pair?.close();
    await relay?.close();
    await stun?.stop();
    pair = undefined;
    relay = undefined;
    stun = undefined;
});

const s = (ms) => (ms === undefined ? 'never' : `${(ms / 1000).toFixed(1)} s`);

/** That `t` (ms from the cut) is from `lo` to `hi` ms, saying what happened if not. */
function expectWithin(t, lo, hi, what) {
    expect(t !== undefined && t >= lo && t <= hi, `${what} at ${s(t)}, not ${s(lo)} to ${s(hi)}:\n${pair.story()}`).toBe(true);
}

/** Two pages in `browser` connected through a new relay, with data reaching the receiver. */
async function connect(browser, permissions, browserName) {
    relay = new UdpRelay();
    stun = browserName === 'webkit' ? await startStunServer({ address: '127.0.0.1' }) : undefined;
    pair = await survivalPair({
        browser,
        contextOptions: { permissions },
        origin: blank.origin,
        relay,
        iceServers: stun ? [{ urls: stun.url }] : [],
    });
    expect(await waitFor(async () => (await pair.received()) > 0, 20_000), 'the receiver had data before the outage').toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2000));
}

/** The first time either side's ICE or connection (or only those in `names`) said "failed", or undefined. */
const firstFailed = (names = ['ice', 'connection']) => {
    const times = ['receiver', 'sender'].flatMap((side) => names.map((name) => pair.first(side, name, 'failed'))).filter((t) => t !== undefined);
    return times.length ? Math.min(...times) : undefined;
};

/**
 * A 60 s outage with tier 1's restarts from the first "failed", then one
 * restart at once when the network is back. What the receiver had through it,
 * and how long after that restart data moved again on the same channel.
 */
async function outageWithRestarts() {
    const before = await pair.received();
    pair.cut();
    let restored = false;
    const restarting = waitFor(() => firstFailed() !== undefined, OUTAGE_MS)
        .then((sawIt) => (sawIt ? pair.restartUntil(() => restored) : undefined));
    await waitFor(() => pair.now() >= OUTAGE_MS, OUTAGE_MS + 1000);
    const atRestore = await pair.received();
    pair.restore();
    restored = true;
    await restarting;
    const restartsWhileDown = pair.restarts.length;
    const restartAt = pair.now();
    await pair.restart();
    const back = await waitFor(async () => (await pair.received()) > atRestore, 10_000);
    return { duringOutage: atRestore - before, restartsWhileDown, back, backAfterRestart: pair.now() - restartAt };
}

/** What every engine that keeps the association shows through outageWithRestarts(). */
async function expectKeptAndBack(run) {
    const says = `\n${pair.story()}`;
    expect(run.duringOutage, `bytes the receiver had while the relay dropped everything${says}`).toBeLessThan(MiB / 4);
    for (const side of ['receiver', 'sender']) {
        expect(pair.first(side, 'channel', 'closed'), `the ${side}'s data channel closed${says}`).toBeUndefined();
    }
    const state = await pair.state();
    expect([state.receiver, state.sender], `each side's data channel${says}`).toEqual(['open', 'open']);
    expect(pair.restartErrors, `restarts that threw${says}`).toEqual([]);
    expect(run.restartsWhileDown, `ICE restarts made while the network was down${says}`).toBeGreaterThan(0);
    expect(run.back, `data moved again on the same channel within 10 s of the restart after the network returned${says}`).toBe(true);
    expectWithin(run.backAfterRestart, 0, 5000, 'data moved again after the restart');
}

test('Chromium keeps the association through 60 s without UDP: disconnected about 5 s in, the connection failed at 16–19 s while ICE never says failed, the data channel open throughout, and data moving on it again within 5 s of an ICE restart', async ({ browser, browserName, permissions }) => {
    test.skip(browserName !== 'chromium', "Chromium's own");
    test.setTimeout(150_000);
    await connect(browser, permissions, browserName);
    const run = await outageWithRestarts();

    for (const side of ['receiver', 'sender']) {
        expectWithin(pair.first(side, 'ice', 'disconnected'), 3000, 14_000, `the ${side}'s ICE said disconnected`);
        expect(pair.first(side, 'ice', 'failed'), `the ${side}'s ICE said failed\n${pair.story()}`).toBeUndefined();
    }
    expectWithin(firstFailed(), 12_000, 25_000, 'the connection first said failed');
    await expectKeptAndBack(run);
});

test('WebKit keeps the association through 60 s without UDP: disconnected about 5 s in, ICE and the connection failed at 15–17.5 s, the data channel open throughout, and data moving on it again within 5 s of an ICE restart', async ({ browser, browserName, permissions }) => {
    test.skip(browserName !== 'webkit', "WebKit's own");
    test.skip(process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    test.setTimeout(150_000);
    await connect(browser, permissions, browserName);
    const run = await outageWithRestarts();

    for (const side of ['receiver', 'sender']) {
        expectWithin(pair.first(side, 'ice', 'disconnected'), 3000, 12_000, `the ${side}'s ICE said disconnected`);
    }
    // Either side's: the restarts that follow can put the other's off by about 30 s.
    expectWithin(firstFailed(['ice']), 12_000, 22_000, 'ICE first said failed');
    expectWithin(firstFailed(), 12_000, 22_000, 'ICE or the connection first said failed');
    await expectKeptAndBack(run);
});

test("Firefox loses the association at its own failed: disconnected about 5 s in, ICE and the connection failed at 25–40 s with the data channel closing then, and nothing back once the network returns", async ({ browser, browserName, permissions }) => {
    test.skip(browserName !== 'firefox', "Firefox's own");
    test.setTimeout(120_000);
    await connect(browser, permissions, browserName);

    // Down until both data channels have closed (no longer than 60 s), with no
    // restart: a restart while the network is down ends it sooner (about 9 s in).
    const before = await pair.received();
    pair.cut();
    const bothClosed = () => pair.first('receiver', 'channel', 'closed') !== undefined && pair.first('sender', 'channel', 'closed') !== undefined;
    await waitFor(bothClosed, OUTAGE_MS);
    const atRestore = await pair.received();
    pair.restore();
    await pair.restart();
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const after = await pair.state();

    const says = `\n${pair.story()}`;
    expect(atRestore - before, `bytes the receiver had while the relay dropped everything${says}`).toBeLessThan(MiB / 4);
    for (const side of ['receiver', 'sender']) {
        expectWithin(pair.first(side, 'ice', 'disconnected'), 3000, 14_000, `the ${side}'s ICE said disconnected`);
        const failed = pair.first(side, 'connection', 'failed');
        expectWithin(failed, 20_000, 45_000, `the ${side}'s connection said failed`);
        expectWithin(pair.first(side, 'ice', 'failed'), 20_000, 45_000, `the ${side}'s ICE said failed`);
        expectWithin(pair.first(side, 'channel', 'closed'), failed - 1000, failed + 1000, `the ${side}'s data channel closed`);
    }
    expect([after.receiver, after.sender], `each side's data channel once the network was back and ICE restarted${says}`).toEqual(['closed', 'closed']);
    expect(after.received, `bytes the receiver had once the network was back${says}`).toBe(atRestore);
});
