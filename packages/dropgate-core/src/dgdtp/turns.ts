// A turn for the page in a direct transfer on @noble.
//
// With no secure context, core runs on @noble (crypto/noble.ts), whose AES-GCM
// and SHA-256 are synchronous: each record opened or sealed and each block
// hashed holds the page's thread until it's done, and @noble's promises
// resolve at once. Records come in bursts, so the engine (engine.ts' Link, and
// each side's blocks) can work through a burst as one long run of microtasks,
// with no task's turn for the page to paint or take input: seconds at a time
// on a phone.
//
// So, on @noble, each place that opens or seals a record or hashes a piece of
// a block first asks `due()`. The first ask of a run of work notes when the
// run began and queues a task (yieldTask(): a message to itself); that task
// runs once the run has let the thread go, which ends the run. An ask once
// the run has worked `TURN_BUDGET_MS` waits for that task, so every part of
// the engine stops at its next ask, the thread is let go, and the page has
// its turn. A block is hashed in pieces of `HASH_PIECE_BYTES`, with an ask
// before each, and records are sealed one at a time, each asked for as it's
// sealed (with WebCrypto, 8 are sealed at once: @noble seals each at once on
// the thread, so sealing ahead would only run past the turn). Nothing sent or
// kept changes: the same records, in the same order, the same bytes, the same
// hashes.
//
// WebCrypto's work runs off the caller's thread and answers as a task of its
// own, so with WebCrypto nothing here is used: no task is queued and a block
// is hashed whole, as before. A runtime's provider (cryptoProvider()) chooses
// one or the other at its first use, and its turns are the chosen one's.
import { yieldTask } from '../crypto/chunk-cipher.js';
import type { CryptoProvider, NamedCryptoProvider } from '../crypto/common.js';
import type { RuntimeCryptoProvider } from '../crypto/provider.js';
import { nobleSha256Pieces } from '../crypto/noble.js';
import { ENCRYPT_AHEAD } from './engine.js';
import type { EngineTimers } from './timers.js';

/** How long, about, a direct transfer on @noble works before it gives the page a turn. */
export const TURN_BUDGET_MS = 50;
/** A block is hashed in pieces of this many bytes on @noble, with a turn between them when one is due. */
export const HASH_PIECE_BYTES = 65536;

/** Where a side's turns come from, for tests: the clock, and the task a turn waits for. */
export interface TurnOptions {
  /** Milliseconds on a monotonic clock: the engine's timers' clock by default. */
  now?: () => number;
  /** A task's turn for the event loop: `yieldTask()` by default. */
  yieldTo?: () => Promise<void>;
}

/** A side's turns: asked before each record opened or sealed, and used for each block's hash. */
export interface Turns {
  /** Records sealed at once, ahead of the data channel. */
  readonly sealAhead: number;
  /** A promise to wait on if the page's turn is due, else undefined: carry on. */
  due(): Promise<void> | undefined;
  /** The SHA-256 of a block. */
  sha256(block: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
}

/** Turns on @noble: a turn once a run of work reaches the budget. */
export class PageTurns implements Turns {
  readonly sealAhead = 1;
  readonly #now: () => number;
  readonly #yieldTo: () => Promise<void>;
  /** When this run of work began. */
  #since = 0;
  /** The task that ends this run; none between runs. */
  #turn: Promise<void> | undefined;
  /** What an ask over the budget waits for: the run's task, then the next run begun. */
  #waited: Promise<void> | undefined;

  constructor(now: () => number, yieldTo: () => Promise<void> = yieldTask) {
    this.#now = now;
    this.#yieldTo = yieldTo;
  }

  due(): Promise<void> | undefined {
    if (this.#turn === undefined) {
      this.#begin();
      return undefined;
    }
    if (this.#now() - this.#since < TURN_BUDGET_MS) return undefined;
    // Whatever waited goes on as soon as the page has had its turn: its work is the next run's, from then.
    this.#waited ??= this.#turn.then(() => {
      this.#waited = undefined;
      if (this.#turn === undefined) this.#begin();
    });
    return this.#waited;
  }

  /** A new run: its task ends it, whether the run lets the thread go by itself or waits for it. */
  #begin(): void {
    this.#since = this.#now();
    const turn: Promise<void> = this.#yieldTo().then(() => {
      if (this.#turn === turn) this.#turn = undefined;
    });
    this.#turn = turn;
  }

  async sha256(block: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    const hash = nobleSha256Pieces();
    for (let at = 0; at < block.byteLength; at += HASH_PIECE_BYTES) {
      const turn = this.due();
      if (turn) await turn;
      hash.update(block.subarray(at, Math.min(block.byteLength, at + HASH_PIECE_BYTES)));
    }
    return hash.digest();
  }
}

/** Turns with WebCrypto: none, and a block hashed whole by the provider. */
const noTurns = (provider: CryptoProvider): Turns => ({
  sealAhead: ENCRYPT_AHEAD,
  due: () => undefined,
  sha256: (block) => provider.sha256(block),
});

/**
 * The turns of the provider a runtime's provider chooses (`chosen()`, as
 * cryptoProvider() gives one): none until it's chosen, then that one's. A
 * connection's handshake has made the choice before its Link is made, which
 * reads `sealAhead` once.
 */
class ChosenTurns implements Turns {
  #turns: Turns;

  constructor(runtime: CryptoProvider, chosen: Promise<NamedCryptoProvider>, make: () => Turns) {
    this.#turns = noTurns(runtime);
    chosen.then((provider) => {
      if (provider.name === 'noble') this.#turns = make();
    }, () => undefined);
  }

  get sealAhead(): number {
    return this.#turns.sealAhead;
  }

  due(): Promise<void> | undefined {
    return this.#turns.due();
  }

  sha256(block: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    return this.#turns.sha256(block);
  }
}

/** A side's turns: on @noble, a turn every `TURN_BUDGET_MS` or so; with WebCrypto, none. */
export function turnsFor(provider: CryptoProvider, timers: EngineTimers, options: TurnOptions = {}): Turns {
  const make = () => new PageTurns(options.now ?? (() => timers.now()), options.yieldTo ?? yieldTask);
  const { name, chosen } = provider as Partial<NamedCryptoProvider & RuntimeCryptoProvider>;
  if (typeof chosen === 'function') return new ChosenTurns(provider, chosen.call(provider), make);
  return name === 'noble' ? make() : noTurns(provider);
}
