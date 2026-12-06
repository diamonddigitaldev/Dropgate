// This machine's own address on its network, for opening the test server's
// pages over plain HTTP the way another machine would: a page at
// http://<that address>:<port> isn't a secure context, as http://127.0.0.1 is.
// The machine answers its own address itself, so nothing goes on the wire, and
// the server already listens on every interface.
import os from 'node:os';

/** Whether an IPv4 address is in a private network's range (RFC 1918), as a home or office network's is. */
const isPrivate = (address) => {
    const [a, b] = address.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};

/**
 * An IPv4 address of this machine that isn't loopback or link-local
 * (169.254.x.x, which a machine gives itself when nothing else does), or null:
 * the first in a private network's range, or else the first of any other. On
 * GitHub's Ubuntu runners it's the runner's own address. A VPN's address
 * (Tailscale's 100.64.0.0/10) comes last: Firefox offers a page at such an
 * address only that interface's candidates for a direct transfer, which a
 * page at 127.0.0.1 can't reach.
 * @returns {string | null}
 */
export function lanAddress() {
    const all = Object.values(os.networkInterfaces()).flatMap((addresses) => addresses ?? [])
        .filter(({ family, internal, address }) => (family === 'IPv4' || family === 4) && !internal && !address.startsWith('169.254.'))
        .map(({ address }) => address);
    return all.find(isPrivate) ?? all[0] ?? null;
}

/** Why a test on the LAN address can't run here, for the skip's note or CI's failure. */
export const NO_LAN_ADDRESS = 'This machine has no network address but loopback, so no page can be opened over plain HTTP the way another machine would.';
