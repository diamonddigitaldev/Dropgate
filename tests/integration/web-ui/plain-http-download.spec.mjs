// The download page over plain HTTP from another machine (lanOrigin,
// helpers/lan.mjs): the page has no secure context, so no service worker to
// stream a download to disk with. An end-to-end encrypted download is kept in
// the page's memory, read back, and handed to the browser; an unencrypted one
// is downloaded by the browser itself. The words are checked exactly.
//
// - Over the most the page can keep (core's receive limit, 10^9 bytes; lowered
//   here through the page's own client where only the edge matters), it says
//   so from the upload's details, before anything is downloaded: "Download
//   Too Large", with Get the Desktop App and Copy Link.
// - The first download on a page load asks first ("Connection Not Secure").
// - Kept in memory: one file, a file of several, and several as one ZIP, byte
//   for byte; "Download Handed Over". A read-back that fails, or reads other
//   bytes, is "Download Failed", never handed over; Try Again goes ahead.
// - The address the browser saves from is let go a minute after, or as the
//   page goes; nothing is left in the browser's storage.
// - An unencrypted download has no limit: the browser downloads it itself,
//   after "Download Waiting" while someone else is downloading it.
// - At full size: 1 GB less a byte encrypted, and 2 GB unencrypted, in each
//   browser, once.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { NEW_TOAST, watchCopy } from '../helpers/copy-press.mjs';
import { madeUpBytes, madeUpFile, readZip, summary } from '../helpers/files.mjs';
import { uploadWithCore } from '../helpers/hosted.mjs';
import { expectNothingStored, secretsOf } from '../helpers/privacy.mjs';
import { expect, savedName, test } from '../helpers/test.mjs';
import { download, expectSizeOnOneLine, expectTone, lowerReceiveLimit, toneOf, watchPages } from '../helpers/webui.mjs';

const WARNING_TITLE = 'Connection Not Secure';
const TOO_LARGE = ['Download Too Large', 'Without HTTPS, a browser can take up to 1 GB.'];
const HANDED_OVER = ['Download Handed Over', "Check your browser's downloads."];
const COULDNT_KEEP = ['Download Failed', 'Your browser may have run out of memory.'];
const DESKTOP_APP = 'https://github.com/diamonddigitaldev/Dropgate/releases/latest';
const MIB = 1024 * 1024;

// The uploads are made by core in Node, some of them large: the server writes down every request but not its body.
// Each may be downloaded more than once.
const MANY_DOWNLOADS = { UPLOAD_MAX_FILE_DOWNLOADS: '0' };
test.use({ serverRequestBodies: false, serverEnv: MANY_DOWNLOADS });

/** The same page at another origin: `link`'s path and fragment, at `origin`. */
const at = (origin, link) => {
    const { pathname, search, hash } = new URL(link);
    return `${origin}${pathname}${search}${hash}`;
};

/**
 * Upload `files` with core, as one upload, with their names and link kept as
 * this test's secrets; gives the link at `origin`.
 */
async function upload(page, server, origin, files, { encrypt = true, maxDownloads = 5 } = {}) {
    secretsOf(page).addFiles(files, { storedByServer: !encrypt });
    const { link } = await uploadWithCore(server, files, { encrypt, maxDownloads });
    secretsOf(page).addLink(link);
    return at(origin, link);
}

/** The requests for an upload's bytes the server has had: content, by lease, or by range, and leases taken. */
const byteRequests = (server) => server.requests()
    .filter((r) => /\/content$|\/api\/v4\/leases\/|\/leases$/.test(new URL(r.url, 'http://server').pathname) || r.headers.range)
    .map((r) => `${r.method} ${r.url}`);

/** The page has no secure context, so no Web Crypto and no service worker. */
async function expectPlainHttp(page) {
    expect(await page.evaluate(() => ({ secure: window.isSecureContext, sw: 'serviceWorker' in navigator })), 'the page')
        .toEqual({ secure: false, sw: false });
}

/** The status card says `title` and `message`, in its colour. */
async function expectStatus(page, [title, message]) {
    await expect(page.locator('#status-title')).toHaveText(title, { timeout: 60_000 });
    await expect(page.locator('#status-message')).toHaveText(message);
    await expectTone(page.locator('#status-card'), page.locator('#icon-container'), toneOf(title), title);
}

/** "Connection Not Secure" is open, with Download Anyway. */
async function expectWarning(page) {
    const modal = page.locator('#plainHttpModal');
    await expect(page.getByRole('dialog', { name: WARNING_TITLE })).toBeVisible();
    await expect(modal.locator('.modal-footer button')).toHaveText(['Cancel', 'Download Anyway'], { useInnerText: true });
}

/** Click `trigger`, answer the warning, and give the download the browser is handed. */
async function downloadAnyway(page, trigger) {
    await trigger.click();
    await expectWarning(page);
    return download(page, page.locator('#confirmPlainHttp'));
}

/** The Too Large screen, its two buttons, and no way to download. */
async function expectTooLarge(page) {
    await expectStatus(page, TOO_LARGE);
    await expectSizeOnOneLine(page.locator('#status-message'));
    const actions = page.locator('#too-large-actions');
    // The primary one first, on the page and for the keyboard.
    await expect(actions.locator('a, button')).toHaveText(['Get the Desktop App', 'Copy Link'], { useInnerText: true });
    await expect(actions.locator('a, button')).toHaveClass(['btn btn-primary', 'btn btn-secondary']);
    await expect(actions.getByRole('button')).toHaveText(['Copy Link'], { useInnerText: true });
    const app = actions.getByRole('link', { name: 'Get the Desktop App', exact: true });
    await expect(app).toHaveAttribute('href', DESKTOP_APP);
    await expect(app).toHaveAttribute('target', '_blank');
    await expect(app).toHaveAttribute('rel', /\bnoopener\b/);
    await expect(page.locator('#download-button')).toBeHidden();
    await expect(page.locator('#download-all-button')).toBeHidden();
    await expect(page.locator('#plainHttpModal')).toBeHidden();
}

test('a file of exactly the limit asks first, is kept in memory and handed over byte for byte; one byte over is Download Too Large before anything is downloaded', async ({ page, context, lanOrigin, server }) => {
    const seen = await watchPages(context);
    const fits = madeUpFile('Kept in memory é.bin', 40 * MIB + 5, 1);
    const over = madeUpFile('One byte over.bin', fits.buffer.length + 1, 2);
    await lowerReceiveLimit(context, fits.buffer.length);
    const fitsLink = await upload(page, server, lanOrigin, [fits]);
    const overLink = await upload(page, server, lanOrigin, [over]);

    // One byte over: said from the upload's details, before any request for its bytes, and nothing to download.
    await page.goto(overLink);
    await expectPlainHttp(page);
    await expect(page.locator('#file-name')).toHaveText(over.name);
    await expect(page.locator('#file-encryption')).toHaveText('End-to-End Encrypted');
    await expectTooLarge(page);
    // Said by a toast, as every Copy is, in a live region there before it.
    const host = page.locator('#toast-host');
    await expect(host).toHaveAttribute('role', 'status');
    await expect(host).toHaveAttribute('aria-live', 'polite');
    await expect(host).toBeEmpty();
    await page.locator('#copy-link-button').click();
    const toast = host.locator('.toast-success');
    await expect(toast.locator('.toast-body')).toHaveText('Link copied.');
    await expect(toast, 'its look, which its own stylesheet gives it').toHaveCSS('background-color', 'rgb(25, 135, 84)');
    await expect(host).toHaveCSS('position', 'fixed');
    await expect(page.locator('#status-card').getByText('Link copied.'), 'a line of the card').toHaveCount(0);
    expect(seen.copied, 'the link copied, with its key').toEqual([overLink]);
    // One the browser refuses is said not to be copied. There's no clipboard API here to refuse it first.
    await page.evaluate(() => { document.execCommand = () => false; });
    await watchCopy(page.locator('#copy-link-button'));
    await page.locator('#copy-link-button').click();
    await expect(host.locator(`${NEW_TOAST}.toast-danger .toast-body`)).toHaveText("Couldn't copy the link.");
    await expect(host.locator(NEW_TOAST), 'no toast but that one, such as one that says it was').toHaveCount(1);
    expect(byteRequests(server), 'requests for its bytes').toEqual([]);

    // Exactly the limit: asked first, then kept in memory and handed over.
    await page.goto(fitsLink);
    await expect(page.locator('#download-button')).toBeVisible();
    await page.locator('#download-button').click();
    await expectWarning(page);
    expect(byteRequests(server), 'nothing asked for before the answer').toEqual([]);
    const got = await download(page, page.locator('#confirmPlainHttp'));
    await expectStatus(page, HANDED_OVER);
    expect(got.name).toBe(savedName(fits.name));
    expect(summary(got.bytes)).toEqual(summary(fits.buffer));
    expect(seen.made, 'one address to save from').toHaveLength(1);
    expect(seen.made[0]).toMatch(/^blob:/);
    await expect(page.locator('#download-button')).toBeHidden();
    await expect(page.locator('#too-large-actions')).toBeHidden();
});

test('a read-back that fails, or reads other bytes, is Download Failed and never handed over; Try Again then hands it over without asking again', async ({ page, context, lanOrigin, server }) => {
    const seen = await watchPages(context);
    const file = madeUpFile('Read me back.bin', 20 * MIB + 3, 3);
    const link = await upload(page, server, lanOrigin, [file]);
    await page.goto(link);
    await expect(page.locator('#download-button')).toBeVisible();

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
    page.on('download', () => { downloads += 1; });
    let asked = false;
    for (const [what, stub] of Object.entries(stubs)) {
        await page.evaluate(() => { window.__real = { arrayBuffer: Blob.prototype.arrayBuffer, slice: Blob.prototype.slice }; });
        await page.evaluate(stub);
        await page.locator('#download-button').click();
        if (!asked) {
            await expectWarning(page);
            await page.locator('#confirmPlainHttp').click();
            asked = true;
        }
        await expectStatus(page, COULDNT_KEEP);
        await expect(page.locator('#download-button'), what).toHaveText('Try Again');
        await expect(page.locator('#download-button'), what).toBeVisible();
        await page.evaluate(() => Object.assign(Blob.prototype, window.__real));
    }
    expect(downloads, 'nothing handed over').toBe(0);
    expect(seen.made, 'no address to save from').toEqual([]);

    // Asked once on this page load, so Try Again goes straight ahead.
    const got = await download(page, page.locator('#download-button'));
    await expect(page.locator('#plainHttpModal')).toBeHidden();
    await expectStatus(page, HANDED_OVER);
    expect(summary(got.bytes)).toEqual(summary(file.buffer));
});

test('several files: each file and the ZIP are kept in memory and handed over, asked once per page load; over the limit together, no ZIP, and only the files that fit can be downloaded', async ({ page, context, lanOrigin, server }) => {
    await watchPages(context);
    const files = [madeUpFile('First of three é.bin', 3 * MIB + 1, 4), madeUpFile('Second of three.txt', 2_000, 5), madeUpFile('Third of three.bin', 17 * MIB + 7, 6)];
    const link = await upload(page, server, lanOrigin, files);

    await page.goto(link);
    await expectPlainHttp(page);
    await expect(page.locator('#bundle-file-count')).toHaveText('3');
    await expect(page.locator('#download-all-button')).toHaveText('Download All as ZIP');
    await page.locator('#toggle-file-list').click();

    // The first file asks first.
    const first = await downloadAnyway(page, page.getByTitle(`Download ${files[0].name}`, { exact: true }));
    expect(first.name).toBe(savedName(files[0].name));
    expect(summary(first.bytes)).toEqual(summary(files[0].buffer));
    await expect(page.locator('#file-progress-text-0')).toHaveText("Download handed over. Check your browser's downloads.");

    // The rest of this page load doesn't.
    const third = await download(page, page.getByTitle(`Download ${files[2].name}`, { exact: true }));
    expect(summary(third.bytes)).toEqual(summary(files[2].buffer));
    const zip = await download(page, page.locator('#download-all-button'));
    await expect(page.locator('#plainHttpModal')).toBeHidden();
    await expectStatus(page, HANDED_OVER);
    expect(zip.name).toMatch(/^dropgate-bundle-\d{8}-\d{6}\.zip$/);
    const inside = readZip(zip.bytes);
    expect(inside.map((f) => f.name)).toEqual(files.map((f) => f.name));
    for (const [i, f] of inside.entries()) expect(summary(f.bytes), f.name).toEqual(summary(files[i].buffer));

    // A reload asks again, before the ZIP as before a file.
    await page.reload();
    await page.locator('#download-all-button').click();
    await expectWarning(page);
    await page.locator('#plainHttpModal').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#plainHttpModal')).toBeHidden();
    await expect(page.locator('#download-all-button'), 'Cancel leaves the page as it was').toBeVisible();
    await expect(page.locator('#progress-container')).toBeHidden();
    await page.locator('#toggle-file-list').click();
    await page.getByTitle(`Download ${files[1].name}`, { exact: true }).click();
    await expectWarning(page);
    await page.locator('#plainHttpModal').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#plainHttpModal')).toBeHidden();
    await expect(page.locator('#file-progress-1'), 'Cancel leaves the page as it was').toBeHidden();

    // Together one byte over the limit, though the first two fit: no ZIP, and the third has no button.
    await lowerReceiveLimit(context, files[2].buffer.length - 1);
    const capped = await context.newPage();
    await capped.goto(link);
    await expectTooLarge(capped);
    await expect(capped.locator('#file-list-container')).toBeVisible();
    await capped.locator('#toggle-file-list').click();
    await expect(capped.getByTitle(`Download ${files[0].name}`, { exact: true })).toBeVisible();
    await expect(capped.getByTitle(`Download ${files[1].name}`, { exact: true })).toBeVisible();
    await expect(capped.getByTitle(`Download ${files[2].name}`, { exact: true })).toHaveCount(0);
    const second = await downloadAnyway(capped, capped.getByTitle(`Download ${files[1].name}`, { exact: true }));
    expect(summary(second.bytes)).toEqual(summary(files[1].buffer));
});

test('the address saved from is let go a minute after the hand-over, and as the page goes; Cancel and a tab closed mid-download leave nothing', async ({ page, context, lanOrigin, server }) => {
    const seen = await watchPages(context);
    const file = madeUpFile('Let go.bin', 2 * MIB, 7);
    const big = madeUpFile('Closed mid-way.bin', 60 * MIB, 8);
    const link = await upload(page, server, lanOrigin, [file]);
    const bigLink = await upload(page, server, lanOrigin, [big]);

    // Cancel on the warning: nothing asked for, nothing made.
    await page.goto(link);
    await page.locator('#download-button').click();
    await expectWarning(page);
    await page.locator('#plainHttpModal').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#plainHttpModal')).toBeHidden();
    await expect(page.locator('#download-button')).toBeVisible();
    await expect(page.locator('#download-button')).toBeFocused();
    await expect(page.locator('#status-title')).toHaveText('Ready to Download');
    expect(byteRequests(server), 'requests for its bytes').toEqual([]);
    expect(seen.made).toEqual([]);

    // A minute after the hand-over, the address is let go.
    await page.clock.install();
    await page.reload();
    await downloadAnyway(page, page.locator('#download-button'));
    await expectStatus(page, HANDED_OVER);
    expect(seen.made).toHaveLength(1);
    await page.clock.runFor(59_000);
    expect(seen.revoked, 'before the minute is up').toEqual([]);
    await page.clock.runFor(2_000);
    await expect.poll(() => seen.revoked).toEqual(seen.made);

    // As the page goes, before the minute is up.
    await page.reload();
    await downloadAnyway(page, page.locator('#download-button'));
    await expectStatus(page, HANDED_OVER);
    expect(seen.made).toHaveLength(2);
    // The page going, as the browser tells it: fired here, so the page is still there to say what it let go.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    await expect.poll(() => seen.revoked).toEqual(seen.made);

    // A tab closed part-way through: nothing handed over, and nothing kept (checked after the test).
    const other = await context.newPage();
    // Its first piece comes and the rest never do, or a fast machine has the whole file before the tab is closed.
    let asked = 0;
    await other.route('**/api/v4/objects/*/content', async (route) => {
        asked++;
        if (asked === 1) await route.continue();
    });
    await other.goto(bigLink);
    await other.locator('#download-button').click();
    await other.locator('#confirmPlainHttp').click();
    await expect(other.locator('#progress-text')).toHaveText(/^[1-9][\d.]* [KM]B \//, { timeout: 30_000 });
    await expect.poll(() => asked, { message: 'the rest asked for', timeout: 30_000 }).toBe(2);
    await other.close({ runBeforeUnload: true });
    expect(seen.made, 'nothing more made').toHaveLength(2);
});

test("a download kept in memory leaves nothing in the browser's storage, and the warning's answer lasts the page load only", async ({ page, context, lanOrigin, server }) => {
    const file = madeUpFile('Kept nowhere.bin', 1 * MIB, 10);
    const link = await upload(page, server, lanOrigin, [file]);
    await page.goto(link);
    const got = await downloadAnyway(page, page.locator('#download-button'));
    await expectStatus(page, HANDED_OVER);
    expect(summary(got.bytes)).toEqual(summary(file.buffer));
    await expectNothingStored(context, lanOrigin, 'the browser');
    // A reload asks again: the answer was in the page's memory alone.
    await page.reload();
    await page.locator('#download-button').click();
    await expectWarning(page);
});

test.describe('an unencrypted upload', () => {
    test('has no limit: asked first, the browser downloads it itself under a lease, and nothing is kept in memory', async ({ page, context, lanOrigin, server }) => {
        const seen = await watchPages(context);
        // No accent: Playwright's WebKit on Windows saves a browser download under the header's plain name, which has a ? for it.
        const file = madeUpFile('Plain and large.bin', 2 * MIB, 9);
        // Far below the file: it isn't kept in memory, so no limit applies.
        await lowerReceiveLimit(context, 1 * MIB);
        const link = await upload(page, server, lanOrigin, [file], { encrypt: false });
        await page.goto(link);
        await expect(page.locator('#file-encryption')).toHaveText('Not Encrypted');
        await expect(page.locator('#download-button')).toBeVisible();
        await expect(page.locator('#too-large-actions')).toBeHidden();

        const got = await downloadAnyway(page, page.locator('#download-button'));
        await expectStatus(page, ['Download Started', `"${file.name}" is downloading. Check your browser's downloads.`]);
        expect(got.name).toBe(savedName(file.name));
        expect(summary(got.bytes)).toEqual(summary(file.buffer));
        expect(byteRequests(server).map((r) => r.replace(/[A-Za-z0-9_-]{43}/, '<lease>').replace(/[0-9a-f-]{36}/, '<id>')))
            .toEqual(['POST /api/v4/objects/<id>/leases', 'GET /api/v4/leases/<lease>']);
        expect(seen.made, 'nothing kept in memory').toEqual([]);
    });

    test('while someone else is downloading it, says "Download Waiting", then goes on by itself', async ({ page, lanOrigin, server }) => {
        const file = madeUpFile('Wait for it.bin', 4_000, 72);
        const link = await upload(page, server, lanOrigin, [file], { encrypt: false });
        let refused = 0;
        await page.route('**/api/v4/objects/*/leases', async (route) => {
            if (refused > 0) return route.fallback();
            refused += 1;
            return route.fulfill({ status: 423, headers: { 'Retry-After': '2' }, json: { code: 'DOWNLOADS_BUSY', error: 'Someone is downloading this right now. Try again shortly.' } });
        });
        await page.goto(link);
        const downloaded = downloadAnyway(page, page.locator('#download-button'));
        await expect(page.locator('#status-title')).toHaveText('Download Waiting');
        await expect(page.locator('#status-message')).toHaveText('Someone is downloading this right now.');
        const got = await downloaded;
        expect(summary(got.bytes)).toEqual(summary(file.buffer));
        expect(refused, 'the lease refused once').toBe(1);
    });
});

test.describe('at full size', () => {
    // The server takes a file of any size.
    test.use({ serverEnv: { ...MANY_DOWNLOADS, UPLOAD_MAX_FILE_SIZE_MB: '0' } });

    // Made up as it's read, the same every time: a 1 MiB block, changed for each MiB it's in.
    const block = madeUpBytes(MIB, 10);
    const bytesAt = (start, end) => {
        const out = new Uint8Array(end - start);
        for (let i = start; i < end; i++) out[i - start] = block[i % MIB] ^ ((i / MIB) & 0xff);
        return out;
    };
    const madeUp = (name, size) => ({ name, size, read: async (start, end) => bytesAt(start, end) });

    /** Whether the file the browser saved is `size` made-up bytes, compared as it's read from disk. */
    async function expectSaved(dl, size) {
        const want = createHash('sha256');
        for (let at = 0; at < size; at += 16 * MIB) want.update(bytesAt(at, Math.min(size, at + 16 * MIB)));
        const got = createHash('sha256');
        let gotSize = 0;
        for await (const piece of fs.createReadStream(await dl.path())) {
            got.update(piece);
            gotSize += piece.length;
        }
        expect({ size: gotSize, sha256: got.digest('hex') }).toEqual({ size, sha256: want.digest('hex') });
    }

    test('1 GB less a byte, end-to-end encrypted, is kept in memory and handed over byte for byte', async ({ page, context, lanOrigin, server }) => {
        test.setTimeout(15 * 60_000);
        const size = 1_000_000_000 - 1;
        const name = 'One gigabyte less a byte.bin';
        const link = await upload(page, server, lanOrigin, [madeUp(name, size)]);
        const seen = await watchPages(context);

        await page.goto(link);
        await expect(page.locator('#file-name')).toHaveText(name);
        await expect(page.locator('#download-button')).toBeVisible();
        await page.locator('#download-button').click();
        await expectWarning(page);
        const started = page.waitForEvent('download', { timeout: 14 * 60_000 });
        await page.locator('#confirmPlainHttp').click();
        const dl = await started;
        expect(await dl.failure(), 'download failure').toBeNull();
        await expectStatus(page, HANDED_OVER);
        expect(dl.suggestedFilename()).toBe(savedName(name));
        await expectSaved(dl, size);
        expect(seen.made).toHaveLength(1);
    });

    test('2 GB, unencrypted, is downloaded by the browser itself, with no limit and nothing kept in memory', async ({ page, context, lanOrigin, server }) => {
        test.setTimeout(15 * 60_000);
        const size = 2_000_000_000;
        const name = 'Two gigabytes.bin';
        const link = await upload(page, server, lanOrigin, [madeUp(name, size)], { encrypt: false });
        const seen = await watchPages(context);

        await page.goto(link);
        await expect(page.locator('#file-encryption')).toHaveText('Not Encrypted');
        await expect(page.locator('#too-large-actions')).toBeHidden();
        await page.locator('#download-button').click();
        await expectWarning(page);
        const started = page.waitForEvent('download', { timeout: 14 * 60_000 });
        await page.locator('#confirmPlainHttp').click();
        const dl = await started;
        await expectStatus(page, ['Download Started', `"${name}" is downloading. Check your browser's downloads.`]);
        expect(await dl.failure(), 'download failure').toBeNull();
        expect(dl.suggestedFilename()).toBe(savedName(name));
        await expectSaved(dl, size);
        expect(seen.made, 'nothing kept in memory').toEqual([]);
        expect(byteRequests(server).filter((r) => r.startsWith('GET ')).map((r) => r.replace(/[A-Za-z0-9_-]{43}/, '<lease>')), 'by the browser, under its lease')
            .toEqual(['GET /api/v4/leases/<lease>']);
    });
});
