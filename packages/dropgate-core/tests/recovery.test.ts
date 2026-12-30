import { describe, it, expect } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { runningStatus, runningText } from '../src/client/direct.js';
import { webCryptoProvider } from '../src/crypto/index.js';
import { DropgateError } from '../src/errors.js';
import type { ChannelConnection, PeerState, SecureChannel } from '../src/dgdtp/channel.js';
import { decodeMessage, encodeMessage } from '../src/dgdtp/messages.js';
import { BROWSER_NETWORK, NO_PATH, Resumer, Tier1, type RecoveryPath } from '../src/dgdtp/recovery.js';
import type { SignalMessage, SignalRole } from '../src/dgdtp/seal.js';
import { channels, transfer } from './helpers/channel-checks.js';
import { FakeClock } from './helpers/direct.js';

// Recovery's tier 1 (src/dgdtp/recovery.ts), each rule on its own: a stand-in
// connection and path, every timer on a clock the test moves, the backoff's
// jitter fixed at nothing. The receiver restarts ICE at its own `failed`, its
// network changing or the sender's RESTART, never at `disconnected`; one at a
// time, on the backoff, until it's back; waiting while the path is down. The
// sender sends RESTART at its own `failed` or network change, once per path.
// Then the channel's own half (src/dgdtp/channel.ts' connection): a restart's
// frames in order through the route it's given, over core's fake peer
// connections; then tier 2's hand-over and the receiver's resume attempts.
// Over real WebRTC through the real server: tests/tier1.test.ts and tier2.test.ts.

const provider = webCryptoProvider(globalThis.crypto);

// As the spec gives them, not read from the code under test: at once, then 1, 2, 4, 8 and 15 s, then every 15 s.
const BACKOFF = [0, 1000, 2000, 4000, 8000, 15000];
const at = (tries: number) => BACKOFF.slice(0, tries + 1).reduce((sum, ms) => sum + ms, 0)
  + Math.max(0, tries + 1 - BACKOFF.length) * 15000;

/** A connection a test drives: its state told, each restart recorded, each answered (or not) by the test. */
class StandInConnection implements ChannelConnection {
  state: PeerState | undefined;
  canRestart = true;
  restarting = false;
  readonly restarts: number[] = [];
  readonly taken: SignalMessage[] = [];
  /** Each restart's answer, for the test to give. */
  readonly answers: Array<(answered: boolean) => void> = [];
  refuse: DropgateError | undefined;
  readonly #listeners = new Set<(state: PeerState) => void>();
  readonly #clock: FakeClock;

  constructor(clock: FakeClock) {
    this.#clock = clock;
  }

  get listening(): number { return this.#listeners.size; }

  onState(listener: (state: PeerState) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  tell(state: PeerState): void {
    this.state = state;
    for (const listener of [...this.#listeners]) listener(state);
  }

  route(): void {}

  restart(): Promise<boolean> {
    if (this.refuse) return Promise.reject(this.refuse);
    this.restarts.push(this.#clock.now());
    this.restarting = true;
    return new Promise((resolve) => {
      this.answers.push((answered) => {
        this.restarting = false;
        resolve(answered);
      });
    });
  }

  /** The last restart answered. */
  answer(): void {
    this.answers.at(-1)?.(true);
  }

  async take(message: SignalMessage): Promise<void> {
    this.taken.push(message);
  }
}

/** A path a test brings up and down: what went on it, and when. */
class StandInPath implements RecoveryPath {
  up = true;
  readonly sent: Array<{ at: number; message: SignalMessage }> = [];
  readonly #clock: FakeClock;

  constructor(clock: FakeClock) {
    this.#clock = clock;
  }

  async signal(message: SignalMessage): Promise<boolean> {
    if (!this.up) return false;
    this.sent.push({ at: this.#clock.now(), message });
    return true;
  }
}

/** Moves `clock` on by `ms`, 100 ms at a time, the sender answering each restart as it's made. */
async function answering(clock: FakeClock, connection: StandInConnection, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 100) {
    if (connection.restarting) connection.answer();
    await clock.advance(Math.min(100, left));
  }
}

function tier1(role: SignalRole, options: { path?: RecoveryPath } = {}) {
  const clock = new FakeClock();
  const connection = new StandInConnection(clock);
  const path = new StandInPath(clock);
  const changes: boolean[] = [];
  let probes = 0;
  let networkChanged: (() => void) | undefined;
  let unwatched = 0;
  let resumes = 0;
  const t: Tier1 = new Tier1({
    role, connection, path: options.path ?? path, timers: clock, random: () => 0.5,
    changed: () => changes.push(t.reconnecting),
    probe: () => {
      probes += 1;
      return BigInt(probes);
    },
    network: (changed) => {
      networkChanged = changed;
      return () => { unwatched += 1; };
    },
    resume: () => { resumes += 1; },
  });
  return {
    t, clock, connection, path, changes,
    probes: () => probes, unwatched: () => unwatched, resumes: () => resumes,
    online: () => networkChanged?.(),
  };
}

describe("tier 1: the receiver's ICE restarts (fake clock)", () => {
  it("at `disconnected` it's reconnecting, with no restart; at `failed` the first restart goes at once, then one at 1, 2, 4, 8 and 15 s and every 15 s after, each once the last one's answer is in", async () => {
    const { t, clock, connection, changes } = tier1('receiver');
    connection.tell('disconnected');
    expect(t.reconnecting).toBe(true);
    expect(changes).toEqual([true]);
    await clock.advance(60_000, 500);
    expect(connection.restarts).toEqual([]);
    connection.tell('failed');
    const from = clock.now();
    expect(connection.restarts).toEqual([from]);
    // Each answered at once: the next goes at its time.
    for (let tries = 1; tries <= 8; tries++) {
      connection.answer();
      await clock.advance(at(tries) - (clock.now() - from), 100);
    }
    expect(connection.restarts.map((ms) => ms - from)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map(at));
    expect(t.restarts).toBe(9);
    expect(changes).toEqual([true]);
  });

  it("one at a time: while a restart's answer hasn't come, the next time passes with no restart; the one after its answer goes", async () => {
    const { clock, connection } = tier1('receiver');
    connection.tell('failed');
    expect(connection.restarts).toHaveLength(1);
    // No answer: 1 s, 2 s and 4 s pass with none of them made.
    await clock.advance(at(3), 100);
    expect(connection.restarts).toHaveLength(1);
    connection.answer();
    await clock.advance(at(4) - at(3), 100);
    expect(connection.restarts).toHaveLength(2);
    expect(connection.restarts[1]).toBe(at(4));
  });

  it("back on the first record heard: no more restarts, and it's no longer reconnecting", async () => {
    const { t, clock, connection, changes } = tier1('receiver');
    connection.tell('failed');
    await answering(clock, connection, at(2) + 100);
    expect(connection.restarts).toHaveLength(3);
    t.heard();
    expect(t.reconnecting).toBe(false);
    connection.answer();
    await clock.advance(120_000, 1000);
    expect(connection.restarts).toHaveLength(3);
    expect(changes).toEqual([true, false]);
    // Heard again with nothing wrong: nothing changes.
    t.heard();
    expect(changes).toEqual([true, false]);
  });

  it('a restart waits while the path is down, and goes once it is back; a restart whose path went is replaced on the new one', async () => {
    const { t, clock, connection, path } = tier1('receiver');
    path.up = false;
    connection.tell('failed');
    await clock.advance(60_000, 1000);
    expect(connection.restarts).toEqual([]);
    path.up = true;
    t.pathUp();
    expect(connection.restarts).toEqual([60_000]);
    // Its answer never comes, and its path goes: the next restart waits for a path, and goes on the new one at once.
    path.up = false;
    await clock.advance(5000, 100);
    expect(connection.restarts).toHaveLength(1);
    path.up = true;
    t.pathUp();
    expect(connection.restarts).toEqual([60_000, 65_000]);
    // That one unanswered on a path still up: none more.
    await clock.advance(30_000, 100);
    expect(connection.restarts).toHaveLength(2);
  });

  it("the sender's RESTART makes it reconnecting and starts the restarts; another while they run starts nothing more; RESUME_ASK makes it reconnecting", async () => {
    const { t, clock, connection, changes } = tier1('receiver');
    await t.signal({ type: 'restart' });
    expect(t.reconnecting).toBe(true);
    expect(connection.restarts).toEqual([0]);
    await clock.advance(500);
    await t.signal({ type: 'restart' });
    expect(connection.restarts).toEqual([0]);
    expect(changes).toEqual([true]);
    const other = tier1('receiver');
    await other.t.signal({ type: 'resume-ask' });
    expect(other.t.reconnecting).toBe(true);
    expect(other.connection.restarts).toEqual([]);
  });

  it("its own network changing restarts at once, even with nothing wrong (made once then), and starts the backoff again while it's reconnecting; the browser's online event counts", async () => {
    const { t, clock, connection, online } = tier1('receiver');
    t.networkChanged();
    expect(connection.restarts).toEqual([0]);
    expect(t.reconnecting).toBe(false);
    connection.answer();
    await clock.advance(60_000, 1000);
    expect(connection.restarts).toEqual([0]);
    // Reconnecting, on the backoff: a network change starts it again from the start.
    connection.tell('failed');
    const from = clock.now();
    await answering(clock, connection, at(3) + 100);
    expect(connection.restarts.slice(1).map((ms) => ms - from)).toEqual([0, at(1), at(2), at(3)]);
    const before = clock.now();
    connection.answer();
    online();
    expect(connection.restarts).toHaveLength(6);
    expect(connection.restarts.at(-1)).toBe(before);
    connection.answer();
    await clock.advance(BACKOFF[1], 100);
    expect(connection.restarts.at(-1)).toBe(before + BACKOFF[1]);
  });

  it("a runtime that can't restart ICE: no restart is tried, and none after one is refused", async () => {
    const cant = tier1('receiver');
    cant.connection.canRestart = false;
    cant.connection.tell('failed');
    await cant.clock.advance(60_000, 1000);
    expect(cant.connection.restarts).toEqual([]);
    expect(cant.t.reconnecting).toBe(true);
    const refused = tier1('receiver');
    refused.connection.refuse = new DropgateError({ code: 'CAPABILITY_UNSUPPORTED' });
    refused.connection.tell('failed');
    await refused.clock.advance(60_000, 1000);
    expect(refused.clock.waiting).toEqual([]);
    expect(refused.t.restarts).toBe(1);
  });

  it('with no transfer room there is no path: reconnecting all the same, and nothing restarted', async () => {
    const { t, clock, connection } = tier1('receiver', { path: NO_PATH });
    connection.tell('failed');
    await clock.advance(60_000, 1000);
    expect(t.reconnecting).toBe(true);
    expect(connection.restarts).toEqual([]);
    expect(await NO_PATH.signal({ type: 'restart' })).toBe(false);
  });
});

describe("tier 1: the sender's RESTART (fake clock)", () => {
  it("at `failed` it sends RESTART once, never at `disconnected`, and never restarts ICE itself", async () => {
    const { t, clock, connection, path } = tier1('sender');
    connection.tell('disconnected');
    await clock.advance(30_000, 1000);
    expect(path.sent).toEqual([]);
    connection.tell('failed');
    await clock.advance(60_000, 1000);
    expect(path.sent.map((s) => [s.at, s.message.type])).toEqual([[30_000, 'restart']]);
    expect(t.restartsAsked).toBe(1);
    expect(connection.restarts).toEqual([]);
  });

  it('RESTART waits for a path that is down, goes on each new path while it is still reconnecting, and no more once it is back', async () => {
    const { t, clock, connection, path } = tier1('sender');
    path.up = false;
    connection.tell('failed');
    await clock.advance(10_000, 1000);
    expect(path.sent).toEqual([]);
    path.up = true;
    t.pathUp();
    expect(path.sent.map((s) => s.at)).toEqual([10_000]);
    // The receiver joins again: a new path, still reconnecting, so again.
    t.pathUp();
    expect(path.sent).toHaveLength(2);
    t.heard();
    t.pathUp();
    expect(path.sent).toHaveLength(2);
  });

  it("its own network changing sends RESTART at once, even with nothing wrong, once", async () => {
    const { t, path } = tier1('sender');
    t.networkChanged();
    expect(path.sent.map((s) => s.message.type)).toEqual(['restart']);
    await Promise.resolve();
    t.pathUp();
    expect(path.sent).toHaveLength(1);
    expect(t.reconnecting).toBe(false);
  });

  it('an offer, an answer and candidates from the path go to the connection, in order; nothing else does', async () => {
    const { t, connection } = tier1('sender');
    const messages: SignalMessage[] = [
      { type: 'offer', sdp: 'v=0' },
      { type: 'candidate', candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: null },
      { type: 'end-of-candidates' },
      { type: 'path' },
      { type: 'restart' },
      { type: 'answer', sdp: 'v=0' },
    ];
    for (const m of messages) await t.signal(m);
    expect(connection.taken.map((m) => m.type)).toEqual(['offer', 'candidate', 'end-of-candidates', 'answer']);
    expect(t.reconnecting).toBe(false);
  });
});

describe('tier 1: both sides', () => {
  it("nothing heard for the liveness window makes it reconnecting; `connected` while reconnecting sends a PING at once, and not otherwise", () => {
    const { t, connection, probes } = tier1('receiver');
    connection.tell('connected');
    expect(probes()).toBe(0);
    t.silent();
    expect(t.reconnecting).toBe(true);
    connection.tell('connected');
    expect(probes()).toBe(1);
  });

  it('stopped: no timer left, no more restarts or RESTARTs, its listeners gone', async () => {
    const receiver = tier1('receiver');
    receiver.connection.tell('failed');
    receiver.t.stop();
    receiver.t.stop();
    expect(receiver.clock.waiting).toEqual([]);
    receiver.connection.answer();
    await receiver.clock.advance(60_000, 1000);
    expect(receiver.connection.restarts).toHaveLength(1);
    expect([receiver.connection.listening, receiver.unwatched()]).toEqual([0, 1]);
    receiver.t.networkChanged();
    receiver.t.pathUp();
    await receiver.t.signal({ type: 'restart' });
    receiver.t.silent();
    expect(receiver.connection.restarts).toHaveLength(1);
    const sender = tier1('sender');
    sender.t.stop();
    sender.t.networkChanged();
    expect(sender.path.sent).toEqual([]);
  });

  it("the browser's online event is listened for where there's one, and let go; in Node there's none", () => {
    const listeners = new Map<string, () => void>();
    const target = globalThis as unknown as Record<string, unknown>;
    expect(typeof target.addEventListener).not.toBe('function');
    expect(BROWSER_NETWORK(() => undefined)()).toBeUndefined();
    target.addEventListener = (type: string, listener: () => void) => listeners.set(type, listener);
    target.removeEventListener = (type: string) => listeners.delete(type);
    try {
      let changed = 0;
      const stop = BROWSER_NETWORK(() => { changed += 1; });
      listeners.get('online')?.();
      expect(changed).toBe(1);
      stop();
      expect(listeners.size).toBe(0);
    } finally {
      delete target.addEventListener;
      delete target.removeEventListener;
    }
  });
});

/**
 * Two channels whose signalling is routed to each other as the transfer
 * room's path would carry it, in order each way: what each side sent there.
 */
async function routed(options: { gathersWhileDescribing?: boolean; route?: boolean } = {}) {
  const t = await transfer(provider, {
    peers: (peers) => {
      peers.receiver.gathersWhileDescribing = options.gathersWhileDescribing === true;
      peers.sender.gathersWhileDescribing = options.gathersWhileDescribing === true;
    },
  });
  const { receiver, sender } = channels(t);
  const sent: Record<SignalRole, SignalMessage[]> = { receiver: [], sender: [] };
  const chain: Record<SignalRole, Promise<unknown>> = { receiver: Promise.resolve(), sender: Promise.resolve() };
  const deliver = (from: SignalRole, to: SecureChannel) => async (message: SignalMessage) => {
    sent[from].push(message);
    if (options.route === false) return false;
    chain[from] = chain[from].then(() => to.connection.take(message));
    return true;
  };
  receiver.connection.route(deliver('receiver', sender));
  sender.connection.route(deliver('sender', receiver));
  // The set-up's own trickle done, before the test looks.
  await sleep(20);
  const records = t.rendezvous.records.length;
  return { t, receiver, sender, sent, records };
}

describe("tier 1: the channel's ICE restart, through the route it's given (fake peer connections)", () => {
  it("the receiver's OFFER first, then its candidates and their end (one found while the offer was made held till after it); the sender's ANSWER first, then its; each peer connection given the other's in that order; the same channel carries on", async () => {
    const { t, receiver, sender, sent, records } = await routed({ gathersWhileDescribing: true });
    const hash = receiver.handshakeHash;
    expect(receiver.connection.canRestart).toBe(true);
    const restart = receiver.connection.restart();
    expect(receiver.connection.restarting).toBe(true);
    expect(await restart).toBe(true);
    expect(receiver.connection.restarting).toBe(false);
    await sleep(20);
    expect(t.peers.receiver.restarts).toBe(1);
    expect(sent.receiver.map((m) => m.type)).toEqual(['offer', 'candidate', 'candidate', 'candidate', 'end-of-candidates']);
    expect(sent.sender.map((m) => m.type)).toEqual(['answer', 'candidate', 'candidate', 'candidate', 'end-of-candidates']);
    expect(t.peers.sender.remote).toEqual({ type: 'offer', sdp: (sent.receiver[0] as { sdp: string }).sdp });
    expect(t.peers.receiver.remote).toEqual({ type: 'answer', sdp: (sent.sender[0] as { sdp: string }).sdp });
    // The sender's candidates after its answer, then their end, as the receiver's peer connection was given them.
    expect(t.peers.receiver.remoteCandidates.slice(-4).map((c) => (c === null ? null : c.candidate.split(' ')[0]))).toEqual([
      'candidate:3', 'candidate:1', 'candidate:2', null,
    ]);
    // Nothing went on the attempt's own pipe through the rendezvous: the route carried all of it.
    expect(t.rendezvous.records).toHaveLength(records);
    // The same channel and Noise session: a record each way after it.
    await receiver.send(encodeMessage({ type: 'ping', id: 1n }));
    expect(decodeMessage(await sender.receive())).toMatchObject({ type: 'ping', id: 1n });
    await sender.send(encodeMessage({ type: 'pong', id: 1n }));
    expect(decodeMessage(await receiver.receive())).toMatchObject({ type: 'pong', id: 1n });
    expect([receiver.generation, sender.generation]).toEqual([0n, 0n]);
    expect(receiver.handshakeHash).toEqual(hash);
  });

  it('a restart made before the last one was answered takes its place: the first resolves false; an answer for no restart is passed over', async () => {
    const { t, receiver, sender } = await routed({ route: false });
    const first = receiver.connection.restart();
    // Its offer went nowhere (the route gave false): over, false.
    expect(await first).toBe(false);
    expect(receiver.connection.restarting).toBe(false);
    // An answer with no restart waiting: nothing set.
    const remote = t.peers.receiver.remote;
    await receiver.connection.take({ type: 'answer', sdp: 'v=0 stray' });
    expect(t.peers.receiver.remote).toBe(remote);
    // The receiver's offer reaching the receiver, or an answer reaching the sender, is passed over.
    await receiver.connection.take({ type: 'offer', sdp: 'v=0' });
    await sender.connection.take({ type: 'answer', sdp: 'v=0' });
    expect(t.peers.sender.remote?.sdp).not.toBe('v=0');
  });

  it("only the receiver restarts; a runtime without restartIce() is CAPABILITY_UNSUPPORTED, and says so first", async () => {
    const { t, receiver, sender } = await routed();
    await expect(sender.connection.restart()).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    t.peers.receiver.canRestartIce = false;
    expect(receiver.connection.canRestart).toBe(false);
    await expect(receiver.connection.restart()).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });
    expect(t.peers.receiver.restarts).toBe(0);
  });

  it("the peer connection's state, told once the channel is up, to each listener until it stops; nothing once the channel has ended, and a restart waiting then is over", async () => {
    const { t, receiver } = await routed({ route: false });
    const told: string[] = [];
    const stop = receiver.connection.onState((state) => told.push(state));
    receiver.connection.onState(() => { throw new Error('a listener'); });
    t.peers.receiver.tell('disconnected');
    t.peers.receiver.tell('failed');
    expect(told).toEqual(['disconnected', 'failed']);
    expect(receiver.connection.state).toBe('failed');
    stop();
    t.peers.receiver.tell('connected');
    expect(told).toEqual(['disconnected', 'failed']);
    // A restart left waiting (its answer never comes), then the channel ends: it's over, and no state is told after.
    const routedAgain = await routed();
    const { receiver: r, t: t2 } = routedAgain;
    r.connection.route(async () => true);
    const waiting = r.connection.restart();
    await sleep(10);
    const after: string[] = [];
    r.connection.onState((state) => after.push(state));
    r.close();
    expect(await waiting).toBe(false);
    t2.peers.receiver.tell('failed');
    expect(after).toEqual([]);
    await expect(r.connection.restart()).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
  });
});

describe("tier 1 in core's snapshots", () => {
  it("`reconnecting` while transferring or finalising, whoever holds it; the status it was otherwise", () => {
    expect(runningStatus('transferring', null, true)).toBe('reconnecting');
    expect(runningStatus('transferring', 'peer', true)).toBe('reconnecting');
    expect(runningStatus('finalising', null, true)).toBe('reconnecting');
    expect(runningStatus('transferring', 'self', false)).toBe('paused');
    expect(runningStatus('transferring', null, false)).toBe('transferring');
    expect(runningStatus('finalising', null, false)).toBe('finalising');
    expect(runningStatus('offered', null, true)).toBe('offered');
  });

  it("\"Reconnecting…\" on both sides; while the other device's socket has gone, waiting for it to come back", () => {
    expect(runningText('sender', 'reconnecting', null)).toBe('Reconnecting…');
    expect(runningText('receiver', 'reconnecting', 'peer')).toBe('Reconnecting…');
    expect(runningText('sender', 'reconnecting', null, true)).toBe('Waiting for the recipient to come back.');
    expect(runningText('receiver', 'reconnecting', null, true)).toBe('Waiting for the sender to come back.');
    // Each step ends in the one ellipsis character.
    expect([runningText('sender', 'connecting', null), runningText('sender', 'transferring', null), runningText('sender', 'finalising', null), runningText('receiver', 'finalising', null)])
      .toEqual(['Connecting to the recipient…', 'Sending…', 'Waiting for the recipient to finish saving…', 'Saving…']);
    // Away matters only while reconnecting.
    expect(runningText('receiver', 'transferring', null, true)).toBe('Receiving…');
  });
});

describe("tier 2's hand-over (fake clock)", () => {
  it("the receiver's connection gone: reconnecting, no restart on it, and a resume asked for, once; a `failed` after it restarts nothing", async () => {
    const { t, clock, connection, changes, resumes } = tier1('receiver');
    t.connectionGone();
    expect([t.reconnecting, t.gone, resumes()]).toEqual([true, true, 1]);
    expect(changes).toEqual([true]);
    connection.tell('failed');
    await clock.advance(60_000, 1000);
    expect(connection.restarts).toEqual([]);
  });

  it("the sender's RESUME_ASK: the receiver reconnecting, and a resume asked for; the sender asks nothing of itself", async () => {
    const receiver = tier1('receiver');
    await receiver.t.signal({ type: 'resume-ask' });
    expect([receiver.t.reconnecting, receiver.resumes()]).toEqual([true, 1]);
    const sender = tier1('sender');
    await sender.t.signal({ type: 'resume-ask' });
    expect([sender.t.reconnecting, sender.resumes()]).toEqual([false, 0]);
  });

  it("a record heard on the old connection after the sender's RESUME_ASK was sent before it: still reconnecting, until one is heard on the new connection", async () => {
    const { t, clock, changes, resumes } = tier1('receiver');
    await t.signal({ type: 'resume-ask' });
    t.heard();
    expect([t.reconnecting, resumes()]).toEqual([true, 1]);
    expect(changes).toEqual([true]);
    t.move(new StandInConnection(clock));
    expect(t.reconnecting).toBe(true);
    t.heard();
    expect(t.reconnecting).toBe(false);
    expect(changes).toEqual([true, false]);
  });

  it("a RESUME_ASK that comes late, once there's a new connection: a PING at once, and its answer, or a later one's, makes it back; an earlier one's doesn't", async () => {
    const { t, clock, connection, changes, probes } = tier1('receiver');
    // PING 1 went before the ask.
    connection.tell('disconnected');
    connection.tell('connected');
    expect(probes()).toBe(1);
    await t.signal({ type: 'resume-ask' });
    expect(probes()).toBe(2);
    t.heard();
    t.answered(1n);
    expect(t.reconnecting).toBe(true);
    t.answered(2n);
    expect(t.reconnecting).toBe(false);
    expect(changes).toEqual([true, false]);
    // The next drop heals on any record, as before the ask.
    connection.tell('disconnected');
    t.heard();
    expect(t.reconnecting).toBe(false);
    // Asked again, the first PING's answer lost: a later one's counts.
    await t.signal({ type: 'resume-ask' });
    t.answered(9n);
    expect(t.reconnecting).toBe(false);
    // On a new connection an old ask is over.
    await t.signal({ type: 'resume-ask' });
    t.move(new StandInConnection(clock));
    t.heard();
    expect(t.reconnecting).toBe(false);
  });

  it("a restart due while reconnecting, and a runtime that can't make one: a resume instead; not under a live connection", async () => {
    const live = tier1('receiver');
    live.connection.canRestart = false;
    live.online();
    expect(live.resumes()).toBe(0);
    const { t, connection, resumes } = tier1('receiver');
    connection.canRestart = false;
    connection.tell('failed');
    expect([t.reconnecting, resumes(), connection.restarts.length]).toEqual([true, 1, 0]);
    // One that says so only when it tries (node-datachannel's throw).
    const tried = tier1('receiver');
    tried.connection.refuse = new DropgateError({ code: 'CAPABILITY_UNSUPPORTED' });
    tried.connection.tell('failed');
    await tried.clock.advance(10);
    expect(tried.resumes()).toBe(1);
  });

  it("the sender's connection gone: RESUME_ASK on the path at once, once per path, not while it's down; no RESTART after it", async () => {
    const { t, clock, connection, path } = tier1('sender');
    t.pathUp();
    t.connectionGone();
    await clock.advance(10);
    expect(path.sent.map((s) => s.message.type)).toEqual(['resume-ask']);
    connection.tell('failed');
    await clock.advance(30_000, 1000);
    expect(path.sent.map((s) => s.message.type)).toEqual(['resume-ask']);
    path.up = false;
    t.pathUp();
    await clock.advance(10);
    expect(t.resumesAsked).toBe(1);
    path.up = true;
    t.pathUp();
    await clock.advance(10);
    expect(path.sent.map((s) => s.message.type)).toEqual(['resume-ask', 'resume-ask']);
    expect(t.resumesAsked).toBe(2);
  });

  it('moved to a new connection: still reconnecting until a record is heard; the old one\'s states pass by, the new one\'s restart it', async () => {
    const { t, clock, connection, changes } = tier1('receiver');
    t.connectionGone();
    const next = new StandInConnection(clock);
    t.move(next);
    expect([t.reconnecting, t.gone]).toEqual([true, false]);
    connection.tell('failed');
    await clock.advance(10);
    expect([connection.restarts.length, next.restarts.length]).toEqual([0, 0]);
    expect(connection.listening).toBe(0);
    t.heard();
    expect(changes).toEqual([true, false]);
    next.tell('failed');
    await clock.advance(10);
    expect(next.restarts).toHaveLength(1);
  });
});

describe("tier 2: the receiver's resume attempts (fake clock)", () => {
  /** A resumer whose attempts the test fails or brings up. */
  function resumer(generation = 0n) {
    const clock = new FakeClock();
    const tries: Array<{ at: number; previous: bigint; reached: (g: bigint) => void; fail: () => void; up: (channel: SecureChannel) => void }> = [];
    const resumed: SecureChannel[] = [];
    const r = new Resumer({
      timers: clock, random: () => 0.5,
      attempt: (previous, reached) => new Promise((resolve, reject) => {
        tries.push({ at: clock.now(), previous, reached, fail: () => reject(new DropgateError({ code: 'TIMED_OUT' })), up: resolve });
      }),
      resumed: (channel) => resumed.push(channel),
    }, generation);
    return { r, clock, tries, resumed };
  }
  const fakeChannel = (generation: bigint) => {
    let closed = false;
    return { generation, close: () => { closed = true; }, get closed() { return closed; } } as unknown as SecureChannel & { closed: boolean };
  };

  it('one at a time: at once, then on the backoff after each that fails, each from the generation reached so far', async () => {
    const { r, clock, tries, resumed } = resumer(3n);
    r.start();
    r.start();
    expect(tries.map((x) => x.previous)).toEqual([3n]);
    // The first got as far as the sender's message 2 at generation 4, then failed: the next is from 4.
    tries[0].reached(4n);
    tries[0].fail();
    await sleep(1);
    await clock.advance(999);
    expect(tries).toHaveLength(1);
    await clock.advance(1);
    expect(tries.map((x) => [x.at, x.previous])).toEqual([[0, 3n], [1000, 4n]]);
    tries[1].fail();
    await sleep(1);
    await clock.advance(2000);
    expect(tries.map((x) => x.at)).toEqual([0, 1000, 3000]);
    const channel = fakeChannel(5n);
    tries[2].up(channel);
    await clock.advance(10);
    expect(resumed).toEqual([channel]);
    expect(r.running).toBe(false);
    await clock.advance(60_000, 1000);
    expect(tries).toHaveLength(3);
    // Settled at 5: the next resume starts from it.
    r.settled(5n);
    r.start();
    expect(tries.at(-1)?.previous).toBe(5n);
  });

  it('stopped: no more attempts, and one that comes up after is closed', async () => {
    const { r, clock, tries, resumed } = resumer();
    r.start();
    r.stop();
    const channel = fakeChannel(1n);
    tries[0].up(channel);
    await clock.advance(60_000, 1000);
    expect([tries.length, resumed.length, channel.closed]).toEqual([1, 0, true]);
    r.start();
    expect(tries).toHaveLength(1);
  });
});
