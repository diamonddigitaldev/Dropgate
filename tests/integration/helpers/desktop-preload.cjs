// Test-only preload for the desktop app. The desktop fixtures load it with -r,
// before the app's own main script, so it's in place before the app does anything.
//
// It writes down what the app does that a person would notice outside its
// windows: notifications, the clipboard, windows being shown, uploads finishing,
// and the app quitting. Everything goes to the file named in DROPGATE_TEST_EVENTS,
// one JSON object per line, the moment it happens:
//   { at, pid, event: 'notification', title, body }
//   { at, pid, event: 'clipboard', text, types }      the app copied text, with these formats
//   { at, pid, event: 'clipboard-written' }           the copy finished, as the app sees it (or error)
//   { at, pid, event: 'clipboard-read-back', text }   what the clipboard held after
//                                                      (or error, if it couldn't be read)
//   { at, pid, event: 'window', id, session }          a window was created, in the app's UI session
//                                                      ('ui') or one of its isolated ones ('isolated')
//   { at, pid, event: 'window-shown', id }             it was shown
//   { at, pid, event: 'window-ready', id }             it finished setting itself up
//   { at, pid, event: 'upload-finished', status, error }  an upload's outcome (see below)
//   { at, pid, event: 'download-finished', status, error }  a download's outcome, from the transfer window
//   { at, pid, event: 'folder-picker', title, picked }  the system's folder picker was asked for, and what the test answered
//   { at, pid, event: 'shell', method, path }          the app asked the system to show (showItemInFolder) or open (openPath) a path: never done
//   { at, pid, event: 'request', url, session, persistent, page }
//                                                      a request to a server, as its session sent it: from
//                                                      which session, and which page (null: main's own)
//   { at, pid, event: 'ipc-large', channel, bytes }    a message to or from main bigger than IPC_LARGE
//   { at, pid, event: 'ipc-sizes', sizes }             as it quits: the biggest message main sent or got
//                                                      on each channel, in bytes, and how many
//   { at, pid, event: 'ipc-run', channel, run }        a run of 43 or more base64url characters in a
//                                                      message main sent or got, the first time it's seen:
//                                                      a link's key, or anything else 32 bytes long or more
//   { at, pid, event: 'transfer-changed', id, state }  main sent the window a transfer (transfer:changed):
//                                                      its ID and state only
//   { at, pid, event: 'tray', tooltip, labels }        the tray icon shows, or its menu changed
//   { at, pid, event: 'tray-gone' }                    the tray icon was taken away
//   { at, pid, event: 'power-save', action, type, id } the power-save blocker started or stopped
//   { at, pid, event: 'csp', message }                 a page's console said its Content Security Policy refused something
//   { at, pid, event: 'utility', name, pid: child }    a utility process was started: its file's name
//   { at, pid, event: 'error-box', title, content }    an error box was shown, such as Electron's for an
//                                                      uncaught exception in main: never really shown
//   { at, pid, event: 'exit', code }
// and when a page, or main, stopped answering (desktop-pauses.cjs).
//
// The tray icon is kept in globalThis.__dropgateTray, with its menu, so a test
// can click its items from main (app.evaluate()). And a test can say whether
// the app's main window counts as focused, with globalThis.__dropgateFocused
// (true or false; unset, it's the window's own): which window has the focus
// on a test machine isn't the test's to set.
//
// Unless DROPGATE_TEST_REAL_CLIPBOARD is 1, the clipboard and notifications are
// only written down: nothing is copied and nothing is shown, so running the tests
// leaves your clipboard alone. With it (as in CI), the app's own calls go through,
// and the clipboard is read back once each copy has finished, if the app is still
// running by then. (Holding the app open until then made it hang in CI on Linux:
// after a copy made just before the app quit, the read-back never finished.)
//
// On Linux, Electron's spell checker downloads its dictionaries from Google's
// servers as the app starts, unless the app turns it off, as the kit does. So
// every session the app creates is pointed at DROPGATE_TEST_DICTIONARY_URL
// instead, an address on this machine: if the app ever asks again, it asks
// there (desktop/dictionaries.spec.mjs).
//
// Every request to a server is written down with the session that sent it,
// from that session's own request hooks (webRequest): Chromium's net log
// names no session. And every message main sends or gets, over IPC or to and
// from its utility processes, is measured (v8's serialisation, as structured
// clone copies it), so a test can tell main never carries a file's bytes; and
// every long base64url run in one is written down, so a test can tell main
// never carried a secret 32 bytes long (an upload's manage token) either.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const v8 = require('node:v8');
const electron = require('electron');

const { app, BrowserWindow, clipboard, ipcMain, Notification, session, utilityProcess } = electron;

// Take this preload's own "-r <path>" back out of the command line, so the app
// sees only the arguments it would be given when launched normally.
const at = process.argv.findIndex((arg) => path.resolve(arg) === __filename);
if (at > 0 && ['-r', '--require'].includes(process.argv[at - 1])) process.argv.splice(at - 1, 2);

const EVENTS = process.env.DROPGATE_TEST_EVENTS;
if (!EVENTS) throw new Error('DROPGATE_TEST_EVENTS must name the file to write events to.');
const real = process.env.DROPGATE_TEST_REAL_CLIPBOARD === '1';

const record = (event) => fs.appendFileSync(EVENTS, `${JSON.stringify({ at: Date.now(), pid: process.pid, ...event })}\n`);

require('./desktop-pauses.cjs')(record);

// The system's Downloads folder, as the app asks for it, is the test's own
// (DROPGATE_TEST_DOWNLOADS): a test's downloads never land in yours.
const DOWNLOADS = process.env.DROPGATE_TEST_DOWNLOADS;
if (!DOWNLOADS || !path.isAbsolute(DOWNLOADS)) throw new Error("DROPGATE_TEST_DOWNLOADS must name the test's own Downloads folder.");
const getPath = app.getPath.bind(app);
app.getPath = (name) => (name === 'downloads' ? DOWNLOADS : getPath(name));

// The location data in the app's resources (from source, client/location-data,
// which may hold DB-IP's real files) is the test's own small databases
// (DROPGATE_TEST_LOCATION_DATA), and not there unless the test writes some: for
// main, which reads its month, and for the network service, which is named the
// folder. The packaged build's tests set none, so it reads what the build put in
// its resources. The monthly refresh's, in the profile, is the app's own.
const LOCATION_DATA = process.env.DROPGATE_TEST_LOCATION_DATA;
const RESOURCES_DATA = path.resolve(__dirname, '../../../client/location-data');
const sameFolder = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
/** A path in the resources' location data, as the test's; any other as it is. */
const locationPath = (file) => {
    if (!LOCATION_DATA || typeof file !== 'string') return file;
    const resolved = path.resolve(file);
    if (sameFolder(resolved, RESOURCES_DATA)) return LOCATION_DATA;
    return sameFolder(path.dirname(resolved), RESOURCES_DATA) ? path.join(LOCATION_DATA, path.basename(resolved)) : file;
};
const openFile = fs.promises.open;
fs.promises.open = function (file, ...rest) {
    return openFile.call(this, locationPath(file), ...rest);
};

// The system's folder picker is answered by the test: the folder it sets in
// globalThis.__dropgateFolderPick (app.evaluate()), or none (cancelled), so a
// test never waits on a dialog. Every one asked is written down. One stays open
// while the promise in globalThis.__dropgateFolderHold, if any, is pending.
const { dialog, shell } = electron;
const showOpenDialog = dialog.showOpenDialog.bind(dialog);
dialog.showOpenDialog = async (...args) => {
    const options = args.find((arg) => arg && typeof arg === 'object' && Array.isArray(arg.properties));
    if (!options?.properties.includes('openDirectory')) return showOpenDialog(...args);
    const pick = globalThis.__dropgateFolderPick;
    record({ event: 'folder-picker', title: options.title ?? null, picked: pick ?? null });
    await globalThis.__dropgateFolderHold;
    return pick ? { canceled: false, filePaths: [pick] } : { canceled: true, filePaths: [] };
};

// Show in Folder, and anything the app asks the system to open: written down,
// never done, so a test opens no Explorer window, and a test can tell nothing
// received was ever opened (openPath) or shown but in its folder.
for (const method of ['showItemInFolder', 'openPath']) {
    shell[method] = (target) => {
        record({ event: 'shell', method, path: target });
        return method === 'openPath' ? Promise.resolve('') : undefined;
    };
}

// An error box, such as the one Electron shows for an uncaught exception in
// main: written down, never shown, so a test isn't held by it and can tell it came.
dialog.showErrorBox = (title, content) => record({ event: 'error-box', title, content });

const DICTIONARIES = process.env.DROPGATE_TEST_DICTIONARY_URL;
if (!DICTIONARIES?.startsWith('http://127.0.0.1:')) {
    throw new Error('DROPGATE_TEST_DICTIONARY_URL must be an address on 127.0.0.1, for the spell checker\'s dictionaries.');
}
app.on('session-created', (created) => created.setSpellCheckerDictionaryDownloadURL(DICTIONARIES));
app.whenReady().then(() => session.defaultSession.setSpellCheckerDictionaryDownloadURL(DICTIONARIES));

// The app copies with clipboard.write([ClipboardItem]), the link and the
// formats that keep it out of the clipboard's history in one item. Its text is
// read back from the item (its own, never the OS clipboard's), which is
// asynchronous, so the app's quit waits until each copy is written down. It
// doesn't wait for the copy itself: that's the app's to do.
//
// With DROPGATE_TEST_COPY_DELAY_MS, each copy takes that much longer, as on a
// slow machine, or never finishes ('never'), so a test can tell the app waits
// for one before it quits, and for how long.
//
// With DROPGATE_TEST_WAYLAND, the app is told it runs on Wayland, where it may
// copy only after a press in its window. What it runs on stays as it is.
if (process.env.DROPGATE_TEST_WAYLAND === '1') {
    const getSwitchValue = app.commandLine.getSwitchValue.bind(app.commandLine);
    app.commandLine.getSwitchValue = (name) => (name === 'ozone-platform' ? 'wayland' : getSwitchValue(name));
}
const COPY_DELAY = process.env.DROPGATE_TEST_COPY_DELAY_MS ?? '0';
const slowly = () => new Promise((resolve) => {
    if (COPY_DELAY !== 'never') setTimeout(resolve, Number(COPY_DELAY));
});
let reading = 0;
app.on('will-quit', (event) => {
    if (reading === 0) return;
    event.preventDefault();
    const wait = setInterval(() => {
        if (reading > 0) return;
        clearInterval(wait);
        app.quit();
    }, 10);
});
const write = clipboard.write;
clipboard.write = function (items, ...rest) {
    reading++;
    const item = items?.[0];
    const types = [...(item?.types ?? [])];
    const recorded = Promise.resolve(types.includes('text/plain') ? item.getType('text/plain').then((blob) => blob.text()) : null)
        .then((text) => record({ event: 'clipboard', text, types }), (err) => record({ event: 'clipboard', error: String(err), types }))
        .finally(() => reading--);
    const written = recorded.then(COPY_DELAY === '0' ? undefined : slowly).then(() => (real ? write.call(this, items, ...rest) : undefined));
    const told = written.then(
        () => record({ event: 'clipboard-written' }),
        (err) => { record({ event: 'clipboard-written', error: String(err) }); throw err; },
    );
    if (!real) return written;
    told
        .then(() => clipboard.readText())
        .then(
            (held) => record({ event: 'clipboard-read-back', text: held }),
            (err) => record({ event: 'clipboard-read-back', error: String(err) }),
        );
    return written;
};

const show = Notification.prototype.show;
Notification.prototype.show = function (...args) {
    record({ event: 'notification', title: this.title, body: this.body });
    // Kept, for a test to click one: globalThis.__dropgateNotifications.at(-1).emit('click').
    (globalThis.__dropgateNotifications ??= []).push(this);
    if (real) return show.apply(this, args);
};

app.on('browser-window-created', (_event, win) => {
    const { id } = win;
    record({ event: 'window', id, session: win.webContents.session === session.defaultSession ? 'ui' : 'isolated' });
    win.on('show', () => record({ event: 'window-shown', id }));
});

// Whether a window of the app's own (the UI session's) is focused, as the test says, when it says.
const isFocused = BrowserWindow.prototype.isFocused;
BrowserWindow.prototype.isFocused = function (...args) {
    const said = globalThis.__dropgateFocused;
    if (typeof said === 'boolean' && !this.isDestroyed() && this.webContents.session === session.defaultSession) return said;
    return isFocused.apply(this, args);
};

// The tray icon and the power-save blocker are wrapped once the app is ready,
// before the app's own code can use them, and not touched before: Electron
// makes them when they're first asked for, and they're for a ready app only.
// (Asked for as this preload loaded, the app crashed in CI on Linux, or
// stopped answering on Windows, part-way through an upload.)
app.whenReady().then(() => {
    const { net, powerSaveBlocker, Tray } = electron;

    // The OS's word on being online, as a test says, when it says
    // (globalThis.__dropgateOnline, true or false; unset, it's the OS's own).
    const isOnline = net.isOnline.bind(net);
    net.isOnline = () => globalThis.__dropgateOnline ?? isOnline();

    // The tray icon: its tooltip and menu as they change, and when it goes.
    const setToolTip = Tray.prototype.setToolTip;
    Tray.prototype.setToolTip = function (tooltip, ...rest) {
        this.__tooltip = tooltip;
        return setToolTip.call(this, tooltip, ...rest);
    };
    const setContextMenu = Tray.prototype.setContextMenu;
    Tray.prototype.setContextMenu = function (menu, ...rest) {
        globalThis.__dropgateTray = this;
        this.__menu = menu;
        record({ event: 'tray', tooltip: this.__tooltip ?? null, labels: menu?.items.map((item) => item.label) ?? [] });
        return setContextMenu.call(this, menu, ...rest);
    };
    const destroyTray = Tray.prototype.destroy;
    Tray.prototype.destroy = function (...args) {
        if (globalThis.__dropgateTray === this) globalThis.__dropgateTray = null;
        record({ event: 'tray-gone' });
        return destroyTray.apply(this, args);
    };

    // The power-save blocker, as the app starts and stops it.
    const startBlocker = powerSaveBlocker.start.bind(powerSaveBlocker);
    const stopBlocker = powerSaveBlocker.stop.bind(powerSaveBlocker);
    powerSaveBlocker.start = (type) => {
        const id = startBlocker(type);
        record({ event: 'power-save', action: 'start', type, id });
        return id;
    };
    powerSaveBlocker.stop = (id) => {
        record({ event: 'power-save', action: 'stop', id });
        return stopBlocker(id);
    };
});

// Each request to a server, as the session that sends it sees it. The app
// hooks no request itself, so these listeners are the sessions' only ones.
// They only observe (onSendHeaders), so a request goes on without waiting for
// them. Electron 44 crashed now and then copying an upload's Blob body for an
// observing listener (electron/electron#55075, fixed in 45.1.0), and this was
// onBeforeSendHeaders until then.
const watchRequests = (ses) => ses.webRequest.onSendHeaders(({ url, webContents }) => {
    if (/^(https?|wss?):/.test(url)) {
        const page = webContents && !webContents.isDestroyed() ? path.basename(new URL(webContents.getURL()).pathname) || null : null;
        record({ event: 'request', url, session: ses === session.defaultSession ? 'ui' : 'isolated', persistent: ses.isPersistent(), page });
    }
});
app.on('session-created', watchRequests);
app.whenReady().then(() => watchRequests(session.defaultSession));

// The size of every message main sends or gets: over IPC (both ways), to its
// pages, and to and from its utility processes. The biggest on each channel
// is written down as the app quits, and any over IPC_LARGE at once.
const IPC_LARGE = 64 * 1024;
const sizes = {};
function measure(channel, value) {
    let bytes;
    try {
        bytes = v8.serialize(value).length;
    } catch {
        // Something structured clone can't copy (a port, a function) carries no file.
        bytes = 0;
    }
    const seen = sizes[channel] ?? { max: 0, count: 0 };
    sizes[channel] = { max: Math.max(seen.max, bytes), count: seen.count + 1 };
    if (bytes > IPC_LARGE) record({ event: 'ipc-large', channel, bytes });
    noteRuns(channel, value);
}
// 32 bytes in base64url is 43 characters: a link's key, or a manage token.
const runsSeen = new Set();
function noteRuns(channel, value) {
    let text;
    try {
        text = JSON.stringify(value);
    } catch {
        // Something JSON can't write (a port) carries no text.
        return;
    }
    for (const [run] of (text ?? '').matchAll(/[A-Za-z0-9_-]{43,}/g)) {
        if (runsSeen.has(run)) continue;
        runsSeen.add(run);
        record({ event: 'ipc-run', channel, run });
    }
}
// An upload's outcome a page told main of (engine:finished, upload:finished)
// is written down as main hears it. One main came to itself (Share with
// Dropgate stopped before it started: no server, the server's check, the
// warning declined) is written down as main tells the main window of it
// (upload:status), when it has one. While a page's report is being handled,
// main's own push of it isn't written down again. Nor is a success, which only
// the transfer window reports: main tells of it later, once the link is copied.
let reportedByPage = false;
const OUTCOMES = ['cancelled', 'error'];
// The downloads main started in the transfer window (engine:download): their outcomes are downloads', not uploads'.
const downloadIds = new Set();
app.on('web-contents-created', (_event, contents) => {
    const send = contents.send;
    contents.send = function (channel, ...args) {
        measure(`main → page ${channel}`, args);
        const [push] = args;
        if (channel === 'engine:download') downloadIds.add(push?.id);
        if (channel === 'upload:status' && OUTCOMES.includes(push?.type) && !reportedByPage) {
            record({ event: 'upload-finished', status: push.type, error: push.data?.error });
        }
        if (channel === 'transfer:changed') record({ event: 'transfer-changed', id: push?.id, state: push?.state, step: JSON.stringify([push?.state, push?.status, push?.canPause, push?.deadline, push?.reconnecting]) });
        return send.call(this, channel, ...args);
    };
    // What a page's CSP refused, as Chromium tells its console. (Electron 44 and later give the details on the event.)
    contents.on('console-message', (details, ...legacy) => {
        const message = typeof details?.message === 'string' ? details.message : String(legacy[1] ?? '');
        if (/Content Security Policy/i.test(message)) record({ event: 'csp', page: path.basename(new URL(contents.getURL() || 'about:blank').pathname), message });
    });
    const postMessage = contents.postMessage;
    contents.postMessage = function (channel, message, transfer) {
        measure(`main → page ${channel}`, message);
        return postMessage.call(this, channel, message, transfer);
    };
});
// With DROPGATE_TEST_GRANT_DELAY_MS, main's grants to the file service (and
// the revokes after them, in order) reach it that long after main sends them:
// the transfer window's first read, or a download's first open, which comes
// over its own port, then arrives before its grant, as it can by itself just
// after the file service starts (desktop/share.spec.mjs).
const GRANT_DELAY_MS = Number(process.env.DROPGATE_TEST_GRANT_DELAY_MS ?? 0);
const DELAYED = new Set(['grant-read', 'grant-output', 'revoke']);
// The network service runs with the test's adapters (network-stand-in.cjs), so
// a test never binds to a real one, or lists yours. It's kept in
// globalThis.__dropgateNetworkService, so a test can kill it (app.evaluate()).
const NETWORK_STAND_IN = path.join(__dirname, 'network-stand-in.cjs');
const fork = utilityProcess.fork;
utilityProcess.fork = function (modulePath, forkArgs = [], options = {}) {
    const name = path.basename(modulePath);
    const child = name === 'network-service.js'
        ? fork.call(this, NETWORK_STAND_IN, [modulePath, ...forkArgs.map(locationPath)], options)
        : fork.call(this, modulePath, forkArgs, options);
    record({ event: 'utility', name });
    if (name === 'network-service.js') globalThis.__dropgateNetworkService = child;
    const postMessage = child.postMessage;
    child.postMessage = function (message, transfer) {
        measure(`main → utility ${message?.type}`, message);
        if (GRANT_DELAY_MS > 0 && DELAYED.has(message?.type)) {
            setTimeout(() => postMessage.call(this, message, transfer), GRANT_DELAY_MS);
            return undefined;
        }
        return postMessage.call(this, message, transfer);
    };
    child.on('message', (message) => measure('utility → main', message));
    return child;
};

// The app answers its own channels with ipcMain.handle(), through the kit
// (kit.ipc.handle()). Wrapping it here, before the app starts, writes each one
// down before the app acts on it, and measures what it's sent and answers. A
// window says it's ready once it has loaded its settings and set up its
// buttons. An upload ends in the transfer window (engine:finished), or, one a
// window stopped before it started, in that window (upload:finished), or in
// main itself (above). A test can hold the files a code's sender offers on
// their way to main, and what comes after them, while the promise in
// globalThis.__dropgateOfferHold, if any, is pending: __dropgateOfferHeld is
// true once there's an offer waiting.
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => handle(channel, async (event, ...args) => {
    measure(`page → main ${channel}`, args);
    if (channel === 'window:ready') record({ event: 'window-ready', id: BrowserWindow.fromWebContents(event.sender)?.id });
    if (channel === 'upload:finished') record({ event: 'upload-finished', status: args[0]?.status, error: args[0]?.error });
    if (channel === 'engine:finished') {
        record({ event: downloadIds.has(args[0]) ? 'download-finished' : 'upload-finished', status: args[1]?.status, error: args[1]?.message });
    }
    const hold = globalThis.__dropgateOfferHold;
    if (hold && channel === 'engine:answer' && args[1]?.files) {
        globalThis.__dropgateOfferHeld = true;
        await hold;
    } else if (hold && channel === 'engine:finished') {
        // In the order they came.
        await hold;
        await new Promise(setImmediate);
    }
    const reporting = channel === 'upload:finished' || channel === 'engine:finished';
    // The handler tells the main window as it runs, before its first await.
    if (reporting) reportedByPage = true;
    let pending;
    try {
        pending = listener(event, ...args);
    } finally {
        if (reporting) reportedByPage = false;
    }
    const answer = await pending;
    measure(`main → page ${channel} (its answer)`, answer);
    return answer;
});

process.on('exit', (code) => {
    record({ event: 'ipc-sizes', sizes });
    record({ event: 'exit', code });
});
