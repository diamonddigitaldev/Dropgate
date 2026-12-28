// Two pages with one ordered data channel between them, signalled by the test,
// for the survival tests (recovery/survival.spec.mjs). The receiving page makes
// the channel; the sending page sends 64 KiB messages at about 1 MiB/s,
// waiting while more than 1 MiB is buffered, as a transfer does. Each page's
// peer connection is relayPeerConnections()'s, so every packet between them
// goes through the test's UDP relay and the test can cut the network between
// them. It records each page's ICE and connection states and its data channel
// closing, in ms from the outage's start, and can restart ICE as tier 1 will,
// the receiver making the offer.
//
// The pages are served by the test from 127.0.0.1, a secure context, and run
// no Dropgate code: this is the browsers' own WebRTC.
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { relayPeerConnections } from './relay.mjs';

/** Tier 1's restarts: at once, then 1, 2, 4, 8 and 15 s, then every 15 s. */
export const RESTART_DELAYS_MS = [0, 1000, 2000, 4000, 8000, 15000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `until()` (which may be async) true within `ms`, polled every 100 ms. */
export async function waitFor(until, ms) {
    const by = performance.now() + ms;
    while (!(await until())) {
        if (performance.now() > by) return false;
        await sleep(100);
    }
    return true;
}

/** A blank page on 127.0.0.1 for the peers. Stop it with close(). */
export async function startBlankPage() {
    const server = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<!doctype html><meta charset="utf-8"><title>Survival</title>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        origin: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

/** One peer in the page: its states and candidates go to the test, which drives it through window.peer. */
function peerInPage({ role, iceServers }) {
    const CHUNK = 65536;
    const HIGH_WATER = 1048576;
    const RATE = 1048576;
    const pc = new RTCPeerConnection({ iceServers });
    let channel;
    let received = 0;
    const tell = (name, value) => window.__survivalEvent({ name, value });
    pc.addEventListener('iceconnectionstatechange', () => tell('ice', pc.iceConnectionState));
    pc.addEventListener('connectionstatechange', () => tell('connection', pc.connectionState));
    pc.addEventListener('icecandidate', (e) => {
        const c = e.candidate;
        if (c?.candidate) window.__survivalCandidate({ candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null });
    });
    const take = (dc) => {
        channel = dc;
        dc.binaryType = 'arraybuffer';
        dc.addEventListener('close', () => tell('channel', 'closed'));
        dc.addEventListener('message', (e) => {
            received += e.data.byteLength ?? 0;
        });
    };
    // Each page makes its own end, as core does: the sender once it has the offer.
    const makeChannel = () => take(pc.createDataChannel('dgdtp/4', { ordered: true, negotiated: true, id: 0 }));
    if (role === 'receiver') makeChannel();

    let allowance = 0;
    const chunk = new Uint8Array(CHUNK);
    const pump = setInterval(() => {
        if (role !== 'sender' || channel?.readyState !== 'open') return;
        allowance = Math.min(allowance + RATE / 20, 4 * CHUNK);
        while (allowance >= CHUNK && channel.readyState === 'open' && channel.bufferedAmount < HIGH_WATER) {
            try {
                channel.send(chunk);
            } catch {
                return;
            }
            allowance -= CHUNK;
        }
    }, 50);

    window.peer = {
        async offer(restart) {
            if (restart) pc.restartIce();
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            return { type: 'offer', sdp: offer.sdp };
        },
        async answer(description) {
            await pc.setRemoteDescription(description);
            if (!channel) makeChannel();
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            return { type: 'answer', sdp: answer.sdp };
        },
        accept: (description) => pc.setRemoteDescription(description),
        addCandidate: (candidate) => pc.addIceCandidate(candidate).catch(() => undefined),
        state: () => ({ received, channel: channel?.readyState ?? 'none' }),
        close() {
            clearInterval(pump);
            pc.close();
        },
    };
}

/**
 * Two pages, each in a context of its own from `browser`, connected through
 * `relay`, with data flowing from the sender to the receiver.
 * @param {object} o
 * @param {import('@playwright/test').Browser} o.browser
 * @param {import('@playwright/test').BrowserContextOptions} o.contextOptions
 * @param {string} o.origin - startBlankPage()'s
 * @param {import('./relay.mjs').UdpRelay} o.relay
 * @param {RTCIceServer[]} [o.iceServers]
 */
export async function survivalPair({ browser, contextOptions, origin, relay, iceServers = [] }) {
    /** @type {Array<{ t: number, side: 'receiver' | 'sender', name: string, value: string }>} */
    const events = [];
    let cutAt;
    // Before the cut, every event is at -1: the tests look only at what follows it.
    const now = () => (cutAt === undefined ? -1 : Math.round(performance.now() - cutAt));
    const ready = { receiver: false, sender: false };
    const waiting = { receiver: [], sender: [] };
    const chain = { receiver: Promise.resolve(), sender: Promise.resolve() };
    const sides = {};

    // Candidates reach the other page once it has the description they belong to, one at a time, in order.
    const deliver = (to, candidate) => {
        chain[to] = chain[to].then(() => sides[to].page.evaluate((c) => window.peer.addCandidate(c), candidate)).catch(() => undefined);
    };
    const setReady = (side, value) => {
        ready[side] = value;
        if (value) for (const candidate of waiting[side].splice(0)) deliver(side, candidate);
    };

    for (const [side, other] of [['receiver', 'sender'], ['sender', 'receiver']]) {
        const context = await browser.newContext(contextOptions);
        await relayPeerConnections(context, relay);
        const page = await context.newPage();
        await page.exposeBinding('__survivalEvent', (_source, { name, value }) => events.push({ t: now(), side, name, value }));
        await page.exposeBinding('__survivalCandidate', (_source, candidate) => {
            if (ready[other]) deliver(other, candidate);
            else waiting[other].push(candidate);
        });
        await page.goto(origin);
        await page.evaluate(peerInPage, { role: side, iceServers });
        sides[side] = { context, page };
    }
    const call = (side, method, arg) => sides[side].page.evaluate(([m, a]) => window.peer[m](a), [method, arg]);

    const offer = await call('receiver', 'offer', false);
    const answer = await call('sender', 'answer', offer);
    setReady('sender', true);
    await call('receiver', 'accept', answer);
    setReady('receiver', true);

    const restarts = [];
    const restartErrors = [];
    const restartOnce = async () => {
        // The sender takes none of the receiver's new candidates until it has the offer they belong to.
        setReady('sender', false);
        try {
            const restartOffer = await call('receiver', 'offer', true);
            setReady('receiver', false);
            const restartAnswer = await call('sender', 'answer', restartOffer);
            setReady('sender', true);
            await call('receiver', 'accept', restartAnswer);
            restarts.push(now());
        } catch (err) {
            restartErrors.push(String(err?.message ?? err));
        } finally {
            setReady('sender', true);
            setReady('receiver', true);
        }
    };

    return {
        events,
        restarts,
        restartErrors,
        now,
        /** Bytes the receiver has had, and each side's data channel's state. */
        state: async () => {
            const [receiver, sender] = await Promise.all([call('receiver', 'state'), call('sender', 'state')]);
            return { received: receiver.received, receiver: receiver.channel, sender: sender.channel };
        },
        received: async () => (await call('receiver', 'state')).received,
        /** Cuts the network (the relay drops everything) and starts the clock. */
        cut() {
            cutAt = performance.now();
            relay.drop(true);
        },
        /** Lets the network back. */
        restore() {
            relay.drop(false);
        },
        /** Restarts ICE once, the receiver making the offer. */
        restart: restartOnce,
        /** Restarts ICE now and on tier 1's schedule until `done()` says stop. */
        async restartUntil(done) {
            for (let attempt = 0; !done(); attempt += 1) {
                await restartOnce();
                await waitFor(done, RESTART_DELAYS_MS[Math.min(attempt + 1, RESTART_DELAYS_MS.length - 1)]);
            }
        },
        /** The first time `side` reported `name` as `value` after the cut, or undefined. */
        first: (side, name, value) => events.find((e) => e.t >= 0 && e.side === side && e.name === name && e.value === value)?.t,
        /** What happened after the cut, a line each, for a failure's message. */
        story: () => events.filter((e) => e.t >= 0).map((e) => `${(e.t / 1000).toFixed(1)} s ${e.side} ${e.name} ${e.value}`).join('\n') || '(nothing)',
        async close() {
            for (const { context } of Object.values(sides)) await context.close().catch(() => undefined);
        },
    };
}
