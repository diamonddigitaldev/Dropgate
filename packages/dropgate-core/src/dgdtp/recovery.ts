import { DropgateError } from '../errors.js';
import type { ChannelConnection, PeerState } from './channel.js';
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
//   healed by itself, or a restart that worked. While it's reconnecting the
//   sessions send no more of the stream and their stall and STATUS timers
//   stop; PING goes on, and one goes at once when ICE says `connected` again.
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
//   about 10 s; a longer drop closes its data channel, which ends the link.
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
  /** Reconnecting, and ICE says `connected` again: a PING at once, whose answer would show it's back. */
  probe?: () => void;
  /** This side's network changes, beside its own socket closing: the browser's `online` event by default. */
  network?: NetworkWatch;
}

/** Tier 1 for one side of a direct transfer. */
export class Tier1 {
  readonly #role: SignalRole;
  readonly #connection: ChannelConnection;
  readonly #path: RecoveryPath;
  readonly #timers: EngineTimers;
  readonly #random: () => number;
  readonly #changed: () => void;
  readonly #probe: (() => void) | undefined;
  readonly #unwatch: Array<() => void> = [];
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

  constructor(options: Tier1Options) {
    this.#role = options.role;
    this.#connection = options.connection;
    this.#path = options.path;
    this.#timers = options.timers;
    this.#random = options.random;
    this.#changed = options.changed;
    this.#probe = options.probe;
    this.#unwatch.push(this.#connection.onState((state) => this.#state(state)));
    this.#unwatch.push((options.network ?? BROWSER_NETWORK)(() => this.networkChanged()));
  }

  /** Whether the side is reconnecting now. */
  get reconnecting(): boolean { return this.#reconnecting; }

  /** The ICE restarts this side has made (the receiver). */
  get restarts(): number { return this.#restarts; }

  /** The RESTARTs this side has sent (the sender). */
  get restartsAsked(): number { return this.#restartsAsked; }

  /** Nothing heard for the liveness window. */
  silent(): void {
    this.#turn();
  }

  /** A record heard on the link: if it was reconnecting, it's back. */
  heard(): void {
    if (!this.#reconnecting || this.#stopped) return;
    this.#reconnecting = false;
    this.#looping = false;
    this.#waitingForPath = false;
    this.#restartWanted = false;
    this.#clearTimer();
    this.#changed();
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
        // Tier 2's: it's reconnecting, at least.
        if (this.#role === 'receiver') this.#turn();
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
    for (const unwatch of this.#unwatch.splice(0)) {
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
    if (this.#looping && !afresh) return;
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
      // This runtime can't: no more tries.
      if (DropgateError.is(err, 'CAPABILITY_UNSUPPORTED')) {
        this.#looping = false;
        this.#clearTimer();
      }
    });
  }

  // The sender.

  #askRestart(): void {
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

  #clearTimer(): void {
    if (this.#timer !== undefined) this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
