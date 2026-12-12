import { Buffer } from 'node:buffer';
import { setImmediate as immediate } from 'node:timers/promises';
import { describe, it, expect } from 'vitest';
import { cryptoProvider, nobleProvider, webCryptoProvider, type CryptoProvider, type NamedCryptoProvider } from '../src/crypto/index.js';
import { yieldTask } from '../src/crypto/chunk-cipher.js';
import { connectByLink, type SecureChannel } from '../src/dgdtp/channel.js';
import { ENCRYPT_AHEAD, GLOBAL_TIMERS, type DirectOutcome } from '../src/dgdtp/engine.js';
import { BLOCK_BYTES, decodeMessage } from '../src/dgdtp/messages.js';
import { receiveDirect } from '../src/dgdtp/receive.js';
import { sendDirect } from '../src/dgdtp/send.js';
import { HASH_PIECE_BYTES, PageTurns, TURN_BUDGET_MS, turnsFor, type TurnOptions } from '../src/dgdtp/turns.js';
import { MemorySink, memoryFile, patterned, sameAs, settle, tracked } from './helpers/direct.js';
import { MockRendezvous, PeerPair } from './helpers/fake-channel.js';

// A turn for the page in a direct transfer on @noble (src/dgdtp/turns.ts).
// @noble's AES-GCM and SHA-256 run on the caller's thread and their promises
// resolve at once, so with no secure context a burst of records could hold a
// page for seconds. On @noble each record opened or sealed and each piece of a
// block hashed first asks for a turn, given once about 50 ms of work has run
// since the page last had one; WebCrypto is left as it was.
//
// The clocks here move only as the tests say: with each AES-GCM call (10 ms
// of work each), or by hand. A turn is a task the test gives.

const webCrypto = webCryptoProvider(globalThis.crypto);
const noble = nobleProvider(globalThis.crypto);
const MiB = 1048576;
/**
 * `provider` as a page's runtime provider is (cryptoProvider()): its
 * operations, with no name, and `chosen()`, which gives `provider`.
 */
function asRuntime(provider: NamedCryptoProvider): CryptoProvider & { chosen(): Promise<NamedCryptoProvider> } {
  const ops: Partial<NamedCryptoProvider> = { ...provider };
  delete ops.name;
  return { ...(ops as CryptoProvider), chosen: async () => provider };
}

/** Each AES-GCM call here is this much work on the side's clock. */
const AEAD_MS = 10;

/** A task's turns given by hand: each run of work's task waits until `give()`. */
class Gate {
  readonly #waiting: Array<() => void> = [];
  /** Runs of work begun: each asks for a task. */
  asked = 0;
  readonly yieldTo = (): Promise<void> => {
    this.asked += 1;
    return new Promise<void>((resolve) => this.#waiting.push(resolve));
  };

  /** Every task waiting runs: the event loop's turn. How many there were. */
  give(): number {
    const waiting = this.#waiting.splice(0);
    for (const run of waiting) run();
    return waiting.length;
  }
}

/** Promises settled: everything that can run before the next task. */
const flush = () => immediate();

/** @noble's provider, each AES-GCM call counted in `log` and moving `clock` on 10 ms. */
function timedNoble(clock: { t: number }, log: string[]): NamedCryptoProvider {
  const copy = { ...noble };
  copy.encryptWithNonce = async (...args) => {
    clock.t += AEAD_MS;
    log.push('seal');
    return noble.encryptWithNonce(...args);
  };
  copy.decryptWithNonce = async (...args) => {
    clock.t += AEAD_MS;
    log.push('open');
    return noble.decryptWithNonce(...args);
  };
  return Object.freeze(copy);
}

/** `provider`, with the length of everything its own sha256() was asked for kept in `sizes`. */
function hashSizes(provider: CryptoProvider, sizes: number[]): CryptoProvider {
  return Object.freeze({
    ...provider,
    sha256: (data: Uint8Array) => {
      sizes.push(data.byteLength);
      return provider.sha256(data);
    },
  });
}

/** Each record the receiver reads, and each it sends, in order. */
interface Records {
  read: Uint8Array[];
  sent: Uint8Array[];
}

/** The receiver's channel, each record it reads and sends kept as it went. */
function recorded(channel: SecureChannel, records: Records): SecureChannel {
  return Object.freeze({
    ...channel,
    send: (plaintext: Uint8Array) => {
      records.sent.push(new Uint8Array(plaintext));
      return channel.send(plaintext);
    },
    receive: async (due?: () => Promise<void> | undefined) => {
      const record = await channel.receive(due);
      records.read.push(new Uint8Array(record));
      return record;
    },
  });
}

interface Sides {
  senderProvider: CryptoProvider;
  receiverProvider: CryptoProvider;
  senderTurns?: TurnOptions;
  receiverTurns?: TurnOptions;
  /** Called once the channel is up, before either side's engine reads a record. */
  up?: () => void;
  /** Every record the receiver reads and sends. */
  records?: Records;
}

/** One file sent and received in memory, both sides' engines over the real secure channel; while it runs, `turn()` is called whenever all is settled. */
async function sendOne(bytes: Uint8Array, sides: Sides, turn: () => void = () => undefined) {
  const rendezvous = new MockRendezvous();
  const pair = new PeerPair();
  const sender = await sendDirect(sides.senderProvider, {
    files: [memoryFile('turns.bin', bytes)], rendezvous: rendezvous.sender, peer: () => pair.sender, turns: sides.senderTurns,
  });
  const channel = await connectByLink(sides.receiverProvider, { rendezvous: rendezvous.receiver, secret: sender.room.linkSecret() as Uint8Array, peer: pair.receiver });
  sides.up?.();
  const receiver = receiveDirect(sides.receiverProvider, sides.records ? recorded(channel, sides.records) : channel, { turns: sides.receiverTurns });
  await receiver.offer();
  const sink = new MemorySink();
  await receiver.accept({ sink });
  let ended: [DirectOutcome, DirectOutcome] | undefined;
  void Promise.all([receiver.done, sender.done]).then((both) => { ended = both; });
  for (let i = 0; !ended && i < 100_000; i++) {
    await settle();
    turn();
  }
  const [r, s] = ended as [DirectOutcome, DirectOutcome];
  return { receiver: r.state, sender: s.state, bytes: sink.bytes };
}

/** `log` cut at each turn: how many AES-GCM calls ran in each run of work between two turns. */
const callsBetweenTurns = (log: string[]) => log.join(' ').split('turn').map((run) => run.split(' ').filter((call) => call === 'open' || call === 'seal').length);

describe("A side's turns on @noble", () => {
  it('none before 50 ms of work: every ask carries on, and the run asks for one task', () => {
    const clock = { t: 0 };
    const gate = new Gate();
    const turns = new PageTurns(() => clock.t, gate.yieldTo);
    for (; clock.t < TURN_BUDGET_MS; clock.t += 1) {
      for (let i = 0; i < 10; i++) expect(turns.due(), `at ${clock.t} ms`).toBeUndefined();
    }
    expect(gate.asked).toBe(1);
  });

  it("at 50 ms every ask waits for the run's task; once it has run, a new run of 50 ms begins at once, for the work that waited", async () => {
    const clock = { t: 0 };
    const gate = new Gate();
    const turns = new PageTurns(() => clock.t, gate.yieldTo);
    expect(turns.due()).toBeUndefined();
    clock.t = 49;
    expect(turns.due()).toBeUndefined();
    clock.t = 50;
    const turn = turns.due();
    expect(turn).toBeInstanceOf(Promise);
    expect(turns.due(), 'every ask waits for the same task').toBe(turn);
    let given = false;
    void turn?.then(() => { given = true; });
    await flush();
    expect(given, 'not before the task runs').toBe(false);
    // The page's turn took 10 ms.
    clock.t = 60;
    expect(gate.give()).toBe(1);
    await flush();
    expect(given).toBe(true);
    expect(gate.asked, 'the next run begun as the turn ended').toBe(2);
    expect(turns.due(), 'in the new run').toBeUndefined();
    expect(gate.asked).toBe(2);
    clock.t = 109;
    expect(turns.due()).toBeUndefined();
    clock.t = 110;
    expect(turns.due()).toBeInstanceOf(Promise);
  });

  it('a run that lets the thread go by itself ends there: its task runs, and the next ask starts afresh', async () => {
    const clock = { t: 0 };
    const gate = new Gate();
    const turns = new PageTurns(() => clock.t, gate.yieldTo);
    expect(turns.due()).toBeUndefined();
    // The work stopped (a record not yet here): the event loop runs the task.
    gate.give();
    await flush();
    clock.t = 45;
    expect(turns.due(), 'a new run from 45 ms').toBeUndefined();
    expect(gate.asked).toBe(2);
    clock.t = 94;
    expect(turns.due()).toBeUndefined();
    clock.t = 95;
    expect(turns.due()).toBeInstanceOf(Promise);
  });

  it("hashes a block in pieces of 64 KiB, an ask before each, waiting for a turn when it's due: the same SHA-256 as the provider's", async () => {
    for (const size of [0, 1, HASH_PIECE_BYTES - 1, HASH_PIECE_BYTES, HASH_PIECE_BYTES + 1, BLOCK_BYTES, BLOCK_BYTES + 3]) {
      const block = patterned(size, size + 1);
      const clock = { t: 0 };
      let asks = 0;
      const turns = new PageTurns(() => { asks += 1; return clock.t; }, yieldTask);
      expect(sameAs(await turns.sha256(block), await webCrypto.sha256(block)), `${size} bytes`).toBe('the same');
      expect(asks, `${size} bytes: an ask a piece`).toBe(Math.ceil(size / HASH_PIECE_BYTES));
    }

    // Each ask 10 ms of work: a block of 16 pieces waits for turns, and only ends once they're given.
    const block = patterned(BLOCK_BYTES, 7);
    const clock = { t: 0 };
    const gate = new Gate();
    const turns = new PageTurns(() => { clock.t += AEAD_MS; return clock.t; }, gate.yieldTo);
    let digest: Uint8Array | undefined;
    void turns.sha256(block).then((d) => { digest = d; });
    await flush();
    expect(digest, 'held at its turn').toBeUndefined();
    let given = 0;
    while (!digest && given < 100) {
      given += gate.give();
      await flush();
    }
    expect(given, 'turns waited for').toBeGreaterThanOrEqual(2);
    expect(sameAs(digest as Uint8Array, await webCrypto.sha256(block))).toBe('the same');
  });

  it('are made for @noble alone: with WebCrypto nothing is asked of the clock or the event loop, a block is hashed whole by the provider, and 8 records are sealed at once', async () => {
    let asked = 0;
    const options: TurnOptions = { now: () => { asked += 1; return 0; }, yieldTo: () => { asked += 1; return yieldTask(); } };
    const sizes: number[] = [];
    const web = turnsFor(hashSizes(webCrypto, sizes), GLOBAL_TIMERS, options);
    expect(web.sealAhead).toBe(ENCRYPT_AHEAD);
    for (let i = 0; i < 100; i++) expect(web.due()).toBeUndefined();
    const block = patterned(BLOCK_BYTES, 3);
    expect(sameAs(await web.sha256(block), await webCrypto.sha256(block))).toBe('the same');
    expect(sizes).toEqual([BLOCK_BYTES]);
    expect(asked).toBe(0);

    const onNoble = turnsFor(noble, GLOBAL_TIMERS, options);
    expect(onNoble).toBeInstanceOf(PageTurns);
    expect(onNoble.sealAhead).toBe(1);
  });

  it("follow a runtime provider's choice: @noble's turns once it has chosen @noble, and none once it has chosen WebCrypto", async () => {
    const gate = new Gate();
    let t = 0;
    const options: TurnOptions = { now: () => t, yieldTo: gate.yieldTo };
    const page = turnsFor(asRuntime(noble), GLOBAL_TIMERS, options);
    await flush();
    expect(page.sealAhead).toBe(1);
    expect(page.due()).toBeUndefined();
    expect(gate.asked).toBe(1);
    t = TURN_BUDGET_MS;
    expect(page.due()).toBeInstanceOf(Promise);

    let asked = 0;
    const counted: TurnOptions = { now: () => { asked += 1; return 0; }, yieldTo: () => { asked += 1; return yieldTask(); } };
    const sizes: number[] = [];
    const web = turnsFor(asRuntime(hashSizes(webCrypto, sizes) as NamedCryptoProvider), GLOBAL_TIMERS, counted);
    await flush();
    expect(web.sealAhead).toBe(ENCRYPT_AHEAD);
    for (let i = 0; i < 100; i++) expect(web.due()).toBeUndefined();
    await web.sha256(patterned(BLOCK_BYTES, 4));
    expect(sizes).toEqual([BLOCK_BYTES]);
    // Node has WebCrypto, so core's own runtime provider chooses it.
    const runtime = turnsFor(cryptoProvider(), GLOBAL_TIMERS, counted);
    await cryptoProvider().chosen();
    await flush();
    expect(runtime.sealAhead).toBe(ENCRYPT_AHEAD);
    expect(runtime.due()).toBeUndefined();
    expect(asked).toBe(0);
  });
});

describe('A direct transfer on @noble gives the page a turn', () => {
  it('receiving: at most 6 records opened or sealed between two turns, as the records come in bursts; the file byte for byte', async () => {
    const bytes = patterned(6 * MiB + 5, 11);
    const clock = { t: 0 };
    const log: string[] = [];
    const gate = new Gate();
    const ended = await sendOne(bytes, {
      senderProvider: tracked(webCrypto),
      // As a page has it: the runtime's provider, which has chosen @noble.
      receiverProvider: asRuntime(timedNoble(clock, log)),
      receiverTurns: { now: () => clock.t, yieldTo: gate.yieldTo },
      up: () => { log.length = 0; },
    }, () => { log.push('turn'); gate.give(); });
    expect(`${ended.receiver} / ${ended.sender}`).toBe('completed / completed');
    expect(sameAs(ended.bytes, bytes)).toBe('the same');
    const runs = callsBetweenTurns(log);
    expect(log.filter((call) => call === 'open').length, 'every record opened').toBeGreaterThan(96);
    // Five 10 ms calls reach the budget; the reading loop and the pump may both have asked just before.
    expect(Math.max(...runs), `AES-GCM calls between turns: ${runs.join(', ')}`).toBeLessThanOrEqual(6);
  });

  it('sending: at most 6 records sealed or opened between two turns, one sealed at a time; the file byte for byte', async () => {
    const bytes = patterned(6 * MiB + 5, 12);
    const clock = { t: 0 };
    const log: string[] = [];
    const gate = new Gate();
    const ended = await sendOne(bytes, {
      senderProvider: asRuntime(timedNoble(clock, log)),
      receiverProvider: tracked(webCrypto),
      senderTurns: { now: () => clock.t, yieldTo: gate.yieldTo },
      up: () => { log.length = 0; },
    }, () => { log.push('turn'); gate.give(); });
    expect(`${ended.receiver} / ${ended.sender}`).toBe('completed / completed');
    expect(sameAs(ended.bytes, bytes)).toBe('the same');
    const runs = callsBetweenTurns(log);
    expect(log.filter((call) => call === 'seal').length, 'every record sealed').toBeGreaterThan(96);
    expect(Math.max(...runs), `AES-GCM calls between turns: ${runs.join(', ')}`).toBeLessThanOrEqual(6);
  });

  it('none before the budget: with a clock that never reaches it, a whole transfer runs with no turn waited for', async () => {
    const bytes = patterned(3 * MiB + 1, 13);
    // Each run's task never runs: anything that waited for a turn would never finish.
    const never: TurnOptions = { now: () => 0, yieldTo: () => new Promise<void>(() => undefined) };
    const ended = await sendOne(bytes, { senderProvider: noble, receiverProvider: noble, senderTurns: never, receiverTurns: never });
    expect(`${ended.receiver} / ${ended.sender}`).toBe('completed / completed');
    expect(sameAs(ended.bytes, bytes)).toBe('the same');
  });

  it("each block is hashed in pieces on @noble, never whole by the provider; with WebCrypto, whole, as before", async () => {
    const bytes = patterned(3 * MiB + 70_000, 14);
    const sizes = { sender: [] as number[], receiver: [] as number[] };
    const onNoble = await sendOne(bytes, { senderProvider: hashSizes(noble, sizes.sender), receiverProvider: hashSizes(noble, sizes.receiver) });
    expect(sameAs(onNoble.bytes, bytes)).toBe('the same');
    expect(sizes.sender.filter((n) => n > HASH_PIECE_BYTES), 'the sender hashing anything over 64 KiB at once').toEqual([]);
    expect(sizes.receiver.filter((n) => n > HASH_PIECE_BYTES), 'the receiver hashing anything over 64 KiB at once').toEqual([]);

    const web = { sender: [] as number[], receiver: [] as number[] };
    const withWebCrypto = await sendOne(bytes, { senderProvider: hashSizes(webCrypto, web.sender), receiverProvider: hashSizes(webCrypto, web.receiver) });
    expect(sameAs(withWebCrypto.bytes, bytes)).toBe('the same');
    // The list of files and the chain are a few hundred bytes at most.
    const blocks = [BLOCK_BYTES, BLOCK_BYTES, BLOCK_BYTES, 70_000];
    expect(web.sender.filter((n) => n > 4096), 'the blocks the sender hashed').toEqual(blocks);
    expect(web.receiver.filter((n) => n > 4096), 'the blocks the receiver hashed').toEqual(blocks);
  });

  it('sends exactly the same records with turns as without them, and as with WebCrypto: every DATA, BLOCK_END, FILE_END, FINISH and CREDIT', async () => {
    const bytes = patterned(5 * MiB + 17, 15);
    const kept = (records: Records) => ['read', 'sent'].map((way) => records[way as keyof Records]
      .filter((r) => ['data', 'block-end', 'file-end', 'finish', 'credit'].includes(decodeMessage(r).type))
      .map((r) => Buffer.from(r).toString('hex')));

    // Turns every few records, each a real task.
    const clock = { t: 0 };
    const timed = timedNoble(clock, []);
    const often: TurnOptions = { now: () => clock.t, yieldTo: yieldTask };
    const withTurns: Records = { read: [], sent: [] };
    const a = await sendOne(bytes, { senderProvider: timed, receiverProvider: timed, senderTurns: often, receiverTurns: often, records: withTurns });
    const without: Records = { read: [], sent: [] };
    const never: TurnOptions = { now: () => 0 };
    const b = await sendOne(bytes, { senderProvider: noble, receiverProvider: noble, senderTurns: never, receiverTurns: never, records: without });
    const web: Records = { read: [], sent: [] };
    const c = await sendOne(bytes, { senderProvider: webCrypto, receiverProvider: webCrypto, records: web });

    for (const run of [a, b, c]) expect(sameAs(run.bytes, bytes)).toBe('the same');
    expect(kept(withTurns)[0].length, 'records read').toBeGreaterThan(80);
    expect(kept(withTurns)[1].length, 'CREDITs sent').toBeGreaterThanOrEqual(5);
    expect(kept(withTurns)).toEqual(kept(without));
    expect(kept(withTurns)).toEqual(kept(web));
  });

  it('with WebCrypto, never asks the clock or the event loop for a turn, on either side', async () => {
    let asked = 0;
    const spy: TurnOptions = { now: () => { asked += 1; return 0; }, yieldTo: () => { asked += 1; return yieldTask(); } };
    const bytes = patterned(2 * MiB + 3, 16);
    const ended = await sendOne(bytes, { senderProvider: webCrypto, receiverProvider: webCrypto, senderTurns: spy, receiverTurns: spy });
    expect(`${ended.receiver} / ${ended.sender}`).toBe('completed / completed');
    expect(sameAs(ended.bytes, bytes)).toBe('the same');
    expect(asked).toBe(0);
  });
});
