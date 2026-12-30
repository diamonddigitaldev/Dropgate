// The web UI's direct transfer pages: the home page's send, and /p2p, the
// receive page, on core's direct handles.
//
// - A link's page (/p2p#<secret>) asks nothing of anyone until Connect, even
//   left open, and the sender learns someone is there only then; the files'
//   names and sizes show only once connected. Over plain HTTP from another
//   machine, Connect asks first ("Connection Not Secure"), and nothing is
//   asked of anyone until Connect Anyway.
// - A code after the # (/p2p#<code>: typed on the home page, or opened as it is)
//   is out of the address before the page asks anything, and connects with
//   no click; it never reaches the server, but for its locator.
// - Pause and Resume from each page, each saying who paused; Cancel each way;
//   Decline; a wrong code, and the sender's new one; no code free.
// - With no usable sink, nothing is accepted, and with none at all the page
//   never connects.
// - A page closed mid-transfer tells the other side it closed: core seals
//   that CLOSE with nothing to wait for and sends it first, in the microtask
//   straight after the page's pagehide listener, since a closing Firefox or
//   WebKit page never sees WebCrypto answer, and Firefox gets out only one
//   WebSocket message as the page goes. A receive page closed says so in every
//   engine. A sending page, busy sending as it's closed, sometimes doesn't, on
//   a slow machine (its pagehide may never run in time, in Chromium as in
//   Firefox), so the receiver reads the connection lost: that one case takes
//   either (best effort, DGDTP.md).
// - The web UI passes core no direct settings; and no frame through the
//   rendezvous holds anything of the connection, an address or a name.
//
// The server offers only the tests' own STUN server (localStun), as in
// parity/direct-transfer.spec.mjs, and every test's requests and storage are
// checked after it (helpers/privacy.mjs).
import fs from 'node:fs';
import { madeUpFile, summary } from '../helpers/files.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, savedName, test } from '../helpers/test.mjs';
import { TONE_OF_TITLE, download, expectTone, openDirectLink, openReceivePage, recordPeerConnections, sendDirectFromHomePage, slowWrites, statsBoxOut, typeIntoCodeBoxes, typeTheCode, nextCode } from '../helpers/webui.mjs';
import { openRoom } from '../../../server/test/helpers/rendezvous.mjs';

test.use({ localStun: true });

test.beforeEach(({ browserName }) => {
    test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
});

const MiB = 1024 * 1024;

/** The receive page's heading and the line under it. */
const receiverSays = async (receiver, title, message) => {
    await expect(receiver.locator('#title')).toHaveText(title, { timeout: 30_000 });
    if (message) await expect(receiver.locator('#message')).toHaveText(message);
    // In its colour, where one is pinned (a page that can't receive here is red too).
    const tone = TONE_OF_TITLE[title] ?? (title === "Can't Save Here" ? 'danger' : null);
    if (tone) await expectTone(receiver.locator('#status-card'), receiver.locator('#icon-container'), tone, `the receive page's "${title}":`);
};

/** The sending page's progress card: its heading and the line under it. */
const senderShows = async (sender, title, sub) => {
    await expect(sender.locator('#progressTitle')).toHaveText(title, { timeout: 30_000 });
    if (sub) await expect(sender.locator('#progressSub')).toHaveText(sub);
    await expectTone(sender.locator('#progressCard'), sender.locator('#progressIcon'), TONE_OF_TITLE[title], `the sending page's "${title}":`);
};

/** How the sending page says it ended, on its last card. */
const senderEnded = async (sender, title, sub) => {
    await expect(sender.locator('#shareTitle')).toHaveText(title, { timeout: 30_000 });
    await expect(sender.locator('#shareSub')).toHaveText(sub);
    await expectTone(sender.locator('#shareCard'), sender.locator('#shareIcon'), TONE_OF_TITLE[title], `the sending page's "${title}":`);
};

/** Receive More Files, after an end: it opens the code entry, as Send More Files opens the home page's. */
async function receivesMore(receiver) {
    const more = receiver.getByRole('button', { name: 'Receive More Files' });
    await expect(more).toBeVisible();
    await more.click();
    await expect(receiver.locator('#code-card')).toBeVisible();
    await expect(receiver.locator('#title')).toHaveText('Receive a Transfer');
    await expect(more).toBeHidden();
}

/**
 * Send `file` from the home page, open its link as the receiver, Connect, and
 * click Download: the transfer is under way, and the download's promise is
 * returned with the pages.
 */
async function underWay(page, otherContext, file) {
    const sent = await sendDirectFromHomePage(page, [file]);
    const receiver = await otherContext.newPage();
    await openDirectLink(receiver, sent.link);
    await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
    const downloaded = receiver.waitForEvent('download');
    // A test that cancels or closes a page never gets it.
    downloaded.catch(() => undefined);
    await receiver.locator('#download-button').click();
    await receiverSays(receiver, 'Receiving…', /^\d+% Complete · Keep this tab open\.$/);
    return { sent, receiver, downloaded };
}

test.describe("a link's page", () => {
    // Every file the receive page loads itself: nothing else, before Connect.
    const PAGE_FILES = new Set([
        '/p2p', '/css/bootstrap-base.css', '/css/download-common.css', '/css/code-input.css', '/vendor/bootstrap/bootstrap.min.css',
        '/vendor/material-icons/round.css', '/vendor/material-icons/material-icons-round.woff2', '/vendor/material-icons/material-icons-round.woff',
        '/vendor/streamsaver/streamsaver.js', '/vendor/bootstrap/bootstrap.min.js', '/js/theme.js', '/js/download-p2p.js', '/js/dropgate-core.js',
        '/js/page-common.js', '/js/status-card.js', '/js/code-input.js', '/js/modals.js', '/js/blob-sink.js', '/assets/icon.png',
        '/assets/favicon.ico', '/manifest.json', '/css/stats-box.css', '/js/stats-box.js',
    ]);

    test('asks nothing of anyone until Connect, even 30 s on, shows nothing of the files, and the sender learns of the receiver only after Connect', async ({ page, otherContext, server }) => {
        const file = madeUpFile('Holiday plans (draft).pdf', 200_000, 40);
        const sent = await sendDirectFromHomePage(page, [file]);

        const receiver = await otherContext.newPage();
        const requests = [];
        const sockets = [];
        otherContext.on('request', (request) => requests.push(request.url()));
        receiver.on('websocket', (ws) => sockets.push(ws.url()));
        await receiver.clock.install();
        const before = server.requests().length;
        await openDirectLink(receiver, sent.link, { connect: false });
        // No timer, prefetch or worker asks anything later either.
        await receiver.clock.runFor(30_000);
        await expect(receiver.locator('#connect-button')).toBeVisible();

        const origin = new URL(server.baseUrl).origin;
        const asked = requests.map((url) => new URL(url));
        expect(asked.filter((url) => url.origin !== origin).map(String), 'requests elsewhere').toEqual([]);
        expect(asked.map((url) => url.pathname).filter((path) => !PAGE_FILES.has(path)), "requests that aren't the page's own files").toEqual([]);
        expect(asked.filter((url) => url.search || url.hash).map(String), 'requests with a query or a fragment').toEqual([]);
        expect(sockets, 'WebSockets opened').toEqual([]);
        expect(server.requests().slice(before).map((r) => r.url).filter((url) => url.startsWith('/api')), 'what the server was asked').toEqual([]);
        // The files' names and sizes only come over the connection.
        const text = await receiver.locator('body').innerText();
        expect(text).not.toContain(file.name);
        expect(text).not.toContain('195');
        await expect(page.locator('#p2pWaitTitle')).toHaveText('Waiting for the Recipient…');

        await receiver.locator('#connect-button').click();
        // The secret is out of the address once it's been handed to core.
        await expect.poll(() => receiver.evaluate(() => location.href)).toBe(`${origin}/p2p`);
        await expect(receiver.locator('#file-name')).toHaveText(file.name, { timeout: 30_000 });
        await expect(receiver.locator('#file-size')).toHaveText('195 KB');
        await receiverSays(receiver, 'Transfer Ready', 'The sender is waiting.');
        expect(sockets.map((url) => new URL(url).pathname)).toEqual(['/api/v4/rendezvous']);
        await expect(page.locator('#p2pWaitTitle')).toHaveText('Transfer Connected');
        await expect(page.locator('#p2pWaitSub')).toHaveText('Connected. Waiting for them to accept.');

        const got = await download(receiver, receiver.locator('#download-button'));
        await receiverSays(receiver, 'Transfer Complete', 'Handed to your browser. Check your downloads.');
        await senderEnded(page, 'Transfer Complete', "Delivered to the recipient's browser.");
        expect(got.name).toBe(savedName(file.name));
        expect(summary(got.bytes)).toEqual(summary(file.buffer));
    });

    test('over plain HTTP from another machine, the same, and Connect asks first: nothing connects until Connect Anyway, and Cancel leaves the page as it was', async ({ page, otherContext, lanOrigin, server, browserName }) => {
        const file = madeUpFile('Holiday plans over the LAN.pdf', 200_000, 41);
        // WebKit hides its addresses behind mDNS names, which the other WebKit would look up on the network.
        for (const context of [page.context(), otherContext]) await recordPeerConnections(context, { dropMdnsNames: browserName === 'webkit' });
        const sender = await otherContext.newPage();
        const sent = await sendDirectFromHomePage(sender, [file]);
        const { pathname, hash } = new URL(sent.link);
        const link = `${lanOrigin}${pathname}${hash}`;

        const requests = [];
        const sockets = [];
        page.context().on('request', (request) => requests.push(request.url()));
        page.on('websocket', (ws) => sockets.push(ws.url()));
        await page.clock.install();
        const before = server.requests().length;
        const nothingAsked = (when) => {
            const asked = requests.map((url) => new URL(url));
            expect(asked.filter((url) => url.origin !== lanOrigin).map(String), `${when}: requests elsewhere`).toEqual([]);
            expect(asked.map((url) => url.pathname).filter((path) => !PAGE_FILES.has(path)), `${when}: requests that aren't the page's own files`).toEqual([]);
            expect(asked.filter((url) => url.search || url.hash).map(String), `${when}: requests with a query or a fragment`).toEqual([]);
            expect(sockets, `${when}: WebSockets opened`).toEqual([]);
            expect(server.requests().slice(before).map((r) => r.url).filter((url) => url.startsWith('/api')), `${when}: what the server was asked`).toEqual([]);
        };

        await openDirectLink(page, link, { connect: false });
        expect(await page.evaluate(() => window.isSecureContext), 'a secure context').toBe(false);
        await page.clock.runFor(30_000);
        nothingAsked('before Connect');
        expect(await page.locator('body').innerText()).not.toContain(file.name);

        // Connect asks first, and nothing connects while it's open, however long.
        const connect = page.locator('#connect-button');
        const warning = page.locator('#plainHttpModal');
        for (const how of ['Cancel', 'Escape', 'Escape as it opens']) {
            await connect.click();
            if (how === 'Escape as it opens') {
                // Before the warning has the focus: the page closes it all the same.
                await page.keyboard.press('Escape');
            } else {
                await expect(page.getByRole('dialog', { name: 'Connection Not Secure' })).toBeVisible();
                await expect(warning.locator('#plainHttpText')).toHaveText('Someone on this network could change this page to read your files.');
                await expect(warning.locator('.modal-footer button')).toHaveText(['Cancel', 'Connect Anyway'], { useInnerText: true });
                await page.clock.runFor(30_000);
                nothingAsked(`with the warning open, before ${how}`);
                if (how === 'Cancel') await warning.getByRole('button', { name: 'Cancel' }).click();
                else await page.keyboard.press('Escape');
            }
            // The page as it was: Ready to Connect, the secret still in the address.
            await expect(warning, how).toBeHidden();
            await expect(page.locator('#title'), how).toHaveText('Ready to Connect');
            await expect(connect, how).toBeEnabled();
            await expect(connect, how).toBeFocused();
            expect(new URL(page.url()).hash, how).toBe(hash);
        }
        nothingAsked('after Cancel and Escape');
        await expect(sender.locator('#p2pWaitTitle')).toHaveText('Waiting for the Recipient…');

        // Connect Anyway: now it connects, and the file comes byte for byte, kept in memory and handed over.
        await connect.click();
        await page.locator('#confirmPlainHttp').click();
        await expect.poll(() => page.evaluate(() => location.href)).toBe(`${lanOrigin}/p2p`);
        await expect(page.locator('#file-name')).toHaveText(file.name, { timeout: 30_000 });
        expect(sockets.map((url) => new URL(url).pathname)).toEqual(['/api/v4/rendezvous']);
        const got = await download(page, page.locator('#download-button'));
        await receiverSays(page, 'Transfer Handed Over', "Check your browser's downloads.");
        await senderEnded(sender, 'Transfer Complete', "Delivered to the recipient's browser.");
        expect(got.name).toBe(savedName(file.name));
        expect(summary(got.bytes)).toEqual(summary(file.buffer));
    });

    test("a link to a transfer that has gone says so after Connect, and Retry tries it again from the page's memory", async ({ page, otherContext }) => {
        const sent = await sendDirectFromHomePage(page, [madeUpFile('gone.bin', 1000, 41)]);
        await page.locator('#cancelP2P').click();
        await expect(page.locator('#codeCard')).toBeVisible();

        const receiver = await otherContext.newPage();
        await openDirectLink(receiver, sent.link);
        await receiverSays(receiver, 'Transfer Failed', 'No transfer has that code or link. It may have ended, or the code was used.');
        await expect(receiver.locator('#retry-button')).toBeVisible();
        expect(new URL(receiver.url()).hash).toBe('');
        // However many times it fails, Retry stays.
        for (let tries = 1; tries <= 2; tries++) {
            await receiver.locator('#retry-button').click();
            await receiverSays(receiver, 'Transfer Failed', 'No transfer has that code or link. It may have ended, or the code was used.');
            await expect(receiver.locator('#retry-button'), `after ${tries}`).toBeVisible();
            await expect(receiver.locator('#code-card'), `after ${tries}`).toBeHidden();
        }
    });
});

test.describe('a code after the #', () => {
    /**
     * Record, on every page of `context`, where the page was and how long its
     * history was each time it asked anything with fetch() or a WebSocket,
     * and how long its history was as it opened.
     */
    const recordAsks = (context) => context.addInitScript(() => {
        const asks = [];
        Object.defineProperty(window, '__asks', { value: asks });
        Object.defineProperty(window, '__historyAtStart', { value: history.length });
        const fetch = window.fetch;
        window.fetch = function recorded(...args) {
            asks.push({ what: 'fetch', at: location.href, history: history.length });
            return fetch.apply(this, args);
        };
        const Socket = window.WebSocket;
        window.WebSocket = class extends Socket {
            constructor(...args) {
                asks.push({ what: 'WebSocket', at: location.href, history: history.length });
                super(...args);
            }
        };
    });

    test('opened as /p2p#abcd 1234 is out of the address, in its place in history, before the page asks anything, and connects with no click', async ({ page, otherContext, server }) => {
        const file = madeUpFile('Typed in (direct).bin', 300_000, 42);
        const sent = await sendDirectFromHomePage(page, [file]);
        await recordAsks(otherContext);

        const receiver = await otherContext.newPage();
        // As someone might type it into the address bar: lower case, with a space.
        const typed = `${sent.code.slice(0, 4).toLowerCase()} ${sent.code.slice(5)}`;
        await openReceivePage(receiver, `${server.baseUrl}/p2p#${typed}`);
        await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
        await expect(receiver.locator('#file-name')).toHaveText(file.name);

        const { asks, start } = await receiver.evaluate(() => ({ asks: window.__asks, start: window.__historyAtStart }));
        expect(asks.length).toBeGreaterThan(0);
        for (const ask of asks) {
            expect(ask.at, `where the page was at a ${ask.what}`).toBe(`${server.baseUrl}/p2p`);
            // Replaced, not added: the history never grows. (Firefox drops the new tab's blank first entry as the page
            // opens, so it can shrink.)
            expect(ask.history, `the history's length at a ${ask.what}`).toBeLessThanOrEqual(start);
        }

        const got = await download(receiver, receiver.locator('#download-button'));
        await receiverSays(receiver, 'Transfer Complete');
        expect(summary(got.bytes)).toEqual(summary(file.buffer));
    });

    test("a code typed on the home page opens /p2p#<code>, which connects at once; the code is out of the address before anything is asked", async ({ page, otherContext, server }) => {
        const file = madeUpFile('From the home page.bin', 300_000, 43);
        const sent = await sendDirectFromHomePage(page, [file]);
        await recordAsks(otherContext);

        const receiver = await otherContext.newPage();
        await typeTheCode(receiver, server.baseUrl, sent.code);
        await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
        const asks = await receiver.evaluate(() => window.__asks);
        expect(asks.length).toBeGreaterThan(0);
        expect(asks.filter((ask) => ask.at !== `${server.baseUrl}/p2p`), 'asks made with the code in the address').toEqual([]);
        await receiver.locator('#decline-button').click();
        await receiverSays(receiver, 'Transfer Declined', 'You declined the transfer.');
    });

    test("a wrong code fails the receive, and the sender's page shows its new code, which then connects from the receive page's code entry", async ({ page, otherContext, server }) => {
        const sent = await sendDirectFromHomePage(page, [madeUpFile('second try.bin', 1000, 44)]);
        // The same locator, so it reaches the sender's room, with the wrong password.
        const last = Number(sent.code.at(-1));
        const wrong = `${sent.code.slice(0, -1)}${(last + 1) % 10}`;
        const receiver = await otherContext.newPage();
        // It's this test's, so the privacy check looks for it too.
        secretsOf(receiver).addCode(wrong);
        await openReceivePage(receiver, `${server.baseUrl}/p2p#${wrong}`);
        await receiverSays(receiver, 'Transfer Failed');
        await expect(receiver.locator('#code-card')).toBeVisible();
        await expect(receiver.locator('#code-status')).toHaveText('Ask the sender for the code their page shows now.');

        const fresh = await nextCode(page, sent.code);
        await expect(page.locator('#p2pCodeNote')).toHaveText("Someone entered the wrong code. Here's a new one.");
        await expect(page.locator('#p2pWaitTitle')).toHaveText('Waiting for the Recipient…');

        await typeIntoCodeBoxes(receiver, fresh.toLowerCase());
        await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
        await receiver.locator('#decline-button').click();
        await senderEnded(page, 'Transfer Declined', 'The recipient declined the transfer.');
    });
});

test.describe('while it runs', () => {
    test.beforeEach(async ({ otherContext }) => {
        await slowWrites(otherContext, 300);
    });

    // Up to 4 MiB is on its way past what's written, and still arrives after a pause. A slow machine can take 3 s
    // or more (10 MiB) to reach a button, and what it's for needs some of the file still to be sent.
    const PART_WAY = 32 * MiB;

    test('Pause and Resume from each page: both stop, each says who paused, and the file still arrives whole', async ({ page, otherContext }) => {
        const file = madeUpFile('Paused both ways.bin', PART_WAY, 45);
        const { receiver, downloaded } = await underWay(page, otherContext, file);

        await statsBoxOut(receiver);
        await receiver.locator('#pause-button').click();
        await receiverSays(receiver, 'Transfer Paused', 'You paused the transfer.');
        await senderShows(page, 'Transfer Paused', 'The recipient paused the transfer.');
        // Each page offers Resume only for its own hold, and Pause only while it holds nothing.
        await expect(receiver.locator('#resume-button')).toBeVisible();
        await expect(receiver.locator('#pause-button')).toBeHidden();
        await expect(page.locator('#resumeStandardUpload')).toBeHidden();
        await expect(page.locator('#pauseStandardUpload')).toBeVisible();

        await statsBoxOut(page);
        await page.locator('#pauseStandardUpload').click();
        await senderShows(page, 'Transfer Paused', 'Paused by both of you.');
        await receiverSays(receiver, 'Transfer Paused', 'Paused by both of you.');
        await expect(page.locator('#resumeStandardUpload')).toBeVisible();
        await expect(page.locator('#pauseStandardUpload')).toBeHidden();

        await receiver.locator('#resume-button').click();
        await receiverSays(receiver, 'Transfer Paused', 'The sender paused the transfer.');
        await senderShows(page, 'Transfer Paused', 'You paused the transfer.');
        await expect(receiver.locator('#resume-button')).toBeHidden();
        await expect(receiver.locator('#pause-button')).toBeVisible();

        await page.locator('#resumeStandardUpload').click();
        await receiverSays(receiver, 'Transfer Complete', 'Handed to your browser. Check your downloads.');
        await senderEnded(page, 'Transfer Complete', "Delivered to the recipient's browser.");
        const dl = await downloaded;
        expect(await dl.failure()).toBeNull();
        expect(summary(fs.readFileSync(await dl.path()))).toEqual(summary(file.buffer));
        await receivesMore(receiver);
    });

    // Firefox ends a service worker idle for 30 seconds, and with it StreamSaver's
    // transferred stream, unless something keeps the worker busy.
    test('paused for 45 s, the download still takes the rest once resumed', async ({ page, otherContext }) => {
        test.setTimeout(120_000);
        const file = madeUpFile('Paused a while.bin', PART_WAY, 48);
        const { receiver, downloaded } = await underWay(page, otherContext, file);
        await statsBoxOut(receiver);
        await receiver.locator('#pause-button').click();
        await receiverSays(receiver, 'Transfer Paused', 'You paused the transfer.');
        await new Promise((resolve) => setTimeout(resolve, 45_000));
        await receiver.locator('#resume-button').click();
        await receiverSays(receiver, 'Transfer Complete', 'Handed to your browser. Check your downloads.');
        const dl = await downloaded;
        expect(await dl.failure()).toBeNull();
        expect(summary(fs.readFileSync(await dl.path()))).toEqual(summary(file.buffer));
    });

    test('Cancel on the sending page: the receiver reads that the sender cancelled', async ({ page, otherContext }) => {
        const { receiver } = await underWay(page, otherContext, madeUpFile('cancelled by sender.bin', PART_WAY, 46));
        await statsBoxOut(page);
        await page.locator('#cancelP2PSend').click();
        await receiverSays(receiver, 'Transfer Cancelled', 'The sender cancelled the transfer.');
        await receivesMore(receiver);
        await expect(page.locator('#codeCard')).toBeVisible();
        await expect(page.locator('#toast-host')).toContainText('Transfer cancelled.');
    });

    test('Cancel on the receive page: the sender reads that the receiver cancelled', async ({ page, otherContext }) => {
        const { receiver } = await underWay(page, otherContext, madeUpFile('cancelled by receiver.bin', PART_WAY, 47));
        await statsBoxOut(receiver);
        await receiver.locator('#cancel-button').click();
        await receiverSays(receiver, 'Transfer Cancelled', 'You cancelled the transfer.');
        await senderEnded(page, 'Transfer Cancelled', 'The recipient cancelled the transfer.');
        await receivesMore(receiver);
    });

    /** Mid-transfer: the receive page's bar has moved, so a block has been saved. */
    const bytesMoved = (receiver) => expect.poll(() => receiver.locator('#bar').evaluate((bar) => bar.style.width), { timeout: 30_000 }).not.toBe('0%');

    test('a receive page closed mid-transfer ends the send, telling the sender the recipient closed Dropgate', async ({ page, otherContext }) => {
        const { receiver } = await underWay(page, otherContext, madeUpFile('closed by receiver.bin', 8 * MiB, 48));
        await bytesMoved(receiver);
        await receiver.close();
        await senderEnded(page, 'Transfer Failed', 'The recipient closed Dropgate before the transfer finished.');
    });

    test("a sending page closed mid-transfer ends the receive, telling the receiver the sender closed Dropgate, or (busy sending, on a slow machine) that it couldn't reconnect", async ({ page, otherContext }) => {
        test.setTimeout(240_000);
        // Big enough that the sender, held to 4 MiB past what's written, can't have sent it all when its page closes.
        const { receiver } = await underWay(page, otherContext, madeUpFile('closed by sender.bin', 24 * MiB, 49));
        await bytesMoved(receiver);
        await page.close();
        const closed = 'The sender closed Dropgate before the transfer finished.';
        // A page busy sending doesn't always get its message out before it's gone: then the receive page reconnects for its
        // window, 2 minutes, before it says it couldn't reconnect.
        const lost = "Couldn't reconnect to the sender.";
        await expect(receiver.locator('#title')).toHaveText('Transfer Failed', { timeout: 180_000 });
        await expect(receiver.locator('#message')).toHaveText(new RegExp(`^(${closed.replace(/\./g, '\\.')}|${lost.replace(/\./g, '\\.')})$`));
    });
});

test("a receiver with the right code who leaves before accepting spends the code without being called wrong: the sender's new code shows with no note", async ({ page, otherContext, server }) => {
    const sent = await sendDirectFromHomePage(page, [madeUpFile('left early.bin', 1000, 56)]);
    const receiver = await otherContext.newPage();
    await openReceivePage(receiver, `${server.baseUrl}/p2p#${sent.code}`);
    await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#p2pWaitSub')).toHaveText('Connected. Waiting for them to accept.');
    await receiver.close();

    // Nobody accepted, so the send waits again, with a new code: the old one was spent.
    await expect(page.locator('#p2pWaitTitle')).toHaveText('Waiting for the Recipient…', { timeout: 30_000 });
    const fresh = await nextCode(page, sent.code);
    await expect(page.locator('#p2pCodeNote')).toBeHidden();

    // And a wrong code after that is called wrong.
    const wrong = `${fresh.slice(0, -1)}${(Number(fresh.at(-1)) + 1) % 10}`;
    const guesser = await otherContext.newPage();
    secretsOf(guesser).addCode(wrong);
    await openReceivePage(guesser, `${server.baseUrl}/p2p#${wrong}`);
    await receiverSays(guesser, 'Transfer Failed');
    await nextCode(page, fresh);
    await expect(page.locator('#p2pCodeNote')).toHaveText("Someone entered the wrong code. Here's a new one.");
});

test("a right code whose connection is lost before the offer isn't called wrong: the sender's new code shows, saying the connection failed", async ({ page, otherContext, server }) => {
    const sent = await sendDirectFromHomePage(page, [madeUpFile('never connected.bin', 1000, 57)]);
    const receiver = await otherContext.newPage();
    // Its code is checked, and then it never gets as far as an offer.
    await receiver.addInitScript(() => {
        window.RTCPeerConnection.prototype.createOffer = () => {
            window.__reachedTheOffer = true;
            return new Promise(() => {});
        };
    });
    await openReceivePage(receiver, `${server.baseUrl}/p2p#${sent.code}`);
    await receiver.waitForFunction(() => window.__reachedTheOffer === true);
    await expect(page.locator('#p2pWaitTitle')).toHaveText('Connecting…');
    // Someone else connects by the link meanwhile, and leaves too: that isn't how the code's try ended.
    const byLink = await otherContext.newPage();
    await openDirectLink(byLink, sent.link);
    await expect(page.locator('#p2pWaitSub')).toHaveText('Connected. Waiting for them to accept.', { timeout: 30_000 });
    await receiver.close();
    await byLink.close();

    await expect(page.locator('#p2pWaitTitle')).toHaveText('Waiting for the Recipient…', { timeout: 30_000 });
    const fresh = await nextCode(page, sent.code);
    await expect(page.locator('#p2pCodeNote')).toHaveText("The connection failed. Here's a new code.");

    // And a wrong code after that is called wrong.
    const wrong = `${fresh.slice(0, -1)}${(Number(fresh.at(-1)) + 1) % 10}`;
    const guesser = await otherContext.newPage();
    secretsOf(guesser).addCode(wrong);
    await openReceivePage(guesser, `${server.baseUrl}/p2p#${wrong}`);
    await receiverSays(guesser, 'Transfer Failed');
    await nextCode(page, fresh);
    await expect(page.locator('#p2pCodeNote')).toHaveText("Someone entered the wrong code. Here's a new one.");
});

test("a code that lapses with none free after a wrong one: the wrong-code note goes, the page says no code is free, and says nothing once one is", async ({ page, otherContext, server }) => {
    // Between the page and the server: a code taken back, as from a sender asleep, and asking for one answered "none free".
    const CODE = 0x02;
    const CODE_IS = 0x82;
    const CODE_GONE = 0x86;
    let toPage;
    let noneFree = false;
    await page.routeWebSocket('**/api/v4/rendezvous', (ws) => {
        const toServer = ws.connectToServer();
        toPage ??= ws;
        ws.onMessage((message) => {
            if (noneFree && message[0] === CODE) ws.send(Buffer.from([CODE_IS, 0]));
            else toServer.send(message);
        });
    });
    const sent = await sendDirectFromHomePage(page, [madeUpFile('lapsed.bin', 1000, 58)]);
    const wrong = `${sent.code.slice(0, -1)}${(Number(sent.code.at(-1)) + 1) % 10}`;
    const guesser = await otherContext.newPage();
    secretsOf(guesser).addCode(wrong);
    await openReceivePage(guesser, `${server.baseUrl}/p2p#${wrong}`);
    await receiverSays(guesser, 'Transfer Failed');
    await nextCode(page, sent.code);
    const note = page.locator('#p2pCodeNote');
    await expect(note).toHaveText("Someone entered the wrong code. Here's a new one.");

    noneFree = true;
    toPage.send(Buffer.from([CODE_GONE]));
    await expect(page.locator('#p2pCode')).toBeHidden();
    await expect(note).toHaveText('No code is free yet. Share the link, or wait for a code.');
    // Core asks again within 15 s.
    noneFree = false;
    await expect(page.locator('#p2pCode')).toBeVisible({ timeout: 20_000 });
    await nextCode(page, sent.code);
    await expect(note).toBeHidden();
});

test("the moment without a code after a try says nothing; only once 2 seconds pass with none does the page say no code is free", async ({ page, otherContext, server }) => {
    // The server's answer with the next code waits here until the test lets it go, and the page's clock moves only as the test says.
    const CODE_IS = 0x82;
    const held = [];
    let holding = false;
    await page.routeWebSocket('**/api/v4/rendezvous', (ws) => {
        const toServer = ws.connectToServer();
        toServer.onMessage((message) => {
            if (holding && message[0] === CODE_IS) held.push(() => ws.send(message));
            else ws.send(message);
        });
    });
    await page.clock.install();
    const sent = await sendDirectFromHomePage(page, [madeUpFile('between codes.bin', 1000, 59)]);
    holding = true;
    await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 10_000);

    const wrong = `${sent.code.slice(0, -1)}${(Number(sent.code.at(-1)) + 1) % 10}`;
    const guesser = await otherContext.newPage();
    secretsOf(guesser).addCode(wrong);
    await openReceivePage(guesser, `${server.baseUrl}/p2p#${wrong}`);
    await receiverSays(guesser, 'Transfer Failed');
    await expect(page.locator('#p2pWaitTitle')).toHaveText('Waiting for the Recipient…');
    await expect(page.locator('#p2pWaitSub')).toHaveText('Share this link:');
    await expect.poll(() => held.length).toBe(1);

    const note = page.locator('#p2pCodeNote');
    expect(await note.isVisible(), 'a note as the wait starts').toBe(false);
    await page.clock.runFor(1900);
    expect(await note.isVisible(), 'a note after 1.9 s').toBe(false);
    await page.clock.runFor(200);
    await expect(note).toHaveText('No code is free yet. Share the link, or wait for a code.');

    holding = false;
    held[0]();
    await nextCode(page, sent.code);
    await expect(note).toHaveText("Someone entered the wrong code. Here's a new one.");
});

test("a link that isn't a whole one says so as a transfer's, in red, and offers the code boxes", async ({ page }) => {
    await page.goto('/p2p#not-a-whole-link');
    await expect(page.locator('#title')).toHaveText('Transfer Link Invalid');
    await expect(page.locator('#message')).toHaveText("This isn't a complete Dropgate link. Check that the whole link was copied.");
    await expectTone(page.locator('#status-card'), page.locator('#icon-container'), TONE_OF_TITLE['Transfer Link Invalid'], 'the receive page\'s "Transfer Link Invalid":');
    await expect(page.locator('#code-card')).toBeVisible();
});

test('a direct send says "Starting Transfer…" while it opens the transfer', async ({ page }) => {
    // The rendezvous never answers, so the send stays where it starts.
    await page.routeWebSocket('**/api/v4/rendezvous', () => {});
    await page.goto('/');
    await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
    await page.locator('#modeP2P').click();
    await page.locator('#fileInput').setInputFiles([madeUpFile('Not yet.bin', 1_000, 70)]);
    await page.locator('#startBtn').click();
    await senderShows(page, 'Starting Transfer…', 'Opening the transfer…');
});

test('Decline on the receive page: nothing is downloaded, and the sender reads that the receiver declined', async ({ page, otherContext }) => {
    const sent = await sendDirectFromHomePage(page, [madeUpFile('declined.bin', 1000, 50)]);
    const receiver = await otherContext.newPage();
    let downloads = 0;
    receiver.on('download', () => downloads++);
    await openDirectLink(receiver, sent.link);
    await expect(receiver.locator('#decline-button')).toBeVisible({ timeout: 30_000 });
    await receiver.locator('#decline-button').click();
    await receiverSays(receiver, 'Transfer Declined', 'You declined the transfer.');
    await senderEnded(page, 'Transfer Declined', 'The recipient declined the transfer.');
    expect(downloads).toBe(0);
    await receivesMore(receiver);
});

test.describe('with no usable sink', () => {
    test("StreamSaver missing: a link's page and a code's say so and never connect, and the code isn't spent", async ({ page, otherContext, server }) => {
        const sent = await sendDirectFromHomePage(page, [madeUpFile('nowhere to go.bin', 1000, 51)]);
        await otherContext.route('**/vendor/streamsaver/streamsaver.js', (route) => route.fulfill({ status: 404, body: '' }));
        const sockets = [];
        otherContext.on('page', (p) => p.on('websocket', (ws) => sockets.push(ws.url())));

        const byLink = await otherContext.newPage();
        await openReceivePage(byLink, sent.link);
        await receiverSays(byLink, "Can't Save Here", "This browser can't save the download here.");
        await expect(byLink.locator('#connect-button')).toBeHidden();

        const byCode = await otherContext.newPage();
        await openReceivePage(byCode, `${server.baseUrl}/p2p#${sent.code}`);
        await receiverSays(byCode, "Can't Save Here", "This browser can't save the download here.");
        expect(new URL(byCode.url()).hash, 'the code is out of the address all the same').toBe('');

        expect(sockets, 'WebSockets opened').toEqual([]);
        await expect(page.locator('#p2pCode')).toHaveText(sent.code);
        await expect(page.locator('#p2pWaitTitle')).toHaveText('Waiting for the Recipient…');
    });

    test("a sink that can't be made at Download: nothing is accepted, the page says so, and the sender waits for another receiver, its link still good", async ({ page, otherContext }) => {
        const sent = await sendDirectFromHomePage(page, [madeUpFile('no sink.bin', 1000, 52)]);
        await otherContext.route('**/vendor/streamsaver/streamsaver.js', async (route) => {
            const res = await route.fetch();
            const body = `${await res.text()}\n;streamSaver.createWriteStream = () => { throw new Error('No stream here.'); };\n`;
            await route.fulfill({ response: res, body });
        });
        const receiver = await otherContext.newPage();
        await openDirectLink(receiver, sent.link);
        await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
        await receiver.locator('#download-button').click();
        await receiverSays(receiver, "Can't Save Here", "This browser can't save the download here.");
        // Nothing was accepted, so the send isn't over: anyone else with the link can still take it.
        await expect(page.locator('#p2pWaitTitle')).toHaveText('Waiting for the Recipient…');
        await expect(page.locator('#p2pLink')).toHaveValue(sent.link);
    });
});

test('the web UI passes core no direct settings: the client, the send and the receive each have only their own options', async ({ page, otherContext }) => {
    // Every page's client is made in page-common.js: recorded there, as made and as used.
    const spy = async (context) => context.route('**/js/page-common.js', async (route) => {
        const res = await route.fetch();
        const source = await res.text();
        const made = 'return new DropgateClient(';
        if (!source.includes(made)) throw new Error("page-common.js doesn't make its client as this test expects.");
        const body = `${source.replace(made, 'return spied(')}
function spied(options) {
  const seen = window.__directSpy ?? Object.defineProperty(window, '__directSpy', { value: { clients: [], calls: [] } }).__directSpy;
  seen.clients.push(Object.keys(options));
  const client = new DropgateClient(options);
  const direct = client.direct;
  const wrapped = Object.freeze({
    ...direct,
    send: (o) => { seen.calls.push(['send', Object.keys(o)]); return direct.send(o); },
    receive: (o) => { seen.calls.push(['receive', Object.keys(o)]); return direct.receive(o); },
  });
  return new Proxy(client, { get: (target, key) => (key === 'direct' ? wrapped : Reflect.get(target, key)) });
}
`;
        await route.fulfill({ response: res, body });
    });
    await spy(page.context());
    await spy(otherContext);

    const sent = await sendDirectFromHomePage(page, [madeUpFile('defaults.bin', 1000, 53)]);
    const receiver = await otherContext.newPage();
    await openDirectLink(receiver, sent.link);
    await expect(receiver.locator('#decline-button')).toBeVisible({ timeout: 30_000 });
    await receiver.locator('#decline-button').click();
    await senderEnded(page, 'Transfer Declined', 'The recipient declined the transfer.');

    const sending = await page.evaluate(() => window.__directSpy);
    const receiving = await receiver.evaluate(() => window.__directSpy);
    // The crypto worker is for hosted chunks, and the home page's sign-in
    // (auth) is asked only by a server with accounts: no direct setting.
    for (const seen of [sending, receiving]) {
        for (const options of seen.clients) expect(options.filter((key) => key !== 'auth').sort()).toEqual(['allowInsecure', 'cryptoWorker', 'server']);
    }
    expect(receiving.clients.flat(), 'the receive page has no sign-in').not.toContain('auth');
    expect(sending.calls).toEqual([['send', ['files']]]);
    expect(receiving.calls).toEqual([['receive', ['link']]]);
});

test.describe('with every code held', () => {
    // Each of the server's 576 codes held by a sender of the test's own, from this machine.
    test.use({ serverEnv: { P2P_MAX_CODES_PER_IP: '1000', RATE_LIMIT_MAX_REQUESTS: '0' } });

    test('the sending page shows the link and says no short code is free; the link connects and the transfer completes', async ({ page, otherContext, server }) => {
        const rooms = [];
        try {
            for (let at = 0; at < 576; at += 96) {
                rooms.push(...await Promise.all(Array.from({ length: Math.min(96, 576 - at) }, () => openRoom(server, { code: true }))));
            }
            expect(rooms.every((room) => room.locator !== null), 'every code held').toBe(true);

            const file = madeUpFile('no code free.bin', 300_000, 54);
            const sent = await sendDirectFromHomePage(page, [file], { code: false });
            await expect(page.locator('#p2pCodeNote')).toHaveText('No code is free yet. Share the link, or wait for a code.');
            await expect(page.locator('#p2pWaitSub')).toHaveText('Share this link:');

            const receiver = await otherContext.newPage();
            await openDirectLink(receiver, sent.link);
            await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
            const got = await download(receiver, receiver.locator('#download-button'));
            await receiverSays(receiver, 'Transfer Complete');
            await senderEnded(page, 'Transfer Complete', "Delivered to the recipient's browser.");
            expect(summary(got.bytes)).toEqual(summary(file.buffer));
        } finally {
            for (const room of rooms) room.sender.close();
        }
    });
});

test('nothing that goes through the rendezvous, either way, holds anything of the connection, an address or a name, and no frame is over its cap', async ({ page, otherContext, server }) => {
    const frames = [];
    const record = (p, who) => p.on('websocket', (ws) => {
        ws.on('framesent', ({ payload }) => frames.push({ who, way: 'sent', payload }));
        ws.on('framereceived', ({ payload }) => frames.push({ who, way: 'received', payload }));
    });
    record(page, 'the sender');
    otherContext.on('page', (p) => record(p, 'the receiver'));

    const file = madeUpFile('Rendezvous frames é.bin', 2 * MiB, 55);
    const sent = await sendDirectFromHomePage(page, [file]);
    const receiver = await otherContext.newPage();
    await typeTheCode(receiver, server.baseUrl, sent.code);
    await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
    const got = await download(receiver, receiver.locator('#download-button'));
    await receiverSays(receiver, 'Transfer Complete');
    await senderEnded(page, 'Transfer Complete', "Delivered to the recipient's browser.");
    expect(summary(got.bytes)).toEqual(summary(file.buffer));

    expect(frames.filter((f) => f.who === 'the receiver').length, "the receiver's frames").toBeGreaterThan(3);
    expect(frames.filter((f) => f.who === 'the sender').length, "the sender's frames").toBeGreaterThan(3);
    const forbidden = [
        /a=fingerprint/i, /a=ice-ufrag/i, /a=ice-pwd/i, /candidate:/i, /\.local\b/i,
        // An IPv4 address, and an IPv6 one of four groups or more (shorter runs turn up by chance in sealed bytes).
        /\b(?:\d{1,3}\.){3}\d{1,3}\b/, /\b[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){3,7}\b/i,
    ];
    for (const { who, way, payload } of frames) {
        const bytes = typeof payload === 'string' ? Buffer.from(payload) : Buffer.from(payload);
        // The largest message the rendezvous takes or gives: a frame of 8,230 bytes and its 2-byte header.
        expect(bytes.length, `a message ${who} ${way}`).toBeLessThanOrEqual(8232);
        expect(typeof payload, `a message ${who} ${way} is binary`).not.toBe('string');
        const text = bytes.toString('latin1');
        for (const pattern of forbidden) expect(pattern.test(text), `a message ${who} ${way} matches ${pattern}`).toBe(false);
        expect(text.includes(file.name) || bytes.includes(Buffer.from(file.name)), `a message ${who} ${way} holds the file's name`).toBe(false);
    }
});
