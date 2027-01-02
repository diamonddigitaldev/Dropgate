// Where direct transfers meet the rest of the desktop app, with pages of the
// web UI at the other end.
// - With every place taken, a direct one still goes, and the queued wait for
//   it: paused, it gives its place up, and resumed it takes none from another.
// - Both devices pausing and resuming in the same moment agree on how it
//   stands, and so does a resume made as the pause's limit runs out.
// - The connection cut while it's paused, as it's accepted and as it finishes:
//   brought back, the files arrive byte for byte.
// - A network adapter chosen, or the app quit, with one at each of its steps:
//   every one ends, each other device is told, and nothing stays behind.
// - A card removed while its notification waits: a click still opens the window.
// - A code cancelled, or stopped by an adapter chosen, in the moment its files
//   are offered: no card is made, and its sender is told.
import fs from 'node:fs';
import path from 'node:path';
import {
    addDownload, addUpload, cancel, cardOf, clickNotification, closeWindow, connectByCode, focus, launched, nothingHeld, notifications, offeredBy, pause, resume, sendDirect,
    start, stateOf, trayLine, until, windowShown, windowTitle,
} from '../helpers/desktop-direct.mjs';
import { STAND_IN, expect, holdChunks, saved, test, transfersIn } from '../helpers/desktop.mjs';
import { madeUpFile, sparseFile, summary } from '../helpers/files.mjs';
import { UdpRelay, relayPageConnections, relayPeerConnections } from '../helpers/relay.mjs';
import { openDirectLink, sendDirectFromHomePage, slowWrites } from '../helpers/webui.mjs';

test.use({ localStun: true, serverHeld: true, serverEnv: { RATE_LIMIT_MAX_REQUESTS: '0', UPLOAD_MAX_FILE_SIZE_MB: '0' } });

const MiB = 1024 * 1024;
const listing = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

/** The only file under a folder, its own folder or not. */
const savedFile = (dir) => {
    const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    expect(files, 'files saved').toHaveLength(1);
    return fs.readFileSync(path.join(files[0].parentPath, files[0].name));
};

/** A page that opens a link and waits for its files to be offered. */
async function offeredOn(page, link) {
    await openDirectLink(page, link);
    await expect(page.locator('#download-button')).toBeVisible({ timeout: 30_000 });
}

/** A page that takes a link's files, and what it has downloaded once it has. */
async function takenBy(page, link) {
    await offeredOn(page, link);
    const downloaded = page.waitForEvent('download', { timeout: 0 });
    downloaded.catch(() => {});
    await page.locator('#download-button').click();
    return async () => {
        const got = await downloaded;
        expect(await got.failure(), 'the download').toBeNull();
        return fs.readFileSync(await got.path());
    };
}

const moving = (window, id) => expect.poll(async () => (await cardOf(window, id)).percent ?? 0, { message: 'how far it has got', timeout: 30_000 }).toBeGreaterThan(0);
const pausedBy = (window, id, who) => expect.poll(async () => (await cardOf(window, id)).pausedBy, { message: 'who holds it' }).toBe(who);

test('with every place taken, a direct transfer goes at once, the queued wait for it, and a pause gives its place up', async ({ desktop, otherContext }) => {
    test.setTimeout(120_000);
    await slowWrites(otherContext, 200);
    const { app, window } = await launched(desktop);
    const chunks = await holdChunks(await app.transferWindow());
    const hosted = [];
    for (let i = 1; i <= 4; i++) {
        const file = madeUpFile(`Hosted ${i} é.bin`, 12_000_000, 600 + i);
        desktop.secrets.addFiles([file]);
        hosted.push(await addUpload(window, [desktop.addFile(file)], 'standard'));
    }
    const { defaultServer } = await saved(window);
    await window.evaluate(([ids, server]) => window.electronAPI.startTransfers(ids, true, server), [hosted, defaultServer]);
    const states = async (ids) => {
        const listed = new Map((await transfersIn(window)).map((card) => [card.id, card.state]));
        return ids.map((id) => listed.get(id));
    };
    const all = (id) => states([...hosted, id]);
    await expect.poll(() => states(hosted), { message: 'three uploads run, one waits' }).toEqual(['running', 'running', 'running', 'queued']);

    const file = madeUpFile('Direct beside them é.bin', 40 * MiB, 605);
    desktop.secrets.addFiles([file]);
    const sent = await sendDirect(desktop, window, [desktop.addFile(file)]);
    expect(await all(sent.id), 'a direct one waiting takes no place').toEqual(['running', 'running', 'running', 'queued', 'sharing']);
    const receiver = await otherContext.newPage();
    const got = await takenBy(receiver, sent.link);
    await expect.poll(() => all(sent.id), { message: 'it runs, with every place taken' }).toEqual(['running', 'running', 'running', 'queued', 'running']);
    await moving(window, sent.id);
    await expect.poll(() => windowTitle(app, window)).toBe('Dropgate Client · 3 Uploading · 1 Sending · 1 Queued');

    // An upload's place, freed, is the direct one's now: the fourth still waits.
    await cancel(window, hosted[0]);
    await expect.poll(() => all(sent.id)).toEqual(['cancelled', 'running', 'running', 'queued', 'running']);
    await window.waitForTimeout(500);
    expect(await all(sent.id)).toEqual(['cancelled', 'running', 'running', 'queued', 'running']);

    // Paused, it gives its place up; resumed with none free, it runs at once.
    await pause(window, sent.id);
    await expect.poll(() => all(sent.id)).toEqual(['cancelled', 'running', 'running', 'running', 'paused']);
    await expect.poll(() => windowTitle(app, window)).toBe('Dropgate Client · 3 Uploading · 1 Paused');
    await resume(window, sent.id);
    await expect.poll(() => all(sent.id)).toEqual(['cancelled', 'running', 'running', 'running', 'running']);

    await until(window, sent.id, 'done', 60_000);
    expect(summary(await got())).toEqual(summary(file.buffer));
    expect(await states(hosted), 'the uploads, untouched by its end').toEqual(['cancelled', 'running', 'running', 'running']);
    chunks.release();
    await expect.poll(() => states(hosted), { timeout: 30_000 }).toEqual(['cancelled', 'done', 'done', 'done']);
    for (const { link } of await transfersIn(window)) if (link) desktop.secrets.addLink(link);
});

test('paused and resumed by both devices in the same moment, sent or received, both agree, and the files arrive whole', async ({ desktop, page, otherContext }) => {
    test.setTimeout(150_000);
    await slowWrites(otherContext, 200);
    const { window } = await launched(desktop);
    const file = madeUpFile('Both at once é.bin', 48 * MiB, 610);
    desktop.secrets.addFiles([file]);
    const onDisk = desktop.addFile(file);

    const sent = await sendDirect(desktop, window, [onDisk]);
    const receiver = await otherContext.newPage();
    const got = await takenBy(receiver, sent.link);
    await moving(window, sent.id);
    for (let round = 0; round < 3; round++) {
        await Promise.all([pause(window, sent.id), receiver.locator('#pause-button').click()]);
        await pausedBy(window, sent.id, 'both');
        await expect(receiver.locator('#resume-button')).toBeVisible();
        expect(await stateOf(window, sent.id)).toBe('paused');
        await Promise.all([resume(window, sent.id), receiver.locator('#resume-button').click()]);
        await pausedBy(window, sent.id, null);
        await until(window, sent.id, 'running');
        await expect(receiver.locator('#pause-button')).toBeVisible();
    }
    await until(window, sent.id, 'done', 60_000);
    expect(summary(await got())).toEqual(summary(file.buffer));

    // Received: big enough to be under way still, and never compared.
    const big = sparseFile('Both at once, received é.bin', 1_500_000_000);
    desktop.secrets.addFiles([{ name: 'Both at once, received é.bin' }]);
    try {
        const { link } = await sendDirectFromHomePage(page, [big.path]);
        const id = await offeredBy(window, link);
        await start(window, id);
        await moving(window, id);
        await Promise.all([pause(window, id), page.locator('#pauseStandardUpload').click()]);
        await pausedBy(window, id, 'both');
        await Promise.all([resume(window, id), page.locator('#resumeStandardUpload').click()]);
        await pausedBy(window, id, null);
        await until(window, id, 'running');
        await cancel(window, id);
        await until(window, id, 'cancelled');
    } finally {
        big.remove();
    }
});

test("resumed just before its limit, a pause doesn't end the transfer; resumed as the limit runs out, both devices agree which it was", async ({ desktop, otherContext }) => {
    test.setTimeout(180_000);
    await slowWrites(otherContext, 200);
    const { window } = await launched(desktop);
    const sends = [];
    for (const [name, early] of [['In time é.bin', 2_000], ['On the edge é.bin', 15]]) {
        const file = madeUpFile(name, 24 * MiB, 620 + sends.length);
        desktop.secrets.addFiles([file]);
        const sent = await sendDirect(desktop, window, [desktop.addFile(file)], { pauseLimitMs: 60_000 });
        const receiver = await otherContext.newPage();
        const got = await takenBy(receiver, sent.link);
        await moving(window, sent.id);
        await pause(window, sent.id);
        await pausedBy(window, sent.id, 'self');
        const { deadline } = await cardOf(window, sent.id);
        expect(deadline - Date.now(), 'its limit').toBeGreaterThan(50_000);
        // In the page, so no round trip to the test makes it late. Refused once it's over, which the outcome says.
        await window.evaluate(([id, at]) => { setTimeout(() => window.electronAPI.resumeTransfer(id).catch(() => {}), at - Date.now()); }, [sent.id, deadline - early]);
        sends.push({ ...sent, file, receiver, got });
    }
    const [inTime, edge] = sends;
    await until(window, inTime.id, 'done', 120_000);
    expect(summary(await inTime.got())).toEqual(summary(inTime.file.buffer));

    await expect.poll(() => stateOf(window, edge.id), { message: 'its one end', timeout: 90_000 }).toMatch(/^(done|failed)$/);
    if (await stateOf(window, edge.id) === 'done') {
        expect(summary(await edge.got())).toEqual(summary(edge.file.buffer));
    } else {
        await expect(edge.receiver.locator('#title')).toHaveText('Transfer Failed', { timeout: 30_000 });
    }
});

test.describe('with the connection cut', () => {
    let relay;
    test.afterEach(async () => {
        relay?.drop(false);
        await relay?.close();
        relay = undefined;
    });

    /** The app, and a context whose pages it reaches only through the relay. */
    async function throughRelay(desktop, context) {
        relay = new UdpRelay();
        await relayPeerConnections(context, relay);
        await slowWrites(context, 200);
        const { app, window } = await launched(desktop);
        await relayPageConnections(await app.transferWindow(), relay);
        return { app, window };
    }

    /** Hold a context's pages on the write that makes a file whole, until `__lastWriteGo()`. */
    const holdLastWrite = (context, size) => context.addInitScript((whole) => {
        const write = WritableStreamDefaultWriter.prototype.write;
        const go = new Promise((resolve) => { window.__lastWriteGo = resolve; });
        let written = 0;
        WritableStreamDefaultWriter.prototype.write = async function held(chunk) {
            written += chunk?.byteLength ?? 0;
            if (written >= whole) {
                window.__lastWriteHeld = true;
                await go;
            }
            return write.call(this, chunk);
        };
    }, size);

    test('while paused, it is paused still once back, and carries on when resumed', async ({ desktop, otherContext }) => {
        test.setTimeout(180_000);
        const { window } = await throughRelay(desktop, otherContext);
        const file = madeUpFile('Cut while paused é.bin', 24 * MiB, 630);
        desktop.secrets.addFiles([file]);
        const sent = await sendDirect(desktop, window, [desktop.addFile(file)]);
        const got = await takenBy(await otherContext.newPage(), sent.link);
        await moving(window, sent.id);
        await pause(window, sent.id);
        await until(window, sent.id, 'paused');
        relay.drop(true);
        await expect.poll(async () => (await cardOf(window, sent.id)).status, { message: 'the cut noticed', timeout: 40_000 }).toBe('reconnecting');
        expect(await stateOf(window, sent.id), 'held, it takes no place').toBe('paused');
        relay.drop(false);
        await expect.poll(async () => (await cardOf(window, sent.id)).status, { message: 'it is back', timeout: 60_000 }).toBe('paused');
        expect(await cardOf(window, sent.id)).toMatchObject({ state: 'paused', pausedBy: 'self' });
        await resume(window, sent.id);
        await until(window, sent.id, 'done', 60_000);
        expect(summary(await got())).toEqual(summary(file.buffer));
    });

    test('as the files are accepted, they come once it is back', async ({ desktop, otherContext }) => {
        test.setTimeout(150_000);
        const { window } = await throughRelay(desktop, otherContext);
        const file = madeUpFile('Cut as accepted é.bin', 3 * MiB, 631);
        desktop.secrets.addFiles([file]);
        const { link } = await sendDirectFromHomePage(await otherContext.newPage(), [file]);
        const id = await offeredBy(window, link);
        relay.drop(true);
        await start(window, id);
        expect(await stateOf(window, id), 'accepted, it runs').toBe('running');
        await expect.poll(async () => (await cardOf(window, id)).status, { message: 'the cut noticed', timeout: 40_000 }).toBe('reconnecting');
        expect(await stateOf(window, id)).toBe('running');
        relay.drop(false);
        await until(window, id, 'done', 90_000);
        expect(summary(savedFile(desktop.downloads))).toEqual(summary(file.buffer));
    });

    test('as it finishes, both devices still say it finished', async ({ desktop, otherContext }) => {
        test.setTimeout(150_000);
        const { window } = await throughRelay(desktop, otherContext);
        const file = madeUpFile('Cut at the end é.bin', 16 * MiB, 632);
        await holdLastWrite(otherContext, file.buffer.length);
        desktop.secrets.addFiles([file]);
        const sent = await sendDirect(desktop, window, [desktop.addFile(file)]);
        const receiver = await otherContext.newPage();
        const got = await takenBy(receiver, sent.link);
        // Everything has come, and the last of it isn't saved yet, so the recipient can't have said it's whole.
        await receiver.waitForFunction(() => window.__lastWriteHeld, null, { timeout: 60_000 });
        relay.drop(true);
        await expect.poll(async () => (await cardOf(window, sent.id)).status, { message: 'the cut noticed', timeout: 40_000 }).toBe('reconnecting');
        await receiver.evaluate(() => window.__lastWriteGo());
        relay.drop(false);
        await until(window, sent.id, 'done', 60_000);
        expect(summary(await got())).toEqual(summary(file.buffer));
        await expect(receiver.locator('#title')).toHaveText(/complete|finished|success/i);
    });
});

/** One direct transfer at every step a card has, both ways: what each is, its card, and the page at the other end. */
async function atEveryStep(desktop, window, context, { sends, received }) {
    await slowWrites(context, 400);
    const steps = {};
    const waiting = await sendDirect(desktop, window, [sends]);
    steps.waiting = { id: waiting.id, state: 'sharing' };
    for (const [step, state] of [['send offered', 'sharing'], ['sending', 'running'], ['send paused', 'paused']]) {
        const sent = await sendDirect(desktop, window, [sends]);
        const page = await context.newPage();
        if (state === 'sharing') await offeredOn(page, sent.link);
        else await takenBy(page, sent.link);
        steps[step] = { id: sent.id, state, page, other: 'recipient' };
        if (state !== 'sharing') await moving(window, sent.id);
        if (state === 'paused') await pause(window, sent.id);
    }
    for (const [step, state] of [['receive offered', 'sharing'], ['receiving', 'running'], ['receive paused', 'paused']]) {
        const page = await context.newPage();
        const { link } = await sendDirectFromHomePage(page, [received]);
        const id = await offeredBy(window, link);
        steps[step] = { id, state, page, other: 'sender' };
        if (state !== 'sharing') {
            await start(window, id);
            expect(await stateOf(window, id), 'accepted, it runs before anything comes').toBe('running');
            await moving(window, id);
        }
        if (state === 'paused') await pause(window, id);
    }
    await expect.poll(async () => Object.fromEntries(await Promise.all(Object.entries(steps).map(async ([step, { id }]) => [step, await stateOf(window, id)]))), { message: 'each at its step' })
        .toEqual(Object.fromEntries(Object.entries(steps).map(([step, { state }]) => [step, state])));
    return steps;
}

/** A sender whose recipient left before accepting anything: its link still works, so it waits for someone again, and its room is its own until it's closed. */
async function waitsAgain(page) {
    // The card is there once someone connects too, with the code hidden.
    await expect(page.locator('#p2pWaitCard')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#p2pCode')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#p2pCode')).toHaveText(/^[A-HJ-NP-Z]{4}-\d{4}$/, { timeout: 15_000 });
}

/** Two big files, for transfers that mustn't finish by themselves. */
function bigFiles(desktop) {
    const sent = sparseFile('Every step, sent é.bin', 400_000_000);
    const received = sparseFile('Every step, received é.bin', 1_500_000_000);
    desktop.secrets.addFiles([{ name: 'Every step, sent é.bin' }, { name: 'Every step, received é.bin' }]);
    return { sends: sent.path, received: received.path, remove: () => { sent.remove(); received.remove(); } };
}

test('a network adapter chosen with a transfer at each step ends every one, saying why, and each other device is told', async ({ desktop, server, otherContext, page }) => {
    test.setTimeout(180_000);
    const { window } = await launched(desktop);
    const files = bigFiles(desktop);
    // Settings › Network shown, as it is when an adapter is chosen: the adapters are listed before the transfers keep the computer busy.
    await window.evaluate(() => window.electronAPI.watchNetwork(true));
    try {
        const steps = await atEveryStep(desktop, window, otherContext, files);
        // And a code still connecting: its server's answers are held.
        await page.routeWebSocket(/\/api\/v4\/rendezvous/, (socket) => {
            const up = socket.connectToServer();
            up.onMessage((message) => { if (!page.__held) socket.send(message); });
        });
        const { code } = await sendDirectFromHomePage(page, [madeUpFile('By a code é.bin', 20_000, 640)]);
        page.__held = true;
        const byCode = connectByCode(window, code);
        await expect.poll(() => windowTitle(desktop.runs.at(-1), window), { message: 'the code being tried, waiting' }).toMatch(/4 Waiting/);

        await window.evaluate((name) => window.electronAPI.setNetworkInterface(name), STAND_IN);
        for (const [step, { id }] of Object.entries(steps)) {
            await until(window, id, 'failed');
            expect(await cardOf(window, id), step).toMatchObject({ code: 'INTERFACE_CHANGED' });
        }
        expect(await byCode, 'the code').toMatchObject({ code: 'INTERFACE_CHANGED' });
        for (const [step, { page: other }] of Object.entries(steps)) {
            if (step === 'receive offered') await waitsAgain(other).then(() => other.close());
            else if (other) await expect(other.locator('body'), step).toContainText(/cancelled the transfer/, { timeout: 30_000 });
        }
        expect(listing(desktop.downloads), 'nothing half-saved').toEqual([]);
    } finally {
        files.remove();
    }
    await page.close();
    await nothingHeld(server, 'after every one');
});

test('quit with a transfer at each step, every other device is told, and nothing stays on the server or on disk', async ({ desktop, server, otherContext }) => {
    test.setTimeout(180_000);
    const { app, window } = await launched(desktop);
    const files = bigFiles(desktop);
    try {
        // Looked at while files are offered, which would notify, and not as it quits.
        await focus(app, true);
        const steps = await atEveryStep(desktop, window, otherContext, files);
        await focus(app, false);
        await app.quit();
        for (const [step, { page, other }] of Object.entries(steps)) {
            const gone = other === 'recipient' ? 'sender' : 'recipient';
            if (step === 'receive offered') await waitsAgain(page).then(() => page.close());
            else if (page) await expect(page.locator('body'), step).toContainText(`The ${gone} closed Dropgate before the transfer finished.`, { timeout: 30_000 });
        }
        expect(listing(desktop.downloads), 'nothing half-saved').toEqual([]);
        expect(listing(path.join(desktop.profile, 'Partial Downloads')), 'the partial folder').toEqual([]);
        expect(notifications(app), 'nothing to tell of').toEqual([]);
    } finally {
        files.remove();
    }
    await nothingHeld(server, 'after quitting');
});

test('a card removed while its notification waits to be clicked: the click opens the window on its view, with the card gone', async ({ desktop, page }) => {
    const { app, window } = await launched(desktop);
    const file = madeUpFile('Removed first é.bin', 200_000, 650);
    desktop.secrets.addFiles([file]);
    const onDisk = desktop.addFile(file);
    // One more, to keep the app in its tray.
    const keeper = await sendDirect(desktop, window, [onDisk]);
    const { link } = await sendDirectFromHomePage(page, [file]);
    await focus(app, false);
    const id = await addDownload(window, link);
    await expect.poll(() => notifications(app).map(({ title }) => title), { timeout: 30_000 }).toEqual(['Files Ready to Accept']);
    await cancel(window, id);
    await until(window, id, 'cancelled');
    const remove = (one) => window.evaluate((gone) => window.electronAPI.removeTransfers([gone]), one);
    await remove(id);
    await expect.poll(async () => (await transfersIn(window)).map((card) => card.id)).toEqual([keeper.id]);
    await closeWindow(app, window);
    await expect.poll(() => trayLine(app)).toBe('1 Waiting');
    await clickNotification(app, 'Files Ready to Accept');
    await expect.poll(() => windowShown(app, window)).toBe(true);
    await expect(window.locator('#download-entry')).toBeVisible();

    const sent = await sendDirect(desktop, window, [onDisk]);
    const got = await takenBy(page, sent.link);
    await until(window, sent.id, 'done');
    expect(summary(await got())).toEqual(summary(file.buffer));
    await expect.poll(() => notifications(app).at(-1).title).toBe('Transfer Successful');
    await remove(sent.id);
    await closeWindow(app, window);
    await clickNotification(app, 'Transfer Successful');
    await expect.poll(() => windowShown(app, window)).toBe(true);
    await expect(window.locator('#upload-grid')).toBeVisible();
    expect(app.eventsOf('error-box'), 'nothing went wrong in main').toEqual([]);
});

/** A page that sends a file, and gives its code. From then on it hears nothing, so a device that types the code goes on connecting. */
async function deafSender(page, file) {
    let deaf = false;
    await page.routeWebSocket(/\/api\/v4\/rendezvous/, (socket) => {
        const up = socket.connectToServer();
        up.onMessage((message) => { if (!deaf) socket.send(message); });
    });
    const { code } = await sendDirectFromHomePage(page, [file]);
    deaf = true;
    return code;
}

test('while the person is looking, files offered by a code and their end notify nothing, and the title is put back; Settings hold for a code too', async ({ desktop, page }) => {
    const { app, window } = await launched(desktop);
    await focus(app, true);
    const transfer = await app.transferWindow();
    await transfer.evaluate(() => {
        window.__iceServers = [];
        const Native = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends Native {
            constructor(config, ...rest) {
                super(config, ...rest);
                window.__iceServers.push((config?.iceServers ?? []).length);
            }
        };
    });
    const file = madeUpFile('Looked at é.bin', 3 * MiB, 660);
    desktop.secrets.addFiles([file]);
    for (const directStun of [true, false]) {
        await window.evaluate((on) => window.kitAPI.setSettings({ directStun: on }), directStun);
        const { code } = await sendDirectFromHomePage(page, [file]);
        const { id } = await connectByCode(window, code);
        await start(window, id);
        await until(window, id, 'done');
        if (directStun) expect(summary(savedFile(desktop.downloads))).toEqual(summary(file.buffer));
        const given = await transfer.evaluate(() => window.__iceServers.splice(0));
        expect([...new Set(given.map((servers) => servers > 0))], `STUN servers given, with them ${directStun ? 'used' : 'turned off'}`).toEqual([directStun]);
    }
    await expect.poll(() => windowTitle(app, window)).toBe('Dropgate Client');
    expect(notifications(app)).toEqual([]);
});

test('a code still connecting keeps the app in its tray once nothing else is left, a new one takes its place, and its failure lets the app go', async ({ desktop, page, otherContext }) => {
    test.setTimeout(120_000);
    const { app, window } = await launched(desktop);
    const file = madeUpFile('Never comes é.bin', 20_000, 661);
    desktop.secrets.addFiles([file]);
    const second = await otherContext.newPage();
    const codes = [await deafSender(page, file), await deafSender(second, file)];
    const keeper = await sendDirect(desktop, window, [desktop.addFile(file)]);

    const first = connectByCode(window, codes[0]);
    first.catch(() => {});
    await window.waitForTimeout(1_000);
    // The app quits before the page hears how this one ended.
    connectByCode(window, codes[1]).catch(() => {});
    expect(await first, 'the one before').toEqual({ cancelled: true });
    await closeWindow(app, window);
    await expect.poll(() => trayLine(app)).toBe('2 Waiting');
    expect(await windowTitle(app, window), 'nothing accepted, so nothing in the title').toBe('Dropgate Client');
    expect(notifications(app)).toEqual([{ title: 'Still Running in the Tray', body: '1 transfer goes on in the background. Open or quit Dropgate Client from its tray icon.' }]);

    await cancel(window, keeper.id);
    await expect.poll(() => trayLine(app)).toBe('1 Waiting');
    await new Promise((resolve) => { setTimeout(resolve, 1_500); });
    expect(await trayLine(app), 'the app is still there').toBe('1 Waiting');
    await second.close();
    expect(await app.exited(60_000), "the app's exit code").toBe(0);
});

test('a code cancelled, or stopped by an adapter chosen, as its files are offered makes no card, and its sender waits for someone else', async ({ desktop, page, otherContext }) => {
    const { app, window } = await launched(desktop);
    // Settings › Network shown, as it is when an adapter is chosen: the adapters are listed first.
    await window.evaluate(() => window.electronAPI.watchNetwork(true));
    await focus(app, false);
    const file = madeUpFile('Offered too late é.bin', 20_000, 663);
    desktop.secrets.addFiles([file]);
    const stops = [
        [page, () => window.evaluate(() => window.electronAPI.cancelCode()), { cancelled: true }],
        [await otherContext.newPage(), () => window.evaluate((name) => window.electronAPI.setNetworkInterface(name), STAND_IN), { code: 'INTERFACE_CHANGED', message: expect.any(String) }],
    ];
    for (const [sender, stop, answer] of stops) {
        await app.app.evaluate(() => {
            globalThis.__dropgateOfferHeld = false;
            globalThis.__dropgateOfferHold = new Promise((resolve) => { globalThis.__dropgateOfferGo = resolve; });
        });
        const { code } = await sendDirectFromHomePage(sender, [file]);
        desktop.secrets.addCode(code);
        const trying = connectByCode(window, code);
        await expect.poll(() => app.app.evaluate(() => globalThis.__dropgateOfferHeld), { message: 'the files offered, on their way to main', timeout: 30_000 }).toBe(true);
        await stop();
        await app.app.evaluate(() => {
            globalThis.__dropgateOfferGo();
            globalThis.__dropgateOfferHold = undefined;
        });
        expect(await trying).toEqual(answer);
        expect(await transfersIn(window), 'no card').toEqual([]);
        await waitsAgain(sender);
    }
    expect(notifications(app), 'nothing to accept').toEqual([]);
    expect(app.eventsOf('error-box'), 'nothing went wrong in main').toEqual([]);
});

test('closing the window on a code still connecting quits the app, and its sender waits on for someone else', async ({ desktop, page }) => {
    const { app, window } = await launched(desktop);
    const code = await deafSender(page, madeUpFile('Left at once é.bin', 20_000, 662));
    connectByCode(window, code).catch(() => {});
    await window.waitForTimeout(1_000);
    await closeWindow(app, window);
    expect(await app.exited(), "the app's exit code").toBe(0);
    expect(app.eventsOf('error-box'), 'nothing went wrong in main').toEqual([]);
});
