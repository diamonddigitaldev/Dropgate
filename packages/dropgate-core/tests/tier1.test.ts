import { afterAll, afterEach, beforeAll, describe, it, expect } from 'vitest';
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { RTCPeerConnection as NodeDataChannelPeerConnection } from 'node-datachannel/polyfill';
import { webCryptoProvider } from '../src/crypto/index.js';
import { DropgateClient } from '../src/index.js';
import type { DirectPeerConnectionClass, DirectReceiveSnapshot, DirectSendSnapshot } from '../src/index.js';
import { connectByLink, type SecureChannel } from '../src/dgdtp/channel.js';
import type { DirectOutcome } from '../src/dgdtp/engine.js';
import { receiveDirect, type DirectReceiver } from '../src/dgdtp/receive.js';
import { receiverRendezvous, rendezvousUrl, senderRendezvous } from '../src/dgdtp/rendezvous.js';
import type { SignalMessage } from '../src/dgdtp/seal.js';
import { sendDirect, type DirectSender } from '../src/dgdtp/send.js';
import { webRtcPeer, type RtcPeerConnectionClass } from '../src/dgdtp/webrtc.js';
import { MemorySink, memoryFile, patterned, sameAs } from './helpers/direct.js';
import { Sockets } from './helpers/test-sockets.js';
import { relayCandidates, UdpRelay } from './helpers/udp-relay.js';
import { asAdapterClass, loopbackThrough, made, useLoopback } from './helpers/werift-loopback.js';
// The server suite's own harness: the real server.js, in a throwaway folder, on a free port.
import { startServer } from '../../../server/test/helpers/harness.mjs';

// Recovery's tier 1 end to end: a direct transfer through the real Dropgate
// server, its two peer connections' every UDP packet through a relay the test
// cuts (tests/helpers/udp-relay.ts) while the rendezvous stays up. werift keeps
// its association through a minute down and comes back on an ICE restart
// made once it's back, so the transfer goes reconnecting, the receiver
// restarts ICE from its own `failed` on the backoff, with each restart's
// offer, answer and candidates on the transfer room's path, and it carries on
// over the same data channel, SCTP association and Noise session: no new
// connection, nothing sent again, the file byte for byte. node-datachannel
// can't restart ICE: it heals by itself from a short drop, and a long one
// closes its data channel, which ends the transfer for now.
//
// Each outage runs in real time. The time back after the network returns is
// what tier 1's backoff gives: with DG_TIER1_TIMES naming a file, each test
// adds its timeline to it.

const provider = webCryptoProvider(globalThis.crypto);
const MiB = 1048576;
/** Adds `text` to the file DG_TIER1_TIMES names, if it names one. */
const record = (text: string) => {
  if (process.env.DG_TIER1_TIMES) appendFileSync(process.env.DG_TIER1_TIMES, `${text}\n\n`);
};

/** The main test's outage: a minute, or DG_TIER1_OUTAGE_MS to measure the time back after others. */
const OUTAGE_MS = Number(process.env.DG_TIER1_OUTAGE_MS ?? 60_000);

interface Server {
  baseUrl: string;
  stop(): Promise<void>;
}

/** Each test's peer connections at most: the transfer's two. */
useLoopback(2);

let relay: UdpRelay | undefined;
afterEach(async () => {
  relay?.drop(false);
  await relay?.close();
  relay = undefined;
});

/** `check` true within `ms`, polled. */
async function until(check: () => boolean, what: string, ms = 10_000, story?: () => string): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.${story ? `\n${story()}` : ''}`);
    await sleep(20);
  }
}

const said = (o: DirectOutcome) => (o.state === 'failed' ? `failed ${o.error.code}` : o.state);

interface Direct {
  sender: DirectSender;
  receiver: DirectReceiver;
  channel: SecureChannel;
  file: Uint8Array;
  sink: MemorySink;
}

/**
 * A direct send and receive, as client.direct makes them (the link's room,
 * then the transfer room and its path, each on a socket of its own), over
 * `Peer`. Offered, not yet accepted.
 */
async function direct(server: Server, sockets: Sockets, Peer: RtcPeerConnectionClass, size: number): Promise<Direct> {
  const url = rendezvousUrl(server.baseUrl);
  const file = patterned(size, 9);
  const sender = await sendDirect(provider, {
    files: [memoryFile('a.bin', file)],
    rendezvous: senderRendezvous({ url, codeLetters: 2, WebSocket: sockets.cls('sender link') }),
    transferRendezvous: () => senderRendezvous({ url, codeLetters: 0, WebSocket: sockets.cls('sender room') }),
    peer: () => webRtcPeer({ RTCPeerConnection: Peer, role: 'sender' }),
  });
  const rendezvous = receiverRendezvous({ url, codeLetters: 2, WebSocket: sockets.cls('receiver') });
  const channel = await connectByLink(provider, {
    rendezvous, secret: sender.room.linkSecret() as Uint8Array, peer: webRtcPeer({ RTCPeerConnection: Peer, role: 'receiver' }),
  });
  const receiver = receiveDirect(provider, channel, { rendezvous });
  await receiver.offer();
  return { sender, receiver, channel, file, sink: new MemorySink() };
}

/** Both sides' transfer room up: the sender's room open with a path, the receiver's path joined. */
const bothUp = (t: Direct) => t.sender.transferRoom?.state === 'open' && t.sender.transferRoom.pathUp && t.receiver.transferPath?.pathUp === true;

/** What each side sends on the transfer room's path from now on, by type, in order. */
function pathFrames(t: Direct): { receiver: string[]; sender: string[] } {
  const frames = { receiver: [] as string[], sender: [] as string[] };
  const path = t.receiver.transferPath as NonNullable<DirectReceiver['transferPath']>;
  const room = t.sender.transferRoom as NonNullable<DirectSender['transferRoom']>;
  const onPath = path.signal.bind(path);
  const inRoom = room.signal.bind(room);
  path.signal = async (message: SignalMessage) => { frames.receiver.push(message.type); return onPath(message); };
  room.signal = async (message: SignalMessage) => { frames.sender.push(message.type); return inRoom(message); };
  return frames;
}

/**
 * A timeline from the cut: each side's ICE and connection states (werift's,
 * from under the adapter, as each changes), and its reconnecting, the
 * receiver's restarts and the sender's RESTARTs, its path's joins, polled
 * every 20 ms.
 */
class Timeline {
  readonly events: Array<{ t: number; what: string }> = [];
  #cutAt = performance.now();
  readonly #last = new Map<string, string>();
  readonly #timer: ReturnType<typeof setInterval>;

  constructor(readonly t: Direct, pcs: Array<{ role: string; pc: (typeof made)[number] }>) {
    for (const { role, pc } of pcs) {
      pc.addEventListener('iceconnectionstatechange', () => this.mark(`${role} ice ${pc.iceConnectionState}`));
      pc.addEventListener('connectionstatechange', () => this.mark(`${role} connection ${pc.connectionState}`));
    }
    this.#timer = setInterval(() => this.look(), 20);
  }

  now(): number { return Math.round(performance.now() - this.#cutAt); }

  cut(): void {
    this.#cutAt = performance.now();
    this.events.length = 0;
    this.mark('cut');
  }

  mark(what: string): void {
    this.events.push({ t: this.now(), what });
  }

  look(): void {
    const { t } = this;
    const values: Record<string, string> = {
      'receiver reconnecting': String(t.receiver.reconnecting),
      'sender reconnecting': String(t.sender.reconnecting),
      'receiver restarts': String(t.receiver.tier1?.restarts ?? 0),
      'sender RESTARTs': String(t.sender.tier1?.restartsAsked ?? 0),
      'receiver joins': String(t.receiver.transferPath?.joins ?? 0),
    };
    for (const [key, value] of Object.entries(values)) {
      if (this.#last.get(key) === value) continue;
      this.#last.set(key, value);
      this.mark(`${key} ${value}`);
    }
  }

  /** The first time `what` was seen, from the cut. */
  first(what: string): number | undefined {
    return this.events.find((e) => e.what === what)?.t;
  }

  story(): string {
    return this.events.map((e) => `${(e.t / 1000).toFixed(1)} s ${e.what}`).join('\n');
  }

  stop(): void {
    clearInterval(this.#timer);
    this.look();
  }
}

/** werift's two peer connections under the adapters: the receiver's made the data channel's offer. */
function weriftPcs() {
  return made.map((pc) => ({ role: pc.localDescription?.type === 'offer' ? 'receiver' : 'sender', pc }));
}

describe('tier 1 over werift, through the real server, its UDP through a relay', () => {
  let server: Server;

  beforeAll(async () => {
    server = (await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0', P2P_STUN_SERVERS: 'none' } })) as Server;
  }, 30_000);

  afterAll(async () => {
    await server?.stop();
  });

  it("60 s down mid-transfer: both sides reconnecting, the receiver restarts from its own `failed` on the backoff, each restart's frames in order on the path, and it comes back on the same data channel, association and Noise session with nothing sent again, byte for byte", async () => {
    relay = new UdpRelay();
    const sockets = new Sockets();
    const t = await direct(server, sockets, asAdapterClass(loopbackThrough(relay)), 24 * MiB);
    await t.receiver.accept({ sink: t.sink });
    await until(() => bothUp(t) && t.sink.writes >= 2, 'the transfer room up, the file arriving');
    const frames = pathFrames(t);
    const pcs = weriftPcs();
    expect(pcs.map((p) => p.role).sort()).toEqual(['receiver', 'sender']);
    const before = {
      hash: t.channel.handshakeHash, sctp: made.map((pc) => pc.sctpTransport), channels: made.map((pc) => pc.channel),
    };
    let closes = 0;
    for (const pc of made) pc.channel?.addEventListener('close', () => { closes += 1; });
    const timeline = new Timeline(t, pcs);
    const story = () => timeline.story();

    timeline.cut();
    (relay as UdpRelay).drop(true);
    const writesAtCut = t.sink.writes;
    await until(() => t.receiver.reconnecting && t.sender.reconnecting, 'both sides reconnecting', 20_000, story);
    await until(() => timeline.now() >= OUTAGE_MS, 'the outage', OUTAGE_MS + 5000);
    // Nothing more of the file got through, and the transfer is still on.
    expect(t.sink.writes - writesAtCut).toBeLessThanOrEqual(4);
    expect(`${t.sender.state} / ${t.receiver.state}`).toBe('transferring / transferring');
    timeline.mark('restore');
    (relay as UdpRelay).drop(false);
    const restoredAt = timeline.now();
    await until(() => !t.receiver.reconnecting && !t.sender.reconnecting, 'both sides back', 30_000, story);
    timeline.mark('back');
    const backAfter = timeline.now() - restoredAt;
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    timeline.stop();
    record(`werift, ${OUTAGE_MS / 1000} s down: back ${(backAfter / 1000).toFixed(1)} s after the network returned\n${story()}`);

    expect(`${said(r)} / ${said(s)}`, story()).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
    // Every block written once: nothing was sent again.
    expect(t.sink.writes).toBe(24);
    // Restarts: none before either side said `failed`, at least one after the network returned.
    const failedAt = Math.min(...['receiver ice failed', 'receiver connection failed', 'sender ice failed', 'sender connection failed']
      .map((what) => timeline.first(what) ?? Infinity));
    const restartTimes = timeline.events.filter((e) => /^receiver restarts [1-9]/.test(e.what)).map((e) => e.t);
    expect(failedAt, story()).toBeLessThan(OUTAGE_MS);
    expect(restartTimes[0], story()).toBeGreaterThanOrEqual(failedAt);
    expect(restartTimes.at(-1), story()).toBeGreaterThan(restoredAt);
    // Back within the backoff's step after the network returned: at most 15 s and its 20%, and the checks' own time.
    expect(backAfter, story()).toBeLessThan(25_000);
    // The same connection all through: the same two peer connections, SCTP associations and data channels, never closed;
    // the same Noise session at generation 0; the same path, and the same room.
    expect(made).toHaveLength(2);
    expect(made.map((pc) => pc.sctpTransport)).toEqual(before.sctp);
    expect(made.map((pc) => pc.channel)).toEqual(before.channels);
    expect(closes).toBe(0);
    expect(t.channel.generation).toBe(0n);
    expect(t.channel.handshakeHash).toEqual(before.hash);
    expect([t.receiver.transferPath?.joins, t.sender.transferRoom?.opens]).toEqual([1, 1]);
    // On the path: each restart's offer, then the receiver's candidates and their end; the sender's RESTART and each answer, then its.
    const restartOf = (types: string[], lead: string) => types.join(' ').replace(new RegExp(`${lead}( candidate)* end-of-candidates`, 'g'), lead.toUpperCase());
    expect(restartOf(frames.receiver, 'offer'), frames.receiver.join(' ')).toMatch(/^(OFFER ?)+$/);
    expect(restartOf(frames.sender, 'answer').replace(/restart ?/g, ''), frames.sender.join(' ')).toMatch(/^(ANSWER ?)+$/);
    expect(frames.receiver.filter((f) => f === 'offer')).toHaveLength(restartTimes.length);
  }, OUTAGE_MS + 90_000);

  it("a restart waits while the path is down (the receiver's socket dropped, no new one reaching the server), and goes as soon as the path is back", async () => {
    relay = new UdpRelay();
    const sockets = new Sockets();
    const t = await direct(server, sockets, asAdapterClass(loopbackThrough(relay)), 24 * MiB);
    await t.receiver.accept({ sink: t.sink });
    await until(() => bothUp(t) && t.sink.writes >= 2, 'the transfer room up, the file arriving');
    const timeline = new Timeline(t, weriftPcs());
    const story = () => timeline.story();

    timeline.cut();
    (relay as UdpRelay).drop(true);
    await sleep(2000);
    // The receiver's network goes too: its path's socket closes, and no new one can reach the server.
    sockets.blocked.add('receiver');
    sockets.of('receiver').at(-1)?.drop();
    timeline.mark('receiver socket dropped');
    await until(() => timeline.first('receiver ice failed') !== undefined || timeline.first('receiver connection failed') !== undefined,
      "the receiver's ICE failed", 40_000, story);
    await until(() => timeline.now() >= 35_000, 'past its failed', 40_000);
    // Its own failed, its network change and the sender's RESTART all came with no path: nothing restarted.
    expect(t.receiver.tier1?.restarts, story()).toBe(0);
    expect(t.receiver.transferPath?.pathUp).toBe(false);
    // The network back, sockets and all: the next JOIN on its backoff brings the path, and the restart goes with it.
    (relay as UdpRelay).drop(false);
    sockets.blocked.delete('receiver');
    timeline.mark('restore');
    await until(() => t.receiver.transferPath?.pathUp === true, 'the path back', 25_000, story);
    const pathAt = timeline.now();
    await until(() => (t.receiver.tier1?.restarts ?? 0) >= 1, 'the restart', 2000, story);
    expect(timeline.now() - pathAt, story()).toBeLessThan(1000);
    // The sender's own failed came with no path either: its RESTART went once the path was back.
    await until(() => (t.sender.tier1?.restartsAsked ?? 0) >= 1, "the sender's RESTART", 2000, story);
    await until(() => !t.receiver.reconnecting && !t.sender.reconnecting, 'both sides back', 20_000, story);
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    timeline.stop();
    record(`werift, the path down too:\n${story()}`);
    expect(`${said(r)} / ${said(s)}`, story()).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
    expect(made).toHaveLength(2);
  }, 120_000);

  it("in a handle's snapshots: `reconnecting` (\"Reconnecting...\") while it's down, then back to transferring, and completed", async () => {
    relay = new UdpRelay();
    const Peer = asAdapterClass(loopbackThrough(relay)) as unknown as DirectPeerConnectionClass;
    const options = { server: server.baseUrl, RTCPeerConnection: Peer };
    const bytes = patterned(24 * MiB, 11);
    const send = await new DropgateClient(options).direct.send({ files: memoryFile('a.bin', bytes) });
    const receive = await new DropgateClient(options).direct.receive({ link: send.share().link as string });
    await receive.offer();
    const sink = new MemorySink();
    const seen: Array<DirectSendSnapshot | DirectReceiveSnapshot> = [];
    const receiverSeen: DirectReceiveSnapshot[] = [];
    send.subscribe((snapshot) => seen.push(snapshot));
    receive.subscribe((snapshot) => receiverSeen.push(snapshot));
    await receive.accept({ sink });
    await until(() => sink.writes >= 2, 'the file arriving');
    (relay as UdpRelay).drop(true);
    await until(() => send.snapshot.status === 'reconnecting' && receive.snapshot.status === 'reconnecting', 'both reconnecting', 20_000);
    expect([send.snapshot.text, receive.snapshot.text]).toEqual(['Reconnecting...', 'Reconnecting...']);
    expect([send.snapshot.canPause, receive.snapshot.canPause]).toEqual([true, true]);
    // A drop this short heals by itself.
    await sleep(4000);
    (relay as UdpRelay).drop(false);
    const [r, s] = await Promise.all([receive.result, send.result]);
    expect([r.status, s.status]).toEqual(['completed', 'completed']);
    expect(sameAs(sink.bytes, bytes)).toBe('the same');
    const order = (list: Array<{ status: string }>) => list.map((x) => x.status).filter((x, i, all) => i === 0 || all[i - 1] !== x);
    expect(order(seen)).toEqual(expect.arrayContaining(['transferring', 'reconnecting', 'completed']));
    const statuses = order(receiverSeen);
    expect(statuses.slice(statuses.indexOf('reconnecting'), statuses.indexOf('reconnecting') + 2)).toEqual(['reconnecting', 'transferring']);
    expect(statuses.at(-1)).toBe('completed');
    expect(statuses.filter((x) => x === 'reconnecting')).toHaveLength(1);
  }, 90_000);
});

describe('node-datachannel, which can\'t restart ICE, through the real server, its UDP through a relay', () => {
  let server: Server;

  beforeAll(async () => {
    server = (await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0', P2P_STUN_SERVERS: 'none' } })) as Server;
  }, 30_000);

  afterAll(async () => {
    await server?.stop();
  });

  /** node-datachannel through the relay; the sink slowed, so the transfer is still going when the network goes. */
  async function slowTransfer(sockets: Sockets) {
    relay = new UdpRelay();
    const Peer = relayCandidates(NodeDataChannelPeerConnection as never, relay) as unknown as RtcPeerConnectionClass;
    const t = await direct(server, sockets, Peer, 64 * MiB);
    t.sink.holdWrite = () => sleep(100);
    await t.receiver.accept({ sink: t.sink });
    await until(() => bothUp(t) && t.sink.writes >= 3, 'the transfer room up, the file arriving');
    return t;
  }

  it('a short drop heals by itself: no restart, and the file byte for byte', async () => {
    const t = await slowTransfer(new Sockets());
    (relay as UdpRelay).drop(true);
    await sleep(5000);
    (relay as UdpRelay).drop(false);
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
    expect(t.receiver.tier1?.restarts).toBe(0);
  }, 90_000);

  it("a long drop goes straight past tier 1: no ICE restart is made, it's reconnecting, then its data channel closes and the transfer ends CONNECTION_LOST on both sides", async () => {
    const t = await slowTransfer(new Sockets());
    let reconnectingSeen = false;
    const seen = setInterval(() => { reconnectingSeen ||= t.receiver.reconnecting || t.sender.reconnecting; }, 20);
    (relay as UdpRelay).drop(true);
    const started = Date.now();
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    clearInterval(seen);
    const endedAfter = Date.now() - started;
    expect(`${said(r)} / ${said(s)}`).toBe('failed CONNECTION_LOST / failed CONNECTION_LOST');
    // Its data channel closes at 12.7 s (Linux) to 30 s: no later than about 35 s with the 2 s for a late CLOSE.
    expect(endedAfter).toBeLessThan(40_000);
    // It tells no ICE state, so it's reconnecting only once nothing has been heard for 15 s: on Linux it has ended by then.
    if (endedAfter > 17_000) expect(reconnectingSeen).toBe(true);
    // It never says `failed` before the end, and can't restart: nothing was tried.
    expect(t.receiver.tier1?.restarts ?? 0).toBeLessThanOrEqual(1);
    expect(t.channel.connection.canRestart && (t.receiver.tier1?.restarts ?? 0) > 0).toBe(false);
  }, 90_000);
});
