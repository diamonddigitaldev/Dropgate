// Parity: "Share with Dropgate". Windows' context menu launches the desktop app
// with a file's path and --upload. The app uploads the file with the saved
// settings, copies the link to the clipboard and says so in a notification,
// without opening its main window, then quits. If the app is already open, the
// new launch hands the file to it instead.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { holdsPlaintext, madeUpFile, readZip, summary } from '../helpers/files.mjs';
import { expect, securityWarning, test, uploadLink, uploadsStarted, uploadStatus } from '../helpers/desktop.mjs';
import { download } from '../helpers/webui.mjs';

// Big enough for two 5 MiB chunks.
const SIZE = 6_000_000;
const THIRTY_MINUTES = 30 * 60 * 1000;

/** Set the app up as a person would first: the test's server and a file lifetime of 30 minutes. */
async function setUpAndQuit(desktop) {
    const app = await desktop.launch();
    await desktop.setUp(await app.window(), { lifetime: { value: 30, unit: 'minutes' } });
    await app.quit();
}

/**
 * What a run of the app copied and showed while sharing a file, checked the
 * same way whichever way it was shared, and the link it copied.
 * @param {import('../helpers/desktop.mjs').DesktopApp} app
 * @param {string | string[]} file - The shared file's full path, or every shared file's.
 */
function expectLinkCopied(app, file) {
    const copied = app.eventsOf('clipboard');
    expect(copied.map((e) => e.text), 'what the app copied to the clipboard').toHaveLength(1);
    const [{ text: link, at }] = copied;

    // The link is copied only once the upload has succeeded.
    const finished = app.eventsOf('upload-finished');
    expect(finished.map(({ status, error }) => ({ status, error })), 'how the upload finished').toEqual([{ status: 'success' }]);
    expect(at, 'when the link was copied, next to when the upload finished').toBeGreaterThanOrEqual(finished[0].at);

    // The link holds the key, so it's copied marked to stay out of the clipboard's history and sync.
    expect(copied[0].types, 'the formats the link was copied with').toEqual(expect.arrayContaining(['text/plain', ...PRIVATE_FORMATS]));

    // Notifications say how many files, never which, nor where they are.
    const notifications = app.eventsOf('notification');
    for (const { title, body } of notifications) {
        for (const shared of [].concat(file)) {
            for (const what of [shared, path.dirname(shared), path.basename(shared)]) {
                expect(`${title}\n${body}`, 'a notification').not.toContain(what);
            }
        }
    }
    return { link, notifications };
}

/** The formats that keep a copied link out of the clipboard's history and sync, on this OS. */
const PRIVATE_FORMATS = ({
    win32: ['CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard', 'ExcludeClipboardContentFromMonitorProcessing'],
    linux: ['x-kde-passwordManagerHint'],
}[process.platform] ?? []).map((format) => `electron application/osclipboard;format="${format}"`);

/** Hand the running app a file to share, as Electron does from a second launch, but at once: a launch can take longer than a slow copy. */
async function handOver(app, file) {
    await app.app.evaluate(({ app: running }, argv) => { running.emit('second-instance', {}, argv, '', {}); }, [process.execPath, file, '--upload']);
}

/** The text on Windows' clipboard, read by another program, as pasting it would. */
function clipboardText() {
    return execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8', timeout: 30_000 }).trim();
}

/** Open a bundle's link as someone receiving it would, and download all of it as a ZIP. */
async function receiveBundle(page, desktop, link, files) {
    await page.goto(desktop.receivingUrl(link));
    await expect(page.locator('#bundle-file-count')).toHaveText(String(files.length));
    await expect(page.locator('#bundle-encryption')).toHaveText(/end-to-end encrypted/i);
    const zip = await download(page, page.locator('#download-all-button'));
    await expect(page.locator('#status-title')).toHaveText(/download complete/i);
    const entries = readZip(zip.bytes);
    expect(entries.map((e) => e.name).sort()).toEqual(files.map((f) => f.name).sort());
    for (const file of files) {
        expect(summary(entries.find((e) => e.name === file.name).bytes), `${file.name} in the ZIP`).toEqual(summary(file.buffer));
    }
}

/** Open a link as someone receiving it would, and download the one file it gives. */
async function receive(page, desktop, link, file, { encrypted }) {
    await page.goto(desktop.receivingUrl(link));
    await expect(page.locator('#file-name')).toHaveText(file.name);
    await expect(page.locator('#file-encryption')).toHaveText(encrypted ? /end-to-end encrypted/i : /^not encrypted$/i);
    const got = await download(page, page.locator('#download-button'));
    await expect(page.locator('#status-title')).toHaveText(/download complete/i);
    expect(got.name).toBe(file.name);
    expect(summary(got.bytes)).toEqual(summary(file.buffer));
}

test.describe('on a server with HTTPS', () => {
    test.use({ tlsProxy: true });

    test('Share with Dropgate uploads a file end-to-end encrypted without opening a window, copies its link, says so, and quits', async ({ desktop, server, secrets, page }) => {
        const file = madeUpFile('ünïcode report.bin', SIZE, 21);
        secrets.addFiles([file]);
        await setUpAndQuit(desktop);

        const shared = desktop.addFile(file);
        const app = await desktop.share(shared);
        expect(await app.exited(), "the app's exit code").toBe(0);

        const { link, notifications } = expectLinkCopied(app, shared);
        expect(link, 'the link').toMatch(new RegExp(`^${desktop.serverUrl}/[^/#?]+#.+`));
        secrets.addLink(link);
        expect(notifications.at(-1), 'the last notification').toMatchObject({ title: expect.stringMatching(/success/i), body: expect.stringMatching(/copied/i) });
        expect(app.eventsOf('window').filter((w) => w.session === 'ui'), 'windows the app opened, beside its transfer window').toHaveLength(0);
        expect(app.eventsOf('window-shown'), 'windows shown').toEqual([]);

        expect(uploadsStarted(server).map(({ encrypted, lifetimeMs }) => ({ encrypted, lifetimeMs })),
            'the upload the server was asked to start').toEqual([{ encrypted: true, lifetimeMs: THIRTY_MINUTES }]);
        const stored = server.storedFiles();
        expect(stored, 'files the server holds').toHaveLength(1);
        const onDisk = fs.readFileSync(path.join(server.uploadsDir, stored[0]));
        expect(holdsPlaintext(onDisk, file.buffer), 'the stored file holds plaintext').toBe(false);
        expect(onDisk.includes(Buffer.from(file.name)), 'the stored file holds the file name').toBe(false);

        await receive(page, desktop, link, file, { encrypted: true });
    });

    test('Share with Dropgate while the app is open hands the file to the open app, which uploads it and shows its link', async ({ desktop, server, secrets, page }) => {
        const file = madeUpFile('Minutes of the meeting.bin', SIZE, 22);
        secrets.addFiles([file]);
        const app = await desktop.launch();
        const window = await app.window();
        await desktop.setUp(window, { lifetime: { value: 30, unit: 'minutes' } });

        const shared = desktop.addFile(file);
        expect(await desktop.launchAgain(shared, '--upload'), "the second launch's exit code").toBe(0);

        await expect(uploadStatus(window)).toHaveText(/^Uploaded · /, { timeout: 30_000 });
        const { link } = expectLinkCopied(app, shared);
        await expect(uploadLink(window), 'the link the open app shows').toHaveValue(link);
        if (desktop.real) {
            // In CI the clipboard is real, and read back once the copy has finished, which can be just
            // after the window says it's done. It's checked here, where the app stays open: an app that
            // quits straight after copying can quit before the read-back finishes.
            await expect.poll(() => app.eventsOf('clipboard-read-back').map((e) => e.text ?? e.error),
                { message: 'what the clipboard held afterwards' }).toEqual([link]);
        }
        secrets.addLink(link);
        expect(app.running, 'whether the app is still open').toBe(true);
        expect(app.eventsOf('window').filter((w) => w.session === 'ui'), 'windows the app opened, beside its transfer window: the main one').toHaveLength(1);
        expect(uploadsStarted(server).map(({ encrypted, lifetimeMs }) => ({ encrypted, lifetimeMs })),
            'the upload the server was asked to start').toEqual([{ encrypted: true, lifetimeMs: THIRTY_MINUTES }]);

        await receive(page, desktop, link, file, { encrypted: true });
    });

    // With no window, the app quits as the upload ends, in the same moment it copies the link.
    test('Share with Dropgate quits only once its link is on the clipboard, however slow that is', async ({ desktop, secrets }) => {
        const file = madeUpFile('Slow copy é.bin', SIZE, 27);
        secrets.addFiles([file]);
        await setUpAndQuit(desktop);

        desktop.copyDelayMs = 2_000;
        const shared = desktop.addFile(file);
        const app = await desktop.share(shared);
        expect(await app.exited(), "the app's exit code").toBe(0);
        const { link } = expectLinkCopied(app, shared);
        secrets.addLink(link);
        expect(app.eventsOf('clipboard-written').map(({ error }) => error ?? 'finished'), 'the copy, by the time the app had quit').toEqual(['finished']);
        // On Windows, what's copied stays once the app has gone, so where the clipboard is real, it's there to paste.
        if (desktop.real && process.platform === 'win32') expect(clipboardText() === link, 'whether the clipboard holds the link once the app has quit').toBe(true);
    });

    test('Share with Dropgate quits even if the clipboard never takes its link, after waiting 5 seconds', async ({ desktop, secrets }) => {
        const file = madeUpFile('Stuck copy é.bin', SIZE, 28);
        secrets.addFiles([file]);
        await setUpAndQuit(desktop);

        desktop.copyDelayMs = 'never';
        const shared = desktop.addFile(file);
        const app = await desktop.share(shared);
        expect(await app.exited(), "the app's exit code").toBe(0);
        const { link, notifications } = expectLinkCopied(app, shared);
        secrets.addLink(link);
        expect(app.eventsOf('clipboard-written'), 'copies that finished').toEqual([]);
        expect(notifications.at(-1), 'the last notification').toMatchObject({ title: 'Upload Successful', body: "The link couldn't be copied." });
        const [{ at: copied }] = app.eventsOf('clipboard');
        const waited = app.eventsOf('exit').at(-1).at - copied;
        expect(waited, 'how long the app waited for the copy, in ms').toBeGreaterThan(4_000);
        expect(waited, 'how long the app waited for the copy, in ms').toBeLessThan(10_000);
    });

    test('a file shared while the app waits to quit for the last link to be copied is uploaded too', async ({ desktop, secrets }) => {
        const files = [madeUpFile('First é.bin', 40_000, 29), madeUpFile('Second é.bin', 40_000, 30)];
        secrets.addFiles(files);
        await setUpAndQuit(desktop);

        desktop.copyDelayMs = 3_000;
        const [first, second] = files.map((file) => desktop.addFile(file));
        const app = await desktop.share(first);
        await expect.poll(() => app.eventsOf('clipboard').length, { message: 'links copied', timeout: 30_000 }).toBe(1);
        await handOver(app, second);
        expect(await app.exited(), "the app's exit code").toBe(0);

        const links = app.eventsOf('clipboard').map(({ text }) => text);
        for (const link of links) secrets.addLink(link);
        expect(new Set(links).size, 'links copied').toBe(2);
        expect(app.eventsOf('upload-finished').map(({ status }) => status), 'how the uploads finished').toEqual(['success', 'success']);
        expect(app.eventsOf('clipboard-written'), 'copies finished by the time the app had quit').toHaveLength(2);
    });

    // One launch with every file selected, as a file manager's (or a script's) is: a single hand-off,
    // with no timing in it. Windows' own right-click entry starts one launch per file, which the app
    // gathers for 500 ms; that part is v3's, and isn't tested on its timing.
    test('Share with Dropgate on several files at once uploads them as one bundle, copies its one link, and quits', async ({ desktop, server, secrets, page }) => {
        const files = [madeUpFile('Q3 figures.bin', 40_000, 23), madeUpFile('ünïcode memo.bin', 6_000_000, 24), madeUpFile('notes.bin', 3_000, 25)];
        secrets.addFiles(files);
        await setUpAndQuit(desktop);

        const shared = files.map((file) => desktop.addFile(file));
        const app = await desktop.launch(...shared, '--upload');
        expect(await app.exited(), "the app's exit code").toBe(0);

        const { link, notifications } = expectLinkCopied(app, shared);
        secrets.addLink(link);
        expect(notifications.map((n) => n.body), "the notifications' bodies").toEqual(expect.arrayContaining(['Preparing 3 files…', 'Uploading 3 files…']));
        expect(app.eventsOf('window').filter((w) => w.session === 'ui'), 'windows the app opened, beside its transfer window').toHaveLength(0);
        // One encrypted upload of them all, which tells the server nothing of how many files it holds.
        expect(uploadsStarted(server).map((body) => Object.keys(body).sort()), 'the uploads the server was asked to start')
            .toEqual([['encrypted', 'header', 'lifetimeMs', 'manageTokenHash', 'maxDownloads', 'meta', 'size']]);
        expect(uploadsStarted(server)[0].encrypted).toBe(true);

        await receiveBundle(page, desktop, link, files);
    });

    // A share's launch starts the file service a moment before its upload, and the transfer window's first
    // read comes over its own port, not main's: it could arrive before main's grant for the file, and was
    // refused, so the upload failed ("A file couldn't be read.") and the app quit with no link. The grants
    // are held back here (desktop-preload.cjs), so the read always comes first.
    test('Share with Dropgate on several files uploads them even when the first read reaches the file service before their grants', async ({ desktop, server, secrets, page }) => {
        const files = [madeUpFile('Early one.bin', 40_000, 28), madeUpFile('ünïcode early two.bin', 6_000_000, 29)];
        secrets.addFiles(files);
        await setUpAndQuit(desktop);

        const shared = files.map((file) => desktop.addFile(file));
        desktop.grantDelayMs = 1_000;
        const app = await desktop.launch(...shared, '--upload');
        expect(await app.exited(), "the app's exit code").toBe(0);

        expect(app.eventsOf('upload-finished').map(({ status, error }) => ({ status, error })), 'how the upload finished').toEqual([{ status: 'success' }]);
        const { link } = expectLinkCopied(app, shared);
        secrets.addLink(link);
        expect(uploadsStarted(server), 'the uploads the server was asked to start').toHaveLength(1);

        await receiveBundle(page, desktop, link, files);
    });

    test('Share with Dropgate on several files while the app is open hands them all to it as one bundle', async ({ desktop, server, secrets, page }) => {
        const files = [madeUpFile('first.bin', 30_000, 26), madeUpFile('second.bin', 31_000, 27)];
        secrets.addFiles(files);
        const app = await desktop.launch();
        const window = await app.window();
        await desktop.setUp(window, { lifetime: { value: 30, unit: 'minutes' } });

        const shared = files.map((file) => desktop.addFile(file));
        expect(await desktop.launchAgain(...shared, '--upload'), "the second launch's exit code").toBe(0);

        await expect(uploadStatus(window)).toHaveText(/^Uploaded · /, { timeout: 30_000 });
        const { link } = expectLinkCopied(app, shared);
        await expect(uploadLink(window), 'the link the open app shows').toHaveValue(link);
        secrets.addLink(link);
        expect(app.eventsOf('window').filter((w) => w.session === 'ui'), 'windows the app opened, beside its transfer window: the main one').toHaveLength(1);
        // One encrypted upload of them all, which tells the server nothing of how many files it holds.
        expect(uploadsStarted(server).map((body) => Object.keys(body).sort()), 'the uploads the server was asked to start')
            .toEqual([['encrypted', 'header', 'lifetimeMs', 'manageTokenHash', 'maxDownloads', 'meta', 'size']]);
        expect(uploadsStarted(server)[0].encrypted).toBe(true);

        await receiveBundle(page, desktop, link, files);
    });
});

test.describe('on a server without end-to-end encryption', () => {
    test.use({ serverEnv: { UPLOAD_ENABLE_E2EE: 'false' } });

    test('Share with Dropgate warns that the upload will not be encrypted, then uploads the file once told to, copies its link, and quits', async ({ desktop, server, secrets, page }) => {
        const file = madeUpFile('Holiday plans é.bin', SIZE, 23);
        secrets.addFiles([file], { storedByServer: true });
        await setUpAndQuit(desktop);

        const shared = desktop.addFile(file);
        const app = await desktop.share(shared);
        const window = await app.window();
        await expect(securityWarning(window).locator('#kit-dialog-body')).toHaveText(`${new URL(desktop.serverUrl).host} doesn't support end-to-end encryption.`);
        await expect.poll(() => app.eventsOf('window-shown').length, { message: 'windows shown for the warning' }).toBe(1);
        expect(app.eventsOf('window').filter((w) => w.session === 'ui'), 'windows the app opened, beside its transfer window: the main one, to ask').toHaveLength(1);
        await securityWarning(window).getByRole('button', { name: 'Upload Anyway' }).click();
        expect(await app.exited(), "the app's exit code").toBe(0);

        const { link, notifications } = expectLinkCopied(app, shared);
        expect(link, 'the link').toMatch(new RegExp(`^${desktop.serverUrl}/[^/#?]+$`));
        expect(notifications.at(-1), 'the last notification').toMatchObject({ title: expect.stringMatching(/success/i), body: expect.stringMatching(/copied/i) });
        expect(uploadsStarted(server).map(({ encrypted, lifetimeMs }) => ({ encrypted, lifetimeMs })),
            'the upload the server was asked to start').toEqual([{ encrypted: false, lifetimeMs: THIRTY_MINUTES }]);

        await receive(page, desktop, link, file, { encrypted: false });
    });

    // The window opened to ask closes as the first upload ends, which mustn't quit the app before its link is copied.
    test('a file shared while the app waits for the last link to be copied is uploaded too, once the window that asked has closed', async ({ desktop, secrets }) => {
        const files = [madeUpFile('Asked é.bin', 40_000, 31), madeUpFile('Asked again é.bin', 40_000, 32)];
        secrets.addFiles(files, { storedByServer: true });
        await setUpAndQuit(desktop);

        desktop.copyDelayMs = 3_000;
        const [first, second] = files.map((file) => desktop.addFile(file));
        const app = await desktop.share(first);
        const asking = await app.window();
        const closed = asking.waitForEvent('close');
        await securityWarning(asking).getByRole('button', { name: 'Upload Anyway' }).click();
        await closed;
        // The page goes a moment before the app has dealt with its window closing, which is what could quit it.
        await app.app.evaluate(() => new Promise((resolve) => { setTimeout(resolve, 500); }));
        expect(app.eventsOf('clipboard'), 'links copied').toHaveLength(1);
        await handOver(app, second);
        await expect.poll(() => app.eventsOf('window').filter((w) => w.session === 'ui').length, { message: 'windows opened to ask', timeout: 15_000 }).toBe(2);
        await securityWarning(await app.window()).getByRole('button', { name: 'Upload Anyway' }).click();
        expect(await app.exited(), "the app's exit code").toBe(0);

        expect(app.eventsOf('upload-finished').map(({ status }) => status), 'how the uploads finished').toEqual(['success', 'success']);
        expect(new Set(app.eventsOf('clipboard').map(({ text }) => text)).size, 'links copied').toBe(2);
        expect(app.eventsOf('clipboard-written'), 'copies finished by the time the app had quit').toHaveLength(2);
    });
});
