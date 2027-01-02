// Direct transfers' limits and STUN switch in the desktop app, and what it
// says of them while its window is out of sight, with a page of the web UI at
// the other end.
// - Pause Limit and Reconnect Time in Settings > Transfers hold for every
//   transfer, and a send's Advanced Options change them for that one. "Don't
//   use a STUN server", in Settings > Privacy, has the app ask none.
// - A pause past its limit ends the transfer, after a notification. A
//   connection cut and brought back carries on, byte for byte; cut for longer
//   than the limit, both ends say so.
// - Closed, the app waits in the tray, which says what it does. An offer and a
//   transfer's end each notify, naming no file, code, link or server, and a
//   click opens the window on its view.
// - Each card's Cancel leaves the other view's transfers going.
// - Refused for the adapter chosen, it says all of why, with a button to it.
import fs from 'node:fs';
import path from 'node:path';
import {
    STAND_IN, STAND_IN_ADDRESS, addLink, cardButton, downloadCard, downloadStatus, expect, holdChunks, saved, test, transfersIn, uploadButton, uploadCards,
} from '../helpers/desktop.mjs';
import { madeUpFile, sparseFile, summary } from '../helpers/files.mjs';
import { UdpRelay, relayPageConnections, relayPeerConnections } from '../helpers/relay.mjs';
import { openDirectLink, pasteInto, sendDirectFromHomePage, slowWrites } from '../helpers/webui.mjs';

test.use({ localStun: true, serverHeld: true, serverEnv: { RATE_LIMIT_MAX_REQUESTS: '0' } });

const MiB = 1024 * 1024;
const REFUSED = "Direct transfers can't use a chosen network adapter. Change it in Settings › Network.";

const status = (card) => card.locator('.kit-card-status');
const nav = (window, name) => window.locator('#nav-rail').getByRole('button', { name }).click();
const advancedOptions = (window) => window.getByRole('dialog', { name: 'Advanced Options' });
const limitsIn = (window) => saved(window).then(({ directPauseLimitMs, directReconnectMs, directStun }) => ({ directPauseLimitMs, directReconnectMs, directStun }));
const setSettings = (window, changes) => window.evaluate((all) => window.kitAPI.setSettings(all), changes);
const notifications = (app) => app.eventsOf('notification').map(({ title, body }) => ({ title, body }));

async function settingsTab(window, name) {
    await window.getByRole('button', { name: 'Settings', exact: true }).click();
    await window.getByRole('tab', { name }).click();
}

/** The app with the test's server saved, on Upload. */
async function launched(desktop) {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    return { app, window };
}

/** Pick one file with Add Files, as a card. */
async function pick(desktop, window, file) {
    desktop.secrets.addFiles([file]);
    const before = await uploadCards(window).count();
    await window.locator('#file-input').setInputFiles(file.path ?? desktop.addFile(file));
    await expect(uploadCards(window)).toHaveCount(before + 1);
    return uploadCards(window).filter({ hasText: file.name });
}

/** Have a card go straight to the other device. */
async function makeDirect(card) {
    await card.getByRole('button', { name: /^Upload Mode: / }).click();
    await card.getByRole('menuitemradio', { name: 'Direct Transfer' }).click();
}

/** Start a card set to Direct Transfer, and give its link. */
async function startDirect(desktop, card) {
    await cardButton(card, 'Start Transfer').click();
    const code = card.getByRole('textbox', { name: 'Sharing code' });
    await expect(code).toHaveValue(/^[A-HJ-NP-Z]{4}-\d{4}$/, { timeout: 15_000 });
    desktop.secrets.addCode(await code.inputValue());
    const link = await card.getByRole('textbox', { name: 'Link', exact: true }).inputValue();
    desktop.secrets.addLink(link);
    return link;
}

/** A page that has a direct link and takes its files. */
async function receiveOn(page, link) {
    await openDirectLink(page, link);
    await page.locator('#download-button').click({ timeout: 30_000 });
}

/** Say whether the main window counts as focused. */
const focus = (app, focused) => app.app.evaluate((_electron, value) => { globalThis.__dropgateFocused = value; }, focused);
const closeWindow = (app, window) => app.app.browserWindow(window).then((win) => win.evaluate((w) => w.close()));
/** Click the latest notification with this title. */
const clickNotification = (app, title) => app.app.evaluate((_electron, wanted) => {
    globalThis.__dropgateNotifications.findLast((one) => one.title === wanted).emit('click');
}, title);
/** What the tray's menu says is going, or null with no icon. */
const trayLine = (app) => app.app.evaluate(() => globalThis.__dropgateTray?.__menu?.items[1].label ?? null);
const windowShown = (app, window) => app.app.browserWindow(window).then((win) => win.evaluate((w) => w.isVisible()));

test('Pause limit, Reconnect time and the STUN switch start as core has them, keep only what core takes, and are kept after a restart', async ({ desktop }) => {
    const { app, window } = await launched(desktop);
    expect(await limitsIn(window)).toEqual({ directPauseLimitMs: 0, directReconnectMs: 120_000, directStun: true });
    await settingsTab(window, 'Transfers');
    const pause = window.getByLabel('Pause limit', { exact: true });
    const pauseUnit = window.getByRole('combobox', { name: 'Pause limit unit' });
    const reconnect = window.getByLabel('Reconnect time', { exact: true });
    const reconnectUnit = window.getByRole('combobox', { name: 'Reconnect time unit' });
    await expect(pauseUnit.locator('option:checked')).toHaveText('No limit');
    await expect(pause).toBeDisabled();
    await expect(pause).toHaveAccessibleDescription("A paused transfer waits until it's resumed, unless the other device has a limit.");
    await expect(reconnect).toHaveValue('2');
    await expect(reconnectUnit).toHaveValue('minutes');

    await pauseUnit.selectOption('hours');
    await expect(pause).toBeEnabled();
    await pause.fill('36');
    await expect(pause).toHaveAccessibleDescription("A transfer paused for longer than this ends. The shorter of the two devices' limits is used.");
    await expect.poll(async () => (await limitsIn(window)).directPauseLimitMs).toBe(36 * 3_600_000);
    // Past core's week: it says so, and the last one holds.
    await pause.fill('169');
    await expect(pause).toHaveAccessibleDescription('Enter 1 minute to 1 week.');
    await reconnectUnit.selectOption('seconds');
    await expect(reconnect).toHaveAccessibleDescription('Enter 10 seconds to 1 hour.');
    await reconnect.fill('45');
    await expect(reconnect).toHaveAccessibleDescription("How long to wait if the connection drops. The shorter of the two devices' times is used.");
    await settingsTab(window, 'Privacy');
    const stun = window.getByRole('switch', { name: "Don't use a STUN server" });
    await expect(stun).not.toBeChecked();
    await expect(stun).toHaveAccessibleDescription("For direct transfers only. They ask the server's STUN server for a way through, and it sees your IP address.");
    await stun.click();
    await expect(stun).toHaveAccessibleDescription('For direct transfers only. They may not work between different networks.');
    const kept = { directPauseLimitMs: 36 * 3_600_000, directReconnectMs: 45_000, directStun: false };
    await expect.poll(() => limitsIn(window)).toEqual(kept);
    await app.quit();

    const second = await desktop.launch();
    const again = await second.window();
    expect(await limitsIn(again)).toEqual(kept);
    await settingsTab(again, 'Transfers');
    await expect(again.getByLabel('Pause limit', { exact: true })).toHaveValue('36');
    await expect(again.getByLabel('Reconnect time', { exact: true })).toHaveValue('45');
    await settingsTab(again, 'Privacy');
    await expect(again.getByRole('switch', { name: "Don't use a STUN server" })).toBeChecked();
    await second.quit();

    // Edited by hand to less than core takes: its default again, and the rest kept.
    const config = path.join(desktop.profile, 'config.json');
    const saved = JSON.parse(fs.readFileSync(config, 'utf8'));
    fs.writeFileSync(config, JSON.stringify({ ...saved, settings: { ...saved.settings, directPauseLimitMs: 30_000 } }));
    expect(await limitsIn(await (await desktop.launch()).window())).toEqual({ ...kept, directPauseLimitMs: 0 });
});

test('Advanced Options changes the limits of the sends it is for, and the rest follow Settings', async ({ desktop }) => {
    const { window } = await launched(desktop);
    await settingsTab(window, 'Transfers');
    await window.getByRole('combobox', { name: 'Pause limit unit' }).selectOption('hours');
    await window.getByLabel('Pause limit', { exact: true }).fill('2');
    await nav(window, 'Upload');
    const one = await pick(desktop, window, madeUpFile('Limits one é.bin', 20_000, 501));
    const two = await pick(desktop, window, madeUpFile('Limits two é.bin', 20_000, 502));
    const dialog = advancedOptions(window);
    const pause = dialog.getByLabel('Pause limit', { exact: true });
    const pauseUnit = dialog.getByRole('combobox', { name: 'Pause limit unit' });
    const reconnect = dialog.getByLabel('Reconnect time', { exact: true });
    const apply = dialog.getByRole('button', { name: 'Apply', exact: true });
    const limits = async () => (await transfersIn(window)).map((card) => card.limits);

    await one.getByRole('button', { name: 'Advanced Options' }).click();
    await expect(dialog.getByLabel('File lifetime')).toBeVisible();
    await expect(pause, 'a standard upload has no such limits').toHaveCount(0);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await makeDirect(one);
    await makeDirect(two);

    await one.getByRole('button', { name: 'Advanced Options' }).click();
    await expect(pause).toHaveValue('2');
    await expect(pauseUnit).toHaveValue('hours');
    await pause.fill('0');
    await expect(apply).toBeDisabled();
    await pauseUnit.selectOption('minutes');
    await pause.fill('30');
    await apply.click();
    await expect.poll(limits).toEqual([{ pauseLimitMs: 1_800_000 }, {}]);

    // Both, whose pause limits differ: what isn't touched stays each one's own.
    await one.locator('.kit-card-meta').click();
    await two.locator('.kit-card-meta').click({ modifiers: ['Control'] });
    await window.locator('#upload-bulk').getByRole('button', { name: 'Bulk Edit', exact: true }).click();
    await expect(pause).toHaveValue('');
    await expect(pauseUnit.locator('option:checked')).toHaveText('(Mixed)');
    await expect(reconnect).toHaveValue('2');
    await reconnect.fill('5');
    await apply.click();
    await expect.poll(limits).toEqual([{ pauseLimitMs: 1_800_000, reconnectMs: 300_000 }, { reconnectMs: 300_000 }]);
});

test('a pause says who made it and when it ends; past its limit, a send ends at both ends, after a notification naming nothing', async ({ desktop, otherContext, page }) => {
    test.setTimeout(150_000);
    await slowWrites(otherContext, 300);
    const { app, window } = await launched(desktop);
    // The card's own minute wins over Settings' day.
    await setSettings(window, { directPauseLimitMs: 86_400_000 });
    const file = madeUpFile('Paused too long é.bin', 24 * MiB, 503);
    const card = await pick(desktop, window, file);
    await makeDirect(card);
    await window.evaluate(async () => {
        const [{ id }] = await window.electronAPI.listTransfers();
        await window.electronAPI.setTransferOptions(id, { pauseLimitMs: 60_000 });
    });
    const link = await startDirect(desktop, card);
    const receiver = await otherContext.newPage();
    await receiveOn(receiver, link);
    await expect(status(card)).toHaveText(/^Sending · /, { timeout: 30_000 });
    await focus(app, false);
    const from = Date.now();
    await cardButton(card, 'Pause').click();
    await expect(status(card)).toHaveText(/^You paused the transfer\. Ends at .+\.$/);
    const [{ snapshot, deadline = snapshot?.deadline }] = await transfersIn(window);
    expect(deadline - from, "the card's own minute").toBeLessThan(75_000);
    await expect.poll(() => notifications(app)).toHaveLength(1);
    const [soon] = notifications(app);
    expect(soon.title).toBe('Transfer Ending Soon');
    expect(soon.body).toMatch(/^It ends at \d{1,2}[:.]\d{2}.* unless it's resumed\.$/);
    expect(soon.body).not.toMatch(/é|dropgate|127\.|server/i);
    await nav(window, 'Download');
    await clickNotification(app, 'Transfer Ending Soon');
    await expect(window.locator('#upload-grid'), 'a click opens its view').toBeVisible();
    await focus(app, false);

    await expect.poll(async () => (await transfersIn(window))[0].state, { message: 'its end, a minute on', timeout: 90_000 }).toBe('failed');
    expect(Date.now() - from, 'not before its limit').toBeGreaterThan(55_000);
    await expect.poll(() => notifications(app).slice(1).map(({ title }) => title)).toEqual(['Transfer Failed']);
    await expect(receiver.locator('#title')).toHaveText('Transfer Failed', { timeout: 30_000 });

    // Settings' own, for a transfer with none: a receive, which the other device's own limit can only shorten.
    await focus(app, true);
    const big = sparseFile('Held é.bin', 1_500_000_000);
    try {
        const { link: back } = await sendDirectFromHomePage(page, [big.path]);
        await nav(window, 'Download');
        await addLink(window, back);
        await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
        await cardButton(downloadCard(window), 'Download').click();
        await expect(downloadStatus(window)).toHaveText(/^Receiving · /, { timeout: 30_000 });
        await cardButton(downloadCard(window), 'Pause').click();
        await expect(downloadStatus(window)).toHaveText(/^You paused the transfer\. Ends at .+ tomorrow\.$/);
        await cardButton(downloadCard(window), 'Cancel').click();
        await expect(downloadStatus(window)).toHaveText('Transfer cancelled.');
    } finally {
        big.remove();
    }
});

test.describe('with the connection cut', () => {
    let relay;
    test.afterEach(async () => {
        relay?.drop(false);
        await relay?.close();
        relay = undefined;
    });

    /** The app sending to a page that takes it slowly, every packet through the relay. */
    async function sendingThroughRelay(desktop, otherContext, file, limits = {}) {
        relay = new UdpRelay();
        await relayPeerConnections(otherContext, relay);
        await slowWrites(otherContext, 300);
        const { app, window } = await launched(desktop);
        await relayPageConnections(await app.transferWindow(), relay);
        await setSettings(window, limits);
        const card = await pick(desktop, window, file);
        await makeDirect(card);
        const link = await startDirect(desktop, card);
        const receiver = await otherContext.newPage();
        const downloaded = receiver.waitForEvent('download', { timeout: 0 });
        downloaded.catch(() => {});
        await receiveOn(receiver, link);
        await expect(status(card)).toHaveText(/^Sending · [1-9]/, { timeout: 30_000 });
        expect(relay.stats.forwarded, 'packets through the relay').toBeGreaterThan(0);
        return { app, window, card, receiver, downloaded };
    }

    test('and brought back in time, a transfer carries on to the end, byte for byte', async ({ desktop, otherContext }) => {
        test.setTimeout(150_000);
        const file = madeUpFile('Back again é.bin', 32 * MiB, 504);
        const { card, downloaded } = await sendingThroughRelay(desktop, otherContext, file);
        relay.drop(true);
        await expect(status(card)).toHaveText(/^Reconnecting… [12]:\d\d left\.$/, { timeout: 40_000 });
        relay.drop(false);
        await expect(status(card)).toHaveText(/^Sending · /, { timeout: 60_000 });
        await expect(status(card)).toHaveText(/^(The recipient has the files\.|Delivered to the recipient's browser\.)$/, { timeout: 60_000 });
        const got = await downloaded;
        expect(await got.failure()).toBeNull();
        expect(summary(fs.readFileSync(await got.path()))).toEqual(summary(file.buffer));
    });

    test('for longer than Reconnect time, both ends say so, and a notification does, naming nothing', async ({ desktop, otherContext }) => {
        test.setTimeout(150_000);
        const { app, card, receiver } = await sendingThroughRelay(desktop, otherContext, madeUpFile('Gone for good é.bin', 32 * MiB, 505), { directReconnectMs: 10_000 });
        await focus(app, false);
        relay.drop(true);
        await expect(status(card)).toHaveText(/^Reconnecting… 0:(0\d|10) left\.$/, { timeout: 40_000 });
        await expect(status(card)).toHaveText("Couldn't reconnect to the recipient.", { timeout: 40_000 });
        // The page's own time is two minutes: the shorter of the two holds for both.
        await expect(receiver.locator('#message')).toContainText("Couldn't reconnect to the sender.", { timeout: 30_000 });
        await expect.poll(() => notifications(app)).toEqual([{ title: 'Transfer Failed', body: "Couldn't reconnect to the recipient." }]);
    });
});

test('with the STUN switch on, the app asks no STUN server; with it off, it asks the one its server gives', async ({ desktop, stun, page }) => {
    // The page asks none itself, so what the STUN server hears is the app's.
    await page.context().addInitScript(() => {
        const Native = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends Native {
            constructor(config, ...rest) { super({ ...config, iceServers: [] }, ...rest); }

            setConfiguration(config) { super.setConfiguration({ ...config, iceServers: [] }); }
        };
    });
    const { app, window } = await launched(desktop);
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
    /** Send to the page and receive from it, as far as each connection being tried, and give what was asked. */
    const connections = async (seed) => {
        const before = [stun.requests.length, await transfer.evaluate(() => window.__iceServers.length)];
        const made = async () => (await transfer.evaluate(() => window.__iceServers)).slice(before[1]);
        await nav(window, 'Upload');
        const card = await pick(desktop, window, madeUpFile(`Stun ${seed} é.bin`, 20_000, seed));
        await makeDirect(card);
        await openDirectLink(page, await startDirect(desktop, card), { connect: true });
        await expect.poll(async () => (await made()).length, { message: 'the send connecting', timeout: 30_000 }).toBeGreaterThanOrEqual(1);
        await window.waitForTimeout(1_500);
        await window.evaluate(async () => { for (const { id } of await window.electronAPI.listTransfers()) await window.electronAPI.cancelTransfer(id).catch(() => {}); });
        const sends = (await made()).length;
        const { link } = await sendDirectFromHomePage(page, [madeUpFile(`Stun back ${seed} é.bin`, 20_000, seed + 10)]);
        await nav(window, 'Download');
        await addLink(window, link);
        await expect.poll(async () => (await made()).length, { message: 'the receive connecting', timeout: 30_000 }).toBeGreaterThan(sends);
        await window.waitForTimeout(1_500);
        await window.evaluate(async () => { for (const { id } of await window.electronAPI.listTransfers()) await window.electronAPI.cancelTransfer(id).catch(() => {}); });
        return { servers: await made(), asked: stun.requests.length - before[0] };
    };
    const off = await connections(510);
    expect(Math.min(...off.servers), 'STUN servers each connection is given').toBe(1);
    expect(off.asked).toBeGreaterThan(0);
    await setSettings(window, { directStun: false });
    const on = await connections(530);
    expect(Math.max(...on.servers)).toBe(0);
    expect(on.asked, 'requests the STUN server heard').toBe(0);
});

test('closed while a send waits, the app waits in the tray and says what it does; its end notifies, and a click opens Upload', async ({ desktop, otherContext }) => {
    await slowWrites(otherContext, 200);
    const { app, window } = await launched(desktop);
    const file = madeUpFile('In the tray é.bin', 12 * MiB, 540);
    const card = await pick(desktop, window, file);
    await makeDirect(card);
    const link = await startDirect(desktop, card);
    // A second, which still waits once the first is done: the app has something to stay for.
    const other = await pick(desktop, window, madeUpFile('Still waiting é.bin', 20_000, 541));
    await makeDirect(other);
    const otherLink = await startDirect(desktop, other);
    await nav(window, 'Download');
    await focus(app, false);
    await closeWindow(app, window);
    await expect.poll(() => trayLine(app)).toBe('2 Waiting');
    expect(await windowShown(app, window)).toBe(false);
    const receiver = await otherContext.newPage();
    await receiveOn(receiver, link);
    await expect.poll(() => trayLine(app), { timeout: 30_000 }).toBe('1 Sending · 1 Waiting');
    await expect.poll(() => notifications(app).at(-1).title, { timeout: 60_000 }).toBe('Transfer Successful');
    expect(['The recipient has the files.', "Delivered to the recipient's browser."]).toContain(notifications(app).at(-1).body);
    await expect.poll(() => trayLine(app)).toBe('1 Waiting');

    await clickNotification(app, 'Transfer Successful');
    await expect.poll(() => windowShown(app, window)).toBe(true);
    await expect(window.locator('#upload-grid')).toBeVisible();

    // Declined by the other device, it's told of too.
    await closeWindow(app, window);
    await openDirectLink(receiver, otherLink);
    await receiver.locator('#decline-button').click({ timeout: 30_000 });
    await expect.poll(() => notifications(app).at(-1)).toEqual({ title: 'Transfer Cancelled', body: 'The recipient declined the transfer.' });
    for (const { title, body } of notifications(app)) {
        for (const secret of [file.name, 'Still waiting', link, otherLink, new URL(link).host]) expect(`${title}\n${body}`).not.toContain(secret);
    }
    expect(await app.exited(), 'with nothing left to stay for, the app quits').toBe(0);
});

test('files offered while the window is out of sight notify, and a click opens Download, where they are received', async ({ desktop, page }) => {
    test.setTimeout(120_000);
    const { app, window } = await launched(desktop);
    const big = sparseFile('Offered é.bin', 1_500_000_000);
    desktop.secrets.addFiles([{ name: big.name ?? 'Offered é.bin' }]);
    try {
        const { code } = await sendDirectFromHomePage(page, [big.path]);
        await nav(window, 'Download');
        await focus(app, false);
        await pasteInto(window.getByRole('textbox', { name: 'Code or link' }), code);
        await window.locator('#download-entry').getByRole('button', { name: 'Add', exact: true }).click();
        await nav(window, 'Upload');
        await expect.poll(() => notifications(app), { timeout: 30_000 }).toEqual([{ title: 'Files Ready to Accept', body: 'The offer lasts 10 minutes.' }]);
        await closeWindow(app, window);
        await expect.poll(() => trayLine(app)).toBe('1 Waiting');
        await clickNotification(app, 'Files Ready to Accept');
        await expect.poll(() => windowShown(app, window)).toBe(true);
        await expect(downloadStatus(window)).toBeVisible();
        await cardButton(downloadCard(window), 'Download').click();
        await expect(downloadStatus(window)).toHaveText(/^Receiving · /, { timeout: 30_000 });
        const title = () => app.app.browserWindow(window).then((win) => win.evaluate((w) => w.getTitle()));
        await expect.poll(title).toMatch(/ · Receiving \d+%$/);
        await closeWindow(app, window);
        await expect.poll(() => trayLine(app)).toBe('1 Receiving');
    } finally {
        await app.quit();
        big.remove();
    }
});

test("each view's Cancel stops only its own, with an upload and a receive running together", async ({ desktop, page }) => {
    test.setTimeout(120_000);
    const { app, window } = await launched(desktop);
    const big = sparseFile('Received beside é.bin', 1_500_000_000);
    try {
        const states = async () => Object.fromEntries((await transfersIn(window)).map(({ kind, state }) => [kind, state]));
        const startReceive = async () => {
            const { link } = await sendDirectFromHomePage(page, [big.path]);
            await nav(window, 'Download');
            await addLink(window, link);
            await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
            await cardButton(downloadCard(window), 'Download').click();
            await expect(downloadStatus(window)).toHaveText(/^Receiving · /, { timeout: 30_000 });
        };
        const chunks = await holdChunks(await app.transferWindow());
        const upload = await pick(desktop, window, madeUpFile('Uploaded beside é.bin', 12_000_000, 550));
        await uploadButton(window).click();
        await expect.poll(() => chunks.sent.length).toBe(2);
        await startReceive();
        expect(await states()).toEqual({ upload: 'running', download: 'running' });

        await cardButton(downloadCard(window), 'Cancel').click();
        await expect.poll(states).toEqual({ upload: 'running', download: 'cancelled' });
        await startReceive();
        await nav(window, 'Upload');
        await cardButton(upload, 'Cancel').click();
        await expect(status(upload)).toHaveText('Cancelled');
        expect((await transfersIn(window)).map(({ kind, state }) => `${kind} ${state}`)).toEqual(['upload cancelled', 'download cancelled', 'download running']);
        await (await app.transferWindow()).unrouteAll({ behavior: 'ignoreErrors' });
    } finally {
        await app.quit();
        big.remove();
    }
});

test('refused for the adapter chosen, a send, a receive and a code each say all of why, with a button to Settings › Network', async ({ desktop, page }) => {
    const { window } = await launched(desktop);
    // Settings › Network shown, as it is when an adapter is chosen: the adapters are listed first.
    await window.evaluate(() => window.electronAPI.watchNetwork(true));
    const { code, link } = await sendDirectFromHomePage(page, [madeUpFile('Refused é.bin', 20_000, 560)]);
    await window.evaluate((name) => window.electronAPI.setNetworkInterface(name), STAND_IN);
    await expect.poll(async () => (await saved(window)).networkInterface).toBe(STAND_IN);

    const button = (root) => root.getByRole('button', { name: 'Network Settings', exact: true });
    const opensNetwork = async (root) => {
        await button(root).click();
        await expect(window.locator('#network-interface')).toBeVisible();
        await expect(window.locator('#network-interface option:checked')).toHaveText(`${STAND_IN} · ${STAND_IN_ADDRESS}`);
    };
    /** All of it is on show: nothing of its text is cut short. */
    const whole = async (line) => {
        await expect(line).toHaveText(REFUSED);
        expect(await line.evaluate((el) => [el.scrollWidth <= el.clientWidth, el.scrollHeight <= el.clientHeight, getComputedStyle(el).whiteSpace])).toEqual([true, true, 'normal']);
    };

    const send = await pick(desktop, window, madeUpFile('Refused send é.bin', 20_000, 561));
    await makeDirect(send);
    await cardButton(send, 'Start Transfer').click();
    await whole(send.locator('.refused-note'));
    await expect(cardButton(send, 'Retry')).toBeVisible();
    await opensNetwork(send);

    await nav(window, 'Download');
    await pasteInto(window.getByRole('textbox', { name: 'Code or link' }), code);
    await expect(button(window.locator('#download-entry'))).toBeHidden();
    await window.locator('#download-entry').getByRole('button', { name: 'Add', exact: true }).click();
    await expect(window.locator('#entry-status')).toHaveText(REFUSED);
    await opensNetwork(window.locator('#download-entry'));
    await nav(window, 'Download');
    await window.getByRole('textbox', { name: 'Code or link' }).fill('');
    await expect(button(window.locator('#download-entry')), 'gone with what it was for').toBeHidden();

    await addLink(window, link);
    await whole(downloadCard(window).locator('.refused-note'));
    await opensNetwork(downloadCard(window));
});
