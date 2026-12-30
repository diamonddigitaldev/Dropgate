import { afterAll, afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { RTCPeerConnection as NodeDataChannelPeerConnection } from 'node-datachannel/polyfill';
import { webCryptoProvider } from '../src/crypto/index.js';
import { connectByLink, reconnect, type SecureChannel } from '../src/dgdtp/channel.js';
import type { DirectOutcome } from '../src/dgdtp/engine.js';
import { deriveTransferRoomId } from '../src/dgdtp/keys.js';
import { BLOCK_BYTES, chainBlock, chainStart, encodeMessage, type Message } from '../src/dgdtp/messages.js';
import { receiveDirect, type DirectReceiver } from '../src/dgdtp/receive.js';
import { receiverRendezvous, rendezvousUrl, senderRendezvous } from '../src/dgdtp/rendezvous.js';
import type { Tier1 } from '../src/dgdtp/recovery.js';
import { sendDirect, type DirectSender, type SenderSession } from '../src/dgdtp/send.js';
import type { ReceiverTransferPath } from '../src/dgdtp/transfer-room.js';
import { webRtcPeer, type RtcPeerConnectionClass } from '../src/dgdtp/webrtc.js';
import { MemorySink, memoryFile, nextRecord, patterned, recordOf, sameAs } from './helpers/direct.js';
import { Sockets } from './helpers/test-sockets.js';
import { relayCandidates, UdpRelay } from './helpers/udp-relay.js';
import { asAdapterClass, holdMessages, Loopback, loopbackThrough, made, useLoopback } from './helpers/werift-loopback.js';
// The server suite's own harness: the real server.js, in a throwaway folder, on a free port.
import { startServer } from '../../../server/test/helpers/harness.mjs';

// Recovery's tier 2 end to end: a direct transfer through the real Dropgate
// server whose connection is gone for good comes back on a new one, a
// separate attempt in the transfer room at the next generation, and carries
// on from the last block the receiver wrote: RESUME says where, RESUME_OK
// echoes it, and only what follows is sent again. werift's peer connections
// go through a UDP relay the tests cut, so a new connection can be kept from
// coming up until the network is back.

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
 * then the transfer room and its path; a new peer connection for each side's
 * resume), over `Peer`. Offered, not yet accepted.
 */
async function direct(server: Server, Peer: RtcPeerConnectionClass, size: number, seed = 9): Promise<Direct> {
  const sockets = new Sockets();
  const url = rendezvousUrl(server.baseUrl);
  const file = patterned(size, seed);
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
  const receiver = receiveDirect(provider, channel, { rendezvous, peer: () => webRtcPeer({ RTCPeerConnection: Peer, role: 'receiver' }) });
  await receiver.offer();
  return { sender, receiver, channel, file, sink: new MemorySink() };
}

/** Both sides' transfer room up: the sender's room open with a path, the receiver's path joined. */
const bothUp = (t: Direct) => t.sender.transferRoom?.state === 'open' && t.sender.transferRoom.pathUp && t.receiver.transferPath?.pathUp === true;

const session = (t: Direct) => t.sender.session as SenderSession;

/** werift's peer connections under the adapters, in the order they were made: the receiver's made the data channel's offer. */
const pcOf = (role: 'receiver' | 'sender', index = 0) => made.filter((pc) => (pc.localDescription?.type === 'offer') === (role === 'receiver'))[index];

/** A transfer under way through the relay, the sink slowed so it's still going when the connection goes. */
async function underWay(server: Server, size = 24 * MiB, seed = 9): Promise<Direct> {
  relay = new UdpRelay();
  const t = await direct(server, asAdapterClass(loopbackThrough(relay)), size, seed);
  t.sink.holdWrite = () => sleep(60);
  await t.receiver.accept({ sink: t.sink });
  await until(() => bothUp(t) && t.sink.writes >= 3, 'the transfer room up, the file arriving');
  return t;
}

describe('tier 2 over werift, through the real server', () => {
  let server: Server;

  beforeAll(async () => {
    server = (await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0', P2P_STUN_SERVERS: 'none' } })) as Server;
  }, 30_000);

  afterAll(async () => {
    await server?.stop();
  });

  it('the receiver\'s peer connection closed mid-transfer: a new connection at generation 1, RESUME from the last written block, only what follows sent again, every block written once, byte for byte', async () => {
    const t = await underWay(server);
    const first = { receiver: pcOf('receiver'), sender: pcOf('sender') };
    await pcOf('receiver').close();
    await until(() => t.receiver.generation === 1n && session(t).generation === 1n, 'both sides on generation 1', 60_000);
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
    // Every block written once: nothing written was sent again, or taken back.
    expect(t.sink.writes).toBe(24);
    // Both sides carried on from the same point: a block's start, where the receiver had written up to.
    expect(t.receiver.resumes).toHaveLength(1);
    expect(session(t).resumes).toEqual(t.receiver.resumes);
    const [{ fileIndex, offset }] = t.receiver.resumes;
    expect(fileIndex).toBe(0);
    expect(offset % BLOCK_BYTES).toBe(0);
    expect(offset).toBeGreaterThanOrEqual(3 * MiB);
    // Sent again: only what was in flight past that point, the credit's 4 MiB and the block the receiver held at most.
    const again = session(t).dataSent - t.file.byteLength;
    expect(again).toBeGreaterThanOrEqual(0);
    expect(again).toBeLessThanOrEqual(5 * MiB);
    // A new connection: two new peer connections, the old ones closed.
    expect(made).toHaveLength(4);
    expect([pcOf('receiver', 1), pcOf('sender', 1)].every((pc) => pc !== undefined)).toBe(true);
    expect([first.receiver.connectionState, first.sender.connectionState]).toEqual(['closed', 'closed']);
  }, 90_000);

  it("after a real resume, the old generation's DATA, CREDIT, CLOSE and RESULT touch nothing: the transfer carries on to the end, byte for byte", async () => {
    const t = await underWay(server, 24 * MiB, 10);
    await pcOf('sender').close();
    await until(() => t.receiver.generation === 1n && session(t).generation === 1n && session(t).resumes.length === 1, 'resumed', 60_000);
    const s = session(t);
    const close = encodeMessage({ type: 'close', operationId: new Uint8Array(16), reason: 'USER_CANCELLED' });
    await t.receiver.deliver({ generation: 0n, record: encodeMessage({ type: 'data', fileIndex: 0, offset: 0, bytes: new Uint8Array(65_505) }) });
    await t.receiver.deliver({ generation: 0n, record: close });
    await s.deliver({ generation: 0n, record: encodeMessage({ type: 'credit', revision: 99, limit: 30 * MiB, consumed: 24 * MiB, filesDone: 1, verifiedFileIndex: 1, verifiedOffset: 0 }) });
    await s.deliver({ generation: 0n, record: close });
    await s.deliver({
      generation: 0n,
      record: encodeMessage({ type: 'result', commitId: new Uint8Array(16), assurance: 'saved', fileCount: 1, totalSize: 24 * MiB, chain: new Uint8Array(32) }),
    });
    expect([t.receiver.state, t.sender.state]).toEqual(['transferring', 'transferring']);
    const [r, done] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(done)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
    expect(t.sink.writes).toBe(24);
  }, 90_000);

  it("the sender's connection gone alone (the network down, its peer connection closed): RESUME_ASK on the path starts the receiver's resume, which comes up once the network's back", async () => {
    const t = await underWay(server, 24 * MiB, 11);
    (relay as UdpRelay).drop(true);
    await pcOf('sender').close();
    // The receiver's connection hasn't gone: only the sender's ask starts its attempts.
    await until(() => (session(t).tier1?.resumesAsked ?? 0) >= 1 && (t.receiver.resumer?.attempts ?? 0) >= 1, 'RESUME_ASK, and the receiver trying', 10_000);
    expect(pcOf('receiver').channel?.readyState).toBe('open');
    expect(t.receiver.reconnecting).toBe(true);
    (relay as UdpRelay).drop(false);
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
    expect(t.receiver.generation).toBeGreaterThanOrEqual(1n);
  }, 120_000);

  it("records still on their way when the sender's connection went, heard after its RESUME_ASK: the receiver stays reconnecting, its window running, until the new connection is up", async () => {
    const t = await underWay(server, 24 * MiB, 14);
    // Records that reached the receiver's data channel are kept from core, as if they were still on their way.
    const late = holdMessages(pcOf('receiver'));
    await until(() => late.kept > 0, 'a record on its way');
    (relay as UdpRelay).drop(true);
    await pcOf('sender').close();
    await until(() => (t.receiver.resumer?.attempts ?? 0) >= 1, 'RESUME_ASK, and the receiver trying');
    const heard = vi.spyOn(t.receiver.tier1 as Tier1, 'heard');
    const seen: boolean[] = [];
    const stop = t.receiver.onChange(() => seen.push(t.receiver.reconnecting));
    late.release();
    await until(() => heard.mock.calls.length > 0, 'a late record heard');
    expect(pcOf('receiver').channel?.readyState).toBe('open');
    expect([t.receiver.reconnecting, t.receiver.deadline === null]).toEqual([true, false]);
    expect(seen).not.toContain(false);
    stop();
    (relay as UdpRelay).drop(false);
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
  }, 120_000);

  it("a RESUME_ASK heard once the new connection is up, and no other to be had: the receiver is back once its PING is answered, and the file completes", async () => {
    const t = await underWay(server, 24 * MiB, 15);
    await pcOf('receiver').close();
    await until(() => t.receiver.generation === 1n && session(t).generation === 1n && !t.receiver.reconnecting, 'on the new connection', 60_000);
    // Slower, so the file is still arriving when the answer comes.
    t.sink.holdWrite = () => sleep(200);
    // The ask, late; the resume it starts can't get through.
    const path = t.receiver.transferPath as ReceiverTransferPath;
    vi.spyOn(path, 'attempt').mockRejectedValue(new Error('No attempt gets through.'));
    const writes = t.sink.writes;
    await (t.receiver.tier1 as Tier1).signal({ type: 'resume-ask' });
    expect(t.receiver.reconnecting).toBe(true);
    await until(() => !t.receiver.reconnecting, 'back on the new connection', 5000);
    expect([t.receiver.state, t.receiver.deadline]).toEqual(['transferring', null]);
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(t.sink.writes).toBeGreaterThan(writes);
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
    expect(t.receiver.generation).toBe(1n);
  }, 120_000);

  it("a new connection starts the receiver's reconnect window afresh, before a record is heard on it", async () => {
    const t = await underWay(server, 24 * MiB, 16);
    const seen: Array<{ generation: bigint; deadline: number }> = [];
    t.receiver.onChange(() => {
      const { reconnecting, generation, deadline } = t.receiver;
      if (reconnecting && deadline !== null) seen.push({ generation, deadline });
    });
    await pcOf('receiver').close();
    await until(() => t.receiver.generation === 1n && !t.receiver.reconnecting, 'back on the new connection', 60_000);
    const [before, after] = [seen.find((s) => s.generation === 0n), seen.find((s) => s.generation === 1n)];
    expect(before).toBeDefined();
    expect(after?.deadline).toBeGreaterThan(before?.deadline as number);
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
  }, 90_000);

  it("paused, then through tier 1 (a drop that heals), then tier 2 (a new connection): still paused for whoever paused, and byte for byte once let go", async () => {
    const t = await underWay(server, 24 * MiB, 12);
    t.sender.pause();
    await until(() => t.receiver.pausedBy === 'peer', 'the receiver told of the pause');
    // Tier 1: 12 s down, both sides reconnecting, and back by themselves, still paused.
    (relay as UdpRelay).drop(true);
    await until(() => t.receiver.reconnecting && t.sender.reconnecting, 'both reconnecting', 20_000);
    await sleep(4000);
    (relay as UdpRelay).drop(false);
    await until(() => !t.receiver.reconnecting && !t.sender.reconnecting, 'both back', 30_000);
    expect([t.sender.pausedBy, t.receiver.pausedBy]).toEqual(['self', 'peer']);
    // Tier 2: the receiver's peer connection closed.
    const writes = t.sink.writes;
    await pcOf('receiver').close();
    await until(() => t.receiver.generation === 1n && session(t).resumes.length === 1 && !t.receiver.reconnecting && !t.sender.reconnecting, 'resumed', 60_000);
    // The hold restated in RESUME_OK: still paused for the sender, and nothing more sent.
    expect([t.sender.pausedBy, t.receiver.pausedBy]).toEqual(['self', 'peer']);
    await sleep(1500);
    expect(t.sink.writes - writes).toBeLessThanOrEqual(5);
    expect([t.sender.state, t.receiver.state]).toEqual(['transferring', 'transferring']);
    t.sender.resume();
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
  }, 120_000);

  it("RESULT sent and the connection gone before RESULT_ACK: the receiver completes 2 s later and lingers, resumes saying it finished, with its RESULT, and the sender completes on it", async () => {
    relay = new UdpRelay();
    const t = await direct(server, asAdapterClass(loopbackThrough(relay)), 6 * MiB, 13);
    await t.receiver.accept({ sink: t.sink });
    await until(() => bothUp(t), 'the transfer room up');
    // The sender never hears the RESULT on the first connection, which then goes.
    const s = session(t);
    const deliver = s.deliver.bind(s);
    let dropped = false;
    s.deliver = async (inbound) => {
      if (inbound.generation === 0n && inbound.record[0] === 9) {
        dropped = true;
        return;
      }
      return deliver(inbound);
    };
    // With no RESULT_ACK, the receiver completes 2 s after its RESULT, and keeps what a resume needs.
    const r = await t.receiver.done;
    expect(said(r)).toBe('completed');
    expect(dropped).toBe(true);
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
    expect(t.receiver.lingering).toBe(true);
    expect(t.receiver.reconnecting).toBe(false);
    // Then the connection goes.
    await pcOf('sender').close();
    const sent = await t.sender.done;
    expect(said(sent)).toBe('completed');
    expect(s.generation).toBe(1n);
    expect(s.resumes).toEqual([{ fileIndex: 1, offset: 0 }]);
    // The sender's RESULT_ACK on the new connection ends the linger.
    await until(() => !t.receiver.lingering, 'the linger over', 10_000);
  }, 90_000);
});

describe("RESUME's checks, by a receiver played by hand", () => {
  let server: Server;

  beforeAll(async () => {
    server = (await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0', P2P_STUN_SERVERS: 'none' } })) as Server;
  }, 30_000);

  afterAll(async () => {
    await server?.stop();
  });

  /**
   * A sender, and a receiver played by hand: ACCEPT with its own R, the first
   * 4 MiB read (nothing written, so no CREDIT unless `credit`), then a resume
   * at generation 1 in the transfer room whose RESUME is `resume(chains)`.
   * The sender's answer, and how it ended.
   */
  async function resumeWith(edit: (chains: Uint8Array[], base: Extract<Message, { type: 'resume' }>) => Extract<Message, { type: 'resume' }>, credit?: number) {
    const sockets = new Sockets();
    const url = rendezvousUrl(server.baseUrl);
    const sender = await sendDirect(provider, {
      files: [memoryFile('a.bin', patterned(8 * MiB, 14))],
      rendezvous: senderRendezvous({ url, codeLetters: 2, WebSocket: sockets.cls('sender link') }),
      transferRendezvous: () => senderRendezvous({ url, codeLetters: 0, WebSocket: sockets.cls('sender room') }),
      peer: () => webRtcPeer({ RTCPeerConnection: Loopback, role: 'sender' }),
    });
    const rendezvous = receiverRendezvous({ url, codeLetters: 2, WebSocket: sockets.cls('receiver') });
    const channel = await connectByLink(provider, {
      rendezvous, secret: sender.room.linkSecret() as Uint8Array, peer: webRtcPeer({ RTCPeerConnection: Loopback, role: 'receiver' }),
    });
    await recordOf(channel, 'manifest');
    const resumeSecret = provider.randomBytes(32);
    await channel.send(encodeMessage({ type: 'accept', manifestHash: sender.manifestHash, resumeSecret: new Uint8Array(resumeSecret), creditLimit: 4 * MiB, sink: 'saved' }));
    // The chain after each block, as BLOCK_END says it.
    const chains = [await chainStart(provider, sender.manifestHash)];
    while (chains.length < 5) {
      const m = await nextRecord(channel);
      if (m.type === 'block-end') chains.push(await chainBlock(provider, chains.at(-1) as Uint8Array, { fileIndex: m.fileIndex, blockIndex: m.blockIndex, length: m.length, hash: m.hash }));
    }
    if (credit !== undefined) {
      await channel.send(encodeMessage({
        type: 'credit', revision: 1, limit: credit * MiB + 4 * MiB, consumed: credit * MiB, filesDone: 0, verifiedFileIndex: 0, verifiedOffset: credit * MiB,
      }));
      await sleep(200);
    }
    const roomId = await deriveTransferRoomId(provider, resumeSecret);
    let joined: { roomNonce: Uint8Array; pipe: import('../src/dgdtp/channel.js').MessagePipe } | undefined;
    for (let i = 0; !joined && i < 50; i++) {
      joined = await rendezvous.join({ roomId: new Uint8Array(roomId) }).catch(() => undefined);
      if (!joined) await sleep(100);
    }
    if (!joined) throw new Error("The sender's transfer room never opened.");
    const resumed = await reconnect(provider, {
      pipe: joined.pipe, roomNonce: joined.roomNonce, resumeSecret, previousGeneration: 0n, peer: webRtcPeer({ RTCPeerConnection: Loopback, role: 'receiver' }),
    });
    const base: Extract<Message, { type: 'resume' }> = {
      type: 'resume', manifestHash: sender.manifestHash, fileIndex: 0, offset: 2 * MiB, chain: chains[2], filesDone: 0, creditLimit: 6 * MiB, held: false,
      phase: 'receiving',
    };
    await resumed.send(encodeMessage(edit(chains, base)));
    const answer = await nextRecord(resumed);
    const outcome = await Promise.race([sender.done, sleep(500).then(() => undefined)]);
    sender.cancel();
    resumed.close();
    channel.close();
    return { answer, outcome, generation: resumed.generation };
  }

  it('a CREDIT whose verified point the sender never sent (inside a block) ends it INVALID_MESSAGE', async () => {
    const sockets = new Sockets();
    const url = rendezvousUrl(server.baseUrl);
    const sender = await sendDirect(provider, {
      files: [memoryFile('a.bin', patterned(8 * MiB, 16))],
      rendezvous: senderRendezvous({ url, codeLetters: 2, WebSocket: sockets.cls('sender link') }),
      transferRendezvous: () => senderRendezvous({ url, codeLetters: 0, WebSocket: sockets.cls('sender room') }),
      peer: () => webRtcPeer({ RTCPeerConnection: Loopback, role: 'sender' }),
    });
    const rendezvous = receiverRendezvous({ url, codeLetters: 2, WebSocket: sockets.cls('receiver') });
    const channel = await connectByLink(provider, {
      rendezvous, secret: sender.room.linkSecret() as Uint8Array, peer: webRtcPeer({ RTCPeerConnection: Loopback, role: 'receiver' }),
    });
    await recordOf(channel, 'manifest');
    await channel.send(encodeMessage({ type: 'accept', manifestHash: sender.manifestHash, resumeSecret: provider.randomBytes(32), creditLimit: 4 * MiB, sink: 'saved' }));
    await recordOf(channel, 'block-end');
    await recordOf(channel, 'block-end');
    await channel.send(encodeMessage({
      type: 'credit', revision: 1, limit: 1.5 * MiB + 4 * MiB, consumed: 1.5 * MiB, filesDone: 0, verifiedFileIndex: 0, verifiedOffset: 1.5 * MiB,
    }));
    expect(said(await sender.done)).toBe('failed INVALID_MESSAGE');
    channel.close();
  }, 30_000);

  it('a point sent and not yet confirmed, with its chain: RESUME_OK echoes it at generation 1, and the sender goes on', async () => {
    const { answer, outcome, generation } = await resumeWith((_, base) => base);
    expect(generation).toBe(1n);
    expect(answer).toEqual({ type: 'resume-ok', fileIndex: 0, offset: 2 * MiB, held: false });
    expect(outcome).toBeUndefined();
  }, 30_000);

  it.each([
    ['a chain that isn\'t the sender\'s there', (chains: Uint8Array[], base: Extract<Message, { type: 'resume' }>) => ({ ...base, chain: chains[1] }), undefined, 'INTEGRITY_FAILED'],
    ['another transfer\'s manifest hash', (_: Uint8Array[], base: Extract<Message, { type: 'resume' }>) => ({ ...base, manifestHash: new Uint8Array(32) }), undefined, 'INTEGRITY_FAILED'],
    ['a point past what was sent', (chains: Uint8Array[], base: Extract<Message, { type: 'resume' }>) => ({ ...base, offset: 6 * MiB, chain: chains[4], creditLimit: 10 * MiB }), undefined, 'INVALID_MESSAGE'],
    ['a point inside a block', (_: Uint8Array[], base: Extract<Message, { type: 'resume' }>) => ({ ...base, offset: 2 * MiB + 65_505 }), undefined, 'INVALID_MESSAGE'],
    ['a point behind what CREDIT confirmed', (chains: Uint8Array[], base: Extract<Message, { type: 'resume' }>) => ({ ...base, offset: 1 * MiB, chain: chains[1], creditLimit: 5 * MiB }), 2, 'INVALID_MESSAGE'],
    ['more credit than 4 MiB past the point', (_: Uint8Array[], base: Extract<Message, { type: 'resume' }>) => ({ ...base, creditLimit: 6 * MiB + 1 }), undefined, 'INVALID_MESSAGE'],
    ['finished before FINISH went', (_: Uint8Array[], base: Extract<Message, { type: 'resume' }>) => ({ ...base, phase: 'finalising' as const }), undefined, 'INVALID_MESSAGE'],
  ])('%s: the sender ends it, %s', async (_what, edit, credit, code) => {
    const { answer, outcome } = await resumeWith(edit, credit);
    expect(answer).toMatchObject({ type: 'close', reason: 'FAILED', detail: code });
    expect(outcome && said(outcome)).toBe(`failed ${code}`);
  }, 30_000);
});

describe("node-datachannel, which can't restart ICE, through the real server, its UDP through a relay", () => {
  let server: Server;

  beforeAll(async () => {
    server = (await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0', P2P_STUN_SERVERS: 'none' } })) as Server;
  }, 30_000);

  afterAll(async () => {
    await server?.stop();
  });

  it('40 s down: its data channel closes, and the transfer comes back on a new connection once the network is back, byte for byte', async () => {
    relay = new UdpRelay();
    const Peer = relayCandidates(NodeDataChannelPeerConnection as never, relay) as unknown as RtcPeerConnectionClass;
    const t = await direct(server, Peer, 64 * MiB, 15);
    t.sink.holdWrite = () => sleep(100);
    await t.receiver.accept({ sink: t.sink });
    await until(() => bothUp(t) && t.sink.writes >= 3, 'the transfer room up, the file arriving');
    (relay as UdpRelay).drop(true);
    await sleep(40_000);
    // Still on: reconnecting, its old data channel gone and a new one being tried.
    expect([t.sender.state, t.receiver.state]).toEqual(['transferring', 'transferring']);
    expect(t.receiver.reconnecting).toBe(true);
    expect(t.receiver.resumer?.attempts ?? 0).toBeGreaterThanOrEqual(1);
    (relay as UdpRelay).drop(false);
    const [r, s] = await Promise.all([t.receiver.done, t.sender.done]);
    expect(`${said(r)} / ${said(s)}`).toBe('completed / completed');
    expect(sameAs(t.sink.bytes, t.file)).toBe('the same');
    expect(t.sink.writes).toBe(64);
    expect(t.receiver.generation).toBeGreaterThanOrEqual(1n);
    expect(t.receiver.tier1?.restarts ?? 0).toBe(0);
  }, 180_000);
});
