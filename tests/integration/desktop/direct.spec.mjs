// Direct transfers from the desktop app, driven through its window's bridge
// (window.electronAPI) and answered by a real page of the web UI: files go from
// the transfer window to the page and back, byte for byte, with the server
// holding none of them. The app's window makes no request of its own. Closed to
// the tray, the app sends as fast as it does with its window open. Cancelled at
// any step from the moment it's started, a transfer leaves nothing: no room or
// socket on the server, no upload, and its card cancelled. With a network
// adapter chosen, none is started: WebRTC can't be held to one.
//
// Both peers are on this machine, and the server offers the tests' own STUN
// server alone, so nothing leaves it.
import fs from 'node:fs';
import path from 'node:path';
import { STAND_IN, STAND_IN_ADDRESS, expect, saved, test } from '../helpers/desktop.mjs';
import { madeUpBytes, madeUpFile, readZip, sparseFile, summary } from '../helpers/files.mjs';
import { heldIn } from '../helpers/profile.mjs';
import { download, openDirectLink, sendDirectFromHomePage, typeTheCode } from '../helpers/webui.mjs';

// Its many transfers in a row aren't what the server's rate limiter is for, and one upload is over its default size.
test.use({ localStun: true, serverHeld: true, serverEnv: { RATE_LIMIT_MAX_REQUESTS: '0', UPLOAD_MAX_FILE_SIZE_MB: '0' } });

const REFUSED = "Direct transfers can't use a chosen network adapter. Change it in Settings › Network.";

/** One transfer's card, as the window is sent it. */
const cardOf = (window, id) => window.evaluate(async (wanted) => (await window.electronAPI.listTransfers()).find((card) => card.id === wanted) ?? null, id);
const stateOf = async (window, id) => (await cardOf(window, id))?.state;
const until = (window, id, state, timeout = 30_000) => expect.poll(() => stateOf(window, id), { message: 'the state of the transfer', timeout }).toBe(state);

/** Files on disk as an upload waiting in the app, in direct mode or not. */
const addUpload = (window, paths, mode = 'direct') => window.evaluate(async ([files, how]) => {
    const { files: held } = await window.electronAPI.addFiles(files);
    const { id } = await window.electronAPI.addUpload({ files: held.map(({ handle }) => handle) });
    if (how === 'direct') await window.electronAPI.setTransferOptions(id, { mode: 'direct' });
    return id;
}, [paths, mode]);

const start = (window, id) => window.evaluate((one) => window.electronAPI.startTransfers([one]), id);
const cancel = (window, id) => window.evaluate((one) => window.electronAPI.cancelTransfer(one), id);
/** Add a direct link, which connects at once, and give its card's id. */
const addDownload = (window, link) => window.evaluate(async (one) => (await window.electronAPI.addDownload(one)).id, link);

/** Connect by a code, on the default server: the download's ID, or why it couldn't. */
async function connectByCode(window, code) {
    const { defaultServer } = await saved(window);
    return window.evaluate(([server, typed]) => window.electronAPI.connectByCode(server, typed), [defaultServer, code]);
}

/** Start a direct send of files on disk, and wait for its link and code. */
async function sendDirect(desktop, window, paths) {
    const id = await addUpload(window, paths);
    await start(window, id);
    await expect.poll(async () => (await cardOf(window, id)).share?.code ?? null, { message: 'the code to give out' }).toMatch(/^[A-HJ-NP-Z]{4}-\d{4}$/);
    const { share } = await cardOf(window, id);
    desktop.secrets.addLink(share.link);
    desktop.secrets.addCode(share.code);
    return { id, ...share };
}

/** The app, its server saved, and its window. */
async function launched(desktop) {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    return { app, window };
}

/** Nothing of a direct transfer is on the server. */
const nothingHeld = (server, what) => expect.poll(() => server.rendezvousHeld(), { message: `what the rendezvous holds: ${what}`, timeout: 10_000 }).toMatchObject({ sockets: 0, rooms: 0 });

test('files go from the app to a page and back byte for byte, with nothing of them on the server or in a log, and no request from the window', async ({ desktop, server, page, otherContext }) => {
    const files = [madeUpFile('Secret plans é.bin', 3_000_000, 90), madeUpFile('Secret notes.txt', 70_000, 91), madeUpFile('Secret empty.bin', 0, 92)];
    desktop.secrets.addFiles(files);
    const { app, window } = await launched(desktop);
    const asked = [];
    window.on('request', (request) => { if (/^(https?|wss?):/.test(request.url())) asked.push(request.url()); });
    window.on('websocket', (socket) => asked.push(socket.url()));

    // To the page, by the code typed there.
    const sent = await sendDirect(desktop, window, files.map((file) => desktop.addFile(file)));
    await typeTheCode(page, server.baseUrl, sent.code);
    await expect(page.locator('#download-button')).toBeVisible({ timeout: 30_000 });
    const got = await download(page, page.locator('#download-button'));
    expect(readZip(got.bytes).map(({ name, bytes }) => ({ name, ...summary(bytes) }))).toEqual(files.map(({ name, buffer }) => ({ name, ...summary(buffer) })));
    await until(window, sent.id, 'done');
    expect(await cardOf(window, sent.id), 'the finished send').toMatchObject({ mode: 'direct', share: null, link: null, canDelete: false });

    // And back, by the link: offered, then taken into the downloads folder. The home page takes no empty file.
    const sender = await otherContext.newPage();
    const back = files.filter(({ buffer }) => buffer.length > 0);
    const { link } = await sendDirectFromHomePage(sender, back);
    const id = await addDownload(window, link);
    expect(await cardOf(window, id)).toMatchObject({ state: 'sharing', direct: true });
    await expect.poll(async () => (await cardOf(window, id)).offered, { message: 'the files are offered', timeout: 30_000 }).toBe(true);
    expect((await cardOf(window, id)).files).toEqual(back.map(({ name, buffer }) => ({ name, size: buffer.length })));
    expect(fs.readdirSync(desktop.downloads), 'nothing is saved until they are accepted').toEqual([]);
    await start(window, id);
    await until(window, id, 'done');
    expect(await cardOf(window, id)).toMatchObject({ assurance: 'saved', canShow: true });
    const [folder] = fs.readdirSync(desktop.downloads);
    for (const { name, buffer } of back) expect(summary(fs.readFileSync(path.join(desktop.downloads, folder, name))), name).toEqual(summary(buffer));

    expect(asked, 'requests the main window made').toEqual([]);
    expect(app.eventsOf('csp'), "what a page's CSP refused").toEqual([]);
    await nothingHeld(server, 'after both');
    await app.quit();
    const secrets = [...files.map(({ name }) => name), sent.code, new URL(sent.link).hash.slice(1), new URL(link).hash.slice(1)];
    expect(heldIn(desktop.profile, { texts: secrets, bytes: files.slice(0, 2).map(({ buffer }) => buffer) }), 'what the app kept of them, its log included').toEqual([]);
});

test('a code connects the app to a page: a wrong one says why, and files offered can be declined', async ({ desktop, server, page }) => {
    const file = madeUpFile('Declined é.bin', 50_000, 93);
    const { window } = await launched(desktop);
    const { code } = await sendDirectFromHomePage(page, [file]);
    const byCode = (typed) => connectByCode(window, typed);
    const { id } = await byCode(code);
    expect(await cardOf(window, id)).toMatchObject({ state: 'sharing', offered: true, files: [{ name: file.name, size: file.buffer.length }] });
    await window.evaluate((one) => window.electronAPI.declineTransfer(one), id);
    await until(window, id, 'cancelled');
    await expect(page.locator('#shareTitle')).toHaveText(/declined/i);
    await nothingHeld(server, 'declined');
    // The sender's gone, so its code is nobody's now.
    const refused = await byCode(code);
    expect(refused.message, 'why it did not connect').toBeTruthy();
    expect(await window.evaluate(() => window.electronAPI.listTransfers()), 'no card for it').toHaveLength(1);
});

test('cancelled at each step from the moment it starts, nothing goes on: no room, no upload, and the card cancelled', async ({ desktop, server, page, otherContext }) => {
    test.setTimeout(120_000);
    const file = madeUpFile('Cancelled é.bin', 40_000_000, 94);
    desktop.secrets.addFiles([file]);
    const { window } = await launched(desktop);
    // Big enough that a second isn't enough to send it. Its bytes are never compared, so it's a sparse one.
    const name = 'Cancelled big é.bin';
    const big = sparseFile(name, 400_000_000);
    desktop.secrets.addFiles([{ name }]);
    const onDisk = big.path;

    try {
        const { defaultServer } = await saved(window);
        // In the same breath as it starts, and a little after: before core has it, while its room opens, and once it waits.
        for (const wait of [0, 5, 20, 60, 200, 1_000]) {
            for (const mode of ['direct', 'standard']) {
                const id = await addUpload(window, [onDisk], mode);
                await window.evaluate(async ([one, ms, server]) => {
                    const started = server ? window.electronAPI.startTransfers([one], true, server) : window.electronAPI.startTransfers([one]);
                    if (ms) await new Promise((resolve) => { setTimeout(resolve, ms); });
                    await Promise.all([started, window.electronAPI.cancelTransfer(one)]);
                }, [id, wait, mode === 'direct' ? null : defaultServer]);
                await expect.poll(() => stateOf(window, id), { message: `${mode}, cancelled after ${wait} ms` }).toMatch(/^(cancelled|done)$/);
                expect(await stateOf(window, id), `${mode}, cancelled after ${wait} ms`).toBe('cancelled');
            }
        }
        await nothingHeld(server, 'sends cancelled early');
        const asked = (what, path) => server.requests().filter(({ method, url }) => method === what && url === path).length;
        expect(asked('POST', '/api/v4/uploads'), 'uploads the server began').toBeGreaterThan(0);
        await expect.poll(() => asked('DELETE', '/api/v4/upload') - asked('POST', '/api/v4/uploads'), { message: 'uploads the server was told to drop, less those it began' }).toBe(0);

        // While the files go.
        const sent = await sendDirect(desktop, window, [onDisk]);
        await openDirectLink(page, sent.link);
        await expect(page.locator('#download-button')).toBeVisible({ timeout: 30_000 });
        await page.locator('#download-button').click();
        await until(window, sent.id, 'running');
        await cancel(window, sent.id);
        await until(window, sent.id, 'cancelled');

        // Receiving: as it connects, once offered, and while the files come.
        for (const step of ['connecting', 'offered', 'running']) {
            const sender = await otherContext.newPage();
            const { link } = await sendDirectFromHomePage(sender, [file]);
            const id = await addDownload(window, link);
            if (step !== 'connecting') await expect.poll(async () => (await cardOf(window, id)).offered, { timeout: 30_000 }).toBe(true);
            if (step === 'running') await start(window, id);
            await cancel(window, id);
            await until(window, id, 'cancelled');
            await sender.close();
        }
        expect(fs.readdirSync(desktop.downloads), 'nothing half-saved').toEqual([]);
        await nothingHeld(server, 'after every one');
    } finally {
        big.remove();
    }
});

test('quitting part-way tells the other device that Dropgate closed, whichever side the app is', async ({ desktop, server, page, otherContext }) => {
    test.setTimeout(120_000);
    const file = madeUpFile('Quit é.bin', 45_000_000, 97);
    desktop.secrets.addFiles([file]);

    const { app, window } = await launched(desktop);
    const sent = await sendDirect(desktop, window, [desktop.addFile(file)]);
    await openDirectLink(page, sent.link);
    await expect(page.locator('#download-button')).toBeVisible({ timeout: 30_000 });
    await page.locator('#download-button').click();
    await until(window, sent.id, 'running');
    await app.quit();
    await expect(page.locator('body')).toContainText('The sender closed Dropgate before the transfer finished.', { timeout: 30_000 });

    const again = await (await desktop.launch()).window();
    const sender = await otherContext.newPage();
    const { link } = await sendDirectFromHomePage(sender, [file]);
    const id = await addDownload(again, link);
    await expect.poll(async () => (await cardOf(again, id)).offered, { timeout: 30_000 }).toBe(true);
    await start(again, id);
    // Running from the moment it's accepted: quitting before the sender hears of that has it wait for someone else.
    await expect.poll(async () => (await cardOf(again, id)).status, { message: 'the files on their way', timeout: 30_000 }).toBe('transferring');
    await desktop.runs.at(-1).quit();
    await expect(sender.locator('body')).toContainText('The recipient closed Dropgate before the transfer finished.', { timeout: 30_000 });
    await nothingHeld(server, 'after quitting');
});

test('with a network adapter chosen, sending and receiving directly are refused, saying where to change it, before anything connects', async ({ desktop, server, page }) => {
    const file = madeUpFile('Refused é.bin', 50_000, 95);
    desktop.secrets.addFiles([file]);
    const { window } = await launched(desktop);
    const onDisk = desktop.addFile(file);
    const { code, link } = await sendDirectFromHomePage(page, [file]);
    const upgrades = () => server.requests().filter(({ url }) => new URL(url, 'http://server').pathname === '/api/v4/rendezvous').length;
    const sharing = await sendDirect(desktop, window, [onDisk]);

    // Choosing one ends what's going.
    await window.getByRole('button', { name: 'Settings', exact: true }).click();
    await window.getByRole('tab', { name: 'Network' }).click();
    await window.locator('#network-interface').selectOption({ label: `${STAND_IN} · ${STAND_IN_ADDRESS}` });
    const question = window.getByRole('alertdialog', { name: 'Change the Network Interface?' });
    await expect(question).toContainText('This stops 1 transfer. Direct transfers need a new code or link to start again.');
    expect((await cardOf(window, sharing.id)).state, 'until it is answered').toBe('sharing');
    await question.getByRole('button', { name: 'Change and Stop' }).click();
    await until(window, sharing.id, 'failed');
    expect(await cardOf(window, sharing.id)).toMatchObject({ code: 'INTERFACE_CHANGED', share: null });
    await expect(window.locator('#network-interface-help')).toHaveText(new RegExp(`^Dropgate connects only through ${STAND_IN}\\.`));

    const before = upgrades();
    const send = await addUpload(window, [onDisk]);
    await start(window, send);
    const receive = await addDownload(window, link);
    for (const id of [send, receive]) {
        await until(window, id, 'failed');
        expect(await cardOf(window, id)).toMatchObject({ message: REFUSED, code: 'DIRECT_NEEDS_ANY_INTERFACE' });
    }
    expect(await connectByCode(window, code)).toEqual({ message: REFUSED, code: 'DIRECT_NEEDS_ANY_INTERFACE' });
    expect(upgrades(), 'connections to the rendezvous since').toBe(before);

    // Through any interface, both run.
    await window.evaluate(() => window.electronAPI.setNetworkInterface(null));
    for (const id of [send, receive]) {
        await window.evaluate((one) => window.electronAPI.retryTransfer(one), id);
    }
    await start(window, send);
    await expect.poll(async () => (await cardOf(window, send)).share !== null, { message: 'the send gives its link' }).toBe(true);
    desktop.secrets.addLink((await cardOf(window, send)).share.link);
    await expect.poll(async () => (await cardOf(window, receive)).offered, { message: 'the files are offered', timeout: 30_000 }).toBe(true);
});

test("closed to the tray, the app sends as fast as with its window open", async ({ desktop, page }) => {
    test.setTimeout(240_000);
    const size = 150_000_000;
    const { app, window } = await launched(desktop);
    const big = desktop.addFile({ name: 'Speed.bin', buffer: madeUpBytes(size, 96) });
    desktop.secrets.addFiles([{ name: 'Speed.bin' }]);
    const shown = (visible) => app.app.browserWindow(window).then((win) => win.evaluate((w, show) => (show ? w.show() : w.close()), visible));

    /** How long the files take, in ms, from the page taking them to the app's card being done. */
    const timed = async (hidden) => {
        const { id, link } = await sendDirect(desktop, window, [big]);
        await openDirectLink(page, link);
        await expect(page.locator('#download-button')).toBeVisible({ timeout: 30_000 });
        if (hidden) await shown(false);
        const began = Date.now();
        await page.locator('#download-button').click();
        await expect.poll(() => stateOf(window, id), { timeout: 60_000, intervals: [50] }).toBe('done');
        const took = Date.now() - began;
        // A send left going keeps the app open in the tray.
        await shown(true);
        return took;
    };
    // Something else going keeps the app from quitting as each transfer ends with the window closed.
    const keeper = await addUpload(window, [desktop.addFile({ name: 'Keeper.bin', buffer: Buffer.from('kept') })]);
    desktop.secrets.addFiles([{ name: 'Keeper.bin' }]);
    await start(window, keeper);
    await expect.poll(async () => (await cardOf(window, keeper)).share?.link ?? null).not.toBeNull();

    await timed(false);
    const open = [];
    const closed = [];
    for (let run = 0; run < 3; run++) {
        open.push(await timed(false));
        closed.push(await timed(true));
    }
    console.log(`Direct send of ${size / 1e6} MB, in ms: window open ${open.join(', ')}; closed to the tray ${closed.join(', ')}`);
    // Throttled, a hidden page's timers run once a second: far more than the runs differ by themselves.
    expect(Math.min(...closed), 'the quickest with the window closed, against the slowest with it open').toBeLessThanOrEqual(Math.max(...open) * 1.25);
});
