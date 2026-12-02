import { performance } from 'node:perf_hooks';
import type { UdpRelay } from './udp-relay.js';

// Two peer connections in this process with one ordered data channel between
// them, signalled directly, for the survival tests (tests/survival.test.ts):
// the offerer makes the channel and receives; the answerer sends 64 KiB
// messages at about 1 MiB/s, waiting while more than 1 MiB is buffered, as a
// transfer does. Every packet between them goes through a UdpRelay (the peer
// connection class is one of relayCandidates()), so the test can cut the
// network between them. It records each side's ICE and connection states and
// its data channel closing, in ms from the outage's start, and the bytes the
// receiver has had; and it can restart ICE as tier 1 will, the receiver making
// the offer.

const CHUNK = 65536;
const HIGH_WATER = 1048576;
const RATE = 1048576;
/** Tier 1's restarts: at once, then 1, 2, 4, 8 and 15 s, then every 15 s. */
export const RESTART_DELAYS_MS = [0, 1000, 2000, 4000, 8000, 15000];

/** What a test needs of a data channel: werift's and node-datachannel's both have it. */
interface ChannelLike {
  readyState: string;
  bufferedAmount: number;
  binaryType?: string;
  send(data: Uint8Array): void;
  addEventListener(event: string, listener: (e: { data?: unknown }) => void): void;
}

/** What a test needs of a peer connection. */
interface PeerLike {
  iceConnectionState: string;
  connectionState: string;
  signalingState: string;
  createDataChannel(label: string, init: { ordered: boolean }): ChannelLike;
  createOffer(): Promise<{ type: string; sdp: string }>;
  createAnswer(): Promise<{ type: string; sdp: string }>;
  setLocalDescription(description: { type: string; sdp: string }): Promise<unknown>;
  setRemoteDescription(description: { type: string; sdp: string }): Promise<unknown>;
  addIceCandidate(candidate: unknown): Promise<unknown>;
  addEventListener(event: string, listener: (e: { candidate?: unknown; channel?: unknown }) => void): void;
  restartIce?(): void;
  close(): unknown;
}

export type Side = 'receiver' | 'sender';

/** One state change or event, at `t` ms from the outage's start (negative before it). */
export interface SurvivalEvent {
  t: number;
  side: Side;
  name: 'ice' | 'connection' | 'channel';
  value: string;
}

export interface SurvivalPair {
  receiver: PeerLike;
  sender: PeerLike;
  events: SurvivalEvent[];
  /** Bytes the receiver has had. */
  received(): number;
  /** Each side's data channel as it was when the pair connected. */
  channels: Record<Side, ChannelLike>;
  /** Every ICE restart negotiated, at ms from the outage's start, and those that threw. */
  restarts: number[];
  restartErrors: string[];
  /** Ms since the outage started (negative before). */
  now(): number;
  /** Cuts the network (the relay drops everything) and starts the clock. */
  cut(): void;
  /** Lets the network back. */
  restore(): void;
  /** Restarts ICE once, the receiver making the offer. */
  restart(): Promise<void>;
  /** Restarts ICE now and on tier 1's schedule until `done()` says stop. */
  restartUntil(done: () => boolean): Promise<void>;
  /** The first time `side` reported `name` as `value` after the cut, or undefined. */
  first(side: Side, name: SurvivalEvent['name'], value: string): number | undefined;
  close(): void;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `until()` true within `ms`, polled every 100 ms. */
export async function waitFor(until: () => boolean, ms: number): Promise<boolean> {
  const by = performance.now() + ms;
  while (!until()) {
    if (performance.now() > by) return false;
    await sleep(100);
  }
  return true;
}

/** Connects two peer connections of `Peer` (relayed through `relay`), and starts the data flowing. */
export async function survivalPair(Peer: new () => unknown, relay: UdpRelay): Promise<SurvivalPair> {
  const receiver = new Peer() as PeerLike;
  const sender = new Peer() as PeerLike;
  const events: SurvivalEvent[] = [];
  let cutAt: number | undefined;
  // Before the cut, every event is at -1: the tests look only at what follows it.
  const now = () => (cutAt === undefined ? -1 : Math.round(performance.now() - cutAt));
  let received = 0;

  for (const [side, pc] of [['receiver', receiver], ['sender', sender]] as const) {
    pc.addEventListener('iceconnectionstatechange', () => events.push({ t: now(), side, name: 'ice', value: pc.iceConnectionState }));
    pc.addEventListener('connectionstatechange', () => events.push({ t: now(), side, name: 'connection', value: pc.connectionState }));
  }

  // Candidates reach the other side once it has the description they belong to, one at a time, in order.
  const ready: Record<Side, boolean> = { receiver: false, sender: false };
  const waiting: Record<Side, unknown[]> = { receiver: [], sender: [] };
  const chain: Record<Side, Promise<unknown>> = { receiver: Promise.resolve(), sender: Promise.resolve() };
  const pcOf = (side: Side) => (side === 'receiver' ? receiver : sender);
  const deliver = (to: Side, candidate: unknown) => {
    chain[to] = chain[to].then(() => pcOf(to).addIceCandidate(candidate)).catch(() => undefined);
  };
  const setReady = (side: Side, value: boolean) => {
    ready[side] = value;
    if (value) for (const candidate of waiting[side].splice(0)) deliver(side, candidate);
  };
  for (const [from, to] of [['receiver', 'sender'], ['sender', 'receiver']] as const) {
    pcOf(from).addEventListener('icecandidate', (e) => {
      const c = e.candidate as { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null | undefined;
      if (!c?.candidate) return;
      const candidate = { candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null };
      if (ready[to]) deliver(to, candidate);
      else waiting[to].push(candidate);
    });
  }

  const watch = (side: Side, channel: ChannelLike) => {
    channel.binaryType = 'arraybuffer';
    channel.addEventListener('close', () => events.push({ t: now(), side, name: 'channel', value: 'closed' }));
  };
  const receiving = receiver.createDataChannel('dgdtp/4', { ordered: true });
  watch('receiver', receiving);
  receiving.addEventListener('message', (e) => {
    const data = e.data as { byteLength?: number; length?: number };
    received += data.byteLength ?? data.length ?? 0;
  });
  const sending = new Promise<ChannelLike>((resolve) => {
    sender.addEventListener('datachannel', (e) => {
      const channel = e.channel as ChannelLike;
      watch('sender', channel);
      resolve(channel);
    });
  });

  const offer = await receiver.createOffer();
  await receiver.setLocalDescription(offer);
  await sender.setRemoteDescription(offer);
  setReady('sender', true);
  const answer = await sender.createAnswer();
  await sender.setLocalDescription(answer);
  await receiver.setRemoteDescription(answer);
  setReady('receiver', true);
  const channel = await sending;

  // The sender's steady flow.
  let allowance = 0;
  const chunk = new Uint8Array(CHUNK);
  const pump = setInterval(() => {
    if (channel.readyState !== 'open') return;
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

  const restarts: number[] = [];
  const restartErrors: string[] = [];
  const restartOnce = async () => {
    // The receiver makes offers. The sender takes none of its new candidates until it has the offer they belong to.
    setReady('sender', false);
    try {
      if (typeof receiver.restartIce !== 'function') throw new Error('restartIce is missing');
      receiver.restartIce();
      const restartOffer = await receiver.createOffer();
      await receiver.setLocalDescription(restartOffer);
      await sender.setRemoteDescription(restartOffer);
      setReady('sender', true);
      setReady('receiver', false);
      const restartAnswer = await sender.createAnswer();
      await sender.setLocalDescription(restartAnswer);
      await receiver.setRemoteDescription(restartAnswer);
      restarts.push(now());
    } catch (err) {
      restartErrors.push(String((err as Error)?.message ?? err));
    } finally {
      setReady('sender', true);
      setReady('receiver', true);
    }
  };

  return {
    receiver,
    sender,
    events,
    received: () => received,
    channels: { receiver: receiving, sender: channel },
    restarts,
    restartErrors,
    now,
    cut() {
      cutAt = performance.now();
      relay.drop(true);
    },
    restore() {
      relay.drop(false);
    },
    restart: restartOnce,
    async restartUntil(done) {
      for (let attempt = 0; !done(); attempt += 1) {
        await restartOnce();
        await waitFor(done, RESTART_DELAYS_MS[Math.min(attempt + 1, RESTART_DELAYS_MS.length - 1)]);
      }
    },
    first(side, name, value) {
      return events.find((e) => e.t >= 0 && e.side === side && e.name === name && e.value === value)?.t;
    },
    close() {
      clearInterval(pump);
      for (const pc of [receiver, sender]) {
        try {
          void pc.close();
        } catch {
          // Already closed.
        }
      }
    },
  };
}
