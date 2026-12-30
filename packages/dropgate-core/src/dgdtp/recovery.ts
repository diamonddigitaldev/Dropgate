import { DropgateError } from '../errors.js';
import type { ChannelConnection, PeerState, SecureChannel } from './channel.js';
import type { SignalMessage, SignalRole } from './seal.js';
import { RECONNECT_BACKOFF_MS, backoffDelay, type EngineTimers } from './timers.js';

// Recovery's tier 1, for one side of a direct transfer, from acceptance to
// its end: noticing a drop, and an ICE restart on the same connection.
//
//   Reconnecting. The side turns `reconnecting` on the first of: ICE saying
//   `disconnected` or `failed`, or the connection `failed`; nothing heard for
//   the liveness window (engine.ts' Link, which no longer ends anything once a
//   transfer is accepted); the sender's RESTART (or RESUME_ASK) on the path.
//   It's back as soon as a record is heard again on the link: a drop that
//   healed by itself, or a restart that worked. After RESUME_ASK a record
//   doesn't count: the sender's end of the connection is gone, and what's
//   still heard on it was already on its way. What counts then is a record on
//   a new connection, or the answer to a PING sent since the ask, for an ask
//   that came late, once there's a new connection already. While it's
//   reconnecting the sessions send no more of the stream and their stall and
//   STATUS timers stop; PING goes on, and one goes at once when ICE says
//   `connected` again.
//
//   The restart. The receiver makes offers, so it restarts: when its own ICE
//   or connection says `failed`, when its own network changed (its rendezvous
//   socket closed, or the browser's `online` event), or when the sender asks
//   with RESTART. The sender sends RESTART when its own ICE or connection says
//   `failed`, or its own network changed. Never at `disconnected`: drops of up
//   to 10-20 s heal by themselves, and a restart while the path is still down
//   ends Firefox's association within seconds. Each restart is restartIce()
//   and a new offer, sealed on the transfer room's path with its answer and
//   candidates (channel.ts); the same data channel, SCTP association, Noise
//   session and generation carry on, and nothing is sent again.
//
//   Pacing. At once, then 1, 2, 4, 8 and 15 s, then every 15 s, each moved by
//   up to 20% either way, until it's back. One at a time: the next restart
//   waits until the last one's answer is set, unless the path it went on has
//   gone. A restart, or a RESTART, waits while the path is down (a socket
//   reconnecting), and goes once it's back. A restart made while the side
//   isn't reconnecting (its network changed under a live connection) is made
//   once.
//
//   A runtime that can't restart ICE (node-datachannel) heals by itself up to
//   about 10 s; a longer drop closes its data channel.
//
// Tier 2: a new connection, when this side's is gone for good (its data
// channel or peer connection closed), when the receiver would restart ICE
// while reconnecting but its runtime can't, or when the sender asks with
// RESUME_ASK. The receiver starts it (Resumer, below: a new attempt in the
// transfer room on the backoff, keys from R, the generation one past the
// highest it has reached); the sender asks with RESUME_ASK on the path, once
// per path while its connection is gone. No timer moves a live association to
// tier 2. Once the new channel is up, tier 1 moves to it (move()).
//
// Nothing here logs or keeps anything but its own state.

/** Where a side's network changes are heard: a function that starts listening, and gives one that stops. */
export type NetworkWatch = (changed: () => void) => () => void;

/** The browser's `online` event, where there is one; nothing in Node. */
export const BROWSER_NETWORK: NetworkWatch = (changed) => {
  const target = globalThis as {
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  if (typeof target.addEventListener !== 'function') return () => undefined;
  const listener = () => changed();
  target.addEventListener('online', listener);
  return () => target.removeEventListener?.('online', listener);
};

/** What tier 1 needs of the transfer room's path. */
export interface RecoveryPath {
  /** Whether the path is up now. */
  readonly up: boolean;
  /** One signalling message on the path: false if there's no path now. */
  signal(message: SignalMessage): Promise<boolean>;
}

/** No transfer room: no path, ever. Nothing can be restarted; a drop can still heal by itself. */
export const NO_PATH: RecoveryPath = Object.freeze({ up: false, signal: async () => false });

export interface Tier1Options {
  role: SignalRole;
  /** The secure channel's connection: its state, and the restart. */
  connection: ChannelConnection;
  path: RecoveryPath;
  timers: EngineTimers;
  /** A uniform random number from 0 to 1, for the backoff's jitter. */
  random: () => number;
  /** The side turned `reconnecting`, or came back. */
  changed: () => void;
  /** Reconnecting, and ICE says `connected` again, or RESUME_ASK came: a PING at once, whose answer would show it's back. Its ID. */
  probe?: () => bigint | undefined;
  /** This side's network changes, beside its own socket closing: the browser's `online` event by default. */
  network?: NetworkWatch;
  /** The receiver's tier 2: its connection gone, the sender's RESUME_ASK, or a restart due that its runtime can't make. */
  resume?: () => void;
}

/** Tier 1 for one side of a direct transfer. */
export class Tier1 {
  readonly #role: SignalRole;
  #connection: ChannelConnection;
  readonly #path: RecoveryPath;
  readonly #timers: EngineTimers;
  readonly #random: () => number;
  readonly #changed: () => void;
  readonly #probe: (() => bigint | undefined) | undefined;
  readonly #resume: (() => void) | undefined;
  readonly #unwatch: Array<() => void> = [];
  #unwatchState: () => void;
  /** This side's connection is gone for good: no restart on it, only tier 2. */
  #gone = false;
  /** The sender's end of the connection is gone, by its RESUME_ASK: what's still heard on it was sent before. */
  #senderGone = false;
  /** The PING sent as that ask came: an answer to it, or to a later one, says the ask was about an earlier connection. */
  #askedPing: bigint | undefined;
  #stopped = false;
  #reconnecting = false;
  /** Paths seen up: each new one counts. */
  #pathCount = 0;

  // The receiver's restarts.
  #looping = false;
  #tries = 0;
  #timer: unknown;
  #waitingForPath = false;
  /** The restart whose answer hasn't come, and the path it went on. */
  #pending: { done: Promise<boolean>; path: number } | undefined;
  #restarts = 0;

  // The sender's RESTART.
  #restartWanted = false;
  /** The path RESTART last went on. */
  #restartSentOn: number | undefined;
  #restartsAsked = 0;

  // The sender's RESUME_ASK.
  #resumeWanted = false;
  #resumeAskedOn: number | undefined;
  #resumesAsked = 0;

  constructor(options: Tier1Options) {
    this.#role = options.role;
    this.#connection = options.connection;
    this.#path = options.path;
    this.#timers = options.timers;
    this.#random = options.random;
    this.#changed = options.changed;
    this.#probe = options.probe;
    this.#resume = options.resume;
    this.#unwatchState = this.#watch(this.#connection);
    this.#unwatch.push((options.network ?? BROWSER_NETWORK)(() => this.networkChanged()));
  }

  /** Whether the side is reconnecting now. */
  get reconnecting(): boolean { return this.#reconnecting; }

  /** The ICE restarts this side has made (the receiver). */
  get restarts(): number { return this.#restarts; }

  /** The RESTARTs this side has sent (the sender). */
  get restartsAsked(): number { return this.#restartsAsked; }

  /** The RESUME_ASKs this side has sent (the sender). */
  get resumesAsked(): number { return this.#resumesAsked; }

  /** Whether this side's connection has gone for good, until a new one. */
  get gone(): boolean { return this.#gone; }

  #watch(connection: ChannelConnection): () => void {
    return connection.onState((state) => {
      if (connection === this.#connection) this.#state(state);
    });
  }

  /**
   * This side's data channel or peer connection has closed: it's reconnecting,
   * no restart is made on it, and tier 2 starts (the sender asks the receiver
   * for it on the path).
   */
  connectionGone(): void {
    if (this.#stopped) return;
    this.#gone = true;
    this.#looping = false;
    this.#waitingForPath = false;
    this.#restartWanted = false;
    this.#clearTimer();
    this.#turn();
    if (this.#role === 'receiver') {
      this.#tellResume();
      return;
    }
    this.#resumeWanted = true;
    this.#resumeAskedOn = undefined;
    this.#sendResumeAsk();
  }

  /**
   * Tier 2 brought a new connection: tier 1 watches and restarts it from now
   * on. Still reconnecting until a record is heard on it.
   */
  move(connection: ChannelConnection): void {
    if (this.#stopped || connection === this.#connection) return;
    try {
      this.#unwatchState();
    } catch {
      // Gone already.
    }
    this.#connection = connection;
    this.#unwatchState = this.#watch(connection);
    this.#gone = false;
    this.#senderGone = false;
    this.#looping = false;
    this.#waitingForPath = false;
    this.#pending = undefined;
    this.#tries = 0;
    this.#restartWanted = false;
    this.#resumeWanted = false;
    this.#clearTimer();
  }

  /** Nothing heard for the liveness window. */
  silent(): void {
    this.#turn();
  }

  /** A record heard on the link: if it was reconnecting, it's back, unless the sender's end of the connection is gone. */
  heard(): void {
    if (!this.#reconnecting || this.#stopped || this.#senderGone) return;
    this.#reconnecting = false;
    this.#looping = false;
    this.#waitingForPath = false;
    this.#restartWanted = false;
    this.#clearTimer();
    this.#changed();
  }

  /** This side's PING `id` answered: after RESUME_ASK, one sent since shows the sender's end is there after all. */
  answered(id: bigint): void {
    if (!this.#senderGone || this.#askedPing === undefined || id < this.#askedPing) return;
    this.#senderGone = false;
    this.heard();
  }

  /** This side's network changed (its own socket closed, or the browser came online): a restart at once. */
  networkChanged(): void {
    if (this.#stopped) return;
    if (this.#role === 'receiver') this.#startRestarts(true);
    else this.#askRestart();
  }

  /** A path is up: a restart, or a RESTART, that waited for one goes now. */
  pathUp(): void {
    if (this.#stopped) return;
    this.#pathCount += 1;
    if (this.#role === 'receiver') {
      if (this.#waitingForPath) {
        this.#waitingForPath = false;
        this.#tick();
      }
    } else if (this.#resumeWanted) {
      this.#sendResumeAsk();
    } else if (this.#restartWanted) {
      this.#sendRestart();
    }
  }

  /** A signalling message on the path, in order. */
  async signal(message: SignalMessage): Promise<void> {
    if (this.#stopped) return;
    switch (message.type) {
      case 'restart':
        if (this.#role !== 'receiver') return;
        this.#turn();
        this.#startRestarts(false);
        return;
      case 'resume-ask':
        // The sender's connection is gone: tier 2.
        if (this.#role !== 'receiver') return;
        this.#senderGone = true;
        this.#askedPing = this.#probe?.();
        this.#turn();
        this.#tellResume();
        return;
      case 'offer':
      case 'answer':
      case 'candidate':
      case 'end-of-candidates':
        await this.#connection.take(message);
        return;
      default:
        return;
    }
  }

  /** The transfer has ended: no more restarts, nothing more told. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#looping = false;
    this.#clearTimer();
    for (const unwatch of [...this.#unwatch.splice(0), this.#unwatchState]) {
      try {
        unwatch();
      } catch {
        // Gone already.
      }
    }
  }

  #state(state: PeerState): void {
    if (this.#stopped) return;
    if (state === 'connected') {
      if (this.#reconnecting) this.#probe?.();
      return;
    }
    this.#turn();
    // At `failed` only: a `disconnected` path may come back by itself.
    if (state !== 'failed') return;
    if (this.#role === 'receiver') this.#startRestarts(false);
    else this.#askRestart();
  }

  #turn(): void {
    if (this.#reconnecting || this.#stopped) return;
    this.#reconnecting = true;
    this.#changed();
  }

  // The receiver.

  /** Restarts from now on the backoff, until it's back; `afresh` starts the backoff again even if it's running. */
  #startRestarts(afresh: boolean): void {
    if (this.#gone || (this.#looping && !afresh)) return;
    this.#looping = true;
    this.#tries = 0;
    this.#clearTimer();
    this.#tick();
  }

  #tick(): void {
    this.#timer = undefined;
    if (!this.#looping || this.#stopped) return;
    // A restart made while it wasn't reconnecting is made once; and once it's back, no more.
    if (this.#tries > 0 && !this.#reconnecting) {
      this.#looping = false;
      return;
    }
    if (!this.#connection.canRestart) {
      this.#looping = false;
      // A restart is due and this runtime can't make one: a new connection instead.
      if (this.#reconnecting) this.#tellResume();
      return;
    }
    if (!this.#path.up) {
      // Goes once the path is back.
      this.#waitingForPath = true;
      return;
    }
    // One at a time: the last restart's answer first, unless the path it went on has gone.
    if (!this.#pending || this.#pending.path !== this.#pathCount) this.#restartOnce();
    this.#schedule();
  }

  #schedule(): void {
    this.#tries += 1;
    const delay = backoffDelay(RECONNECT_BACKOFF_MS, this.#tries, this.#random());
    this.#timer = this.#timers.setTimeout(() => this.#tick(), delay);
  }

  #restartOnce(): void {
    this.#restarts += 1;
    let done: Promise<boolean>;
    try {
      done = this.#connection.restart();
    } catch (err) {
      done = Promise.reject(err);
    }
    const pending = { done, path: this.#pathCount };
    this.#pending = pending;
    done.then(() => {
      if (this.#pending === pending) this.#pending = undefined;
    }, (err) => {
      if (this.#pending === pending) this.#pending = undefined;
      // This runtime can't: no more tries, and a new connection instead.
      if (DropgateError.is(err, 'CAPABILITY_UNSUPPORTED')) {
        this.#looping = false;
        this.#clearTimer();
        if (this.#reconnecting && !this.#stopped) this.#tellResume();
      }
    });
  }

  // The sender.

  #tellResume(): void {
    try {
      this.#resume?.();
    } catch {
      // The receiver's own.
    }
  }

  #askRestart(): void {
    if (this.#gone) return;
    this.#restartWanted = true;
    this.#restartSentOn = undefined;
    this.#sendRestart();
  }

  /** RESTART on the path, once per path while it's wanted. */
  #sendRestart(): void {
    if (!this.#path.up || this.#restartSentOn === this.#pathCount) return;
    const on = this.#pathCount;
    this.#restartSentOn = on;
    this.#restartsAsked += 1;
    this.#path.signal({ type: 'restart' }).then((sent) => {
      if (!sent) {
        if (this.#restartSentOn === on) this.#restartSentOn = undefined;
        return;
      }
      // Asked under a live connection (a network change): once is enough.
      if (!this.#reconnecting) this.#restartWanted = false;
    }, () => {
      if (this.#restartSentOn === on) this.#restartSentOn = undefined;
    });
  }

  /** RESUME_ASK on the path, once per path while this side's connection is gone. */
  #sendResumeAsk(): void {
    if (!this.#path.up || this.#resumeAskedOn === this.#pathCount) return;
    const on = this.#pathCount;
    this.#resumeAskedOn = on;
    this.#resumesAsked += 1;
    this.#path.signal({ type: 'resume-ask' }).then((sent) => {
      if (!sent && this.#resumeAskedOn === on) this.#resumeAskedOn = undefined;
    }, () => {
      if (this.#resumeAskedOn === on) this.#resumeAskedOn = undefined;
    });
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

export interface ResumerOptions {
  timers: EngineTimers;
  /** A uniform random number from 0 to 1, for the backoff's jitter. */
  random: () => number;
  /**
   * One resume attempt: a JOIN of the transfer room, a new peer connection,
   * and the handshake at the generation after `previous`, `reached` told that
   * generation once the sender's message 2 has been read. The new channel.
   */
  attempt(previous: bigint, reached: (generation: bigint) => void): Promise<SecureChannel>;
  /** A new channel is up: the transfer moves to it. */
  resumed(channel: SecureChannel): void;
}

/**
 * The receiver's tier 2: resume attempts one at a time, at once and then on
 * the backoff after each that fails, until one brings a new channel or it's
 * stopped. Each is at the generation one past the highest this side has
 * reached, so the two sides agree on it (the sender tries the two it can be).
 */
export class Resumer {
  readonly #options: ResumerOptions;
  #highest: bigint;
  #running = false;
  #stopped = false;
  #tries = 0;
  #timer: unknown;
  #attempts = 0;

  /** `generation`: the transfer's connection now. */
  constructor(options: ResumerOptions, generation: bigint) {
    this.#options = options;
    this.#highest = generation;
  }

  /** Whether attempts are being made. */
  get running(): boolean { return this.#running; }

  /** The attempts made. */
  get attempts(): number { return this.#attempts; }

  /** Starts the attempts, unless they're going already. */
  start(): void {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    this.#tries = 0;
    void this.#attempt();
  }

  /** No more attempts: a new channel came, or the transfer ended. One in hand that comes up later is closed. */
  stop(): void {
    this.#stopped = true;
    this.#running = false;
    this.#options.timers.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** The transfer moved to a channel at `generation`: attempts may start again from it later. */
  settled(generation: bigint): void {
    this.#running = false;
    this.#options.timers.clearTimeout(this.#timer);
    this.#timer = undefined;
    if (generation > this.#highest) this.#highest = generation;
  }

  async #attempt(): Promise<void> {
    this.#timer = undefined;
    if (!this.#running || this.#stopped) return;
    this.#attempts += 1;
    let channel: SecureChannel;
    try {
      channel = await this.#options.attempt(this.#highest, (generation) => {
        if (generation > this.#highest) this.#highest = generation;
      });
    } catch {
      if (!this.#running || this.#stopped) return;
      this.#tries += 1;
      const delay = backoffDelay(RECONNECT_BACKOFF_MS, this.#tries, this.#options.random());
      this.#timer = this.#options.timers.setTimeout(() => { void this.#attempt(); }, delay);
      return;
    }
    if (!this.#running || this.#stopped) {
      channel.close();
      return;
    }
    this.#running = false;
    this.#options.resumed(channel);
  }
}
