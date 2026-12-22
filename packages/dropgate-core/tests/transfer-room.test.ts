import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspect } from 'node:util';
import { webCryptoProvider } from '../src/crypto/index.js';
import { connectByLink, type SecureChannel } from '../src/dgdtp/channel.js';
import { deriveAttemptKeys, deriveRoomId, deriveTransferRoomId } from '../src/dgdtp/keys.js';
import { receiveDirect, type DirectReceiver } from '../src/dgdtp/receive.js';
import { RENDEZVOUS_TYPE, receiverRendezvous, rendezvousUrl, senderRendezvous } from '../src/dgdtp/rendezvous.js';
import { signalChannel, type SignalMessage } from '../src/dgdtp/seal.js';
import { sendDirect, type DirectSender } from '../src/dgdtp/send.js';
import { DropgateError } from '../src/errors.js';
import { GLOBAL_TIMERS, NOT_FOUND_BACKOFF_MS, RECONNECT_BACKOFF_MS, backoffDelay, type EngineTimers } from '../src/dgdtp/timers.js';
import { ReceiverTransferPath, SenderTransferRoom, isGone } from '../src/dgdtp/transfer-room.js';
import { webRtcPeer } from '../src/dgdtp/webrtc.js';
import { channels, transfer } from './helpers/channel-checks.js';
import { hex } from './helpers/cpace-vectors.js';
import { FakeClock, MemorySink, memoryFile, patterned, sameAs } from './helpers/direct.js';
import { Sockets, type TestSocket } from './helpers/test-sockets.js';
import { Loopback, made, useLoopback } from './helpers/werift-loopback.js';
// The server suite's own harness: the real server.js, in a throwaway folder, on a free port.
import { startServer } from '../../../server/test/helpers/harness.mjs';
// The server suite's raw clients, for attempts no device of Dropgate's would make.
import * as raw from '../../../server/test/helpers/rendezvous.mjs';

// The transfer room (src/dgdtp/transfer-room.ts), through the real Dropgate
// server's rendezvous. From the receiver's ACCEPT, the transfer lives in a
// room whose ID comes from the resume secret R: the sender opens it on a
// second socket; the receiver joins it, and its attempt there, whose first
// frame is PATH, is the transfer's path, which carries the out-of-band close,
// bound to it before PATH goes. Once the sender has taken the path it closes
// the link's room, so nobody holding the link reaches it again; until then the
// receiver's close comes through its attempt there. Either side's socket
// dropping is opened or joined again on the backoff, the sender's stale one
// taken back at once by its owner key, and the data channel goes on
// untouched: the files arrive byte for byte. Over werift (tests/helpers/werift-loopback.ts) end to end;
// the path's own rules over the real server with an in-memory channel pair.

const provider = webCryptoProvider(globalThis.crypto);

/** Each test's peer connections at most: the transfer's two and a stranger's. */
useLoopback(4);

interface Server {
  baseUrl: string;
  rendezvousHeld(): Promise<Record<string, number>>;
  stop(): Promise<void>;
}

/** `check` true within `ms`, polled. */
async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(10);
  }
}

/** Waits until the server holds `expected`: it hears a socket close a moment after the socket does. */
async function heldBecomes(server: Server, expected: Record<string, number>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    const held = await server.rendezvousHeld();
    if (Object.entries(expected).every(([key, count]) => held[key] === count) || Date.now() > end) {
      expect(held).toMatchObject(expected);
      return;
    }
    await sleep(10);
  }
}

const codeOf = (err: unknown) => String((err as { code?: string })?.code ?? err);
async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return codeOf(err);
  }
  throw new Error('It succeeded.');
}

const said = (outcome: { state: string }) => outcome.state;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const ascii = (value: string) => new TextEncoder().encode(value);

/** A gate a sink's write waits on: the transfer is held mid-way, with no hold of either side's, until it opens. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

/** The sender's outcome, within 10 s: told the receiver's close, it ends at once; not told, it would reconnect for 2 minutes. */
function heard<T>(done: Promise<T>): Promise<T> {
  return Promise.race([done, sleep(10_000).then(() => { throw new Error("The sender wasn't told of the receiver's close."); })]);
}

const peer = (role: 'receiver' | 'sender') => webRtcPeer({ RTCPeerConnection: Loopback, role });

interface Direct {
  sender: DirectSender;
  receiver: DirectReceiver;
  channel: SecureChannel;
  secret: Uint8Array;
  file: Uint8Array;
  sink: MemorySink;
  /** Opens the sink's held write: the transfer goes on. */
  release: () => void;
}

/**
 * A direct send and receive, as client.direct makes them: the sender's link
 * room and transfer room each on a socket of its own, the receiver's attempt
 * by link, then its path in the transfer room, through the same rendezvous.
 * Offered, not yet accepted; the receiver's second write is held until
 * `release()`, so the transfer stops mid-way with nothing held by either side:
 * the file is bigger than the credit, so the sender waits for it too. The
 * receiver's engine uses `receiverProvider`, its channel the test's own.
 */
async function direct(server: Server, sockets: Sockets, size = 8 * 1048576, receiverProvider = provider): Promise<Direct> {
  const url = rendezvousUrl(server.baseUrl);
  const file = patterned(size, 7);
  const sender = await sendDirect(provider, {
    files: [memoryFile('a.bin', file)],
    rendezvous: senderRendezvous({ url, codeLetters: 2, WebSocket: sockets.cls('sender link') }),
    transferRendezvous: () => senderRendezvous({ url, codeLetters: 0, WebSocket: sockets.cls('sender room') }),
    peer: () => peer('sender'),
  });
  const secret = sender.room.linkSecret() as Uint8Array;
  const rendezvous = receiverRendezvous({ url, codeLetters: 2, WebSocket: sockets.cls('receiver') });
  const channel = await connectByLink(provider, { rendezvous, secret, peer: peer('receiver') });
  const receiver = receiveDirect(receiverProvider, channel, { rendezvous });
  await receiver.offer();
  const sink = new MemorySink();
  const held = gate();
  sink.holdWrite = (n) => (n === 2 ? held.promise : undefined);
  return { sender, receiver, channel, secret, file, sink, release: held.open };
}

/** Both sides' transfer room up: the sender's room open with a path, the receiver's path joined. */
const bothUp = (t: Direct) => t.sender.transferRoom?.state === 'open' && t.sender.transferRoom.pathUp && t.receiver.transferPath?.pathUp === true;

/** The data channel, as werift has it on each side: open, and the connection still the first. */
function dataChannelsOpen(): string {
  return made.map((pc) => `${pc.connectionState} ${pc.channel?.readyState}`).join(', ');
}

/**
 * A socket closing may mean its device's network changed, so it starts an ICE
 * restart: the connection checks its paths again (werift says `connecting`
 * meanwhile) with the data channel open throughout, then says `connected`.
 */
async function connectedAgain(): Promise<void> {
  const want = 'connected open, connected open';
  const end = Date.now() + 10_000;
  while (dataChannelsOpen() !== want && Date.now() < end) {
    expect(made.map((pc) => pc.channel?.readyState)).toEqual(['open', 'open']);
    await sleep(10);
  }
  expect(dataChannelsOpen()).toBe(want);
}

describe('the transfer room, end to end over werift through the real server', () => {
  let server: Server;

  beforeAll(async () => {
    server = (await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0', P2P_STUN_SERVERS: 'none' }, held: true })) as Server;
  }, 30_000);

  afterAll(async () => {
    await server?.stop();
  });

  it("at acceptance the sender opens the transfer room on a second socket and closes the link's room once it has taken the receiver's path: a link holder is refused from then on, and the files arrive byte for byte", async () => {
    const sockets = new Sockets();
    const t = await direct(server, sockets);
    // Offered: the link's room and the receiver's attempt in it.
    await heldBecomes(server, { rooms: 1, attempts: 1, sockets: 2 });
    await t.receiver.accept({ sink: t.sink });
    // Someone holding the link, as the move happens: the room is locked, or already gone, or locks once they're in, which drops them.
    const during = failure(connectByLink(provider, {
      rendezvous: receiverRendezvous({ url: rendezvousUrl(server.baseUrl), codeLetters: 2 }), secret: t.secret, peer: peer('receiver'),
    }));
    await until(() => bothUp(t), 'the transfer room and its path');
    expect(['REQUEST_REJECTED', 'NOT_FOUND', 'CONNECTION_LOST']).toContain(await during);
    // The link's room has gone, and the receiver's attempt in it: its socket closed by the server.
    await until(() => sockets.of('sender link')[0].closed && sockets.of('receiver')[0].closed, "the link's room's sockets closing");
    // From here the link finds nothing.
    const late = receiverRendezvous({ url: rendezvousUrl(server.baseUrl), codeLetters: 2 });
    expect(await failure(late.join({ roomId: await deriveRoomId(provider, t.secret) }))).toBe('NOT_FOUND');
    // The receiver may have joined more than once: no room yet (NOT_FOUND), each JOIN a socket of its own. Its last is the path.
    const open = (label: string) => sockets.of(label).map((s) => (s.closed ? 'closed' : 'open'));
    expect([open('sender link'), open('sender room')]).toEqual([['closed'], ['open']]);
    expect(open('receiver')).toEqual([...Array(sockets.of('receiver').length - 1).fill('closed'), 'open']);
    // The server holds the transfer room and its path, nothing more.
    await heldBecomes(server, { rooms: 1, attempts: 1, sockets: 2 });
    // The transfer room's CREATE asks no code, under an ID that isn't the link's room's.
    const linkCreate = sockets.of('sender link')[0].sent[0];
    const roomCreate = sockets.of('sender room')[0].sent[0];
    expect(roomCreate[0]).toBe(RENDEZVOUS_TYPE.CREATE);
    expect(roomCreate[51]).toBe(0);
    expect(hex(roomCreate.subarray(3, 19))).not.toBe(hex(linkCreate.subarray(3, 19)));
    // The receiver joins it by that ID, and its first frame there is the path's: a sealed signalling frame of 550 bytes.
    const pathSocket = sockets.of('receiver').at(-1) as TestSocket;
    expect(hex(pathSocket.sent[0])).toBe(`11040001${hex(roomCreate.subarray(3, 19))}`);
    const pathFrame = pathSocket.sent[1];
    expect([pathFrame[0], pathFrame[1], pathFrame.byteLength]).toEqual([RENDEZVOUS_TYPE.RECEIVER_SEND, 0x10, 551]);
    // And after it, a link holder finds nothing.
    expect(await failure(connectByLink(provider, {
      rendezvous: receiverRendezvous({ url: rendezvousUrl(server.baseUrl), codeLetters: 2 }), secret: t.secret, peer: peer('receiver'),
    }))).toBe('NOT_FOUND');
    t.release();
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
    // Both ends let go of the transfer room: nothing is held.
    await heldBecomes(server, { rooms: 0, attempts: 0, sockets: 0 });
  }, 60_000);

  it("the link's room is kept until the sender takes the receiver's path: a receive closed while its path can't come up tells the sender through its attempt there, \"The recipient closed Dropgate before the transfer finished.\"", async () => {
    const sockets = new Sockets();
    const t = await direct(server, sockets);
    // The receiver's JOINs of the transfer room can't reach the server, so its path never comes up.
    sockets.blocked.add('receiver');
    await t.receiver.accept({ sink: t.sink });
    await until(() => t.sender.transferRoom?.state === 'open' && t.sink.writes === 2, 'the transfer room open, mid-transfer');
    await sleep(500);
    // Still there: the link's room, and the receiver's attempt in it, its close's only way.
    expect(t.sender.transferRoom?.pathUp).toBe(false);
    expect([sockets.of('sender link')[0].closed, sockets.of('receiver')[0].closed]).toEqual([false, false]);
    // The page goes: its close sealed and handed to the rendezvous as appClosed() returns, then all it had closed at
    // once, so the copy inside the data channel never goes.
    t.receiver.appClosed();
    t.channel.close();
    const s = await heard(t.sender.done);
    expect(s.state === 'failed' && `${s.error.code}: ${s.error.message}`).toBe('PEER_CLOSED: The recipient closed Dropgate before the transfer finished.');
    expect(said(await t.receiver.done)).toBe('cancelled');
    t.release();
    sockets.blocked.delete('receiver');
    await heldBecomes(server, { rooms: 0, attempts: 0, sockets: 0 });
  }, 60_000);

  it("the receiver binds its close to a new path before PATH goes: closed just then, its attempt in the link's room gone, the sender still hears it, as the path attempt's first frame", async () => {
    const sockets = new Sockets();
    // The receiver's path seals PATH (type 7, the first byte inside) through its engine's provider: held, so it never goes.
    let sealing = false;
    const held = gate();
    const receiverProvider = {
      ...provider,
      encryptWithNonce: async (...args: Parameters<typeof provider.encryptWithNonce>) => {
        if (args[2][0] === 7) {
          sealing = true;
          await held.promise;
        }
        return provider.encryptWithNonce(...args);
      },
    };
    const t = await direct(server, sockets, undefined, receiverProvider);
    await t.receiver.accept({ sink: t.sink });
    await until(() => sealing && t.sink.writes === 2, "the receiver's PATH being sealed, mid-transfer");
    expect(t.sender.transferRoom?.pathUp).toBe(false);
    // The receiver's attempt in the link's room goes: the path's attempt is the only way left.
    const link = sockets.of('receiver')[0];
    link.drop();
    await until(() => link.closed, "the receiver's attempt in the link's room closed");
    t.receiver.appClosed();
    t.channel.close();
    const s = await heard(t.sender.done);
    expect(s.state === 'failed' && `${s.error.code}: ${s.error.message}`).toBe('PEER_CLOSED: The recipient closed Dropgate before the transfer finished.');
    // It went as the attempt's first frame: a close, 550 bytes, PATH never sent.
    const path = sockets.of('receiver').at(-1) as TestSocket;
    expect(path.sent.map((frame) => [frame[0], frame[1], frame.byteLength])).toEqual([
      [RENDEZVOUS_TYPE.JOIN, 4, 20],
      [RENDEZVOUS_TYPE.RECEIVER_SEND, 0x11, 551],
    ]);
    expect(said(await t.receiver.done)).toBe('cancelled');
    held.open();
    t.release();
    await heldBecomes(server, { rooms: 0, attempts: 0, sockets: 0 });
  }, 60_000);

  it("the sender's socket dropped mid-transfer is opened again under the same ID, the receiver joins again, and the data channel goes on untouched", async () => {
    const sockets = new Sockets();
    const t = await direct(server, sockets);
    await t.receiver.accept({ sink: t.sink });
    await until(() => bothUp(t) && t.sink.writes === 2, 'the transfer room up, mid-transfer');
    const first = sockets.of('sender room')[0];
    first.drop();
    await until(() => t.sender.transferRoom?.opens === 2 && bothUp(t) && t.receiver.transferPath?.joins === 2, 'the room opened again and joined again');
    // The same room: its CREATE under the same ID and owner key, a new nonce.
    const [a, b] = sockets.of('sender room').map((s) => s.sent[0]);
    expect(hex(b.subarray(3, 19))).toBe(hex(a.subarray(3, 19)));
    expect(hex(b.subarray(35, 51))).toBe(hex(a.subarray(35, 51)));
    expect(hex(b.subarray(19, 35))).not.toBe(hex(a.subarray(19, 35)));
    await heldBecomes(server, { rooms: 1, attempts: 1, sockets: 2 });
    // Its network may have changed: it asked for an ICE restart on the new path, and the receiver made one.
    await until(() => (t.receiver.tier1?.restarts ?? 0) >= 1, 'the restart');
    expect(t.sender.tier1?.restartsAsked).toBe(1);
    // The data channel never noticed: the first connection each side, open.
    await connectedAgain();
    expect(`${t.sender.state} / ${t.receiver.state}`).toBe('transferring / transferring');
    t.release();
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
    expect(made).toHaveLength(2);
  }, 60_000);

  it("the receiver's socket dropped mid-transfer is joined again as a new path, which the sender takes; the data channel goes on untouched", async () => {
    const sockets = new Sockets();
    const t = await direct(server, sockets);
    await t.receiver.accept({ sink: t.sink });
    await until(() => bothUp(t) && t.sink.writes === 2, 'the transfer room up, mid-transfer');
    const before = sockets.of('receiver').at(-1) as TestSocket;
    before.drop();
    await until(() => t.receiver.transferPath?.joins === 2 && bothUp(t), 'the path joined again');
    expect(t.sender.transferRoom?.opens).toBe(1);
    // A new attempt: a new attempt ID in its PATH, so new keys.
    const [one, two] = [before, sockets.of('receiver').at(-1) as TestSocket].map((s) => s.sent[1]);
    expect(hex(two.subarray(3, 19))).not.toBe(hex(one.subarray(3, 19)));
    await heldBecomes(server, { rooms: 1, attempts: 1, sockets: 2 });
    // Its network may have changed: one ICE restart on the new path, the data channel open throughout.
    await until(() => t.receiver.tier1?.restarts === 1, 'the restart');
    await connectedAgain();
    expect(t.sender.tier1?.restartsAsked).toBe(0);
    t.release();
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
  }, 60_000);

  it("the sender's stale socket, which the server still holds, is replaced by its owner key at once: no wait for the server to notice", async () => {
    const sockets = new Sockets();
    const t = await direct(server, sockets);
    await t.receiver.accept({ sink: t.sink });
    await until(() => bothUp(t) && t.sink.writes === 2, 'the transfer room up, mid-transfer');
    const stale = sockets.of('sender room')[0];
    const started = Date.now();
    stale.goStale();
    await until(() => t.sender.transferRoom?.opens === 2 && bothUp(t) && t.receiver.transferPath?.joins === 2, 'the room taken back and joined again');
    // The server closed the stale socket as the new one took the room: well within the minute it gives a silent one.
    await until(() => stale.closed, 'the stale socket closed by the server');
    expect(Date.now() - started).toBeLessThan(5000);
    await heldBecomes(server, { rooms: 1, attempts: 1, sockets: 2 });
    await connectedAgain();
    t.release();
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
  }, 60_000);

  it("while one side's socket is away, the other is told (GONE): a hint only, cleared once it's back; reopening goes on until the network returns", async () => {
    const sockets = new Sockets();
    const t = await direct(server, sockets);
    await t.receiver.accept({ sink: t.sink });
    await until(() => bothUp(t) && t.sink.writes === 2, 'the transfer room up, mid-transfer');
    expect(`${t.sender.transferRoom?.peerAway} ${t.receiver.transferPath?.peerAway}`).toBe('false false');
    // The sender's network goes: its socket closes, and no new one can reach the server.
    sockets.blocked.add('sender room');
    sockets.of('sender room')[0].drop();
    await until(() => t.receiver.transferPath?.peerAway === true, 'the receiver told the sender has gone');
    expect(t.sender.transferRoom?.state).toBe('reopening');
    await sleep(1500);
    expect(t.sender.transferRoom?.state).toBe('reopening');
    sockets.blocked.delete('sender room');
    await until(() => bothUp(t) && t.receiver.transferPath?.peerAway === false, 'the sender back, and the receiver told');
    // The receiver's network goes.
    sockets.blocked.add('receiver');
    sockets.of('receiver').at(-1)?.drop();
    await until(() => t.sender.transferRoom?.peerAway === true, 'the sender told the receiver has gone');
    sockets.blocked.delete('receiver');
    await until(() => bothUp(t) && t.sender.transferRoom?.peerAway === false, 'the receiver back, and the sender told');
    await connectedAgain();
    // The sender's RESTART made the receiver reconnecting; it's back once ICE says connected and its PING is answered.
    await until(() => !t.sender.reconnecting && !t.receiver.reconnecting, 'neither side reconnecting', 3000);
    t.release();
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
  }, 60_000);

  it("before acceptance there's no transfer room, and the link's room dropping ends the send as before", async () => {
    const sockets = new Sockets();
    const t = await direct(server, sockets);
    expect(t.sender.transferRoom).toBeUndefined();
    expect(t.receiver.transferPath).toBeUndefined();
    expect(sockets.of('sender room')).toHaveLength(0);
    sockets.of('sender link')[0].drop();
    expect(said(await t.sender.done)).toBe('failed');
    t.receiver.cancel();
    await t.receiver.done;
  }, 60_000);
});

/** A rendezvous client's options for `server`. */
const urlOf = (server: Server) => rendezvousUrl(server.baseUrl);

/** A channel pair in memory, its attempt's own path (the mock rendezvous's) closed: an out-of-band close can then only take the transfer room's path. */
async function pairWithoutAttemptPath(): Promise<{ receiver: SecureChannel; sender: SecureChannel }> {
  const t = await transfer(provider);
  const pair = channels(t);
  for (const pipe of t.rendezvous.pipes) {
    pipe.sender.close();
    pipe.receiver.close();
  }
  return pair;
}

/** Real timers, each wait asked for kept. */
function recordingTimers(): EngineTimers & { waits: number[] } {
  const waits: number[] = [];
  return {
    waits,
    setTimeout: (run, ms) => { waits.push(ms); return GLOBAL_TIMERS.setTimeout(run, ms); },
    clearTimeout: (id) => GLOBAL_TIMERS.clearTimeout(id),
    now: () => GLOBAL_TIMERS.now(),
  };
}

/** A raw receiver's attempt in the transfer room `roomId`: joined, with the room's nonce. */
async function rawJoin(server: Server, roomId: Uint8Array) {
  const client = await raw.connect(server);
  client.send(raw.msg.joinByLink(Buffer.from(roomId)));
  const joined = await client.next();
  expect(joined[0]).toBe(raw.TYPE.JOINED);
  return { client, roomNonce: new Uint8Array(joined.subarray(1)) };
}

/** A frame sealed by the receiver under the path's keys (resume mode, from `R`) for an attempt `attemptId` in a room of `roomNonce`. */
async function sealedAs(R: Uint8Array, roomNonce: Uint8Array, attemptId: Uint8Array, messages: SignalMessage[]): Promise<Uint8Array[]> {
  const keys = await deriveAttemptKeys(provider, { mode: 'resume', base: R, roomNonce, attemptId });
  const signal = signalChannel(provider, { keys, role: 'receiver' });
  const out: Uint8Array[] = [];
  for (const message of messages) out.push(await signal.seal(message));
  return out;
}

/** The next message a raw socket is sent, as its type byte; 'closed' if it closed first. */
const nextType = async (client: { next(o?: { timeoutMs?: number }): Promise<Buffer> }) => {
  try {
    return (await client.next({ timeoutMs: 3000 }))[0];
  } catch (err) {
    return /closed/.test((err as Error).message) ? 'closed' : 'nothing';
  }
};

describe("the path's own rules, through the real server", () => {
  let server: Server;

  beforeAll(async () => {
    server = (await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0', P2P_STUN_SERVERS: 'none' }, held: true })) as Server;
  }, 30_000);

  afterAll(async () => {
    await server?.stop();
  });

  it('the sender takes an attempt as the path only if its first frame opens as PATH; anything else first, or an attempt ID seen before, is dropped', async () => {
    const { sender: channel } = await pairWithoutAttemptPath();
    const R = provider.randomBytes(32);
    const room = new SenderTransferRoom(provider, {
      rendezvous: senderRendezvous({ url: urlOf(server), codeLetters: 0 }), resumeSecret: R, channel, timers: GLOBAL_TIMERS,
    });
    room.start();
    await until(() => room.state === 'open', 'the room open');
    const roomId = await deriveTransferRoomId(provider, R);

    // An OFFER first, sealed under the path's own keys: dropped, as a resume isn't built here.
    const offer = await rawJoin(server, roomId);
    const [sealedOffer] = await sealedAs(R, offer.roomNonce, provider.randomBytes(16), [{ type: 'offer', sdp: 'v=0\r\n' }]);
    offer.client.send(raw.msg.receiverSend(Buffer.from(sealedOffer)));
    expect(await nextType(offer.client)).toBe(raw.TYPE.GONE_TO_RECEIVER);
    // Bytes that aren't a frame at all.
    const junk = await rawJoin(server, roomId);
    junk.client.send(raw.msg.receiverSend(Buffer.alloc(550, 7)));
    expect(await nextType(junk.client)).toBe(raw.TYPE.GONE_TO_RECEIVER);
    // A PATH under keys from another R.
    const stranger = await rawJoin(server, roomId);
    const [wrongPath] = await sealedAs(provider.randomBytes(32), stranger.roomNonce, provider.randomBytes(16), [{ type: 'path' }]);
    stranger.client.send(raw.msg.receiverSend(Buffer.from(wrongPath)));
    expect(await nextType(stranger.client)).toBe(raw.TYPE.GONE_TO_RECEIVER);
    expect(room.pathUp).toBe(false);

    // A genuine PATH: the path.
    const one = await rawJoin(server, roomId);
    const oneId = provider.randomBytes(16);
    const [path1] = await sealedAs(R, one.roomNonce, oneId, [{ type: 'path' }]);
    one.client.send(raw.msg.receiverSend(Buffer.from(path1)));
    await until(() => room.pathUp, 'the path taken');
    // The same PATH again, in another attempt: an attempt ID seen before, dropped; the path stays.
    const replay = await rawJoin(server, roomId);
    replay.client.send(raw.msg.receiverSend(Buffer.from(path1)));
    expect(await nextType(replay.client)).toBe(raw.TYPE.GONE_TO_RECEIVER);
    expect(one.client.pending()).toEqual([]);
    // A second genuine PATH, a new attempt (the receiver joining again): the path now, and the first dropped.
    const two = await rawJoin(server, roomId);
    const [path2] = await sealedAs(R, two.roomNonce, provider.randomBytes(16), [{ type: 'path' }]);
    two.client.send(raw.msg.receiverSend(Buffer.from(path2)));
    expect(await nextType(one.client)).toBe(raw.TYPE.GONE_TO_RECEIVER);
    expect(room.pathUp).toBe(true);
    // A frame on the path that doesn't open ends that attempt, and the path with it.
    two.client.send(raw.msg.receiverSend(Buffer.alloc(550, 9)));
    expect(await nextType(two.client)).toBe(raw.TYPE.GONE_TO_RECEIVER);
    await until(() => !room.pathUp, 'the path gone');
    // Its peer isn't counted away: it dropped nothing of its own.
    expect(room.peerAway).toBe(false);
    room.close();
    channel.close();
    for (const c of [offer, junk, stranger, one, replay, two]) c.client.close();
    await heldBecomes(server, { rooms: 0, attempts: 0, sockets: 0 });
  }, 30_000);

  it('the out-of-band close goes on the path both ways, under its own close keys; one sent before the path is up goes once it is, and again on a new path', async () => {
    const pair = await pairWithoutAttemptPath();
    const R = provider.randomBytes(32);
    const sockets = new Sockets();
    // The receiver's close, before there's any path: held for it.
    pair.receiver.sendClose(ascii('the receiver closed'));
    const room = new SenderTransferRoom(provider, {
      rendezvous: senderRendezvous({ url: urlOf(server), codeLetters: 0 }), resumeSecret: R, channel: pair.sender, timers: GLOBAL_TIMERS,
    });
    const path = new ReceiverTransferPath(provider, {
      rendezvous: receiverRendezvous({ url: urlOf(server), codeLetters: 2, WebSocket: sockets.cls('receiver') }), resumeSecret: R, channel: pair.receiver,
      timers: GLOBAL_TIMERS,
    });
    // The room open first, so the receiver's first JOIN finds it: its first socket is the path's.
    room.start();
    await until(() => room.state === 'open', 'the room open');
    path.start();
    expect(text(await pair.sender.closeReceived)).toBe('the receiver closed');
    // The sender's, on the path.
    pair.sender.sendClose(ascii('the sender closed'));
    expect(text(await pair.receiver.closeReceived)).toBe('the sender closed');
    // Each close a frame of 550 bytes, kind 0x11, on the path: the receiver's went after its PATH.
    expect(sockets.of('receiver')).toHaveLength(1);
    const sent = sockets.of('receiver')[0].sent;
    expect(sent.slice(1).map((m) => `${m[0]} ${m[1]} ${m.byteLength}`)).toEqual([`${RENDEZVOUS_TYPE.RECEIVER_SEND} 16 551`, `${RENDEZVOUS_TYPE.RECEIVER_SEND} 17 551`]);
    // A new path (the receiver's socket dropped): the receiver's close goes again on it, under that path's keys.
    sockets.of('receiver')[0].drop();
    await until(() => path.joins === 2 && room.pathUp, 'the path joined again');
    await until(() => sockets.of('receiver')[1].sent.length === 3, 'the close sent again');
    const [again, before] = [sockets.of('receiver')[1].sent[2], sent[2]];
    expect(again[1]).toBe(0x11);
    expect(hex(again.subarray(3, 19))).not.toBe(hex(before.subarray(3, 19)));
    expect(hex(again.subarray(23))).not.toBe(hex(before.subarray(23)));
    room.close();
    path.close();
    pair.sender.close();
    pair.receiver.close();
    await heldBecomes(server, { rooms: 0, attempts: 0, sockets: 0 });
  }, 30_000);

  it('a path that has carried 4,096 frames is replaced by a new JOIN, and the sender takes the new one', async () => {
    const pair = await pairWithoutAttemptPath();
    const R = provider.randomBytes(32);
    const sockets = new Sockets();
    const room = new SenderTransferRoom(provider, {
      rendezvous: senderRendezvous({ url: urlOf(server), codeLetters: 0 }), resumeSecret: R, channel: pair.sender, timers: GLOBAL_TIMERS,
    });
    const path = new ReceiverTransferPath(provider, {
      rendezvous: receiverRendezvous({ url: urlOf(server), codeLetters: 2, WebSocket: sockets.cls('receiver') }), resumeSecret: R, channel: pair.receiver,
      timers: GLOBAL_TIMERS,
    });
    room.start();
    await until(() => room.state === 'open', 'the room open');
    path.start();
    await until(() => path.pathUp && room.pathUp, 'the path up');
    expect(sockets.of('receiver')).toHaveLength(1);
    // PATH was the first; 4,094 more leave it one short.
    for (let i = 0; i < 4094; i++) expect(await path.signal({ type: 'end-of-candidates' })).toBe(true);
    expect(path.joins).toBe(1);
    expect(await path.signal({ type: 'end-of-candidates' })).toBe(true);
    await until(() => path.joins === 2, 'a new JOIN');
    // The old path goes once the new one is up; the sender takes the new one, and the close goes on it.
    await until(() => sockets.of('receiver')[0].closed && room.pathUp, 'the old path gone, the new one taken');
    pair.sender.sendClose(ascii('on the new path'));
    expect(text(await pair.receiver.closeReceived)).toBe('on the new path');
    room.close();
    path.close();
    pair.sender.close();
    pair.receiver.close();
  }, 60_000);

  it("a JOIN that finds no room is tried again at once, then at 0.25, 0.5, 1 and 2 s and on, and the path comes once the sender's room opens", async () => {
    const pair = await pairWithoutAttemptPath();
    const R = provider.randomBytes(32);
    const timers = recordingTimers();
    const path = new ReceiverTransferPath(provider, {
      rendezvous: receiverRendezvous({ url: urlOf(server), codeLetters: 2 }), resumeSecret: R, channel: pair.receiver, timers,
    });
    path.start();
    await until(() => timers.waits.length >= 5, 'five tries', 15_000);
    expect(path.peerAway).toBe(true);
    const room = new SenderTransferRoom(provider, {
      rendezvous: senderRendezvous({ url: urlOf(server), codeLetters: 0 }), resumeSecret: R, channel: pair.sender, timers: GLOBAL_TIMERS,
    });
    room.start();
    await until(() => path.pathUp && room.pathUp, 'the path up', 15_000);
    expect(path.peerAway).toBe(false);
    timers.waits.slice(0, 5).forEach((ms, i) => {
      const want = NOT_FOUND_BACKOFF_MS[i];
      expect(ms).toBeGreaterThanOrEqual(Math.floor(want * 0.8));
      expect(ms).toBeLessThanOrEqual(Math.ceil(want * 1.2));
    });
    room.close();
    path.close();
    pair.sender.close();
    pair.receiver.close();
  }, 30_000);

  it("a CREATE that can't reach the server is tried on the backoff (at once, then 1, 2, 4, 8 and 15 s, then every 15 s)", async () => {
    const pair = await pairWithoutAttemptPath();
    const sockets = new Sockets();
    sockets.blocked.add('room');
    const clock = new FakeClock();
    const room = new SenderTransferRoom(provider, {
      rendezvous: senderRendezvous({ url: urlOf(server), codeLetters: 0, WebSocket: sockets.cls('room') }), resumeSecret: provider.randomBytes(32),
      channel: pair.sender, timers: clock,
    });
    room.start();
    await until(() => room.opens === 1, 'the first CREATE');
    await until(() => clock.waiting.length === 1, 'the next try');
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      const [next] = clock.waiting;
      waits.push(next);
      await clock.advance(Math.max(1, next));
      await until(() => room.opens === i + 2 && clock.waiting.length === 1, `try ${i + 2}`);
    }
    const plan = [0, 1000, 2000, 4000, 8000, 15000, 15000, 15000];
    waits.forEach((ms, i) => {
      expect(ms).toBeGreaterThanOrEqual(Math.floor(plan[i] * 0.8));
      expect(ms).toBeLessThanOrEqual(Math.ceil(plan[i] * 1.2));
    });
    // The network returns: the next try opens it.
    sockets.blocked.delete('room');
    await clock.advance(Math.max(1, clock.waiting[0]));
    await until(() => room.state === 'open', 'the room open');
    room.close();
    expect(clock.waiting).toEqual([]);
    pair.sender.close();
    pair.receiver.close();
  }, 30_000);

  it('a CREATE refused for its sign-in, with no other to give, is never tried again; any other refusal is', async () => {
    for (const [code, tried] of [['AUTH_EXPIRED', false], ['AUTH_REQUIRED', false], ['AUTH_DENIED', false], ['RATE_LIMITED', true], ['INVALID_RESPONSE', true]] as const) {
      const pair = await pairWithoutAttemptPath();
      const clock = new FakeClock();
      let closed = 0;
      const refuse = async () => { throw new DropgateError({ code }); };
      const room = new SenderTransferRoom(provider, {
        rendezvous: { create: refuse, reopen: refuse, close: () => { closed += 1; } }, resumeSecret: provider.randomBytes(32),
        channel: pair.sender, timers: clock,
      });
      room.start();
      await until(() => room.opens === 1, 'the CREATE');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(clock.waiting.length, code).toBe(tried ? 1 : 0);
      room.close();
      expect(closed).toBe(1);
      pair.sender.close();
      pair.receiver.close();
    }
  }, 30_000);

  it('the backoff: each step moved by at most 20% either way, its last step on and on; GONE is told apart from a socket that closed', () => {
    expect([0, 0.5, 0.999].map((r) => backoffDelay(RECONNECT_BACKOFF_MS, 1, r))).toEqual([800, 1000, 1200]);
    expect(backoffDelay(RECONNECT_BACKOFF_MS, 0, 0)).toBe(0);
    expect(backoffDelay(RECONNECT_BACKOFF_MS, 99, 0.5)).toBe(15000);
    expect(backoffDelay(NOT_FOUND_BACKOFF_MS, 1, 0.5)).toBe(250);
    expect(backoffDelay(NOT_FOUND_BACKOFF_MS, 99, 0.5)).toBe(15000);
    expect(RECONNECT_BACKOFF_MS).toEqual([0, 1000, 2000, 4000, 8000, 15000]);
    expect(NOT_FOUND_BACKOFF_MS).toEqual([0, 250, 500, 1000, 2000, 4000, 8000, 15000]);
    expect(isGone(new Error('x'))).toBe(false);
  });

  it("each side's copy of R and the room's ID are overwritten as it closes", async () => {
    const pair = await pairWithoutAttemptPath();
    const copies: Uint8Array[] = [];
    const ids: Uint8Array[] = [];
    const watching = {
      ...provider,
      hkdf: async (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) => {
        const out = await provider.hkdf(ikm, salt, info, length);
        if (new TextDecoder().decode(info) === 'dropgate/4 dgdtp transfer room') {
          copies.push(ikm);
          ids.push(out);
        }
        return out;
      },
    };
    const R = provider.randomBytes(32);
    const room = new SenderTransferRoom(watching, {
      rendezvous: senderRendezvous({ url: urlOf(server), codeLetters: 0 }), resumeSecret: R, channel: pair.sender, timers: GLOBAL_TIMERS,
    });
    const path = new ReceiverTransferPath(watching, {
      rendezvous: receiverRendezvous({ url: urlOf(server), codeLetters: 2 }), resumeSecret: R, channel: pair.receiver, timers: GLOBAL_TIMERS,
    });
    room.start();
    path.start();
    await until(() => path.pathUp && room.pathUp, 'the path up');
    // Copies, not the caller's R.
    expect(copies).toHaveLength(2);
    expect(copies.every((c) => c !== R && hex(c) === hex(R))).toBe(true);
    room.close();
    path.close();
    expect([...copies, ...ids].map((b) => b.every((x) => x === 0))).toEqual([true, true, true, true]);
    expect(R.some((b) => b !== 0)).toBe(true);
    pair.sender.close();
    pair.receiver.close();
    await heldBecomes(server, { rooms: 0, attempts: 0, sockets: 0 });
  }, 30_000);

  it('printed, logged or serialised, neither side of the room shows anything of it', async () => {
    const pair = await pairWithoutAttemptPath();
    const R = provider.randomBytes(32);
    const room = new SenderTransferRoom(provider, {
      rendezvous: senderRendezvous({ url: urlOf(server), codeLetters: 0 }), resumeSecret: R, channel: pair.sender, timers: GLOBAL_TIMERS,
    });
    const path = new ReceiverTransferPath(provider, {
      rendezvous: receiverRendezvous({ url: urlOf(server), codeLetters: 2 }), resumeSecret: R, channel: pair.receiver, timers: GLOBAL_TIMERS,
    });
    room.start();
    path.start();
    await until(() => path.pathUp && room.pathUp, 'the path up');
    expect([String(room), JSON.stringify(room), inspect(room, { depth: 5 })]).toEqual(Array(3).fill('[SenderTransferRoom]').map((s, i) => (i === 1 ? `"${s}"` : s)));
    expect([String(path), JSON.stringify(path), inspect(path, { depth: 5 })]).toEqual(Array(3).fill('[ReceiverTransferPath]').map((s, i) => (i === 1 ? `"${s}"` : s)));
    // The resume secret given is copied: the caller's own may be overwritten.
    R.fill(0);
    room.close();
    path.close();
    expect(room.state).toBe('closed');
    pair.sender.close();
    pair.receiver.close();
    await heldBecomes(server, { rooms: 0, attempts: 0, sockets: 0 });
  }, 30_000);
});
