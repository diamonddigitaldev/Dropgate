import { afterEach, describe, it, expect } from 'vitest';
import { RTCPeerConnection as NodeDataChannelPeerConnection } from 'node-datachannel/polyfill';
import { survivalPair, waitFor, type SurvivalPair } from './helpers/survival.js';
import { relayCandidates, UdpRelay } from './helpers/udp-relay.js';
import { loopbackThrough, useLoopback } from './helpers/werift-loopback.js';

// How long a data channel survives with the network gone, in the two Node
// runtimes core runs on: werift (the rest of the suite's) and node-datachannel.
// What these pin is what recovery relies on, so if a new version changes it,
// the test says so rather than recovery quietly getting worse.
//
// Two peer connections in this process, one data channel between them with
// data flowing, and every packet through a UDP relay (tests/helpers/udp-relay.ts)
// that drops everything both ways for the outage, then lets it through again.
// Nothing else is touched. Where a test restarts ICE, it does so as recovery's
// first tier will: the receiver makes the offer, starting once ICE or the
// connection says "failed", then again at 1, 2, 4, 8 and 15 s until data moves.
//
// Each outage runs in real time. The bounds are the measured times with room
// for a slow runner.

const MiB = 1048576;
const s = (ms: number | undefined) => (ms === undefined ? 'never' : `${(ms / 1000).toFixed(1)} s`);

let relay: UdpRelay;
let pair: SurvivalPair | undefined;

afterEach(async () => {
  pair?.close();
  pair = undefined;
  await relay?.close();
});

/** What happened, for a failure's message. */
const story = (p: SurvivalPair) => p.events.filter((e) => e.t >= 0).map((e) => `${s(e.t)} ${e.side} ${e.name} ${e.value}`).join('\n') || '(nothing)';

/** That `t` (ms from the cut) is from `lo` to `hi` ms, saying what happened if not. */
function expectWithin(t: number | undefined, lo: number, hi: number, what: string, p: SurvivalPair) {
  expect(t !== undefined && t >= lo && t <= hi, `${what} at ${s(t)}, not ${s(lo)} to ${s(hi)}:
${story(p)}`).toBe(true);
}

/** Data moving to the receiver: wait until it has had some, then a moment more. */
async function flowing(p: SurvivalPair) {
  expect(await waitFor(() => p.received() > 0, 20_000), 'the receiver had data before the outage').toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 2000));
}

describe('werift through a 60 s outage', () => {
  useLoopback(2);

  it('keeps the association: disconnected about 5 s in, failed at 25–30 s, ICE restarts while it is down harmless, the data channel open throughout, and data moving on it again within 5 s of the first restart after the network returns', async () => {
    relay = new UdpRelay();
    pair = await survivalPair(loopbackThrough(relay), relay);
    const p = pair;
    await flowing(p);

    const before = p.received();
    p.cut();
    // Tier 1 starts at the first "failed" either side reports, as the receiver's
    // restart or the sender asking for one. A restart moves the other side's ICE
    // on before it says "failed" itself.
    const firstFailed = () => Math.min(...(['receiver', 'sender'] as const).flatMap((side) => [
      p.first(side, 'ice', 'failed') ?? Infinity, p.first(side, 'connection', 'failed') ?? Infinity,
    ]));
    let restored = false;
    const restarting = waitFor(() => firstFailed() < Infinity, 60_000)
      .then((sawIt) => (sawIt ? p.restartUntil(() => restored) : undefined));
    await waitFor(() => p.now() >= 60_000, 61_000);
    const atRestore = p.received();
    p.restore();
    restored = true;
    await restarting;
    const restartsWhileDown = p.restarts.length;
    // werift's checks for a restart made while the network was down have ended
    // by now; it comes back on the next one, made here at once.
    const restartAt = p.now();
    await p.restart();
    const back = await waitFor(() => p.received() > atRestore, 10_000);
    const backAt = p.now();

    const says = `
${story(p)}`;
    expect(atRestore - before, `bytes the receiver had while the relay dropped everything${says}`).toBeLessThan(MiB / 4);
    for (const side of ['receiver', 'sender'] as const) {
      expectWithin(p.first(side, 'ice', 'disconnected'), 3000, 12_000, `the ${side}'s ICE said disconnected`, p);
      expect(p.first(side, 'channel', 'closed'), `the ${side}'s data channel closed${says}`).toBeUndefined();
      expect(p.channels[side].readyState, `the ${side}'s data channel${says}`).toBe('open');
    }
    expectWithin(firstFailed() < Infinity ? firstFailed() : undefined, 20_000, 36_000, 'ICE or the connection first said failed', p);
    expect(p.restartErrors, `restarts that threw${says}`).toEqual([]);
    expect(restartsWhileDown, `ICE restarts made while the network was down${says}`).toBeGreaterThan(0);
    expect(back, `data moved again on the same channel within 10 s of the restart after the network returned${says}`).toBe(true);
    expectWithin(backAt - restartAt, 0, 5000, 'data moved again after the restart', p);
  }, 120_000);
});

// When node-datachannel's sending side gives up differs by platform: measured
// at 12.7 s on Linux (Node 24, every run) and 19.5 s on Windows. The receiving
// side's is 27.8 s on both.
const SENDER_CLOSES_MS = process.platform === 'linux' ? [10_000, 16_000] : [15_000, 24_000];

describe('node-datachannel with the network gone', () => {
  it("loses the association with no ICE state to warn of it: the sender's data channel closes at about 19.5 s (12.7 s on Linux), the receiver's at about 28 s, and ICE can't be restarted", async () => {
    relay = new UdpRelay();
    pair = await survivalPair(relayCandidates(NodeDataChannelPeerConnection, relay) as unknown as new () => unknown, relay);
    const p = pair;
    await flowing(p);

    const before = p.received();
    p.cut();
    const bothClosed = () => p.first('sender', 'channel', 'closed') !== undefined && p.first('receiver', 'channel', 'closed') !== undefined;
    await waitFor(bothClosed, 45_000);
    const atRestore = p.received();
    p.restore();
    let restart: unknown;
    try {
      p.receiver.restartIce?.();
    } catch (err) {
      restart = err;
    }

    const says = `\n${story(p)}`;
    expect(atRestore - before, `bytes the receiver had while the relay dropped everything${says}`).toBeLessThan(MiB / 4);
    // Nothing warns of the end: a side's ICE and connection states change only
    // as its data channel closes (now and then "disconnected" or "failed" in the
    // same moment as "closed").
    const warnings = p.events.filter((e) => e.t >= 0 && e.name !== 'channel' && e.t < (p.first(e.side, 'channel', 'closed') ?? Infinity) - 100);
    expect(warnings, `ICE and connection states before a side's end${says}`).toEqual([]);
    expectWithin(p.first('sender', 'channel', 'closed'), SENDER_CLOSES_MS[0], SENDER_CLOSES_MS[1], "the sender's data channel closed", p);
    expectWithin(p.first('receiver', 'channel', 'closed'), 19_000, 36_000, "the receiver's data channel closed", p);
    expect(String((restart as Error)?.message ?? restart), 'restartIce()').toMatch(/not implemented/i);
  }, 90_000);
});
