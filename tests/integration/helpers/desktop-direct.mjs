// A direct transfer in the desktop app, driven through its window's bridge
// (window.electronAPI), for the tests that have several going at once.
import { expect, saved } from './desktop.mjs';

/** One transfer's card, as the window is sent it. */
export const cardOf = (window, id) => window.evaluate(async (wanted) => (await window.electronAPI.listTransfers()).find((card) => card.id === wanted) ?? null, id);
export const stateOf = async (window, id) => (await cardOf(window, id))?.state;
export const until = (window, id, state, timeout = 30_000) => expect.poll(() => stateOf(window, id), { message: 'the state of the transfer', timeout }).toBe(state);

/** Files on disk as an upload waiting in the app, in direct mode or not. */
export const addUpload = (window, paths, mode = 'direct') => window.evaluate(async ([files, how]) => {
    const { files: held } = await window.electronAPI.addFiles(files);
    const { id } = await window.electronAPI.addUpload({ files: held.map(({ handle }) => handle) });
    if (how === 'direct') await window.electronAPI.setTransferOptions(id, { mode: 'direct' });
    return id;
}, [paths, mode]);

export const start = (window, id) => window.evaluate((one) => window.electronAPI.startTransfers([one]), id);
export const cancel = (window, id) => window.evaluate((one) => window.electronAPI.cancelTransfer(one), id);
export const pause = (window, id) => window.evaluate((one) => window.electronAPI.pauseTransfer(one), id);
export const resume = (window, id) => window.evaluate((one) => window.electronAPI.resumeTransfer(one), id);

/** Add a direct link, which connects at once, and give its card's id. */
export const addDownload = (window, link) => window.evaluate(async (one) => (await window.electronAPI.addDownload(one)).id, link);

/** Add a direct link, and wait until its files are offered. */
export async function offeredBy(window, link) {
    const id = await addDownload(window, link);
    await expect.poll(async () => (await cardOf(window, id)).offered, { message: 'the files are offered', timeout: 30_000 }).toBe(true);
    return id;
}

/** Connect by a code, on the default server: the download's ID, or why it couldn't. */
export async function connectByCode(window, code) {
    const { defaultServer } = await saved(window);
    return window.evaluate(([server, typed]) => window.electronAPI.connectByCode(server, typed), [defaultServer, code]);
}

/** Start a direct send of files on disk, its own limits over the settings', and wait for its link and code. */
export async function sendDirect(desktop, window, paths, limits = null) {
    const id = await addUpload(window, paths);
    if (limits) await window.evaluate(([one, own]) => window.electronAPI.setTransferOptions(one, own), [id, limits]);
    await start(window, id);
    await expect.poll(async () => (await cardOf(window, id)).share?.code ?? null, { message: 'the code to give out' }).toMatch(/^[A-HJ-NP-Z]{4}-\d{4}$/);
    const { share } = await cardOf(window, id);
    desktop.secrets.addLink(share.link);
    desktop.secrets.addCode(share.code);
    return { id, ...share };
}

/** The app, its server saved, and its window. */
export async function launched(desktop) {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    return { app, window };
}

/** Nothing of a direct transfer is on the server. */
export const nothingHeld = (server, what) => expect.poll(() => server.rendezvousHeld(), { message: `what the rendezvous holds: ${what}`, timeout: 10_000 }).toMatchObject({ sockets: 0, rooms: 0 });

/** Say whether the main window counts as focused. */
export const focus = (app, focused) => app.app.evaluate((_electron, value) => { globalThis.__dropgateFocused = value; }, focused);
export const closeWindow = (app, window) => app.app.browserWindow(window).then((win) => win.evaluate((w) => w.close()));
export const windowShown = (app, window) => app.app.browserWindow(window).then((win) => win.evaluate((w) => w.isVisible()));
export const windowTitle = (app, window) => app.app.browserWindow(window).then((win) => win.evaluate((w) => w.getTitle()));
/** What the tray's menu says is going, or null with no icon. */
export const trayLine = (app) => app.app.evaluate(() => globalThis.__dropgateTray?.__menu?.items[1].label ?? null);
export const notifications = (app) => app.eventsOf('notification').map(({ title, body }) => ({ title, body }));
/** Click the latest notification with this title. */
export const clickNotification = (app, title) => app.app.evaluate((_electron, wanted) => {
    globalThis.__dropgateNotifications.findLast((one) => one.title === wanted).emit('click');
}, title);
