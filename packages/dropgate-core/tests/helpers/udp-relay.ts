import dgram, { type RemoteInfo, type Socket } from 'node:dgram';

// A UDP relay the test controls, for dropping the network between two peers
// while everything else (the rendezvous, the process) stays up.
//
// Each ICE candidate a peer is given is pointed at a pair of the relay's
// sockets, so every packet between the two peers goes through it, and
// `drop(true)` makes an outage: nothing is forwarded either way until
// `drop(false)`. It works like a NAT. A packet reaching the front socket (the
// address the other peer was given) goes out of the back socket to the real
// candidate, and whatever comes back to the back socket goes out of the front
// socket to whoever last sent to it. No root and no OS set-up, so it runs the
// same on Windows, Linux and CI.

/** Where a candidate's packets go: an address and a port. */
export interface UdpTarget {
  address: string;
  port: number;
}

interface Pair {
  target: UdpTarget;
  front: Socket;
  back: Socket;
  lastFrom?: RemoteInfo;
}

const familyOf = (address: string): 'udp4' | 'udp6' => (address.includes(':') ? 'udp6' : 'udp4');

async function bound(family: 'udp4' | 'udp6', address: string): Promise<Socket> {
  const socket = dgram.createSocket({ type: family });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, address, () => {
      socket.off('error', reject);
      resolve();
    });
  });
  return socket;
}

export class UdpRelay {
  /** Packets forwarded and dropped, both ways. */
  readonly stats = { forwarded: 0, dropped: 0 };
  #dropping = false;
  #pairs: Pair[] = [];

  /** Whether the relay is dropping everything now. */
  get dropping(): boolean {
    return this.#dropping;
  }

  /** The relay's addresses the peers were given, one per candidate mapped. */
  get fronts(): UdpTarget[] {
    return this.#pairs.map((pair) => {
      const { address, port } = pair.front.address();
      return { address, port };
    });
  }

  /** Starts (true) or ends (false) an outage: while dropping, nothing is forwarded either way. */
  drop(on: boolean): void {
    this.#dropping = on;
  }

  /**
   * A relay address for a real candidate: what the other peer is given instead.
   * Packets sent to it reach the candidate, and its replies come back from it.
   */
  async map(target: UdpTarget): Promise<UdpTarget> {
    const family = familyOf(target.address);
    let front: Socket | undefined;
    let back: Socket;
    try {
      // On the candidate's own address when it's one of this machine's: on
      // Windows a socket on a LAN address can't reach 127.0.0.1.
      front = await bound(family, target.address);
      back = await bound(family, target.address);
    } catch {
      front?.close();
      front = await bound(family, family === 'udp6' ? '::1' : '127.0.0.1');
      back = await bound(family, family === 'udp6' ? '::' : '0.0.0.0');
    }
    const pair: Pair = { target, front, back };
    front.on('message', (message, from) => {
      pair.lastFrom = from;
      if (this.#dropping) {
        this.stats.dropped += 1;
        return;
      }
      this.stats.forwarded += 1;
      back.send(message, target.port, target.address);
    });
    back.on('message', (message) => {
      if (this.#dropping || !pair.lastFrom) {
        this.stats.dropped += 1;
        return;
      }
      this.stats.forwarded += 1;
      front.send(message, pair.lastFrom.port, pair.lastFrom.address);
    });
    // A send to a peer that has gone is no concern of the test's.
    for (const socket of [front, back]) socket.on('error', () => undefined);
    this.#pairs.push(pair);
    const { address, port } = front.address();
    return { address, port };
  }

  /**
   * An ICE candidate line pointed at the relay, or null for one to leave out: an
   * mDNS name (the relay can't reach it) or TCP.
   * "candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> ..."
   */
  async rewrite(line: string): Promise<string | null> {
    const parts = line.split(' ');
    const protocol = parts[2]?.toLowerCase();
    const address = parts[4];
    const port = Number(parts[5]);
    if (protocol !== 'udp' || !address || /\.local\.?$/i.test(address) || !Number.isInteger(port)) return null;
    const mapped = await this.map({ address, port });
    parts[4] = mapped.address;
    parts[5] = String(mapped.port);
    return parts.join(' ');
  }

  /** Closes every socket the relay opened. */
  async close(): Promise<void> {
    const sockets = this.#pairs.splice(0).flatMap((pair) => [pair.front, pair.back]);
    await Promise.all(sockets.map((socket) => new Promise<void>((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        resolve();
      }
    })));
  }
}

/** An RTCPeerConnection-like class, as werift and node-datachannel's polyfill export. */
/* eslint-disable @typescript-eslint/no-explicit-any -- werift's and node-datachannel's own argument types */
interface PeerConnectionLike {
  addIceCandidate(candidate?: any): Promise<unknown>;
  setRemoteDescription(description: any): Promise<unknown>;
}
type PeerConnectionClass = abstract new (...args: any[]) => PeerConnectionLike;
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * `Base` with each remote candidate pointed at `relay`: those given one at a
 * time to addIceCandidate() and those in a session description alike. A
 * candidate the relay leaves out (an mDNS name, TCP) never reaches the peer
 * connection. Each instance keeps the candidate lines it was given, after the
 * rewrite, as `relayedCandidates`.
 */
export function relayCandidates<T extends PeerConnectionClass>(Base: T, relay: UdpRelay): T {
  abstract class Relayed extends Base {
    readonly relayedCandidates: string[] = [];

    async addIceCandidate(candidate?: unknown): Promise<unknown> {
      const given = candidate as { candidate?: string } | null | undefined;
      if (!given?.candidate) return super.addIceCandidate(candidate);
      const line = await relay.rewrite(given.candidate.replace(/^a=/, ''));
      if (!line) return undefined;
      this.relayedCandidates.push(line);
      return super.addIceCandidate({ ...given, candidate: line });
    }

    async setRemoteDescription(description: { type: string; sdp: string }): Promise<unknown> {
      const lines: string[] = [];
      for (const sdpLine of description.sdp.split(/\r\n|\n/)) {
        if (!sdpLine.startsWith('a=candidate:')) {
          lines.push(sdpLine);
          continue;
        }
        const line = await relay.rewrite(sdpLine.slice(2));
        if (!line) continue;
        this.relayedCandidates.push(line);
        lines.push(`a=${line}`);
      }
      // Field by field: a library's own description keeps them in getters, which a spread would lose.
      return super.setRemoteDescription({ type: description.type, sdp: lines.join('\r\n') });
    }
  }
  return Relayed as unknown as T;
}
