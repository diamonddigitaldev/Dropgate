// A direct transfer's receive page over plain HTTP from another machine
// (lanOrigin, helpers/lan.mjs), sent from a home page on 127.0.0.1: the page
// has no secure context, so no service worker to stream to disk with. What
// arrives is kept in the page's memory, read back, and handed to the browser.
// The words are checked exactly.
//
// - Over the most the page can keep (core's receive limit, 10^9 bytes; lowered
//   here through the page's own client where only the edge matters), core
//   refuses the offer as it comes: "Transfer Too Large", with no Accept and no
//   buttons, and the sender is told why. At the limit, it's kept in memory
//   and handed over byte for byte: "Transfer Handed Over".
// - A code in the address waits for Connect, as a link does, and Connect asks
//   first; one typed into the page's boxes asks first.
// - Several files come as one ZIP.
// - A read-back that fails is "Transfer Failed", never handed over.
// - The address the browser saves from is let go a minute after, or as the
//   page goes; a transfer cancelled or a tab closed part-way makes none, and
//   nothing is left in the browser's storage (checked after every test).
// - At full size: 1 GB less a byte, in each browser, once.
//
// The receive page asking before it connects is in direct-pages.spec.mjs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { madeUpBytes, madeUpFile, readZip, summary } from '../helpers/files.mjs';
import { expect, savedName, test } from '../helpers/test.mjs';
import { describePeers, download, expectSizeOnOneLine, expectTone, lowerReceiveLimit, openDirectLink, recordPeerConnections, sendDirectFromHomePage, statsBoxOut, toneOf, typeIntoCodeBoxes, watchPages } from '../helpers/webui.mjs';

const HANDED_OVER = ['Transfer Handed Over', "Check your browser's downloads."];
const TOO_LARGE = ['Transfer Too Large', 'Without HTTPS, a browser can take up to 1 GB.'];
const COULDNT_KEEP = ['Transfer Failed', 'Your browser may have run out of memory.'];
const MIB = 1024 * 1024;

// Every receive page here is at the one LAN address, and a test opens up to four in under a minute, each
// loading the page, asking the server's info and opening its rendezvous sockets: the rate limiter, which
// counts by address, isn't what's tested.
test.use({ localStun: true, serverEnv: { RATE_LIMIT_MAX_REQUESTS: '0' } });

test.beforeEach(async ({ browserName, page, otherContext }) => {
    test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    // WebKit hides its addresses behind mDNS names, which the other WebKit would look up on the network.
    for (const context of [page.context(), otherContext]) await recordPeerConnections(context, { dropMdnsNames: browserName === 'webkit' });
});

/** The same page at another origin: `link`'s path and fragment, at `origin`. */
const at = (origin, link) => {
    const { pathname, hash } = new URL(link);
    return `${origin}${pathname}${hash}`;
};

/** Send `files` from a home page on 127.0.0.1, in the other browser: the sending page, and the link at `origin`. */
async function sendFromAnother(otherContext, origin, files) {
    const sender = await otherContext.newPage();
    const { link } = await sendDirectFromHomePage(sender, files);
    return { sender, link: at(origin, link) };
}

/** Open `link`, Connect, and answer "Connection Not Secure". */
async function connectAnyway(page, link) {
    await openDirectLink(page, link);
    await expect(page.getByRole('dialog', { name: 'Connection Not Secure' })).toBeVisible();
    await expect(page.locator('#plainHttpModal .modal-footer button')).toHaveText(['Cancel', 'Connect Anyway'], { useInnerText: true });
    await page.locator('#confirmPlainHttp').click();
}

/** The offer is shown; failing, it says what each peer found and was given. */
async function offered(page, sender) {
    await expect(page.locator('#download-button')).toBeVisible({ timeout: 30_000 }).catch(async (err) => {
        throw new Error(`${err.message}\n${await describePeers({ 'the sending page': sender, 'the receive page': page })}`);
    });
}

/** The receive page's card says `title` and `message`, in its colour. */
async function expectStatus(page, [title, message]) {
    await expect(page.locator('#title')).toHaveText(title, { timeout: 60_000 });
    await expect(page.locator('#message')).toHaveText(message);
    await expectTone(page.locator('#status-card'), page.locator('#icon-container'), toneOf(title), title);
}

/** How the sending page says it ended. */
async function senderEnded(sender, title, sub) {
    await expect(sender.locator('#shareTitle')).toHaveText(title, { timeout: 30_000 });
    await expect(sender.locator('#shareSub')).toHaveText(sub);
    await expectTone(sender.locator('#shareCard'), sender.locator('#shareIcon'), toneOf(title), `the sending page's "${title}":`);
}

/**
 * A made-up file of `size` bytes written to this test's own folder, for the
 * sending page to choose by its path, as a person would: Playwright takes a
 * file over 50 MB only that way. The same every time for a `seed`: a 16 MiB
 * block, changed for each block it's in. Gives its path and digest.
 */
function madeUpOnDisk(testInfo, name, size, seed) {
    const block = madeUpBytes(16 * MIB, seed);
    const path = testInfo.outputPath(name);
    const digest = createHash('sha256');
    const fd = fs.openSync(path, 'w');
    try {
        for (let at = 0, i = 0; at < size; at += block.length, i++) {
            const piece = Buffer.from(block.subarray(0, Math.min(block.length, size - at)));
            for (let j = 0; j < piece.length; j += 4096) piece[j] ^= i & 0xff;
            digest.update(piece);
            fs.writeSync(fd, piece);
        }
    } finally {
        fs.closeSync(fd);
    }
    return { path, sha256: digest.digest('hex') };
}

/** The buttons the receive page shows now. */
const buttonsShown = (page) => page.locator('main button:visible').allInnerTexts();

test('an offer of exactly the limit is kept in memory and handed over byte for byte; one byte over is Transfer Too Large, with no Accept, and the sender is told why', async ({ page, context, otherContext, lanOrigin }) => {
    const seen = await watchPages(context);
    // Over several of the 16 MiB parts the page keeps.
    const fits = madeUpFile('Kept in memory é.bin', 40 * MIB + 5, 1);
    const over = madeUpFile('One byte over.bin', fits.buffer.length + 1, 2);
    await lowerReceiveLimit(context, fits.buffer.length);

    // Exactly the limit.
    const first = await sendFromAnother(otherContext, lanOrigin, [fits]);
    await connectAnyway(page, first.link);
    await offered(page, first.sender);
    await expect(page.locator('#file-name')).toHaveText(fits.name);
    const got = await download(page, page.locator('#download-button'));
    await expectStatus(page, HANDED_OVER);
    expect(got.name).toBe(savedName(fits.name));
    expect(summary(got.bytes)).toEqual(summary(fits.buffer));
    expect(seen.made, 'one address to save from').toHaveLength(1);
    expect(seen.made[0]).toMatch(/^blob:/);
    expect(await buttonsShown(page)).toEqual(['Receive More Files']);
    // The sender knows only that it was handed to the browser.
    await senderEnded(first.sender, 'Transfer Complete', "Delivered to the recipient's browser.");

    // One byte over, on a new page load: asked again, then refused as the offer came, never offered.
    const second = await sendFromAnother(otherContext, lanOrigin, [over]);
    const refused = await context.newPage();
    seen.titles.length = 0;
    await connectAnyway(refused, second.link);
    await expectStatus(refused, TOO_LARGE);
    await expectSizeOnOneLine(refused.locator('#message'));
    expect(await buttonsShown(refused), 'no buttons').toEqual([]);
    await expect(refused.locator('#code-card')).toBeHidden();
    await expect(refused.locator('#file-details')).toBeHidden();
    expect(seen.titles, 'never offered').not.toContain('Transfer Ready');
    // Core's words for the CLOSE its receiver sent, with the reason only a receiver over its limit gives.
    await senderEnded(second.sender, 'Transfer Failed', "Too large for the recipient's browser without HTTPS.");
    expect(seen.made, 'nothing more to save from').toHaveLength(1);
});

test("a code in the address waits for Connect, which asks first; one typed into the page's boxes asks first, Cancel leaves it there, and Enter asks again", async ({ page, context, otherContext, lanOrigin }) => {
    const file = madeUpFile('By code.bin', 300_000, 13);
    const sockets = [];
    context.on('page', (p) => p.on('websocket', (ws) => sockets.push(ws.url())));
    page.on('websocket', (ws) => sockets.push(ws.url()));
    const warning = (p) => p.getByRole('dialog', { name: 'Connection Not Secure' });

    // In the address, as the home page opens it: out of the address at once, and nothing until Connect Anyway.
    const sender = await otherContext.newPage();
    const sent = await sendDirectFromHomePage(sender, [file]);
    await page.goto(`${lanOrigin}/p2p#${sent.code}`);
    await expect(page.locator('#title')).toHaveText('Ready to Connect');
    expect(new URL(page.url()).hash, 'the code is out of the address').toBe('');
    await page.locator('#connect-button').click();
    await expect(page.locator('#plainHttpModal .modal-footer button')).toHaveText(['Cancel', 'Connect Anyway'], { useInnerText: true });
    await warning(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(warning(page)).toBeHidden();
    await expect(page.locator('#title')).toHaveText('Ready to Connect');
    expect(sockets, 'nothing connected').toEqual([]);
    await expect(sender.locator('#p2pCode')).toHaveText(sent.code);
    await page.locator('#connect-button').click();
    await page.locator('#confirmPlainHttp').click();
    await offered(page, sender);
    const got = await download(page, page.locator('#download-button'));
    await expectStatus(page, HANDED_OVER);
    expect(summary(got.bytes)).toEqual(summary(file.buffer));

    // Typed into the boxes on a new page load: asked first.
    const next = await sendDirectFromHomePage(sender, [file]);
    const typed = await context.newPage();
    await typed.goto(`${lanOrigin}/p2p`);
    await expect(typed.locator('#code-card')).toBeVisible();
    const before = sockets.length;
    await typeIntoCodeBoxes(typed, next.code);
    await expect(warning(typed)).toBeVisible();
    await warning(typed).getByRole('button', { name: 'Cancel' }).click();
    await expect(warning(typed)).toBeHidden();
    await expect(typed.locator('#title')).toHaveText('Receive a Transfer');
    await expect(typed.locator('#codeInput')).toBeFocused();
    expect(await typed.locator('#codeInput').inputValue(), 'the code left in the boxes').toMatch(new RegExp(next.code.split('-').join('-?')));
    expect(sockets.length, 'nothing connected').toBe(before);
    await typed.keyboard.press('Enter');
    await expect(warning(typed)).toBeVisible();
    await typed.locator('#confirmPlainHttp').click();
    await offered(typed, sender);
    const again = await download(typed, typed.locator('#download-button'));
    await expectStatus(typed, HANDED_OVER);
    expect(summary(again.bytes)).toEqual(summary(file.buffer));
});

test('several files come as one ZIP, kept in memory and handed over byte for byte', async ({ page, context, otherContext, lanOrigin }) => {
    const seen = await watchPages(context);
    const files = [madeUpFile('First of three é.bin', 3 * MIB + 1, 3), madeUpFile('Second of three.txt', 2_000, 4), madeUpFile('Third of three.bin', 17 * MIB + 7, 5)];
    const { sender, link } = await sendFromAnother(otherContext, lanOrigin, files);
    await connectAnyway(page, link);
    await offered(page, sender);
    await expect(page.locator('#file-name')).toHaveText('3 files');

    const zip = await download(page, page.locator('#download-button'));
    await expectStatus(page, HANDED_OVER);
    await expect(page.locator('#meta')).toHaveText('3 files, as one ZIP.');
    expect(zip.name).toMatch(/^dropgate-bundle-\d{8}-\d{6}\.zip$/);
    const inside = readZip(zip.bytes);
    expect(inside.map((f) => f.name)).toEqual(files.map((f) => f.name));
    for (const [i, f] of inside.entries()) expect(summary(f.bytes), f.name).toEqual(summary(files[i].buffer));
    expect(seen.made).toHaveLength(1);
    await senderEnded(sender, 'Transfer Complete', "Delivered to the recipient's browser.");
});

test('a read-back that fails, or reads other bytes, is Transfer Failed and never handed over', async ({ context, otherContext, lanOrigin }) => {
    const seen = await watchPages(context);
    const stubs = {
        // The browser couldn't keep it: reading the Blob fails, as it does when the memory behind it is gone.
        unreadable: () => {
            Blob.prototype.arrayBuffer = () => Promise.reject(new DOMException('The requested file could not be read.', 'NotReadableError'));
        },
        // Or it gives back something that isn't what was written.
        'other bytes': () => {
            Blob.prototype.slice = function slice(start = 0, end = this.size) {
                return new Blob([new Uint8Array(Math.max(0, Math.min(end, this.size) - start))]);
            };
        },
    };
    let downloads = 0;
    let seed = 6;
    for (const [what, stub] of Object.entries(stubs)) {
        const file = madeUpFile(`Read me back, ${what}.bin`, 20 * MIB + 3, seed++);
        const { sender, link } = await sendFromAnother(otherContext, lanOrigin, [file]);
        const receiver = await context.newPage();
        receiver.on('download', () => { downloads += 1; });
        await connectAnyway(receiver, link);
        await offered(receiver, sender);
        await receiver.evaluate(stub);
        await receiver.locator('#download-button').click();
        await expectStatus(receiver, COULDNT_KEEP);
        // No Retry: the sender has finished.
        expect(await buttonsShown(receiver), what).toEqual(['Receive More Files']);
        await senderEnded(sender, 'Transfer Complete', "Delivered to the recipient's browser.");
    }
    expect(downloads, 'nothing handed over').toBe(0);
    expect(seen.made, 'no address to save from').toEqual([]);
});

test('the address saved from is let go a minute after the hand-over, and as the page goes; Cancel and a tab closed part-way make none', async ({ page, context, otherContext, lanOrigin }, testInfo) => {
    const seen = await watchPages(context);

    // A minute after the hand-over, the address is let go.
    const one = await sendFromAnother(otherContext, lanOrigin, [madeUpFile('Let go.bin', 2 * MIB, 8)]);
    await page.clock.install();
    await connectAnyway(page, one.link);
    await offered(page, one.sender);
    await download(page, page.locator('#download-button'));
    await expectStatus(page, HANDED_OVER);
    expect(seen.made).toHaveLength(1);
    // The page's clock goes on by itself too, so there's room for a slow machine.
    await page.clock.runFor(40_000);
    expect(seen.revoked, 'before the minute is up').toEqual([]);
    await page.clock.runFor(21_000);
    await expect.poll(() => seen.revoked).toEqual(seen.made);

    // As the page goes, before the minute is up.
    const two = await sendFromAnother(otherContext, lanOrigin, [madeUpFile('Let go as it goes.bin', 2 * MIB, 9)]);
    const going = await context.newPage();
    await connectAnyway(going, two.link);
    await offered(going, two.sender);
    await download(going, going.locator('#download-button'));
    await expectStatus(going, HANDED_OVER);
    expect(seen.made).toHaveLength(2);
    // The page going, as the browser tells it: fired here, so the page is still there to say what it let go.
    await going.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    await expect.poll(() => seen.revoked).toEqual(seen.made);

    // Cancelled part-way, and a tab closed part-way: nothing handed over.
    for (const how of ['Cancel', 'closed']) {
        const big = madeUpOnDisk(testInfo, `Stopped part-way, ${how}.bin`, 400 * MIB, how === 'Cancel' ? 10 : 11);
        const { sender, link } = await sendFromAnother(otherContext, lanOrigin, [big.path]);
        const receiver = await context.newPage();
        await connectAnyway(receiver, link);
        await offered(receiver, sender);
        await receiver.locator('#download-button').click();
        await expect(receiver.locator('#bytes')).toHaveText(/^[1-9][\d.]* [KM]B \//, { timeout: 30_000 });
        if (how === 'Cancel') {
            await statsBoxOut(receiver);
            await receiver.locator('#cancel-button').click();
            await expectStatus(receiver, ['Transfer Cancelled', 'You cancelled the transfer.']);
            await senderEnded(sender, 'Transfer Cancelled', 'The recipient cancelled the transfer.');
        } else {
            await receiver.close();
            await senderEnded(sender, 'Transfer Failed', 'The recipient closed Dropgate before the transfer finished.');
        }
        fs.rmSync(big.path, { force: true });
    }
    expect(seen.made, 'nothing more made').toHaveLength(2);
});

test.describe('at full size', () => {
    test('1 GB less a byte is kept in memory and handed over byte for byte', async ({ page, context, otherContext, lanOrigin }, testInfo) => {
        test.setTimeout(20 * 60_000);
        const size = 1_000_000_000 - 1;
        const name = 'One gigabyte less a byte.bin';
        const file = madeUpOnDisk(testInfo, name, size, 12);
        const seen = await watchPages(context);

        const { sender, link } = await sendFromAnother(otherContext, lanOrigin, [file.path]);
        await connectAnyway(page, link);
        await offered(page, sender);
        await expect(page.locator('#file-size')).toHaveText('954 MB');
        const started = page.waitForEvent('download', { timeout: 18 * 60_000 });
        await page.locator('#download-button').click();
        const dl = await started;
        expect(await dl.failure(), 'download failure').toBeNull();
        await expectStatus(page, HANDED_OVER);
        expect(dl.suggestedFilename()).toBe(savedName(name));
        const got = createHash('sha256');
        let gotSize = 0;
        for await (const piece of fs.createReadStream(await dl.path())) {
            got.update(piece);
            gotSize += piece.length;
        }
        expect({ size: gotSize, sha256: got.digest('hex') }).toEqual({ size, sha256: file.sha256 });
        expect(seen.made).toHaveLength(1);
        await senderEnded(sender, 'Transfer Complete', "Delivered to the recipient's browser.");
        fs.rmSync(file.path, { force: true });
    });
});
