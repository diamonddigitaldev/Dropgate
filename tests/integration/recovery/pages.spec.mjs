// Recovery on the web UI's direct pages, in each browser engine: the home
// page's send and /p2p's receive, every packet between them through the
// test's UDP relay (helpers/relay.mjs), cut and restored while the server, its
// rendezvous and the pages stay up.
//
// - Tier 1: the network gone mid-transfer, then back. Chromium and WebKit
//   keep the connection through it and come back on an ICE restart (the
//   outage runs past their own "failed"); Firefox heals by itself from one
//   under 20 s. The same peer connection carries on.
// - Tier 2: the connection gone for good (the receiving page's peer
//   connection closed; Firefox's own, which it ends at its "failed"), into
//   StreamSaver and into a ZIP: a new connection carries on from the last
//   block the receiver saved, so only what follows is sent again.
// - The window running out: a 10 s reconnect window, the network never back,
//   the receive page ending "Couldn't reconnect to the sender." and the home
//   page "Couldn't reconnect to the recipient."
// - The words: "Reconnecting…" with the time left counting down, "Waiting for
//   the sender (or receiver) to come back." while the other page has left the
//   server too, and nothing extra once it's back.
//
// The web UI has no settings, so the window is set by serving the pages a
// copy of core whose default window is shorter (shortWindow()). WebKit hides
// its addresses behind mDNS names the relay can't reach, so it connects by the
// tests' own STUN server's candidates, as in recovery/relay.spec.mjs.
// Everything runs in real time.
import fs from 'node:fs';
import { madeUpFile, readZip, summary } from '../helpers/files.mjs';
import { UdpRelay, relayPeerConnections } from '../helpers/relay.mjs';
import { expect, savedName, test } from '../helpers/test.mjs';
import { TONE_OF_TITLE, describePeers, expectTone, openDirectLink, peerConnections, recordPeerConnections, sendDirectFromHomePage, slowWrites } from '../helpers/webui.mjs';

test.use({ localStun: true });

test.beforeEach(({ browserName }) => {
    test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
});

const MiB = 1024 * 1024;
const LEFT = '\\d+:\\d\\d left\\.';

let relay;
test.afterEach(async () => {
    relay?.drop(false);
    await relay?.close();
    relay = undefined;
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Serve this context's pages a copy of core whose default reconnect window is
 * `ms`, the web UI passing core no settings of its own.
 */
async function shortWindow(context, ms) {
    await context.route('**/js/dropgate-core.js', async (route) => {
        const response = await route.fetch();
        const body = await response.text();
        const from = 'reconnectWindowMs: 12e4';
        if (!body.includes(from)) throw new Error(`core's default window isn't "${from}" any more`);
        await route.fulfill({ response, body: body.replace(from, `reconnectWindowMs: ${ms}`) });
    });
}

/**
 * Let a test take this context's pages off the server and back: leaveServer()
 * closes each WebSocket the page has open, and each new one as it's made,
 * until backOnServer(), as if the device's network had gone.
 */
async function canLeaveServer(context) {
    await context.addInitScript(() => {
        const Native = window.WebSocket;
        const made = [];
        let away = false;
        window.WebSocket = class extends Native {
            constructor(...args) {
                super(...args);
                made.push(this);
                if (away) this.close();
            }
        };
        window.__leaveServer = () => {
            away = true;
            for (const ws of made) if (ws.readyState === Native.CONNECTING || ws.readyState === Native.OPEN) ws.close();
        };
        window.__backOnServer = () => { away = false; };
    });
}

const leaveServer = (page) => page.evaluate(() => window.__leaveServer());
const backOnServer = (page) => page.evaluate(() => window.__backOnServer());

/** Both browsers' peer connections through a new relay, with whatever else the test asks for. */
async function relayed(page, otherContext, { windowMs, slow } = {}) {
    relay = new UdpRelay();
    for (const context of [page.context(), otherContext]) {
        await recordPeerConnections(context);
        await relayPeerConnections(context, relay);
        await canLeaveServer(context);
        if (windowMs) await shortWindow(context, windowMs);
    }
    if (slow) await slowWrites(otherContext, slow);
}

/**
 * Send `files` from the home page, open the link as the receiver, Connect and
 * Download: the transfer is under way. The download's promise comes back with
 * the receiving page.
 */
async function underWay(page, otherContext, files) {
    const sent = await sendDirectFromHomePage(page, files);
    const receiver = await otherContext.newPage();
    await openDirectLink(receiver, sent.link);
    await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
    const downloaded = receiver.waitForEvent('download', { timeout: 0 });
    // A test whose transfer fails never gets it.
    downloaded.catch(() => undefined);
    await receiver.locator('#download-button').click();
    await expect(receiver.locator('#title')).toHaveText('Receiving Transfer…', { timeout: 30_000 });
    return { receiver, downloaded };
}

/** How far the receiving page's bar shows, in percent. */
const received = async (receiver) => parseFloat(await receiver.locator('#bar').evaluate((el) => el.style.width)) || 0;

/** Until the receiving page shows at least `percent`. */
async function untilReceived(receiver, percent) {
    await expect.poll(() => received(receiver), { message: `the receiver at ${percent}%`, timeout: 60_000 }).toBeGreaterThanOrEqual(percent);
}

/** The receiving page's heading and the line under it. */
const receiverSays = async (receiver, title, message, timeout = 30_000) => {
    await expect(receiver.locator('#title')).toHaveText(title, { timeout });
    await expect(receiver.locator('#message')).toHaveText(message, { timeout });
    await expectTone(receiver.locator('#status-card'), receiver.locator('#icon-container'), TONE_OF_TITLE[title], `the receive page's "${title}":`);
};

/** The sending page's progress card: its heading and the line under it. */
const senderSays = async (sender, title, sub, timeout = 30_000) => {
    await expect(sender.locator('#progressTitle')).toHaveText(title, { timeout });
    await expect(sender.locator('#progressSub')).toHaveText(sub, { timeout });
    await expectTone(sender.locator('#progressCard'), sender.locator('#progressIcon'), TONE_OF_TITLE[title], `the sending page's "${title}":`);
};

/** The seconds a "1:52 left." line gives. */
const secondsLeft = (text) => {
    const [, m, s] = /(\d+):(\d\d) left\.$/.exec(text) ?? [];
    return m === undefined ? NaN : Number(m) * 60 + Number(s);
};

/** That the time left in `locator`'s text counts down, by a second or more in 2.5 s, and is at most `most` seconds. */
async function countsDown(locator, most) {
    const before = secondsLeft(await locator.innerText());
    await sleep(2500);
    const after = secondsLeft(await locator.innerText());
    expect(before, 'the time left shown').toBeLessThanOrEqual(most);
    expect(before - after, `the time left counting down, from ${before} s to ${after} s`).toBeGreaterThanOrEqual(1);
}

/** Both pages reconnecting, each with the time left (at most `most` seconds) counting down. */
async function bothReconnecting(sender, receiver, most = 120) {
    await receiverSays(receiver, 'Reconnecting…', new RegExp(`^${LEFT}$`));
    await senderSays(sender, 'Reconnecting…', new RegExp(`^${LEFT}$`));
    await Promise.all([countsDown(receiver.locator('#message'), most), countsDown(sender.locator('#progressSub'), most)]);
    // Pause and Cancel stay.
    await expect(receiver.locator('#pause-button')).toBeVisible();
    await expect(receiver.locator('#cancel-button')).toBeVisible();
    await expect(sender.locator('#pauseStandardUpload')).toBeVisible();
    await expect(sender.locator('#cancelP2PSend')).toBeVisible();
}

/** Back on both pages: the words they show while the transfer runs, nothing extra. */
async function bothBack(sender, receiver) {
    await receiverSays(receiver, 'Receiving Transfer…', 'Keep this tab open until the transfer completes.', 45_000);
    await senderSays(sender, 'Sending Transfer…', 'Keep this tab open until the transfer completes.', 45_000);
}

/** The bytes the download saved, once it's complete, with its name. */
async function saved(receiver, downloaded) {
    await expect(receiver.locator('#title')).toHaveText('Transfer Complete', { timeout: 90_000 });
    const dl = await downloaded;
    expect(await dl.failure(), 'download failure').toBeNull();
    return { name: dl.suggestedFilename(), bytes: fs.readFileSync(await dl.path()) };
}

/** What the pages' peers did, added to a failure's message. */
async function withStory(sender, receiver, body) {
    try {
        await body();
    } catch (err) {
        const seen = await describePeers({ 'The receiver': receiver, 'The sender': sender });
        throw new Error(`${err.message}\n\nWhat the peers did:\n${seen}`, { cause: err });
    }
}

/** Every byte the page's data channels were given to send. */
const bytesSent = async (page) => (await peerConnections(page)).flatMap((pc) => pc.channels).reduce((n, ch) => n + ch.bytesSent, 0);

test('tier 1: the network gone mid-transfer and back, the same connection carries on (Chromium and WebKit on an ICE restart, Firefox healing by itself); both pages say "Reconnecting…" with the time left counting down, then nothing extra; the file arrives byte for byte', async ({ page, otherContext, browserName }) => {
    test.setTimeout(180_000);
    await relayed(page, otherContext, { slow: 300 });
    const file = madeUpFile('Tier one.bin', 32 * MiB, 71);
    const { receiver, downloaded } = await underWay(page, otherContext, [file]);
    await withStory(page, receiver, async () => {
        await untilReceived(receiver, 12);
        relay.drop(true);
        const cut = Date.now();
        await bothReconnecting(page, receiver);
        // Chromium and WebKit: past their own "failed" (15 to 19 s), which only an ICE restart comes back from.
        // Firefox: under 20 s, which it heals from by itself (an ICE restart while the network is down would end it).
        await sleep(cut + (browserName === 'firefox' ? 16_000 : 30_000) - Date.now());
        relay.drop(false);
        await bothBack(page, receiver);
        const got = await saved(receiver, downloaded);
        expect(got.name).toBe(savedName(file.name));
        expect(summary(got.bytes)).toEqual(summary(file.buffer));
        const [r, s] = [await peerConnections(receiver), await peerConnections(page)];
        expect([r.length, s.length], 'peer connections on each page: the same one throughout').toEqual([1, 1]);
        if (browserName === 'firefox') expect(r[0].restarts, "the receiver's ICE restarts").toBe(0);
        else expect(r[0].restarts, "the receiver's ICE restarts").toBeGreaterThanOrEqual(1);
    });
});

for (const several of [false, true]) {
    const into = several ? 'a ZIP' : 'StreamSaver';
    test(`tier 2 into ${into}: the connection gone for good (the receiving page's closed; Firefox's own at its "failed"), a new one carries on from the receiver's last block, only what follows sent again; the ${several ? 'ZIP holds every file' : 'file arrives'} byte for byte`, async ({ page, otherContext, browserName }) => {
        test.setTimeout(240_000);
        await relayed(page, otherContext, { slow: 150 });
        const files = several
            ? [madeUpFile('First of three.bin', 12 * MiB, 81), madeUpFile('Second of three.bin', 12 * MiB, 82), madeUpFile('Third of three.bin', 12 * MiB, 83)]
            : [madeUpFile('Tier two.bin', 32 * MiB, 72)];
        const total = files.reduce((n, f) => n + f.buffer.length, 0);
        const { receiver, downloaded } = await underWay(page, otherContext, files);
        await withStory(page, receiver, async () => {
            await untilReceived(receiver, 40);
            if (browserName === 'firefox') {
                // Firefox ends the connection itself at its "failed", 25 to 40 s into an outage.
                relay.drop(true);
                await bothReconnecting(page, receiver);
                await expect.poll(async () => (await peerConnections(receiver))[0].events.some((e) => / connection (failed|closed)$/.test(e)),
                    { message: "the receiver's connection failed", timeout: 60_000 }).toBe(true);
                relay.drop(false);
            } else {
                await receiver.evaluate(() => window.__livePeerConnections.at(-1).close());
            }
            const got = await saved(receiver, downloaded);
            if (several) {
                expect(got.name).toMatch(/^dropgate-bundle-\d{8}-\d{6}\.zip$/);
                const entries = readZip(got.bytes);
                expect(entries.map((e) => e.name)).toEqual(files.map((f) => f.name));
                for (const [i, f] of files.entries()) expect(summary(entries[i].bytes), f.name).toEqual(summary(f.buffer));
            } else {
                expect(got.name).toBe(savedName(files[0].name));
                expect(summary(got.bytes)).toEqual(summary(files[0].buffer));
            }
            const r = await peerConnections(receiver);
            expect(r.length, 'peer connections on the receiving page: a new one').toBe(2);
            // From the start again would be 40% more; from the receiver's point, at most the block it held and what was in
            // flight (5 MiB), with each record's few bytes of its own.
            const sent = await bytesSent(page);
            expect(sent, `bytes the sending page sent for ${total}`).toBeLessThanOrEqual(total * 1.02 + 5 * MiB);
        });
    });
}

test('the window running out: a 10 s reconnect window and the network never back, both pages count it down from 0:10, then each end saying it couldn\'t reconnect to the other', async ({ page, otherContext }) => {
    test.setTimeout(120_000);
    await relayed(page, otherContext, { windowMs: 10_000, slow: 300 });
    const file = madeUpFile('Never back.bin', 32 * MiB, 73);
    const { receiver } = await underWay(page, otherContext, [file]);
    await withStory(page, receiver, async () => {
        await untilReceived(receiver, 6);
        relay.drop(true);
        await bothReconnecting(page, receiver, 10);
        await expect(receiver.locator('#title')).toHaveText('Transfer Failed', { timeout: 30_000 });
        await expect(receiver.locator('#message')).toHaveText("Couldn't reconnect to the sender.");
        await expect(page.locator('#shareTitle')).toHaveText('Transfer Failed', { timeout: 30_000 });
        await expect(page.locator('#shareSub')).toHaveText("Couldn't reconnect to the recipient.");
    });
});

test('a pause made while reconnecting is said in a line under the time left, on each page; once back, both say who holds it; resumed, the file arrives byte for byte', async ({ page, otherContext }) => {
    test.setTimeout(180_000);
    await relayed(page, otherContext, { slow: 300 });
    const file = madeUpFile('Paused while away.bin', 32 * MiB, 75);
    const { receiver, downloaded } = await underWay(page, otherContext, [file]);
    await withStory(page, receiver, async () => {
        await untilReceived(receiver, 12);
        relay.drop(true);
        await bothReconnecting(page, receiver);
        await expect(receiver.locator('#pause-note')).toBeHidden();
        await expect(page.locator('#progressNote')).toBeHidden();

        // The receiver pauses: its own line says so, under the time left that still counts down.
        await receiver.locator('#pause-button').click();
        await expect(receiver.locator('#pause-note')).toHaveText('You paused the transfer.');
        await receiverSays(receiver, 'Reconnecting…', new RegExp(`^${LEFT}$`));
        await countsDown(receiver.locator('#message'), 120);
        // Then the sender: its line says its own.
        await page.locator('#pauseStandardUpload').click();
        await expect(page.locator('#progressNote')).toHaveText('You paused the transfer.');
        await senderSays(page, 'Reconnecting…', new RegExp(`^${LEFT}$`));

        // Back: both held, each page saying so, and no line under it.
        relay.drop(false);
        await receiverSays(receiver, 'Transfer Paused', 'Paused by both of you.', 45_000);
        await senderSays(page, 'Transfer Paused', 'Paused by both of you.', 45_000);
        await expect(receiver.locator('#pause-note')).toBeHidden();
        await expect(page.locator('#progressNote')).toBeHidden();

        await receiver.locator('#resume-button').click();
        await page.locator('#resumeStandardUpload').click();
        const got = await saved(receiver, downloaded);
        expect(summary(got.bytes)).toEqual(summary(file.buffer));
    });
});

test('while reconnecting, a page whose other side has left the server too says "Waiting for the receiver (or sender) to come back." with the time left, and "Reconnecting…" again once it\'s back; then the file arrives byte for byte', async ({ page, otherContext }) => {
    test.setTimeout(180_000);
    await relayed(page, otherContext, { slow: 300 });
    const file = madeUpFile('Away and back.bin', 32 * MiB, 74);
    const { receiver, downloaded } = await underWay(page, otherContext, [file]);
    await withStory(page, receiver, async () => {
        await untilReceived(receiver, 12);
        relay.drop(true);
        await bothReconnecting(page, receiver);

        await leaveServer(receiver);
        await senderSays(page, 'Reconnecting…', new RegExp(`^Waiting for the recipient to come back\\. ${LEFT}$`));
        await countsDown(page.locator('#progressSub'), 120);
        await backOnServer(receiver);
        await senderSays(page, 'Reconnecting…', new RegExp(`^${LEFT}$`), 45_000);

        await leaveServer(page);
        await receiverSays(receiver, 'Reconnecting…', new RegExp(`^Waiting for the sender to come back\\. ${LEFT}$`));
        await countsDown(receiver.locator('#message'), 120);
        await backOnServer(page);
        await receiverSays(receiver, 'Reconnecting…', new RegExp(`^${LEFT}$`), 45_000);

        relay.drop(false);
        await bothBack(page, receiver);
        const got = await saved(receiver, downloaded);
        expect(summary(got.bytes)).toEqual(summary(file.buffer));
    });
});
