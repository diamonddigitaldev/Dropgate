import type { CryptoProvider } from '../crypto/index.js';
import { DropgateError, isCredentialError } from '../errors.js';
import type { IncomingAttempt, KeptClose, MessagePipe, ReceiverRendezvous, RoomNews, SecureChannel } from './channel.js';
import { CPACE_ATTEMPT_ID_BYTES, CPACE_ROOM_NONCE_BYTES } from './cpace.js';
import { RESUME_SECRET_BYTES, deriveAttemptKeys, deriveTransferRoomId, type AttemptKeys } from './keys.js';
import { CLOSE_KIND, FRAME_HEADER_BYTES, MAX_FRAMES_EACH_WAY, signalChannel, type SignalChannel, type SignalMessage } from './seal.js';
import { NOT_FOUND_BACKOFF_MS, RECONNECT_BACKOFF_MS, backoffDelay, type EngineTimers } from './timers.js';

// The transfer room: where a direct transfer's two devices meet from
// acceptance to the end, apart from the link's room, which closes once the
// receiver's path there is up.
//
//   Its address. transferRoomId = HKDF-SHA256(R, no salt, "dropgate/4 dgdtp
//   transfer room"), 16 bytes, from the resume secret R that the receiver
//   made and sent inside the channel with its ACCEPT. Only the two devices
//   hold R, so nothing the server holds ties this room to the link's.
//
//   The sender, taking the receiver's ACCEPT, opens the room on a socket of
//   its own (CREATE, a fresh nonce, no code, the room's own owner key). Once
//   it takes the receiver's path there (events.path), its send closes the
//   link's room, so every other attempt hears GONE and nobody holding the link
//   reaches the sender again; until then the receiver's attempt in the link's
//   room is the way its close comes. A CREATE that fails, or a socket that drops
//   later, is tried again on the backoff (at once, then 1, 2, 4, 8 and 15 s,
//   then every 15 s, jittered), under the same ID and owner key with a new
//   nonce: the owner key takes the room back at once if the server still
//   holds the old socket. One refused for its credential, with no other to
//   give, isn't: the transfer goes on over its connection, without its room.
//
//   The receiver, once its ACCEPT has gone, JOINs the room by its ID. One that
//   finds no room (the sender hasn't opened it yet, or is opening it again) is
//   tried at once, then at 0.25, 0.5, 1, 2 and 4 s, then on the backoff; any
//   other failure on the backoff. Its attempt in the room is the transfer's
//   path: sealed signalling under keys from R (resume mode), the context the
//   room's nonce and a new attempt ID, whose first frame is PATH ("it's me").
//   Its socket dropping, the sender's going (GONE), a frame that doesn't open
//   or the path reaching 4,096 frames each way is answered with a new JOIN: a
//   new attempt, new keys, counters from 0.
//
//   The sender takes each attempt whose first frame opens as PATH as the path,
//   and drops the one before it, if the server still holds it. Anything else
//   first is dropped. An attempt ID seen before is refused before any key is
//   made: the server can't replay an old path's PATH to take the path over.
//
//   The out-of-band CLOSE goes on the path, under close keys from BIND's
//   closeSecret and the path's own context (channel.ts' closePath()), the
//   channel's now: a resume's new channel takes the path over (setChannel()).
//
//   Recovery's tier 2 is a separate attempt in the same room: the receiver
//   JOINs again (attempt()), and its first frame is the new connection's
//   OFFER, under keys from R and that attempt's own context. The sender takes
//   an attempt whose first frame opens as an OFFER as a resume, and hands it
//   on (its keys, its pipe and that frame) to set the new connection up.
//
//   The path also carries recovery's tier 1 (recovery.ts): an ICE restart's
//   offer, answer, candidates and the end of them, and the sender's RESTART.
//   Each message is handed on in order, the next frame waiting for it. Either
//   side's own socket closing is told too: its network may have changed,
//   which starts a restart.
//
//   GONE is a presence hint: the other device's socket has closed. It changes
//   nothing here; the screens may say so while the transfer is reconnecting.
//
//   A close with no path to go on. A side that ends while reconnecting, its
//   close sent and no path up (deliver()), keeps only BIND's closeSecret, the
//   close and the room's address, for up to its reconnect window: R and every
//   path key go at once, so nothing more of the transfer can be set up. The
//   sender keeps its socket (opened again under the same ID and owner key if
//   it drops) and answers each attempt that reaches the room with its close,
//   sealed under close keys for that attempt's context; the receiver's path,
//   joined again, hears it. The receiver joins the room again and sends its
//   close as the new attempt's first frame, under that attempt's close keys,
//   then lets go; the sender opens it with its channel's (closeOn()). Either
//   side lets go at its window's end.
//
// Nothing here logs, and nothing is written anywhere: the room's ID, the owner
// key, R and the path's keys live in memory, and go when the transfer ends.

/** Whether an error is the rendezvous saying the other device's socket has gone (GONE). */
export const isGone = (err: unknown): boolean => DropgateError.is(err, 'CONNECTION_LOST') && err.details?.gone === true;

/** A uniform random number from 0 to 1, from the provider. */
export const randomUnit = (provider: CryptoProvider): number => {
  const bytes = provider.randomBytes(4);
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false) / 0x1_0000_0000;
};

/** What the sender's transfer room needs of a rendezvous: a socket of its own, opened once and again. */
export interface TransferRendezvous {
  create(room: { roomId: Uint8Array; roomNonce: Uint8Array; code: boolean }, news?: RoomNews): Promise<{ locator?: string }>;
  reopen(roomNonce: Uint8Array): Promise<{ locator?: string }>;
  close(): void;
}

/** What a side's transfer room tells recovery (recovery.ts), each optional. */
export interface TransferRoomEvents {
  /** This side's own socket to the rendezvous closed: its network may have changed. */
  network?(): void;
  /** A path is up: the first, or a new one. */
  path?(): void;
  /** A signalling message on the path, in order: the next frame waits for it. */
  signal?(message: SignalMessage): Promise<void> | void;
  /** `peerAway` changed. */
  presence?(): void;
  /** The sender's: a resume attempt reached the room, its first frame an OFFER that opened. Its keys and pipe are the listener's. */
  resume?(attempt: ResumeAttempt): void;
}

/** A resume attempt in the transfer room, as the sender's room hands it on: its keys (from R), its pipe, and its first frame. */
export interface ResumeAttempt {
  keys: AttemptKeys;
  pipe: MessagePipe;
  first: Uint8Array;
}

/** One signalling message handed on to recovery: its errors are its own. */
async function handOn(events: TransferRoomEvents | undefined, message: SignalMessage): Promise<void> {
  try {
    await events?.signal?.(message);
  } catch {
    // Recovery's own.
  }
}

/** One event told: its errors are recovery's own. */
function tell(run: () => void): void {
  try {
    run();
  } catch {
    // Recovery's own.
  }
}

/** The transfer room's path, on one side: its attempt's pipe and signalling, its context, and where its close frames go. */
interface Path {
  pipe: MessagePipe;
  signal: SignalChannel;
  roomNonce: Uint8Array<ArrayBuffer>;
  attemptId: Uint8Array<ArrayBuffer>;
  /** The channel's handler for the path's close frames: the channel's now. */
  take: (frame: Uint8Array) => void;
}

/** The path's close frames handed to `channel`: what it hands each to. */
function bindClose(channel: SecureChannel, path: Path): Promise<(frame: Uint8Array) => void> {
  return channel.closePath({ roomNonce: path.roomNonce, attemptId: path.attemptId, send: (frame) => path.pipe.send(frame) });
}

/** The sender's half of a transfer room. */
export interface SenderTransferRoomOptions {
  /** A rendezvous client of its own: the room's socket. */
  rendezvous: TransferRendezvous;
  /** R, from the receiver's ACCEPT: copied. */
  resumeSecret: Uint8Array;
  /** The transfer's secure channel: its out-of-band close moves to the path. */
  channel: SecureChannel;
  timers: EngineTimers;
  /** Recovery's events. */
  events?: TransferRoomEvents;
}

/** Where the sender's transfer room stands: opening it, open, opening it again after its socket went, or closed. */
export type TransferRoomState = 'opening' | 'open' | 'reopening' | 'closed';

/** The sender's side of the transfer room: its socket, opened and opened again, and the receiver's path. */
export class SenderTransferRoom {
  readonly #provider: CryptoProvider;
  readonly #rendezvous: TransferRendezvous;
  #channel: SecureChannel;
  readonly #timers: EngineTimers;
  readonly #events: TransferRoomEvents | undefined;
  #resumeSecret: Uint8Array<ArrayBuffer> | undefined;
  #roomId: Uint8Array<ArrayBuffer> | undefined;
  /** The room's nonce on its socket now: a path attempt's keys are made under it. */
  #roomNonce: Uint8Array<ArrayBuffer> | undefined;
  #state: TransferRoomState = 'opening';
  #tries = 0;
  #timer: unknown;
  #path: Path | undefined;
  #peerAway = false;
  /** Every attempt ID the room has taken: one seen again is refused. */
  readonly #attemptIds = new Set<string>();
  /** Paths are taken one at a time, in the order their PATH opened. */
  #taking: Promise<void> = Promise.resolve();
  /** Times the socket has been opened: CREATE, then each reopen. */
  #opens = 0;
  /** The transfer has ended with no path for its close: that close, kept to answer each attempt with (deliver()). */
  #kept: KeptClose | undefined;
  /** When the room lets go of a kept close. */
  #letGo: unknown;

  constructor(provider: CryptoProvider, options: SenderTransferRoomOptions) {
    const { rendezvous, resumeSecret, channel, timers } = options;
    if (!(resumeSecret instanceof Uint8Array) || resumeSecret.byteLength !== RESUME_SECRET_BYTES) {
      throw new DropgateError({ code: 'INVALID_ARGUMENT', message: `A resume secret is ${RESUME_SECRET_BYTES} bytes.` });
    }
    this.#provider = provider;
    this.#rendezvous = rendezvous;
    this.#channel = channel;
    this.#timers = timers;
    this.#events = options.events;
    this.#resumeSecret = new Uint8Array(resumeSecret);
  }

  #isClosed(): boolean { return this.#state === 'closed'; }

  /** Where the room stands. */
  get state(): TransferRoomState { return this.#state; }

  /** Whether the receiver's path is up. */
  get pathUp(): boolean { return this.#path !== undefined; }

  /** Whether the receiver's socket has closed (GONE on its path), until its next path comes. A hint only. */
  get peerAway(): boolean { return this.#peerAway; }

  #setPeerAway(away: boolean): void {
    if (this.#peerAway === away) return;
    this.#peerAway = away;
    tell(() => this.#events?.presence?.());
  }

  /** How many times the room's socket has been opened: once, then once more for each reconnect. */
  get opens(): number { return this.#opens; }

  /** Whether the room is keeping a close to deliver (and nothing of the transfer but its address). @internal */
  get delivering(): boolean { return this.#kept !== undefined; }

  /** Whether the room still holds R. @internal */
  get holdsResumeSecret(): boolean { return this.#resumeSecret !== undefined; }

  /** Opens the room. */
  start(): void {
    void this.#begin();
  }

  /**
   * The transfer has ended with its close sent and no path up: R and the path
   * let go at once, and the room kept, with only `kept` and its address, to
   * answer every attempt that reaches it with the close, for `ms` at most.
   */
  deliver(kept: KeptClose, ms: number): void {
    if (this.#isClosed() || !this.#roomId) {
      kept.forget();
      this.close();
      return;
    }
    this.#resumeSecret?.fill(0);
    this.#resumeSecret = undefined;
    this.#losePath();
    this.#kept = kept;
    this.#letGo = this.#timers.setTimeout(() => this.close(), ms);
  }

  async #begin(): Promise<void> {
    const secret = this.#resumeSecret;
    if (!secret) return;
    try {
      this.#roomId = await deriveTransferRoomId(this.#provider, secret);
    } catch {
      // Can't happen with a resume secret of the right length; nothing to open.
      return;
    }
    if (this.#isClosed()) {
      this.#roomId.fill(0);
      return;
    }
    await this.#open();
  }

  /** One try at opening the room's socket: CREATE the first time, then the same room under a new nonce. */
  async #open(): Promise<void> {
    this.#timer = undefined;
    if (this.#isClosed() || !this.#roomId) return;
    const roomNonce = this.#provider.randomBytes(CPACE_ROOM_NONCE_BYTES);
    this.#roomNonce = roomNonce;
    const first = this.#opens === 0;
    this.#opens += 1;
    // Told once, at CREATE, and kept for every socket after: each piece of news is the socket's now, under its nonce.
    const news: RoomNews = {
      attempt: (attempt) => { if (this.#roomNonce) void this.#attempt(attempt, this.#roomNonce); },
      code: () => undefined,
      ended: () => this.#dropped(),
    };
    try {
      if (first) await this.#rendezvous.create({ roomId: this.#roomId, roomNonce, code: false }, news);
      else await this.#rendezvous.reopen(roomNonce);
    } catch (err) {
      if (this.#isClosed() || this.#roomNonce !== roomNonce) return;
      // The sign-in has gone, and there's no other: asking again can't work. The transfer goes on without its room.
      if (isCredentialError(err)) return;
      this.#retry();
      return;
    }
    if (this.#isClosed() || this.#roomNonce !== roomNonce) return;
    this.#tries = 0;
    this.#state = 'open';
  }

  /** The next try on the backoff. */
  #retry(): void {
    if (this.#isClosed()) return;
    this.#state = this.#opens === 0 ? 'opening' : 'reopening';
    const delay = backoffDelay(RECONNECT_BACKOFF_MS, this.#tries, randomUnit(this.#provider));
    this.#tries += 1;
    this.#timers.clearTimeout(this.#timer);
    this.#timer = this.#timers.setTimeout(() => { void this.#open(); }, delay);
  }

  /** The room's socket went (closed, or the server ended the room): opened again on the backoff, from its start. */
  #dropped(): void {
    if (this.#isClosed()) return;
    this.#losePath();
    this.#tries = 0;
    this.#retry();
    tell(() => this.#events?.network?.());
  }

  /**
   * An attempt reached the room: the path if its first frame opens as PATH, a
   * resume if it opens as an OFFER (handed on with its keys), the receiver's
   * close if it's one (a receiver that ended with no path), else dropped.
   * While a close is kept, every attempt is answered with it.
   */
  async #attempt(attempt: IncomingAttempt, roomNonce: Uint8Array<ArrayBuffer>): Promise<void> {
    const { pipe } = attempt;
    let signal: SignalChannel | undefined;
    let keys: AttemptKeys | undefined;
    try {
      const first = await pipe.receive();
      if (!(first instanceof Uint8Array) || first.byteLength < FRAME_HEADER_BYTES) throw insecure();
      const attemptId = first.slice(2, 2 + CPACE_ATTEMPT_ID_BYTES);
      const id = String.fromCharCode(...attemptId);
      if (this.#attemptIds.has(id)) throw insecure();
      this.#attemptIds.add(id);
      const kept = this.#kept;
      if (kept) {
        // The transfer has ended: whoever this is hears how, and nothing else. The receiver closes the attempt.
        const frame = await kept.seal({ roomNonce, attemptId });
        if (this.#kept !== kept) throw insecure();
        pipe.send(frame);
        return;
      }
      if (first[0] === CLOSE_KIND) {
        // The receiver's close, delivered with no path: heard as the channel's, and the attempt has done its work.
        await this.#channel.closeOn({ roomNonce, attemptId }, first);
        throw insecure();
      }
      const secret = this.#resumeSecret;
      if (!secret) throw insecure();
      keys = await deriveAttemptKeys(this.#provider, { mode: 'resume', base: secret, roomNonce, attemptId });
      signal = signalChannel(this.#provider, { keys, role: 'sender' });
      const message = await signal.open(first);
      if (message.type === 'offer' && this.#events?.resume && !this.#isClosed()) {
        // A resume: its own connection opens the frame again, from counter 0, under the same keys.
        signal.close();
        signal = undefined;
        const handed = keys;
        keys = undefined;
        tell(() => this.#events?.resume?.({ keys: handed, pipe, first }));
        return;
      }
      if (message.type !== 'path') throw insecure();
      // The path has no use for its PSK.
      keys.forget();
      keys = undefined;
      const path: Path = { pipe, signal, roomNonce, attemptId, take: () => undefined };
      await this.#take(path, roomNonce);
    } catch {
      keys?.forget();
      signal?.close();
      close(pipe);
    }
  }

  /**
   * A resume's new channel is the transfer's from now on: the path's close
   * frames go to it, under its own close keys.
   * @internal
   */
  async setChannel(channel: SecureChannel): Promise<void> {
    this.#channel = channel;
    const path = this.#path;
    if (!path) return;
    try {
      const take = await bindClose(channel, path);
      if (this.#path === path && this.#channel === channel) path.take = take;
    } catch {
      // The channel has ended already.
    }
  }

  /** A path whose PATH opened: the path now, the one before it dropped. */
  #take(path: Path, roomNonce: Uint8Array<ArrayBuffer>): Promise<void> {
    const taking = this.#taking.then(async () => {
      if (this.#isClosed() || this.#roomNonce !== roomNonce) throw insecure();
      path.take = await bindClose(this.#channel, path);
      if (this.#isClosed() || this.#roomNonce !== roomNonce) throw insecure();
      const old = this.#path;
      this.#path = path;
      this.#setPeerAway(false);
      if (old) dropPath(old);
      void this.#read(path);
      tell(() => this.#events?.path?.());
    });
    this.#taking = taking.catch(() => undefined);
    return taking;
  }

  /** The path's frames: the receiver's out-of-band close, and its signalling. */
  async #read(path: Path): Promise<void> {
    for (;;) {
      let frame: Uint8Array;
      try {
        frame = await path.pipe.receive();
      } catch (err) {
        if (this.#path === path) {
          this.#path = undefined;
          if (isGone(err)) this.#setPeerAway(true);
        }
        dropPath(path);
        return;
      }
      if (this.#path !== path) return;
      if (frame[0] === CLOSE_KIND) {
        path.take(frame);
        continue;
      }
      let message: SignalMessage;
      try {
        message = await path.signal.open(frame);
      } catch {
        // A frame that doesn't open ends that attempt: the receiver joins again.
        if (this.#path === path) this.#path = undefined;
        dropPath(path);
        return;
      }
      // Its order kept: an ICE restart's offer before its candidates.
      if (this.#path === path) await handOn(this.#events, message);
    }
  }

  /**
   * One signalling message on the path (tier 1's answer and candidates, or a
   * RESTART). False if there's no path now.
   * @internal
   */
  async signal(message: SignalMessage): Promise<boolean> {
    const path = this.#path;
    if (!path) return false;
    let frame: Uint8Array;
    try {
      frame = await path.signal.seal(message);
    } catch (err) {
      if (DropgateError.is(err, 'INVALID_ARGUMENT')) throw err;
      return false;
    }
    if (this.#path !== path) return false;
    path.pipe.send(frame);
    return true;
  }

  #losePath(): void {
    const path = this.#path;
    this.#path = undefined;
    if (path) dropPath(path);
  }

  /** Closes the room: its socket, the path, every key it holds. */
  close(): void {
    if (this.#isClosed()) return;
    this.#state = 'closed';
    this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#timers.clearTimeout(this.#letGo);
    this.#letGo = undefined;
    this.#kept?.forget();
    this.#kept = undefined;
    // The socket first: the path goes with it, with nothing more sent.
    try {
      this.#rendezvous.close();
    } catch {
      // Gone already.
    }
    this.#losePath();
    this.#resumeSecret?.fill(0);
    this.#resumeSecret = undefined;
    this.#roomId?.fill(0);
    this.#roomId = undefined;
    this.#roomNonce = undefined;
  }

  toJSON(): string { return '[SenderTransferRoom]'; }
  toString(): string { return '[SenderTransferRoom]'; }
  [Symbol.for('nodejs.util.inspect.custom')](): string { return '[SenderTransferRoom]'; }
}

/** The receiver's half of a transfer room. */
export interface ReceiverTransferPathOptions {
  /** The rendezvous, for JOINs by the room's ID. */
  rendezvous: ReceiverRendezvous;
  /** R, as this side made it for its ACCEPT: copied. */
  resumeSecret: Uint8Array;
  /** The transfer's secure channel: its out-of-band close moves to the path. */
  channel: SecureChannel;
  timers: EngineTimers;
  /** Recovery's events. */
  events?: TransferRoomEvents;
}

/** The receiver's side of the transfer room: its path, joined and joined again. */
export class ReceiverTransferPath {
  readonly #provider: CryptoProvider;
  readonly #rendezvous: ReceiverRendezvous;
  #channel: SecureChannel;
  readonly #timers: EngineTimers;
  readonly #events: TransferRoomEvents | undefined;
  #resumeSecret: Uint8Array<ArrayBuffer> | undefined;
  #roomId: Uint8Array<ArrayBuffer> | undefined;
  #closed = false;
  #joining = false;
  #tries = 0;
  #timer: unknown;
  #path: Path | undefined;
  #peerAway = false;
  #joins = 0;
  /** The transfer has ended with no path for its close: that close, kept to send on a new attempt (deliver()). */
  #kept: KeptClose | undefined;
  /** When the path lets go of a kept close. */
  #letGo: unknown;
  #delivered = false;

  constructor(provider: CryptoProvider, options: ReceiverTransferPathOptions) {
    const { rendezvous, resumeSecret, channel, timers } = options;
    if (!(resumeSecret instanceof Uint8Array) || resumeSecret.byteLength !== RESUME_SECRET_BYTES) {
      throw new DropgateError({ code: 'INVALID_ARGUMENT', message: `A resume secret is ${RESUME_SECRET_BYTES} bytes.` });
    }
    this.#provider = provider;
    this.#rendezvous = rendezvous;
    this.#channel = channel;
    this.#timers = timers;
    this.#events = options.events;
    this.#resumeSecret = new Uint8Array(resumeSecret);
  }

  /** Whether the path is up: joined, and its PATH sent. */
  get pathUp(): boolean { return this.#path !== undefined; }

  /** Whether the sender's socket has gone (GONE, or no room found), until the next JOIN finds it. A hint only. */
  get peerAway(): boolean { return this.#peerAway; }

  #setPeerAway(away: boolean): void {
    if (this.#peerAway === away) return;
    this.#peerAway = away;
    tell(() => this.#events?.presence?.());
  }

  /** How many paths this side has joined. */
  get joins(): number { return this.#joins; }

  /** Whether a kept close is waiting to be sent (and nothing of the transfer is held but the room's address). @internal */
  get delivering(): boolean { return this.#kept !== undefined; }

  /** Whether a kept close went, on an attempt of its own. @internal */
  get delivered(): boolean { return this.#delivered; }

  /** Whether the path still holds R. @internal */
  get holdsResumeSecret(): boolean { return this.#resumeSecret !== undefined; }

  /** Joins the room. */
  start(): void {
    void this.#begin();
  }

  /**
   * The transfer has ended with its close sent and no path up: R and the path
   * let go at once, and the room joined again, on the backoff, to send `kept`
   * as a new attempt's first frame, for `ms` at most. Then it lets go.
   */
  deliver(kept: KeptClose, ms: number): void {
    if (this.#closed || !this.#roomId) {
      kept.forget();
      this.close();
      return;
    }
    this.#resumeSecret?.fill(0);
    this.#resumeSecret = undefined;
    const path = this.#path;
    this.#path = undefined;
    if (path) dropPath(path);
    this.#kept = kept;
    this.#letGo = this.#timers.setTimeout(() => this.close(), ms);
    this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#tries = 0;
    void this.#join();
  }

  async #begin(): Promise<void> {
    const secret = this.#resumeSecret;
    if (!secret || this.#roomId) return;
    try {
      this.#roomId = await deriveTransferRoomId(this.#provider, secret);
    } catch {
      return;
    }
    if (this.#closed) {
      this.#roomId.fill(0);
      return;
    }
    await this.#join();
  }

  /** One JOIN: the path, its PATH sent, once the room is found. */
  async #join(): Promise<void> {
    this.#timer = undefined;
    if (this.#closed || this.#joining || !this.#roomId) return;
    this.#joining = true;
    let pipe: MessagePipe | undefined;
    let signal: SignalChannel | undefined;
    try {
      let joined: { roomNonce: Uint8Array; pipe: MessagePipe };
      try {
        joined = await this.#rendezvous.join({ roomId: new Uint8Array(this.#roomId) });
      } catch (err) {
        if (DropgateError.is(err, 'NOT_FOUND')) this.#setPeerAway(true);
        this.#retry(DropgateError.is(err, 'NOT_FOUND') ? NOT_FOUND_BACKOFF_MS : RECONNECT_BACKOFF_MS);
        return;
      }
      pipe = joined.pipe;
      if (this.#closed) throw insecure();
      const roomNonce = new Uint8Array(joined.roomNonce);
      const attemptId = this.#provider.randomBytes(CPACE_ATTEMPT_ID_BYTES);
      const kept = this.#kept;
      if (kept) {
        // The close, as this attempt's first frame, under its own close keys: then nothing is left to do.
        const frame = await kept.seal({ roomNonce, attemptId });
        if (this.#closed) throw insecure();
        pipe.send(frame);
        this.#delivered = true;
        close(pipe);
        pipe = undefined;
        this.close();
        return;
      }
      const secret = this.#resumeSecret;
      if (!secret) throw insecure();
      const keys = await deriveAttemptKeys(this.#provider, { mode: 'resume', base: secret, roomNonce, attemptId });
      try {
        signal = signalChannel(this.#provider, { keys, role: 'receiver' });
      } finally {
        keys.forget();
      }
      const path: Path = { pipe, signal, roomNonce, attemptId, take: () => undefined };
      // The sender closes the link's room once it takes the path, so from then on the path is this side's close's
      // only way: the close is bound to the attempt before PATH goes, ready for a page closed in between, whose
      // close then goes first and is heard as a close with no path. One sent already goes after PATH, as ever.
      const sentAlready = this.#channel.closeSent;
      if (!sentAlready) path.take = await bindClose(this.#channel, path);
      if (this.#closed) throw insecure();
      pipe.send(await signal.seal({ type: 'path' }));
      if (sentAlready) path.take = await bindClose(this.#channel, path);
      if (this.#closed) throw insecure();
      const old = this.#path;
      this.#path = path;
      this.#setPeerAway(false);
      this.#tries = 0;
      this.#joins += 1;
      // A path replaced while it was still up (its frames all used) goes once the new one is.
      if (old) dropPath(old);
      void this.#read(path);
      tell(() => this.#events?.path?.());
    } catch {
      signal?.close();
      if (pipe) close(pipe);
      if (!this.#closed) this.#retry(RECONNECT_BACKOFF_MS);
    } finally {
      this.#joining = false;
    }
  }

  /**
   * A JOIN of the room for a resume (tier 2): a separate attempt, not the
   * path, whose pipe and the room's nonce now are the new connection's.
   * NOT_FOUND while the sender's room isn't open.
   * @internal
   */
  async attempt(): Promise<{ roomNonce: Uint8Array; pipe: MessagePipe }> {
    const roomId = this.#roomId;
    if (this.#closed || !roomId || this.#kept) throw new DropgateError({ code: 'NOT_FOUND' });
    let joined: { roomNonce: Uint8Array; pipe: MessagePipe };
    try {
      joined = await this.#rendezvous.join({ roomId: new Uint8Array(roomId) });
    } catch (err) {
      if (DropgateError.is(err, 'NOT_FOUND')) this.#setPeerAway(true);
      throw err;
    }
    if (this.#closed) {
      close(joined.pipe);
      throw new DropgateError({ code: 'OPERATION_CANCELLED' });
    }
    return joined;
  }

  /**
   * A resume's new channel is the transfer's from now on: the path's close
   * frames go to it, under its own close keys.
   * @internal
   */
  async setChannel(channel: SecureChannel): Promise<void> {
    this.#channel = channel;
    const path = this.#path;
    if (!path) return;
    try {
      const take = await bindClose(channel, path);
      if (this.#path === path && this.#channel === channel) path.take = take;
    } catch {
      // The channel has ended already.
    }
  }

  /** The next JOIN, on `schedule`. */
  #retry(schedule: readonly number[]): void {
    if (this.#closed || this.#timer !== undefined) return;
    const delay = backoffDelay(schedule, this.#tries, randomUnit(this.#provider));
    this.#tries += 1;
    this.#timer = this.#timers.setTimeout(() => { void this.#join(); }, delay);
  }

  /** The path's frames: the sender's out-of-band close, and its signalling. */
  async #read(path: Path): Promise<void> {
    for (;;) {
      let frame: Uint8Array;
      try {
        frame = await path.pipe.receive();
      } catch (err) {
        const current = this.#path === path;
        if (current) {
          this.#path = undefined;
          if (isGone(err)) this.#setPeerAway(true);
          this.#retry(RECONNECT_BACKOFF_MS);
        }
        dropPath(path);
        // This side's own socket closed (not the sender's going): its network may have changed.
        if (current && !this.#closed && DropgateError.is(err, 'CONNECTION_LOST') && !isGone(err)) tell(() => this.#events?.network?.());
        return;
      }
      if (this.#path !== path) return;
      if (frame[0] === CLOSE_KIND) {
        path.take(frame);
        continue;
      }
      let message: SignalMessage;
      try {
        message = await path.signal.open(frame);
      } catch {
        if (this.#path === path) {
          this.#path = undefined;
          this.#retry(RECONNECT_BACKOFF_MS);
        }
        dropPath(path);
        return;
      }
      // Its order kept: an ICE restart's answer before the sender's candidates.
      if (this.#path === path) await handOn(this.#events, message);
      this.#spent(path);
    }
  }

  /**
   * One signalling message on the path. False if there's no path now. A path
   * that has used its frames either way is replaced by a new JOIN.
   * @internal
   */
  async signal(message: SignalMessage): Promise<boolean> {
    const path = this.#path;
    if (!path) return false;
    let frame: Uint8Array;
    try {
      frame = await path.signal.seal(message);
    } catch (err) {
      if (DropgateError.is(err, 'INVALID_ARGUMENT')) throw err;
      return false;
    }
    if (this.#path !== path) return false;
    path.pipe.send(frame);
    this.#spent(path);
    return true;
  }

  /** A path that has carried 4,096 frames either way: a new JOIN replaces it, and it goes once the new one is up. */
  #spent(path: Path): void {
    if (this.#path !== path || (path.signal.sent < MAX_FRAMES_EACH_WAY && path.signal.received < MAX_FRAMES_EACH_WAY)) return;
    this.#tries = 0;
    void this.#join();
  }

  /** Closes the path: its socket, every key it holds; no JOIN after. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#timers.clearTimeout(this.#letGo);
    this.#letGo = undefined;
    this.#kept?.forget();
    this.#kept = undefined;
    const path = this.#path;
    this.#path = undefined;
    if (path) dropPath(path);
    this.#resumeSecret?.fill(0);
    this.#resumeSecret = undefined;
    this.#roomId?.fill(0);
    this.#roomId = undefined;
  }

  toJSON(): string { return '[ReceiverTransferPath]'; }
  toString(): string { return '[ReceiverTransferPath]'; }
  [Symbol.for('nodejs.util.inspect.custom')](): string { return '[ReceiverTransferPath]'; }
}

const insecure = () => new DropgateError({ code: 'SECURITY_POLICY_MISMATCH' });

function close(pipe: MessagePipe): void {
  try {
    pipe.close();
  } catch {
    // Gone already.
  }
}

/** A path let go: its signalling ended, its pipe closed (the server tells the other side). */
function dropPath(path: Path): void {
  path.signal.close();
  close(path.pipe);
}
