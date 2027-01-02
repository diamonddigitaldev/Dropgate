// Direct transfers between the desktop app and the web UI, each against the
// other, both ways: whichever one sends and whichever receives, the same files
// arrive, under the same names, byte for byte.
// - Several files and awkward names: the app's ZIP of them holds what a page's
//   does, and its folder the same again. Two of one name both arrive.
// - One file by itself keeps its name, and an empty one arrives empty. (The
//   home page takes no empty file, so only the app sends one.)
// - Paused from either side, each says who paused it, and the files still
//   arrive whole.
// - Cancelled from either side, each says who cancelled it.
import fs from 'node:fs';
import path from 'node:path';
import { cancel, cardOf, launched, nothingHeld, offeredBy, pause, resume, sendDirect, start, until } from '../helpers/desktop-direct.mjs';
import { downloadStatus, expect, test, uploadCards } from '../helpers/desktop.mjs';
import { madeUpFile, readZip, sparseFile, summary } from '../helpers/files.mjs';
import { download, openDirectLink, sendDirectFromHomePage, slowWrites } from '../helpers/webui.mjs';

test.use({ localStun: true, serverHeld: true, serverEnv: { RATE_LIMIT_MAX_REQUESTS: '0', UPLOAD_MAX_FILE_SIZE_MB: '0' } });

const MiB = 1024 * 1024;
/** A name as it's sent: an accent typed as a character of its own joins its letter. */
const arrives = (name) => name.normalize('NFC');
const contentsOf = (entries) => entries.map(({ name, bytes }) => ({ name, ...summary(bytes) }));
const inFolder = (dir) => fs.readdirSync(dir).map((name) => ({ name, bytes: fs.readFileSync(path.join(dir, name)) }));
const byName = (entries) => contentsOf(entries).sort((a, b) => (a.name < b.name ? -1 : 1));

/** A page takes a link's files, and gives what it downloaded. */
async function takenBy(page, link) {
    await openDirectLink(page, link);
    await expect(page.locator('#download-button')).toBeVisible({ timeout: 30_000 });
    return download(page, page.locator('#download-button'));
}

/** The app takes a page's files, and gives what's in the downloads folder now that wasn't before. */
async function takenByApp(desktop, window, link, { asZip = false } = {}) {
    const before = new Set(fs.readdirSync(desktop.downloads));
    const id = await offeredBy(window, link);
    if (asZip) await window.evaluate((one) => window.electronAPI.setTransferOptions(one, { asZip: true }), id);
    await start(window, id);
    await until(window, id, 'done');
    const fresh = fs.readdirSync(desktop.downloads).filter((name) => !before.has(name));
    expect(fresh, 'what was saved').toHaveLength(1);
    return path.join(desktop.downloads, fresh[0]);
}

test('several files with awkward names arrive the same from a page to a page, a page to the app, and the app to a page', async ({ desktop, page, otherContext }) => {
    test.setTimeout(120_000);
    const { window } = await launched(desktop);
    const names = [
        'CON.txt', 'photo\u202Egnp.exe', 'Cafe\u0301 notes.txt', '.hidden', 'Same.txt', 'same.TXT', 'Same.txt', 'party \u{1F389}.bin',
        '100% & #1; (copy) [2].txt', "it's.txt", `${'long '.repeat(40)}name.txt`,
    ];
    const files = names.map((name, i) => madeUpFile(name, 30_000 + i, 700 + i));
    const receiver = await otherContext.newPage();
    const pageZip = contentsOf(readZip((await takenBy(receiver, (await sendDirectFromHomePage(page, files)).link)).bytes));
    expect(pageZip.map(({ sha256 }) => sha256), 'every file, in order').toEqual(files.map(({ buffer }) => summary(buffer).sha256));
    expect(new Set(pageZip.map(({ name }) => name.toLowerCase())).size, 'no two of one name').toBe(names.length);

    const appZip = await takenByApp(desktop, window, (await sendDirectFromHomePage(page, files)).link, { asZip: true });
    expect(contentsOf(readZip(fs.readFileSync(appZip))), "the app's ZIP, against the page's").toEqual(pageZip);
    const folder = await takenByApp(desktop, window, (await sendDirectFromHomePage(page, files)).link);
    expect(byName(inFolder(folder)).map(({ sha256 }) => sha256).sort(), "the app's folder").toEqual(pageZip.map(({ sha256 }) => sha256).sort());

    // From the app: every one a disk can hold, and two of one name from two folders, with an empty one.
    const onDisk = files.filter(({ name }) => !['CON.txt', 'same.TXT'].includes(name));
    const empty = madeUpFile('Nothing in it é.txt', 0, 720);
    const sentFiles = [...onDisk, empty];
    const paths = sentFiles.map(({ name, buffer }, i) => {
        const dir = path.join(desktop.folder, `From ${i}`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, name), buffer);
        return path.join(dir, name);
    });
    desktop.secrets.addFiles(sentFiles);
    const fromApp = contentsOf(readZip((await takenBy(receiver, (await sendDirect(desktop, window, paths)).link)).bytes));
    const expected = new Map(pageZip.map(({ name, sha256 }) => [sha256, name]));
    expect(fromApp.map(({ sha256 }) => sha256)).toEqual(sentFiles.map(({ buffer }) => summary(buffer).sha256));
    for (const { name, sha256 } of fromApp) {
        // The two of one name are numbered by what's beside them, which isn't the same here.
        if (!/^same/i.test(name) && expected.has(sha256)) expect(name, "the app's, as a page's own").toBe(expected.get(sha256));
    }
    expect(new Set(fromApp.map(({ name }) => name.toLowerCase())).size).toBe(sentFiles.length);
});

test('one file by itself keeps its name both ways, and an empty one from the app arrives empty', async ({ desktop, server, page, otherContext }) => {
    const { window } = await launched(desktop);
    const receiver = await otherContext.newPage();
    const one = madeUpFile('Cafe\u0301 100% #1.bin', 70_000, 730);
    const empty = madeUpFile('Empty by itself é.txt', 0, 731);
    desktop.secrets.addFiles([one, empty]);
    for (const file of [one, empty]) {
        const sent = await sendDirect(desktop, window, [desktop.addFile(file)]);
        const got = await takenBy(receiver, sent.link);
        expect({ name: got.name, ...summary(got.bytes) }).toEqual({ name: arrives(file.name), ...summary(file.buffer) });
        await until(window, sent.id, 'done');
    }
    const saved = await takenByApp(desktop, window, (await sendDirectFromHomePage(page, [one])).link);
    expect({ name: path.basename(saved), ...summary(fs.readFileSync(saved)) }).toEqual({ name: arrives(one.name), ...summary(one.buffer) });
    await nothingHeld(server, 'after each');
});

test('sent by the app, a page can pause, resume and cancel it, and so can the app, each told who did', async ({ desktop, server, otherContext }) => {
    test.setTimeout(150_000);
    await slowWrites(otherContext, 200);
    const { window } = await launched(desktop);
    const file = madeUpFile('Held by each é.bin', 32 * MiB, 740);
    desktop.secrets.addFiles([file]);
    const onDisk = desktop.addFile(file);
    const begin = async () => {
        const sent = await sendDirect(desktop, window, [onDisk]);
        const receiver = await otherContext.newPage();
        await openDirectLink(receiver, sent.link);
        const downloaded = receiver.waitForEvent('download', { timeout: 0 });
        downloaded.catch(() => {});
        await receiver.locator('#download-button').click({ timeout: 30_000 });
        await expect.poll(async () => (await cardOf(window, sent.id)).percent ?? 0, { timeout: 30_000 }).toBeGreaterThan(0);
        return { ...sent, receiver, downloaded };
    };
    const whole = await begin();
    await whole.receiver.locator('#pause-button').click();
    await expect.poll(async () => (await cardOf(window, whole.id)).step).toBe('The recipient paused the transfer.');
    await expect(whole.receiver.locator('body')).toContainText('You paused the transfer.');
    await whole.receiver.locator('#resume-button').click();
    await until(window, whole.id, 'running');
    await pause(window, whole.id);
    await expect(whole.receiver.locator('body')).toContainText('The sender paused the transfer.');
    await expect.poll(async () => (await cardOf(window, whole.id)).step).toBe('You paused the transfer.');
    await resume(window, whole.id);
    await until(window, whole.id, 'done', 60_000);
    expect(summary(fs.readFileSync(await (await whole.downloaded).path()))).toEqual(summary(file.buffer));

    const theirs = await begin();
    await theirs.receiver.locator('#cancel-button').click();
    await until(window, theirs.id, 'cancelled');
    await expect(uploadCards(window).last().locator('.kit-card-status')).toHaveText('The recipient cancelled the transfer.');
    const ours = await begin();
    await cancel(window, ours.id);
    await expect(ours.receiver.locator('body')).toContainText('The sender cancelled the transfer.', { timeout: 30_000 });
    await nothingHeld(server, 'after both');
});

test('sent by a page, the app can pause, resume and cancel it, and so can the page, each told who did', async ({ desktop, server, page }) => {
    test.setTimeout(150_000);
    const { window } = await launched(desktop);
    // Big enough to be under way still, whatever the disk; its bytes are all the same, so only its size is compared.
    const big = sparseFile('Held by each, received é.bin', 1_000_000_000);
    desktop.secrets.addFiles([{ name: 'Held by each, received é.bin' }]);
    const begin = async () => {
        const { link } = await sendDirectFromHomePage(page, [big.path]);
        const id = await offeredBy(window, link);
        await start(window, id);
        await expect.poll(async () => (await cardOf(window, id)).percent ?? 0, { timeout: 30_000, intervals: [50] }).toBeGreaterThan(0);
        return id;
    };
    try {
        const whole = await begin();
        await page.locator('#pauseStandardUpload').click();
        await expect.poll(async () => (await cardOf(window, whole)).step).toBe('The sender paused the transfer.');
        await expect(page.locator('body')).toContainText('You paused the transfer.');
        await page.locator('#resumeStandardUpload').click();
        await until(window, whole, 'running');
        await pause(window, whole);
        await expect(page.locator('body')).toContainText('The recipient paused the transfer.');
        await resume(window, whole);
        await until(window, whole, 'done', 90_000);
        const [name] = fs.readdirSync(desktop.downloads);
        expect({ name, size: fs.statSync(path.join(desktop.downloads, name)).size }).toEqual({ name: 'Held by each, received é.bin', size: 1_000_000_000 });
        fs.rmSync(path.join(desktop.downloads, name));

        const theirs = await begin();
        await page.locator('#cancelP2PSend').click();
        await until(window, theirs, 'cancelled');
        await window.locator('#nav-rail').getByRole('button', { name: 'Download' }).click();
        await expect(downloadStatus(window)).toHaveText('The sender cancelled the transfer.');
        const ours = await begin();
        await cancel(window, ours);
        await expect(page.locator('body')).toContainText('The recipient cancelled the transfer.', { timeout: 30_000 });
        expect(fs.readdirSync(desktop.downloads), 'nothing half-saved').toEqual([]);
        await nothingHeld(server, 'after both');
    } finally {
        big.remove();
    }
});
