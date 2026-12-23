import { afterAll, afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { webCryptoProvider, type CryptoProvider } from '../src/crypto/index.js';
import { connectByLink, reconnect, type HelloOptions } from '../src/dgdtp/channel.js';
import type { DirectOutcome } from '../src/dgdtp/engine.js';
import { deriveTransferRoomId } from '../src/dgdtp/keys.js';
import { receiveDirect, type DirectReceiver } from '../src/dgdtp/receive.js';
import { receiverRendezvous, rendezvousUrl, senderRendezvous } from '../src/dgdtp/rendezvous.js';
import { sendDirect, type DirectSender, type SenderSession } from '../src/dgdtp/send.js';
import { webRtcPeer, type RtcPeerConnectionClass } from '../src/dgdtp/webrtc.js';
import { MemorySink, memoryFile, patterned, sameAs } from './helpers/direct.js';
import { Sockets } from './helpers/test-sockets.js';
import { UdpRelay } from './helpers/udp-relay.js';
import { asAdapterClass, loopbackThrough, made, useLoopback } from './helpers/werift-loopback.js';
// The server suite's own harness: the real server.js, in a throwaway folder, on a free port.
import { startServer } from '../../../server/test/helpers/harness.mjs';

// How a recovery ends, end to end: a direct transfer through the real
// Dropgate server, its werift peer connections through a UDP relay the tests
// cut. The reconnect window running out ends both sides RECOVERY_EXHAUSTED,
// never cancelled, the first to run out telling the other on the transfer
// room's path; a pause doesn't stretch it. A cancel, or an app closing, while
// reconnecting is told on the path; with no path up, the side keeps only its
// close and the room's address, and delivers it once a path can be had. A
// resume after a cancel finds nothing to resume.

const provider = webCryptoProvider(globalThis.crypto);
const MiB = 1048576;

interface Server {
  baseUrl: string;
  stop(): Promise<void>;
}

/** Each test's peer connections at most: the transfer's two, and a few resumes' two each. */
useLoopback(8);

let relay: UdpRelay | undefined;
afterEach(async () => {
  relay?.drop(false);
  await relay?.close();
  relay = undefined;
});

/** `check` true within `ms`, polled. */
async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(20);
  }
}

const said = (o: DirectOutcome) => (o.state === 'failed' ? `failed ${o.error.code}` : o.state === 'cancelled' ? `cancelled by ${o.by}` : o.state);

interface Direct {
  sender: DirectSender;
  receiver: DirectReceiver;
  file: Uint8Array;
  sink: MemorySink;
  sockets: Sockets;
  url: string;
  /** The resume secret the receiver made for its ACCEPT, as the test saw it go by. */
  resumeSecret(): Uint8Array;
}

/** The receiver's provider, whose 32-byte random values made from ACCEPT on are kept: the first is R. */
function watching(): { provider: CryptoProvider; made: Uint8Array[]; from: () => void } {
  const seen: Uint8Array[] = [];
  let on = false;
  return {
    provider: {
      ...provider,
      randomBytes: (length: number) => {
        const bytes = provider.randomBytes(length);
        if (on && length === 32) seen.push(new Uint8Array(bytes));
        return bytes;
      },
    },
    made: seen,
    from: () => { on = true; },
  };
}

/**
 * A direct send and receive, as client.direct makes them, through the relay,
 * each side with its own hello: accepted, the transfer room up, the file
 * arriving slowly.
 */
async function underWay(server: Server, options: { size?: number; seed?: number; sender?: HelloOptions; receiver?: HelloOptions } = {}): Promise<Direct> {
  relay = new UdpRelay();
  const Peer: RtcPeerConnectionClass = asAdapterClass(loopbackThrough(relay));
  const sockets = new Sockets();
  const url = rendezvousUrl(server.baseUrl);
  const file = patterned(options.size ?? 24 * MiB, options.seed ?? 30);
  const sender = await sendDirect(provider, {
    files: [memoryFile('a.bin', file)],
    rendezvous: senderRendezvous({ url, codeLetters: 2, WebSocket: sockets.cls('sender link') }),
    transferRendezvous: () => senderRendezvous({ url, codeLetters: 0, WebSocket: sockets.cls('sender room') }),
    peer: () => webRtcPeer({ RTCPeerConnection: Peer, role: 'sender' }),
    hello: options.sender,
  });
  const rendezvous = receiverRendezvous({ url, codeLetters: 2, WebSocket: sockets.cls('receiver') });
  const channel = await connectByLink(provider, {
    rendezvous, secret: sender.room.linkSecret() as Uint8Array, peer: webRtcPeer({ RTCPeerConnection: Peer, role: 'receiver' }), hello: options.receiver,
  });
  const watch = watching();
  const receiver = receiveDirect(watch.provider, channel, { rendezvous, peer: () => webRtcPeer({ RTCPeerConnection: Peer, role: 'receiver' }) });
  await receiver.offer();
  const sink = new MemorySink();
  sink.holdWrite = () => sleep(60);
  watch.from();
  await receiver.accept({ sink });
  const t: Direct = { sender, receiver, file, sink, sockets, url, resumeSecret: () => watch.made[0] };
  await until(() => bothUp(t) && sink.writes >= 3, 'the transfer room up, the file arriving');
  return t;
}

/** Both sides' transfer room up: the sender's room open with a path, the receiver's path joined. */
const bothUp = (t: Direct) => t.sender.transferRoom?.state === 'open' && t.sender.transferRoom.pathUp && t.receiver.transferPath?.pathUp === true;

const session = (t: Direct) => t.sender.session as SenderSession;

/** werift's peer connections under the adapters, in the order they were made: the receiver's made the data channel's offer. */
const pcOf = (role: 'receiver' | 'sender', index = 0) => made.filter((pc) => (pc.localDescription?.type === 'offer') === (role === 'receiver'))[index];

/** The network down between the two peers (the rendezvous still up): both sides reconnecting. */
async function bothReconnecting(t: Direct): Promise<void> {
  (relay as UdpRelay).drop(true);
  await until(() => t.receiver.reconnecting && t.sender.reconnecting, 'both reconnecting', 30_000);
}

describe('the reconnect window, over werift through the real server', () => {
  let server: Server;

  beforeAll(async () => {
    server = (await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0', P2P_STUN_SERVERS: 'none' } })) as Server;
  }, 30_000);

  afterAll(async () => {
    await server?.stop();
  });

  it("the network down for longer than the window (10 s each): both sides end RECOVERY_EXHAUSTED, never cancelled, the first to run out telling the other on the path; `deadline` was the window's end", async () => {
    const t = await underWay(server, { sender: { reconnectWindowSeconds: 10 }, receiver: { reconnectWindowSeconds: 10 } });
    await bothReconnecting(t);
    const deadlines = [t.receiver.deadline, t.sender.deadline];
    for (const deadline of deadlines) {
      expect(deadline).toBeGreaterThan(Date.now());
      expect(deadline).toBeLessThanOrEqual(Date.now() + 10_000);
    }
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('failed RECOVERY_EXHAUSTED / failed RECOVERY_EXHAUSTED');
    const origins = [r, s].map((o) => (o.state === 'failed' ? o.error.origin : undefined));
    expect(origins).toContain('local');
    expect(r.state === 'failed' && r.error.message).toBe("Couldn't reconnect to the sender.");
    expect(s.state === 'failed' && s.error.message).toBe("Couldn't reconnect to the recipient.");
    // Each side let everything go: the room, the path, R.
    await until(() => t.sender.transferRoom?.state === 'closed', "the sender's room closed");
    // The receiver's path lets go once its close has been handed over, just after its outcome.
    await until(() => t.receiver.transferPath?.holdsResumeSecret === false, "the receiver's path letting R go");
    expect(t.receiver.transferPath?.delivering).toBe(false);
    expect(t.sink.aborted).toMatchObject({ code: 'RECOVERY_EXHAUSTED' });
  }, 90_000);

  it("the window running out with no path (the receiver's socket down too): RECOVERY_EXHAUSTED on both sides, each by its own window, and nothing kept to tell the other", async () => {
    const t = await underWay(server, { seed: 39, sender: { reconnectWindowSeconds: 10 }, receiver: { reconnectWindowSeconds: 10 } });
    t.sockets.blocked.add('receiver');
    for (const socket of t.sockets.of('receiver')) socket.drop();
    await bothReconnecting(t);
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('failed RECOVERY_EXHAUSTED / failed RECOVERY_EXHAUSTED');
    expect([r, s].map((o) => (o.state === 'failed' ? o.error.origin : undefined))).toEqual(['local', 'local']);
    await until(() => t.sender.transferRoom?.state === 'closed', "the sender's room closed");
    // The receiver's path lets R go just after its outcome, in no set order with the sender's room.
    await until(() => t.receiver.transferPath?.holdsResumeSecret === false, "the receiver's path letting R go");
    expect(t.receiver.transferPath?.delivering).toBe(false);
    t.sockets.blocked.delete('receiver');
  }, 90_000);

  it('paused, the network down for longer than the window: RECOVERY_EXHAUSTED on both sides (a pause doesn\'t stretch it); with 60 s windows, the same drop recovers, still paused, and completes byte for byte once let go', async () => {
    const short = await underWay(server, { seed: 31, sender: { reconnectWindowSeconds: 10 }, receiver: { reconnectWindowSeconds: 10 } });
    short.receiver.pause();
    await until(() => short.sender.pausedBy === 'peer', 'the sender told of the pause');
    await bothReconnecting(short);
    const [r, s] = await Promise.all([short.receiver.done, short.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('failed RECOVERY_EXHAUSTED / failed RECOVERY_EXHAUSTED');
    relay?.drop(false);
    await relay?.close();
    made.length = 0;

    const long = await underWay(server, { seed: 32, sender: { reconnectWindowSeconds: 60 }, receiver: { reconnectWindowSeconds: 60 } });
    long.receiver.pause();
    await until(() => long.sender.pausedBy === 'peer', 'the sender told of the pause');
    await bothReconnecting(long);
    await sleep(4000);
    (relay as UdpRelay).drop(false);
    await until(() => !long.receiver.reconnecting && !long.sender.reconnecting, 'both back', 45_000);
    expect([long.receiver.pausedBy, long.sender.pausedBy]).toEqual(['self', 'peer']);
    expect([long.receiver.state, long.sender.state]).toEqual(['transferring', 'transferring']);
    long.receiver.resume();
    const [r2, s2] = await Promise.all([long.receiver.done, long.sender.done]);
    expect(`${said(r2)} / ${said(s2)}`).toBe('completed / completed');
    expect(sameAs(long.sink.bytes, long.file)).toBe('the same');
  }, 150_000);
});

describe('a cancel, or an app closing, while reconnecting, over werift through the real server', () => {
  let server: Server;

  beforeAll(async () => {
    server = (await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0', P2P_STUN_SERVERS: 'none' } })) as Server;
  }, 30_000);

  afterAll(async () => {
    await server?.stop();
  });

  it("the receiver cancels while reconnecting, the path up: cancelled at once, the sender told on the path, cancelled by the receiver; nothing kept on either side", async () => {
    const t = await underWay(server, { seed: 33 });
    await bothReconnecting(t);
    t.receiver.cancel();
    expect(said(await t.receiver.done)).toBe('cancelled by self');
    expect(said(await t.sender.done)).toBe('cancelled by peer');
    await until(() => t.sender.transferRoom?.state === 'closed', "the sender's room closed");
    expect(t.receiver.transferPath?.delivering).toBe(false);
    expect(t.receiver.transferPath?.holdsResumeSecret).toBe(false);
  }, 90_000);

  it("the sender cancels while reconnecting, the path up: the receiver told on the path, cancelled by the sender; a resume with R after it finds no room, and none is taken", async () => {
    const t = await underWay(server, { seed: 34 });
    await bothReconnecting(t);
    t.sender.cancel();
    expect(said(await t.sender.done)).toBe('cancelled by self');
    expect(said(await t.receiver.done)).toBe('cancelled by peer');
    await until(() => t.sender.transferRoom?.state === 'closed', "the sender's room closed");
    // Played by hand: R, as the receiver made it, finds no transfer room to resume in.
    const R = t.resumeSecret();
    const other = receiverRendezvous({ url: t.url, codeLetters: 2, WebSocket: t.sockets.cls('someone') });
    const roomId = await deriveTransferRoomId(provider, R);
    // The server ends the room once it sees the sender's socket close, which may be just after the sender has closed it.
    await vi.waitFor(async () => {
      const joined = other.join({ roomId });
      joined.then(({ pipe }) => pipe.close(), () => {});
      await expect(joined).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }, { timeout: 5000, interval: 100 });
    expect(session(t).resumes).toEqual([]);
  }, 90_000);

  it("the receiver cancels while reconnecting with its socket down (no path): cancelled at once, keeping only its close and the room's address; once its socket can come back, it delivers the close as a new attempt's first frame, and the sender ends cancelled by the receiver", async () => {
    const t = await underWay(server, { seed: 35 });
    t.sockets.blocked.add('receiver');
    for (const socket of t.sockets.of('receiver')) socket.drop();
    await bothReconnecting(t);
    await until(() => t.receiver.transferPath?.pathUp === false, "the receiver's path down");
    t.receiver.cancel();
    expect(said(await t.receiver.done)).toBe('cancelled by self');
    const path = t.receiver.transferPath;
    await until(() => path?.delivering === true, 'the close kept');
    expect(path?.holdsResumeSecret).toBe(false);
    expect(t.receiver.resumer?.running).toBe(false);
    await sleep(2000);
    expect(t.sender.state).toBe('transferring');
    t.sockets.blocked.delete('receiver');
    expect(said(await t.sender.done)).toBe('cancelled by peer');
    expect(path?.delivered).toBe(true);
    expect(path?.delivering).toBe(false);
  }, 90_000);

  it("the sender cancels while reconnecting with its room's socket down (no path): cancelled at once, its room kept with only its close and address (no R); once its socket is back, the receiver's next path hears the close, and a resume with R gets nothing but the close", async () => {
    const t = await underWay(server, { seed: 36 });
    t.sockets.blocked.add('sender room');
    for (const socket of t.sockets.of('sender room')) socket.drop();
    await bothReconnecting(t);
    await until(() => t.sender.transferRoom?.pathUp === false, "the sender's path down");
    t.sender.cancel();
    // Its connection going too, while it waits to hear its CLOSE answered, changes nothing.
    await pcOf('sender').close();
    expect(said(await t.sender.done)).toBe('cancelled by self');
    const room = t.sender.transferRoom;
    await until(() => room?.delivering === true, 'the close kept');
    expect(room?.holdsResumeSecret).toBe(false);
    await sleep(2000);
    expect(t.receiver.state).toBe('transferring');
    t.sockets.blocked.delete('sender room');
    expect(said(await t.receiver.done)).toBe('cancelled by peer');
    // Played by hand: a resume with R reaches the kept room, and is answered with the close, never a connection.
    const other = receiverRendezvous({ url: t.url, codeLetters: 2, WebSocket: t.sockets.cls('someone') });
    const R = t.resumeSecret();
    const { roomNonce, pipe } = await other.join({ roomId: await deriveTransferRoomId(provider, R) });
    const peer = webRtcPeer({ RTCPeerConnection: asAdapterClass(loopbackThrough(relay as UdpRelay)), role: 'receiver' });
    await expect(reconnect(provider, { pipe, roomNonce, resumeSecret: R, previousGeneration: 0n, peer })).rejects.toMatchObject({ code: expect.any(String) });
    expect(session(t).resumes).toEqual([]);
    expect(room?.state).not.toBe('closed');
  }, 90_000);

  for (const who of ['receiver', 'sender'] as const) {
    it(`the ${who} cancels with its socket down but the data channel up (not reconnecting): told in-band, and nothing kept`, async () => {
      const t = await underWay(server, { seed: who === 'receiver' ? 40 : 41 });
      const label = who === 'receiver' ? 'receiver' : 'sender room';
      t.sockets.blocked.add(label);
      for (const socket of t.sockets.of(label)) socket.drop();
      const pathUp = () => (who === 'receiver' ? t.receiver.transferPath?.pathUp : t.sender.transferRoom?.pathUp);
      await until(() => pathUp() === false, `the ${who}'s path down`);
      expect([t.receiver.reconnecting, t.sender.reconnecting]).toEqual([false, false]);
      (who === 'receiver' ? t.receiver : t.sender).cancel();
      const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
      expect(`${said(r)} / ${said(s)}`).toBe(who === 'receiver' ? 'cancelled by self / cancelled by peer' : 'cancelled by peer / cancelled by self');
      // Each side has let go once its R has: then nothing is kept to deliver.
      await until(() => t.receiver.transferPath?.holdsResumeSecret === false, 'the receiver letting go');
      expect(t.receiver.transferPath?.delivering).toBe(false);
      await until(() => t.sender.transferRoom?.state === 'closed', "the sender's room closed");
      expect(t.sender.transferRoom?.delivering).toBe(false);
      t.sockets.blocked.delete(label);
    }, 60_000);
  }

  it("the sender's app closes with its data channel down and the path up: the receiver hears APP_CLOSED on the path, \"The sender closed Dropgate before the transfer finished.\"", async () => {
    const t = await underWay(server, { seed: 37 });
    (relay as UdpRelay).drop(true);
    await pcOf('sender').close();
    await until(() => t.sender.reconnecting && pcOf('sender').connectionState === 'closed', "the sender's connection gone");
    expect(t.sender.transferRoom?.pathUp).toBe(true);
    t.sender.appClosed();
    const r = await t.receiver.done;
    expect(r.state === 'failed' && `${r.error.code}: ${r.error.message}`).toBe('PEER_CLOSED: The sender closed Dropgate before the transfer finished.');
    expect(said(await t.sender.done)).toBe('cancelled by self');
  }, 90_000);

  it("the receiver's app closes with its data channel down and the path up: the sender hears APP_CLOSED on the path, \"The recipient closed Dropgate before the transfer finished.\"", async () => {
    const t = await underWay(server, { seed: 38 });
    (relay as UdpRelay).drop(true);
    await pcOf('receiver').close();
    await until(() => t.receiver.reconnecting && pcOf('receiver').connectionState === 'closed', "the receiver's connection gone");
    expect(t.receiver.transferPath?.pathUp).toBe(true);
    t.receiver.appClosed();
    const s = await t.sender.done;
    expect(s.state === 'failed' && `${s.error.code}: ${s.error.message}`).toBe('PEER_CLOSED: The recipient closed Dropgate before the transfer finished.');
    expect(said(await t.receiver.done)).toBe('cancelled by self');
  }, 90_000);
});
