// A UDP relay the test controls, in the test's own process, for cutting the
// network between two browsers while everything else (the server, its
// rendezvous, the pages) stays up.
//
// Each ICE candidate a page is given is pointed at a pair of the relay's
// sockets, so every packet between the two peers goes through it, and
// drop(true) makes an outage: nothing is forwarded either way until
// drop(false). It works like a NAT. A packet reaching the front socket (the
// address the other peer was given) goes out of the back socket to the real
// candidate, and whatever comes back to the back socket goes out of the front
// socket to whoever last sent to it. No root and no OS set-up, so it runs the
// same on Windows, Linux and CI.
//
// The pages run Dropgate's own code, whose signalling is sealed, so the
// candidates can't be changed on the way. relayPeerConnections() changes them
// in the page instead: its RTCPeerConnection asks the test for a relay address
// for each candidate it's given, before the browser sees it.
import dgram from 'node:dgram';

/** @typedef {{ address: string, port: number }} UdpTarget */

const familyOf = (address) => (address.includes(':') ? 'udp6' : 'udp4');

/** A UDP socket bound to `address` on a free port. */
async function bound(family, address) {
    const socket = dgram.createSocket({ type: family });
    await new Promise((resolve, reject) => {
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
    stats = { forwarded: 0, dropped: 0 };
    #dropping = false;
    /** @type {Array<{ target: UdpTarget, front: dgram.Socket, back: dgram.Socket, lastFrom?: dgram.RemoteInfo }>} */
    #pairs = [];

    /** Whether the relay is dropping everything now. */
    get dropping() {
        return this.#dropping;
    }

    /**
     * The relay's addresses the peers were given, one per candidate mapped.
     * @returns {UdpTarget[]}
     */
    get fronts() {
        return this.#pairs.map(({ front }) => {
            const { address, port } = front.address();
            return { address, port };
        });
    }

    /** Starts (true) or ends (false) an outage: while dropping, nothing is forwarded either way. */
    drop(on) {
        this.#dropping = Boolean(on);
    }

    /**
     * A relay address for a real candidate: what the other peer is given
     * instead. Packets sent to it reach the candidate, and its replies come back
     * from it.
     * @param {UdpTarget} target
     * @returns {Promise<UdpTarget>}
     */
    async map(target) {
        const family = familyOf(target.address);
        let front;
        let back;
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
        const pair = { target, front, back, lastFrom: undefined };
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
     * An ICE candidate line pointed at the relay, or null for one to leave out:
     * an mDNS name (the relay can't reach it) or TCP.
     * "candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> ..."
     * @param {string} line
     * @returns {Promise<string | null>}
     */
    async rewrite(line) {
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
    async close() {
        const sockets = this.#pairs.splice(0).flatMap(({ front, back }) => [front, back]);
        await Promise.all(sockets.map((socket) => new Promise((resolve) => {
            try {
                socket.close(() => resolve());
            } catch {
                resolve();
            }
        })));
    }
}

/** What points a page's candidates at the relay, run in the page. */
function relayInPage() {
    const Native = window.RTCPeerConnection;
    if (!Native) return;
    const relayed = (line) => /** @type {any} */ (window).__relayCandidate(line);
    window.RTCPeerConnection = class extends Native {
        #queue = Promise.resolve();

        /** Runs `step` once every call before it has finished. */
        #inOrder(step) {
            const run = this.#queue.then(step);
            this.#queue = run.catch(() => undefined);
            return run;
        }

        addIceCandidate(candidate) {
            if (!candidate?.candidate) return this.#inOrder(() => super.addIceCandidate(candidate));
            return this.#inOrder(async () => {
                const line = await relayed(candidate.candidate.replace(/^a=/, ''));
                if (!line) return undefined;
                return super.addIceCandidate({
                    candidate: line,
                    sdpMid: candidate.sdpMid,
                    sdpMLineIndex: candidate.sdpMLineIndex,
                    usernameFragment: candidate.usernameFragment,
                });
            });
        }

        setRemoteDescription(description) {
            if (!description?.sdp?.includes('a=candidate:')) return this.#inOrder(() => super.setRemoteDescription(description));
            return this.#inOrder(async () => {
                const lines = [];
                for (const sdpLine of description.sdp.split(/\r\n|\n/)) {
                    if (!sdpLine.startsWith('a=candidate:')) {
                        lines.push(sdpLine);
                        continue;
                    }
                    const line = await relayed(sdpLine.slice(2));
                    if (line) lines.push(`a=${line}`);
                }
                return super.setRemoteDescription({ type: description.type, sdp: lines.join('\r\n') });
            });
        }
    };
}

/**
 * Points every candidate a peer connection in `context`'s pages is given at
 * `relay`: those given one at a time to addIceCandidate() and those in a
 * session description alike, each rewritten in the page by asking the test.
 * One the relay leaves out (an mDNS name, TCP) never reaches the browser, as
 * if it had been added. Calls are kept in their order, so a candidate never
 * overtakes the description it belongs to.
 *
 * Called after recordPeerConnections(), the record holds the candidates as
 * the browser was given them: the relay's.
 * @param {import('@playwright/test').BrowserContext} context
 * @param {UdpRelay} relay
 */
export async function relayPeerConnections(context, relay) {
    await context.exposeBinding('__relayCandidate', (_source, line) => relay.rewrite(line));
    await context.addInitScript(relayInPage);
}

/**
 * The same for one page already open, such as the desktop app's transfer
 * window: every peer connection it makes from now on.
 * @param {import('@playwright/test').Page} page
 * @param {UdpRelay} relay
 */
export async function relayPageConnections(page, relay) {
    await page.exposeBinding('__relayCandidate', (_source, line) => relay.rewrite(line));
    await page.evaluate(relayInPage);
}
