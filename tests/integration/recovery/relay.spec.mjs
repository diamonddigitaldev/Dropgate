// The UDP relay the recovery tests cut the network with (helpers/relay.mjs):
// it forwards both ways, drops everything both ways while told to, and
// forwards again after; and with relayPeerConnections() in both browsers, a
// direct transfer from the home page goes through it, every candidate either
// page was given being the relay's.
//
// The direct transfer runs as the parity tests' do (parity/direct-transfer.spec.mjs),
// with the server offering the tests' own STUN server, so WebKit connects by
// its server-reflexive candidates (its host ones are mDNS names, which the
// relay leaves out).
import dgram from 'node:dgram';
import { madeUpFile, summary } from '../helpers/files.mjs';
import { UdpRelay, relayPeerConnections } from '../helpers/relay.mjs';
import { expect, savedName, test } from '../helpers/test.mjs';
import { describePeers, download, openDirectLink, peerConnections, recordPeerConnections, sendDirectFromHomePage } from '../helpers/webui.mjs';

test.use({ localStun: true });

let relay;
test.afterEach(async () => {
    await relay?.close();
    relay = undefined;
});

/** A UDP socket on 127.0.0.1, and the datagrams it gets, as text with where each came from. */
async function socketWithInbox() {
    const socket = dgram.createSocket('udp4');
    await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
    const got = [];
    socket.on('message', (message, from) => got.push({ text: message.toString(), port: from.port }));
    return { socket, got, port: socket.address().port };
}

const quietFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('the relay forwards both ways, drops everything both ways while dropping, and forwards again after', async ({ browserName }) => {
    test.skip(browserName !== 'chromium', 'No browser takes part: once is enough');
    relay = new UdpRelay();
    const peer = await socketWithInbox();
    const target = await socketWithInbox();
    try {
        const front = await relay.map({ address: '127.0.0.1', port: target.port });
        expect(relay.fronts).toEqual([front]);
        const send = (from, text, port) => from.socket.send(text, port, '127.0.0.1');

        send(peer, 'one', front.port);
        await expect.poll(() => target.got.length, { message: 'the target had the first packet' }).toBe(1);
        send(target, 'one back', target.got[0].port);
        await expect.poll(() => peer.got.length, { message: 'the peer had the reply' }).toBe(1);
        expect(peer.got[0], "the reply came from the relay's address").toEqual({ text: 'one back', port: front.port });

        relay.drop(true);
        send(peer, 'two', front.port);
        send(target, 'two back', target.got[0].port);
        await quietFor(500);
        expect([target.got.length, peer.got.length], 'packets through while dropping, each way').toEqual([1, 1]);

        relay.drop(false);
        send(peer, 'three', front.port);
        await expect.poll(() => target.got.length, { message: 'the target had a packet after the outage' }).toBe(2);
        send(target, 'three back', target.got[1].port);
        await expect.poll(() => peer.got.length, { message: 'the peer had a reply after the outage' }).toBe(2);
        expect(relay.stats).toEqual({ forwarded: 4, dropped: 2 });

        expect(await relay.rewrite('candidate:2 1 udp 2130706431 0f3c2a1e-9b7d-4c55-8e21-6a4b9d0c7f12.local 50000 typ host'), 'an mDNS name').toBeNull();
        expect(await relay.rewrite('candidate:3 1 tcp 1518280447 127.0.0.1 9 typ host tcptype active'), 'TCP').toBeNull();
    } finally {
        peer.socket.close();
        target.socket.close();
    }
});

test("a direct transfer from the home page arrives intact through the relay: every candidate either page was given is the relay's, and the peers' packets pass through it", async ({ page, otherContext, browserName }) => {
    test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    relay = new UdpRelay();
    for (const context of [page.context(), otherContext]) {
        await recordPeerConnections(context);
        await relayPeerConnections(context, relay);
    }
    const file = madeUpFile('Through the relay.bin', 3_000_000, 40);

    const sent = await sendDirectFromHomePage(page, [file]);
    const receiver = await otherContext.newPage();
    await openDirectLink(receiver, sent.link);
    let got;
    try {
        await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
        got = await download(receiver, receiver.locator('#download-button'));
        await expect(receiver.locator('#title')).toHaveText(/transfer complete/i);
    } catch (err) {
        const seen = await describePeers({ 'The receiver': receiver, 'The sender': page });
        throw new Error(`${err.message}\n\nWhat the peers did:\n${seen}`, { cause: err });
    }
    expect(got.name).toBe(savedName(file.name));
    expect(summary(got.bytes)).toEqual(summary(file.buffer));

    const fronts = relay.fronts.map(({ address, port }) => `${address} ${port}`);
    for (const p of [page, receiver]) {
        const where = new URL(p.url()).pathname;
        const given = (await peerConnections(p)).flatMap((pc) => pc.remoteCandidates);
        expect(given.length, `candidates a peer connection on ${where} was given`).toBeGreaterThan(0);
        for (const c of given) expect(fronts, `a ${c.type} candidate a peer connection on ${where} was given, at ${c.address} ${c.port}`).toContain(`${c.address} ${c.port}`);
    }
    // Several data channel messages' worth went through it.
    expect(relay.stats.forwarded, 'packets the relay forwarded').toBeGreaterThan(50);
});
