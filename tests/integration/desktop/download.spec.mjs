// Download, in the desktop app: a link pasted into its box makes a download
// that reads the link's list of files with no lease (so the server counts
// nothing) and waits, Ready, until Download; then the file is written byte for
// byte into its Save to folder (the system's Downloads unless another is
// chosen, the test's own here), under its own name, and Show in Folder shows
// it there: nothing received is ever opened. A link that isn't Dropgate's is
// refused (a direct transfer's: direct-receive.spec.mjs). Main never carries the
// file's bytes.
//
// The uploads are made by the test, with the client's own copy of core
// (helpers/hosted.mjs), end-to-end encrypted, over the test server's plain
// HTTP: the link carries its key, and the app's transfer window decrypts.
import fs from 'node:fs';
import path from 'node:path';
import { madeUpFile, summary } from '../helpers/files.mjs';
import { addLink, cardButton, downloadCard, downloadCards, downloadStatus, expect, pickFolder, test } from '../helpers/desktop.mjs';
import { leaseTakers, uploadWithCore } from '../helpers/hosted.mjs';
import { heldIn } from '../helpers/profile.mjs';

/** The server's requests as `METHOD /path`. */
const routes = (server) => server.requests().map((r) => `${r.method} ${new URL(r.url, server.baseUrl).pathname}`);

/** Upload a made-up file with core, noting its name and key as secrets the app must keep from the server. */
async function uploaded(desktop, server, name, size, seed) {
    const file = madeUpFile(name, size, seed);
    desktop.secrets.addFiles([file]);
    const { link, id } = await uploadWithCore(server, [file]);
    desktop.secrets.addLink(link);
    return { file, link, id };
}

test('a pasted link reads its list of files with no lease and waits; Download saves it byte for byte in Downloads, and Show in Folder shows it there', async ({ desktop, server }) => {
    const { file, link, id } = await uploaded(desktop, server, 'Quarterly accounts é.pdf', 300_000, 61);
    const app = await desktop.launch();
    const window = await app.window();
    const before = routes(server).length;

    await addLink(window, link);
    await expect(downloadStatus(window)).toHaveText('Ready');
    await expect(window.locator('#entry-input'), 'the box, once the link is handed over').toHaveValue('');
    await expect(window.locator('#entry-add'), 'with the box empty again').toBeDisabled();
    await expect(window.locator('#entry-input'), 'the focus Add had').toBeFocused();
    const card = downloadCard(window);
    await expect(card.locator('.kit-card-name')).toHaveText(file.name);
    await expect(card.locator('.kit-card-meta')).toHaveText(`293 KB · ${new URL(link).host} · Encrypted`);
    await expect(card.getByRole('combobox', { name: 'Save to' })).toHaveValue('default');
    await expect(card.getByRole('combobox', { name: 'Save to' }).locator('option:checked')).toHaveText('Downloads');

    // Read with no lease: the upload's details, and nothing that counts a download.
    const read = routes(server).slice(before);
    expect(read.filter((r) => r.startsWith('GET /api/v4/objects/')), 'the reads of its details').toEqual([`GET /api/v4/objects/${id}`]);
    expect(read.filter((r) => /lease/.test(r)), 'leases taken while it waits').toEqual([]);
    await window.waitForTimeout(1_000);
    await expect(downloadStatus(window), 'nothing starts by itself').toHaveText('Ready');

    await cardButton(card, 'Download').click();
    await expect(downloadStatus(window)).toHaveText('Saved to Downloads', { timeout: 30_000 });
    expect(fs.readdirSync(desktop.downloads), 'the Downloads folder').toEqual([file.name]);
    expect(summary(fs.readFileSync(path.join(desktop.downloads, file.name)))).toEqual(summary(file.buffer));
    expect(leaseTakers(server, id), 'one lease: one download, taken by its first request for the bytes').toEqual([`GET /api/v4/objects/${id}/content`]);
    expect(app.eventsOf('download-finished').map(({ status }) => status)).toEqual(['success']);

    await cardButton(card, 'Show in Folder').click();
    await expect.poll(() => app.eventsOf('shell')).toEqual([expect.objectContaining({ method: 'showItemInFolder', path: path.join(fs.realpathSync(desktop.downloads), file.name) })]);

    // Main never carried the file's bytes: no message to or from it is bigger than a snapshot.
    await app.quit();
    const [{ sizes }] = app.eventsOf('ipc-sizes');
    expect(app.eventsOf('ipc-large'), 'messages to or from main over 64 KiB').toEqual([]);
    const biggest = Math.max(...Object.values(sizes).map(({ max }) => max));
    expect(biggest, 'the biggest message main sent or got').toBeLessThan(16 * 1024);
    for (const channel of ['page → main transfer:add-download', 'main → page engine:metadata', 'main → page engine:download', 'main → utility grant-output', 'utility → main']) {
        expect(Object.keys(sizes), `${channel} was seen`).toContain(channel);
    }
});

test('a download that loses its server says how long is left, counting down; back, it goes on and is saved', async ({ desktop, server }) => {
    const { file, link } = await uploaded(desktop, server, 'Cut off é.bin', 300_000, 69);
    const app = await desktop.launch();
    const window = await app.window();
    await addLink(window, link);
    await expect(downloadStatus(window)).toHaveText('Ready');
    // The transfer window is there once it has read the link.
    let down = true;
    await (await app.transferWindow()).route('**/api/v4/objects/*/content', (route) => (down ? route.abort('connectionrefused') : route.continue()));

    await cardButton(downloadCard(window), 'Download').click();
    await expect(downloadStatus(window)).toHaveText(/^Reconnecting… [45]:\d\d left\.$/);
    await expect(downloadStatus(window)).toHaveClass(/\bkit-tone-warning\b/);
    const first = await downloadStatus(window).innerText();
    await expect(downloadStatus(window), 'the time left, counting down').not.toHaveText(first);

    down = false;
    await expect(downloadStatus(window)).toHaveText('Saved to Downloads', { timeout: 60_000 });
    expect(summary(fs.readFileSync(path.join(desktop.downloads, file.name)))).toEqual(summary(file.buffer));
});

// The transfer window opens a download's file over its own port, not main's: the open could reach the file
// service before main's grant of the folder. The grants are held back here (desktop-preload.cjs), so it always does.
test('a download saves its file even when its first open reaches the file service before the folder\'s grant', async ({ desktop, server }) => {
    const { file, link } = await uploaded(desktop, server, 'Granted late é.bin', 300_000, 66);
    desktop.grantDelayMs = 1_000;
    const app = await desktop.launch();
    const window = await app.window();
    await addLink(window, link);
    await expect(downloadStatus(window)).toHaveText('Ready');
    await cardButton(downloadCard(window), 'Download').click();
    await expect(downloadStatus(window)).toHaveText('Saved to Downloads', { timeout: 30_000 });
    expect(app.eventsOf('download-finished').map(({ status, error }) => ({ status, error })), 'how the download finished').toEqual([{ status: 'success' }]);
    expect(summary(fs.readFileSync(path.join(desktop.downloads, file.name)))).toEqual(summary(file.buffer));
});

test('a link from Dropgate 3 says so, and one that isn\'t Dropgate\'s is refused; neither makes a download', async ({ desktop, server }) => {
    const app = await desktop.launch();
    const window = await app.window();
    const id = 'f5aa7a2f-ce3a-4deb-b92f-2da74b6b9bae';
    const key = 'k'.repeat(43);
    // A Dropgate 3 file's key: standard base64, 32 bytes.
    const oldKey = `${'k'.repeat(20)}/${'k'.repeat(20)}+k=`;
    const answers = {
        "That isn't a code or a Dropgate link.": ['https://example.com/', 'not a link at all', `${server.baseUrl}/f5aa7a2f-ce3a-4deb-b92f#${key}`, `ftp://127.0.0.1/${id}`, `${server.baseUrl}/${id}#${key}%3`,
            // A direct transfer's with no key, or one cut short, and a code with a letter none has.
            `${server.baseUrl}/p2p`, `${server.baseUrl}/p2p#${key.slice(1)}`, 'ABCI-1234'],
        // A direct transfer's has its code in the path, mistyped or not, and a bundle's its ID, whole or not. A file's key may have been percent-encoded by a chat app.
        "This app can't open links from older versions of Dropgate.": [
            `${server.baseUrl}/p2p/ABCD-1234`, `${server.baseUrl}/p2p/ABCD-123`, `${server.baseUrl}/b/${id}#${key}`,
            `${server.baseUrl}/b/${id.slice(1)}#${key}`, `${server.baseUrl}/b/${id}/`, `${server.baseUrl}/b/${id}?from=chat#${key}`,
            `${server.baseUrl}/${id}#${oldKey}`, `${server.baseUrl}/${id}#${oldKey.replace('=', '%3D')}`, `${server.baseUrl}/${id}#${encodeURIComponent(oldKey)}`,
        ],
    };
    // With nothing in the box, or only spaces, there's nothing to add.
    await window.locator('#nav-rail').getByRole('button', { name: 'Download' }).click();
    const [box, add, line] = ['#entry-input', '#entry-add', '#entry-status'].map((id) => window.locator(id));
    await expect(add).toBeDisabled();
    await box.fill('  ');
    await expect(add).toBeDisabled();
    for (const [words, links] of Object.entries(answers)) {
        for (const typed of links) {
            await addLink(window, typed);
            await expect(line, typed).toHaveText(words);
            await expect(box, 'kept, to put right').toHaveValue(typed);
            await expect(box).toBeFocused();
            await expect(box).toHaveAttribute('aria-invalid', 'true');
            await box.fill('x');
            await expect(line, 'typing clears it').toHaveText('');
            await expect(box).not.toHaveAttribute('aria-invalid');
        }
    }
    await expect(downloadCards(window)).toHaveCount(0);
    expect(routes(server).filter((r) => r.startsWith('GET /api/v4/objects')), 'requests about uploads').toEqual([]);
});

test('a download\'s own folder: Choose Folder… with the system\'s picker; a name taken there becomes "name (1).ext", and nothing is replaced or asked', async ({ desktop, server }) => {
    const { file, link } = await uploaded(desktop, server, 'report.pdf', 40_000, 62);
    const chosen = path.join(desktop.root, 'Chosen Folder');
    fs.mkdirSync(chosen);
    fs.writeFileSync(path.join(chosen, 'Report.PDF'), 'mine');
    const app = await desktop.launch();
    const window = await app.window();
    await pickFolder(app, chosen);

    await addLink(window, link);
    await expect(downloadStatus(window)).toHaveText('Ready');
    const saveTo = downloadCard(window).getByRole('combobox', { name: 'Save to' });
    await saveTo.selectOption({ label: 'Choose Folder…' });
    await expect(saveTo.locator('option:checked')).toHaveText('Chosen Folder');
    expect(app.eventsOf('folder-picker'), 'the system\'s picker, asked once').toHaveLength(1);

    await cardButton(downloadCard(window), 'Download').click();
    await expect(downloadStatus(window)).toHaveText('Saved to Chosen Folder', { timeout: 30_000 });
    expect(fs.readdirSync(chosen).sort()).toEqual(['Report.PDF', 'report (1).pdf']);
    expect(fs.readFileSync(path.join(chosen, 'Report.PDF'), 'utf8'), 'the file there, untouched').toBe('mine');
    expect(summary(fs.readFileSync(path.join(chosen, 'report (1).pdf')))).toEqual(summary(file.buffer));
    expect(fs.readdirSync(desktop.downloads), 'Downloads').toEqual([]);
    // Nothing asked: no prompt came up.
    await expect(window.getByRole('alertdialog')).toHaveCount(0);

    // A folder picked and cancelled leaves Save to as it was.
    const next = await uploaded(desktop, server, 'second.bin', 1_000, 63);
    await addLink(window, next.link);
    await expect(downloadStatus(window)).toHaveText('Ready');
    await pickFolder(app, null);
    const secondSaveTo = downloadCard(window).getByRole('combobox', { name: 'Save to' });
    await secondSaveTo.selectOption({ label: 'Choose Folder…' });
    await expect(secondSaveTo).toHaveValue('default');
});

test('Save to shows the folder just chosen while it still has the focus, on a download and in Save all to', async ({ desktop, server }) => {
    const folders = ['First Folder', 'Second Folder'].map((name) => path.join(desktop.root, name));
    for (const folder of folders) fs.mkdirSync(folder);
    const app = await desktop.launch();
    const window = await app.window();
    for (const [name, seed] of [['one.bin', 65], ['two.bin', 66]]) {
        const { link } = await uploaded(desktop, server, name, 1_000, seed);
        const before = await downloadCards(window).count();
        await addLink(window, link);
        await expect(downloadCards(window)).toHaveCount(before + 1);
        await expect(downloadStatus(window)).toHaveText('Ready');
    }
    const cardSaveTo = downloadCard(window).getByRole('combobox', { name: 'Save to' });
    const saveAllTo = window.locator('#download-bulk select');
    /** From the keyboard, as a person does, so the select has the focus: its last choice is Choose Folder…. */
    const choose = async (select, folder) => {
        const asked = app.eventsOf('folder-picker').length;
        await pickFolder(app, folder);
        await select.focus();
        await window.keyboard.press('End');
        await expect.poll(() => app.eventsOf('folder-picker').length).toBe(asked + 1);
    };

    await choose(cardSaveTo, folders[0]);
    await expect(cardSaveTo.locator('option:checked')).toHaveText('First Folder');
    await expect(cardSaveTo).toBeFocused();
    // Picking none, without leaving the select, goes back to the folder it has now.
    await choose(cardSaveTo, null);
    await expect(cardSaveTo.locator('option:checked')).toHaveText('First Folder');

    await choose(saveAllTo, folders[1]);
    await expect(saveAllTo.locator('option:checked')).toHaveText('Second Folder');
    for (const card of await downloadCards(window).all()) {
        await expect(card.getByRole('combobox', { name: 'Save to' }).locator('option:checked')).toHaveText('Second Folder');
    }
});

test('a download that starts while its folder is being chosen keeps the one it had, and says so', async ({ desktop, server }) => {
    const folder = path.join(desktop.root, 'Too Late');
    fs.mkdirSync(folder);
    const { file, link } = await uploaded(desktop, server, 'one.bin', 1_000, 67);
    const app = await desktop.launch();
    const window = await app.window();
    await addLink(window, link);
    await expect(downloadStatus(window)).toHaveText('Ready');
    await pickFolder(app, folder);
    await app.app.evaluate(() => {
        globalThis.__dropgateFolderHold = new Promise((resolve) => { globalThis.__dropgateFolderRelease = resolve; });
    });
    const saveTo = downloadCard(window).getByRole('combobox', { name: 'Save to' });
    await saveTo.selectOption({ label: 'Choose Folder…' });
    await expect.poll(() => app.eventsOf('folder-picker').length).toBe(1);
    await cardButton(downloadCard(window), 'Download').click();
    await expect(downloadStatus(window)).toHaveText('Saved to Downloads', { timeout: 30_000 });

    await app.app.evaluate(() => globalThis.__dropgateFolderRelease());
    await expect(window.locator('#toast-host')).toContainText('Those downloads have started, so where they are saved stays as it was.');
    await expect(saveTo).toHaveValue('default');
    expect(fs.readdirSync(desktop.downloads)).toEqual([file.name]);
    expect(fs.readdirSync(folder)).toEqual([]);
});

test('after a download and a restart, nothing in the profile holds the link, its key, the upload\'s ID, the file\'s name, its bytes or its folder', async ({ desktop, server }) => {
    const { file, link, id } = await uploaded(desktop, server, 'Tax return, final é.pdf', 120_000, 64);
    const folder = path.join(desktop.root, 'Private Papers Folder');
    fs.mkdirSync(folder);
    const app = await desktop.launch();
    const window = await app.window();
    await pickFolder(app, folder);
    await addLink(window, link);
    await expect(downloadStatus(window)).toHaveText('Ready');
    await downloadCard(window).getByRole('combobox', { name: 'Save to' }).selectOption({ label: 'Choose Folder…' });
    await cardButton(downloadCard(window), 'Download').click();
    await expect(downloadStatus(window)).toHaveText('Saved to Private Papers Folder', { timeout: 30_000 });
    await cardButton(downloadCard(window), 'Show in Folder').click();
    await app.quit();
    const again = await desktop.launch();
    await again.window();
    await again.quit();

    expect(fs.readdirSync(folder), 'the file, where it was saved').toEqual([file.name]);
    const { hash } = new URL(link);
    const texts = [file.name, link, id, hash.slice(1), folder, path.basename(folder), path.join(folder, file.name)];
    expect(heldIn(desktop.profile, { texts, bytes: [file.buffer] }), 'what the profile holds of the download').toEqual([]);
    const partials = path.join(desktop.profile, 'Partial Downloads');
    expect(fs.existsSync(partials) ? fs.readdirSync(partials) : [], 'the partial folder').toEqual([]);
});
