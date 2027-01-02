// What the desktop app keeps of its transfers: nothing. With its log kept on
// disk (Settings > Privacy), downloads (a bundle as files into a folder
// chosen for it, a bundle as one ZIP) are logged with no file's name, no folder, no link, no
// key and no upload's ID. And after a run of uploads, a Delete, downloads
// saved and one left paused at quit, nothing anywhere in the profile holds a
// file's name, path, folder or bytes, a link, a key, an upload's ID or a
// manage token. What the person chose to save is the one exception: it's in
// the folders they chose, outside the profile. Direct transfers are searched
// for the same, with their codes and the other device's addresses, and so are
// the notifications, the tray and the window's title.
import fs from 'node:fs';
import path from 'node:path';
import {
    addDownload, cardOf, closeWindow, connectByCode, focus, launched, notifications, offeredBy, pause, sendDirect, start, trayLine, until, windowTitle,
} from '../helpers/desktop-direct.mjs';
import { madeUpFile, sparseFile } from '../helpers/files.mjs';
import { addLink, cardButton, downloadCards, expect, pickFolder, test, uploadCard, uploadCards } from '../helpers/desktop.mjs';
import { trickle, uploadWithCore } from '../helpers/hosted.mjs';
import { heldIn, secretHashedIn } from '../helpers/profile.mjs';
import { UdpRelay, relayPageConnections, relayPeerConnections } from '../helpers/relay.mjs';
import { download, openDirectLink, sendDirectFromHomePage, typeTheCode } from '../helpers/webui.mjs';

// The app's own uploads end-to-end encrypted (to an https:// address, through the test's TLS proxy), and a
// download that can be paused.
test.use({ tlsProxy: true, serverEnv: { UPLOAD_MAX_PAUSE_MINUTES: '30' } });

const partialsOf = (desktop) => path.join(desktop.profile, 'Partial Downloads');
const listing = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const advancedOptions = (window) => window.getByRole('dialog', { name: 'Advanced Options' });

/** Each upload's manage token, as the server knows it: its SHA-256, from the request that started it. */
const tokenHashes = (server) => server.requests()
    .filter(({ method, url }) => method === 'POST' && url === '/api/v4/uploads')
    .map(({ body }) => JSON.parse(body.toString('utf8')).manageTokenHash);

/** Everything secret about an upload's link: the link, its key and the upload's ID. */
const partsOf = (link) => {
    const url = new URL(link);
    return [link, url.hash.slice(1), url.pathname.slice(1)].filter(Boolean);
};

/** Settings, open at a tab. */
async function openSettings(window, tab) {
    await window.getByRole('button', { name: 'Settings', exact: true }).click();
    await window.getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
    return window.getByRole('tabpanel', { name: new RegExp(`^${tab}`) });
}

/** Upload made-up files with core, as a link to download, noting their names and key as secrets. */
async function hosted(desktop, server, files) {
    desktop.secrets.addFiles(files);
    const { link } = await uploadWithCore(server, files);
    desktop.secrets.addLink(link);
    return link;
}

/** Add a link, and give its download's card, by its place (downloadCard() is whichever is newest), once it's Ready. */
async function added(window, link) {
    const place = await downloadCards(window).count();
    await addLink(window, link);
    const card = downloadCards(window).nth(place);
    await expect(card.locator('.kit-card-status')).toHaveText('Ready');
    return card;
}

test('the log kept on disk holds the downloads, and none of their names, folders, links, keys or IDs', async ({ desktop, server }) => {
    const bundle = [madeUpFile('Logged bundle first é.pdf', 40_000, 201), madeUpFile('Logged bundle second é.txt', 30_000, 202)];
    const zipped = [madeUpFile('Logged as a ZIP é.bin', 50_000, 203), madeUpFile('Logged in the ZIP too é.bin', 20_000, 204)];
    const bundleLink = await hosted(desktop, server, bundle);
    const zipLink = await hosted(desktop, server, zipped);
    const chosen = path.join(desktop.root, 'Private Downloads Folder');
    fs.mkdirSync(chosen);

    const app = await desktop.launch();
    const window = await app.window();
    const privacy = await openSettings(window, 'Privacy');
    await privacy.getByRole('switch', { name: 'Keep log on disk for troubleshooting' }).click();
    const log = path.join(desktop.profile, 'debug.log');
    await expect.poll(() => fs.existsSync(log), { message: 'whether debug.log was written' }).toBe(true);

    // A bundle into a folder chosen for it, as files.
    await pickFolder(app, chosen);
    const first = await added(window, bundleLink);
    await first.getByRole('combobox', { name: 'Save to' }).selectOption({ label: 'Choose Folder…' });
    await expect(first.getByRole('combobox', { name: 'Save to' }).locator('option:checked')).toHaveText('Private Downloads Folder');
    await cardButton(first, 'Download').click();
    await expect(first.locator('.kit-card-status')).toHaveText('Saved to Private Downloads Folder · In Its Own Folder', { timeout: 30_000 });
    // A bundle as one ZIP, into Downloads.
    const second = await added(window, zipLink);
    await second.getByRole('button', { name: 'Advanced Options' }).click();
    await advancedOptions(window).getByRole('switch', { name: 'Save as one ZIP' }).check();
    await advancedOptions(window).getByRole('button', { name: 'Apply' }).click();
    await expect(second.locator('.kit-card-settings')).toHaveText('As One ZIP');
    await cardButton(second, 'Download').click();
    await expect(second.locator('.kit-card-status')).toHaveText('Saved to Downloads', { timeout: 30_000 });
    await cardButton(first, 'Open Folder').click();
    await cardButton(second, 'Show in Folder').click();
    await expect.poll(() => app.eventsOf('shell').length).toBe(2);

    await expect.poll(() => (fs.readFileSync(log, 'utf8').match(/Download finished: success/g) ?? []).length, { message: 'both downloads, in the log' }).toBe(2);
    const text = fs.readFileSync(log, 'utf8').toLowerCase();
    const bundleFolder = listing(chosen)[0];
    const secrets = [
        ...[...bundle, ...zipped].map((file) => file.name), ...partsOf(bundleLink), ...partsOf(zipLink),
        chosen, path.basename(chosen), path.join(chosen, bundleFolder), desktop.downloads, partialsOf(desktop),
    ];
    for (const secret of secrets) {
        for (const form of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1), secret.replaceAll('\\', '/')])) {
            expect(text, `debug.log, for ${secret}`).not.toContain(form.toLowerCase());
        }
    }
});

test('after uploads, a Delete, downloads saved and one paused at quit, nothing in the profile holds a name, path, folder, bytes, link, key, upload ID or manage token', async ({ desktop, server }) => {
    const bundle = [madeUpFile('Scanned bundle first é.pdf', 40_000, 211), madeUpFile('Scanned bundle second é.txt', 30_000, 212)];
    const paused = [madeUpFile('Scanned paused download é.bin', 200_000, 213)];
    const bundleLink = await hosted(desktop, server, bundle);
    const pausedLink = await hosted(desktop, server, paused);
    const chosen = path.join(desktop.root, 'Private Downloads Folder');
    fs.mkdirSync(chosen);

    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);

    // Two uploads, from their cards; the first deleted from its server.
    const uploads = [madeUpFile('Scanned upload kept é.bin', 30_000, 214), madeUpFile('Scanned upload deleted é.bin', 30_000, 215)];
    const links = [];
    for (const file of uploads) {
        desktop.secrets.addFiles([file]);
        await window.locator('#file-input').setInputFiles([desktop.addFile(file)]);
        await expect(uploadCard(window).locator('.kit-card-name')).toHaveText(file.name);
        await cardButton(uploadCard(window), 'Upload').click();
        await expect(uploadCard(window).locator('.kit-card-status')).toHaveText('Uploaded · End-to-End Encrypted', { timeout: 30_000 });
        links.push(await uploadCard(window).getByRole('textbox', { name: 'Link' }).inputValue());
        desktop.secrets.addLink(links.at(-1));
    }
    await cardButton(uploadCards(window).last(), 'Delete').click();
    await window.getByRole('alertdialog', { name: 'Delete This Upload?' }).getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(uploadCards(window).last().locator('.kit-card-status')).toHaveText('Deleted');

    // A bundle saved as files into a folder chosen for it.
    await pickFolder(app, chosen);
    const saved = await added(window, bundleLink);
    await saved.getByRole('combobox', { name: 'Save to' }).selectOption({ label: 'Choose Folder…' });
    await cardButton(saved, 'Download').click();
    await expect(saved.locator('.kit-card-status')).toHaveText('Saved to Private Downloads Folder · In Its Own Folder', { timeout: 30_000 });

    // And one paused as the app quits, its bytes slowed to a trickle in the transfer window: it can pause once its lease comes.
    await trickle(await app.transferWindow());
    const pausing = await added(window, pausedLink);
    await cardButton(pausing, 'Download').click();
    await cardButton(pausing, 'Pause').click();
    await expect(pausing.locator('.kit-card-status')).toHaveText(/^Paused\. Kept until /);
    expect(listing(partialsOf(desktop)), 'held open while paused').toHaveLength(1);
    await expect(downloadCards(window)).toHaveCount(2);
    await app.quit();

    expect(listing(partialsOf(desktop)), 'the partial folder, after quitting').toEqual([]);
    // The app's two uploads' manage tokens, and the test's own two (which the app never had).
    const hashes = tokenHashes(server);
    expect(hashes, "the uploads' manage tokens").toHaveLength(4);
    const texts = [
        ...[...uploads, ...bundle, ...paused].map((file) => file.name),
        ...[...links, bundleLink, pausedLink].flatMap(partsOf),
        desktop.folder, path.basename(desktop.folder), chosen, path.basename(chosen), path.join(chosen, listing(chosen)[0]),
    ];
    expect(heldIn(desktop.profile, { texts, bytes: [...uploads, ...bundle, ...paused].map((file) => file.buffer) }), 'what the profile holds').toEqual([]);
    for (const hash of hashes) expect(secretHashedIn(desktop.profile, hash), 'a manage token, in the profile').toEqual([]);
    // What the person chose to save is where they chose: the bundle, in its own folder.
    expect(listing(path.join(chosen, listing(chosen)[0]))).toEqual(bundle.map((file) => file.name).sort());
});

test.describe('direct transfers', () => {
    // Over plain HTTP, as the app's page at the other end is.
    test.use({ tlsProxy: false, localStun: true, serverHeld: true, serverEnv: { RATE_LIMIT_MAX_REQUESTS: '0' } });

    test('sent, received, declined, failed and quit part-way, with the log kept on disk: nothing in the log, the profile, a notification, the tray or the title holds a name, path, bytes, code, link or the other device\'s address', async ({ desktop, server, page, otherContext }) => {
        test.setTimeout(180_000);
        const relay = new UdpRelay();
        const big = sparseFile('Kept quit part-way é.bin', 1_500_000_000);
        try {
            // Every address the app is given for the other device is one of the relay's, whose ports are nobody else's.
            await relayPeerConnections(otherContext, relay);
            const { app, window } = await launched(desktop);
            await relayPageConnections(await app.transferWindow(), relay);
            const privacy = await openSettings(window, 'Privacy');
            await privacy.getByRole('switch', { name: 'Keep log on disk for troubleshooting' }).click();
            const log = path.join(desktop.profile, 'debug.log');
            await expect.poll(() => fs.existsSync(log), { message: 'whether debug.log was written' }).toBe(true);
            await focus(app, false);
            const titles = new Set();
            const look = async () => { titles.add(await windowTitle(app, window)); };

            const files = ['sent', 'by a link', 'by a code', 'declined', 'failed'].map((what, i) => madeUpFile(`Kept ${what} é.bin`, 200_000 + i, 230 + i));
            const [sentFile, linkFile, codeFile, declinedFile, failedFile] = files;
            desktop.secrets.addFiles([...files, { name: 'Kept quit part-way é.bin' }]);
            const links = [];
            const codes = [];
            const note = ({ link, code }) => {
                links.push(link);
                if (code) codes.push(code);
                return link;
            };
            const other = await otherContext.newPage();

            // Sent, after someone typed a code that isn't its own.
            const sent = await sendDirect(desktop, window, [desktop.addFile(sentFile)]);
            note(sent);
            const wrong = `${sent.code.slice(0, 5)}${String((Number(sent.code.slice(5)) + 1) % 10_000).padStart(4, '0')}`;
            await typeTheCode(other, server.baseUrl, wrong);
            await expect.poll(async () => (await cardOf(window, sent.id)).share?.code ?? sent.code, { message: 'a new code, the last one spent', timeout: 30_000 }).not.toBe(sent.code);
            codes.push((await cardOf(window, sent.id)).share.code);
            desktop.secrets.addCode(codes.at(-1));
            await openDirectLink(other, sent.link);
            await look();
            await download(other, other.locator('#download-button'));
            await until(window, sent.id, 'done');

            // Received by a link, and by a code; declined; and failed, as its sender went before it was accepted.
            const received = await offeredBy(window, note(await sendDirectFromHomePage(other, [linkFile])));
            await start(window, received);
            await until(window, received, 'done');
            const byCode = await sendDirectFromHomePage(other, [codeFile]);
            note(byCode);
            const { id: coded } = await connectByCode(window, byCode.code);
            await start(window, coded);
            await until(window, coded, 'done');
            const declined = await offeredBy(window, note(await sendDirectFromHomePage(other, [declinedFile])));
            await window.evaluate((id) => window.electronAPI.declineTransfer(id), declined);
            await until(window, declined, 'cancelled');
            const gone = await sendDirectFromHomePage(other, [failedFile]);
            note(gone);
            await other.close();
            const failed = await addDownload(window, gone.link);
            await until(window, failed, 'failed', 60_000);

            // And one on its way, paused in the tray, as the app quits.
            const last = await otherContext.newPage();
            const quitting = await offeredBy(window, note(await sendDirectFromHomePage(last, [big.path])));
            await start(window, quitting);
            await expect.poll(async () => (await cardOf(window, quitting)).status, { timeout: 30_000 }).toBe('transferring');
            await look();
            await pause(window, quitting);
            await until(window, quitting, 'paused');
            await look();
            await closeWindow(app, window);
            await expect.poll(() => trayLine(app)).toBe('1 Paused');
            const logged = () => (fs.readFileSync(log, 'utf8').match(/Direct (upload|download) finished: \w+/g) ?? []);
            await expect.poll(logged, { message: 'each, in the log' }).toEqual([
                'Direct upload finished: success', 'Direct download finished: success', 'Direct download finished: success', 'Direct download finished: cancelled', 'Direct download finished: error',
            ]);
            await app.quit();

            expect(relay.fronts.length, "the other device's addresses").toBeGreaterThan(0);
            expect(relay.stats.forwarded, 'packets through them').toBeGreaterThan(0);
            const addresses = [...new Set(relay.fronts.flatMap(({ address, port }) => [`${address}:${port}`, `${address} ${port}`, ...(/^127\.|^::1$/.test(address) ? [] : [address])]))];
            const names = [...files.map(({ name }) => name), 'Kept quit part-way é.bin'];
            const places = [desktop.folder, path.basename(desktop.folder), big.dir, desktop.downloads, partialsOf(desktop)];
            const secrets = [...names, ...places, ...codes, ...codes.map((code) => code.replace('-', '')), ...links.flatMap((link) => [link, new URL(link).hash.slice(1)]), ...addresses];
            // The log is in the profile, and searched with it.
            expect(heldIn(desktop.profile, { texts: secrets, bytes: files.map(({ buffer }) => buffer) }), 'what the profile holds').toEqual([]);

            const trays = app.eventsOf('tray').map(({ tooltip, labels }) => [tooltip, ...labels].join('\n'));
            const told = notifications(app).map(({ title, body }) => `${title}\n${body}`);
            expect(trays.length, 'what the tray said').toBeGreaterThan(0);
            expect(told.length, 'what the notifications said').toBeGreaterThanOrEqual(5);
            expect([...titles].join('\n'), 'the titles').toMatch(/Receiving|Paused/);
            const shown = [...trays, ...told, ...titles].join('\n').toLowerCase();
            for (const secret of [...secrets, new URL(server.baseUrl).host]) expect(shown, `what was shown, for ${secret}`).not.toContain(secret.toLowerCase());
        } finally {
            big.remove();
            await relay.close();
        }
    });
});
