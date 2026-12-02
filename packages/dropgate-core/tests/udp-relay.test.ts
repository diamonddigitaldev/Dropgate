import dgram, { type Socket } from 'node:dgram';
import { afterEach, describe, it, expect } from 'vitest';
import { survivalPair, waitFor, type SurvivalPair } from './helpers/survival.js';
import { UdpRelay } from './helpers/udp-relay.js';
import { loopbackThrough, made, useLoopback, type RelayedLoopbackPeerConnection } from './helpers/werift-loopback.js';

// The UDP relay the recovery tests cut the network with (tests/helpers/udp-relay.ts):
// it forwards both ways, drops everything both ways while told to, and forwards
// again after; it points a candidate at itself and leaves out those it can't
// reach; and two werift peers given only its candidates connect through it,
// every packet between them passing through.

const sockets: Socket[] = [];
let relay: UdpRelay | undefined;
let pair: SurvivalPair | undefined;

afterEach(async () => {
  pair?.close();
  pair = undefined;
  for (const socket of sockets.splice(0)) socket.close();
  await relay?.close();
  relay = undefined;
});

async function socketOn(address: string): Promise<Socket> {
  const socket = dgram.createSocket({ type: address.includes(':') ? 'udp6' : 'udp4' });
  await new Promise<void>((resolve) => socket.bind(0, address, () => resolve()));
  sockets.push(socket);
  return socket;
}

/** The datagrams `socket` gets, as text, with where each came from. */
function inbox(socket: Socket) {
  const got: Array<{ text: string; port: number }> = [];
  socket.on('message', (message, from) => got.push({ text: message.toString(), port: from.port }));
  return got;
}

const quietFor = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the UDP relay', () => {
  it.each(['127.0.0.1', '::1'])('on %s: forwards both ways, drops everything both ways while dropping, and forwards again after', async (address) => {
    relay = new UdpRelay();
    const peer = await socketOn(address);
    const target = await socketOn(address);
    const atPeer = inbox(peer);
    const atTarget = inbox(target);
    const front = await relay.map({ address, port: target.address().port });
    expect(front.port).not.toBe(target.address().port);

    // The peer reaches the target through the relay, and the target's reply comes back from the address the peer used.
    peer.send('one', front.port, front.address);
    expect(await waitFor(() => atTarget.length === 1, 2000), 'the target had the first packet').toBe(true);
    target.send('one back', atTarget[0].port, address);
    expect(await waitFor(() => atPeer.length === 1, 2000), 'the peer had the reply').toBe(true);
    expect(atPeer[0]).toEqual({ text: 'one back', port: front.port });

    relay.drop(true);
    expect(relay.dropping).toBe(true);
    peer.send('two', front.port, front.address);
    target.send('two back', atTarget[0].port, address);
    await quietFor(500);
    expect([atTarget.length, atPeer.length], 'packets through while dropping, each way').toEqual([1, 1]);

    relay.drop(false);
    peer.send('three', front.port, front.address);
    expect(await waitFor(() => atTarget.length === 2, 2000), 'the target had a packet after the outage').toBe(true);
    target.send('three back', atTarget[1].port, address);
    expect(await waitFor(() => atPeer.length === 2, 2000), 'the peer had a reply after the outage').toBe(true);
    expect([atTarget[1].text, atPeer[1].text]).toEqual(['three', 'three back']);
    expect(relay.stats).toEqual({ forwarded: 4, dropped: 2 });
  });

  it('points a UDP candidate at itself, keeping the rest of the line, and leaves out mDNS names and TCP', async () => {
    relay = new UdpRelay();
    const target = await socketOn('127.0.0.1');
    const port = target.address().port;
    const line = await relay.rewrite(`candidate:1 1 udp 2130706431 127.0.0.1 ${port} typ host generation 0`);
    const [mapped] = relay.fronts;
    expect(line).toBe(`candidate:1 1 udp 2130706431 ${mapped.address} ${mapped.port} typ host generation 0`);
    expect(mapped.port).not.toBe(port);
    expect(await relay.rewrite('candidate:2 1 udp 2130706431 0f3c2a1e-9b7d-4c55-8e21-6a4b9d0c7f12.local 50000 typ host')).toBeNull();
    expect(await relay.rewrite('candidate:3 1 tcp 1518280447 127.0.0.1 9 typ host tcptype active')).toBeNull();
    expect(relay.fronts).toHaveLength(1);
  });

  describe('between two werift peers', () => {
    useLoopback(2);

    it('they connect with only its candidates, every packet between them passes through it, and a cut stops their data', async () => {
      relay = new UdpRelay();
      pair = await survivalPair(loopbackThrough(relay), relay);
      const p = pair;
      expect(await waitFor(() => p.received() > 0, 20_000), 'data reached the receiver').toBe(true);

      // Every candidate each peer was given is one of the relay's addresses.
      const fronts = new Set(relay.fronts.map((f) => `${f.address} ${f.port}`));
      for (const pc of made as RelayedLoopbackPeerConnection[]) {
        expect(pc.relayedCandidates.length, 'candidates given').toBeGreaterThan(0);
        for (const line of pc.relayedCandidates) expect(fronts.has(line.split(' ').slice(4, 6).join(' ')), line).toBe(true);
      }
      expect(relay.stats.forwarded).toBeGreaterThan(0);

      // While it drops, nothing reaches the receiver; once it stops, data moves again.
      await quietFor(500);
      p.cut();
      await quietFor(300);
      const during = p.received();
      await quietFor(2000);
      expect(p.received(), 'bytes the receiver had in 2 s of the cut').toBe(during);
      p.restore();
      expect(await waitFor(() => p.received() > during, 5000), 'data moved again once the relay let it through').toBe(true);
    }, 30_000);
  });
});
