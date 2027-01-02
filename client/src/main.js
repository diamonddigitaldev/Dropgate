const { app, BrowserWindow, dialog, clipboard, ClipboardItem, Notification, powerSaveBlocker, safeStorage, shell } = require('electron');
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const { countOf } = require('@diamonddigitaldev/electron-kit/format');

const {
    APP_NAME, AT_ONCE_RANGE, DIRECT_NEEDS_ANY_INTERFACE, DIRECT_REFUSED, INTERFACE_CHANGED, INTERFACE_UNAVAILABLE, IPC, MAIN_ONLY_SETTINGS, PARTIAL_FOLDER, SETTINGS_CHECKS, SETTINGS_DEFAULTS, SETTINGS_SCHEMA_VERSION, SIGN_INS_FILE, V3_STORE_KEYS, WINDOW, BATCH_DEBOUNCE_MS,
    TRANSFERS, migrateSettings,
} = require('./constants');
const { menuItems } = require('./menu');
const { Accounts } = require('./core/accounts');
const { serverLabel } = require('./server-names.js');
const { stunSourceOf } = require('./core/external-ip');
const { Handles, describeFile } = require('./core/handles');
const { DIRECT_CHECKS, directOf, mended } = require('./core/direct-settings');
const { endNotice, countsLine } = require('./core/notices');
const {
    ServerChecks, Servers, anyStepDown, canTake, encryptsBy, heldTo, modeInstead, movesOn, serverOf, serversBelow, stepDowns, uploadServerOf,
} = require('./core/servers');
const { shareUpload } = require('./core/share');
const { LinkCopies, isPlainKey } = require('./core/link-copies');
const { SignIns, vaultOf } = require('./core/sign-ins');
const { GOING, Pacer, Transfers, inFolder, isDirect, view } = require('./core/transfers');
const { createNetworkHost } = require('./network-host');
const { createTransferHost } = require('./transfer-host');
const { createTray } = require('./tray');
const { answerWindowChannels } = require('./window-channels');

// The house frame (electron-kit): one instance, the shared preload
// (window.kitAPI) on the app's session, the settings, the log, the menu, the
// theme push, the main window with its bounds kept, and the updater behind
// Settings > Update.
//
// - The settings are the kit's, under one "settings" key in config.json.
//   v3's were top-level keys, which v4 doesn't carry over (Will, 2026-10-03):
//   version 1 deletes them, once. windowBounds is the kit's key too.
// - The log is kept in memory, redacted, and on disk only while the person
//   keeps it there (keepLogOnDisk, off): v3 wrote debug.log at every launch,
//   with every argv's paths in it.
// - The updater checks GitHub 5 seconds after a packaged launch and when
//   asked, never sends an ID of the install, makes none, and deletes the one
//   v3's updater kept. As in v3, a launch for Share with Dropgate
//   doesn't check.
// - Windows' app ID is build.appId, the one the installer's Start menu
//   shortcut carries, so Share with Dropgate's notifications show.
// - Links open in the browser only on Dropgate's own pages, beside the ones
//   the kit shows (Credits, its donate link, the repository).
// - The files the app is opened with ("Open with", files dropped on its icon,
//   a second launch) reach Upload as the kit's files:opened (#93), every one
//   of them, bar a Share with Dropgate launch's, which are main's own.
// - A link is copied to the clipboard marked to stay out of Windows'
//   clipboard history and cloud clipboard, and out of KDE's: it holds the key.
//   Notifications say how many files, never which, and that a link was copied
//   only if it was (core/link-copies.js).
// - The window holds no path and runs no core. A file dropped, picked or
//   opened becomes a handle main made (core/handles.js); an upload is started
//   here and runs in the transfer window, which makes every request to a
//   server and reads its files from the file service, which main grants each
//   one (transfer-host.js). Main relays how it goes to the window, and never
//   carries a file's bytes. The window's channels are window-channels.js'.
// - Main's registry of transfers (core/transfers.js) holds every upload, the
//   window's and Share with Dropgate's alike: up to TRANSFERS.AT_ONCE run at
//   once, the rest queued in the order added, and a paused one takes no place.
//   A change of state reaches the window at once, and progress at most
//   TRANSFERS.UPDATES_PER_SECOND times a second each. Nothing in it survives
//   quitting.
// - Closing the main window while a transfer runs, is paused or is queued
//   hides it, and Dropgate's tray icon shows (tray.js); a notification says so
//   the first time. Once nothing is left, the app quits, as it would have when
//   the window closed. With nothing going, closing the window quits. On Linux
//   it stays in the tray while it has a finished upload's link, as a copied
//   link leaves the clipboard with the app: until the person opens or quits it.
// - Quitting (the tray's Quit, the menu's Exit, the OS) cancels every transfer
//   in the transfer window, each server told, before the app goes.
// - A finished upload can be deleted from its server (its Delete) while its
//   card is there: the transfer window does it with the upload's manage
//   token, which it keeps from the upload's end until the card is removed or
//   the app quits. Main knows only whether it can: the token never leaves the
//   transfer window.
// - While anything runs, the system isn't let suspend the app
//   ('prevent-app-suspension'); the transfer window's timers are never slowed.
// - Notifications about transfers ending come only while the main window
//   isn't in front of the person (not focused, or in the tray): those ending
//   together are told of in one (core/notices.js).
// - A download starts from a link pasted into Download: main checks its shape
//   and hands it to the transfer window, which reads its list of files with
//   no lease (the server counts nothing) and keeps the link for the download;
//   main keeps only the server's address and host, and never stores or logs
//   the link. Downloads run in the registry with uploads. Each is saved in its
//   Save to folder (Settings > Transfers' downloads folder, the system's
//   Downloads unless one was chosen, or one chosen with the system's picker
//   for it, which the window knows by an ID and a name): the file service
//   writes it in the partial folder in the profile under a random name, and
//   moves it into place under a name made safe and unique there, replacing
//   nothing, with Windows' Mark of the Web. A bundle's (all its files, or
//   those chosen) is saved as files in a new folder of its own there, or as
//   one ZIP. Main empties the partial folder at every start and at quit, and
//   shows a saved file in its folder when asked (Show in Folder), or opens a
//   bundle's own folder (Open Folder), never opening anything received.
// - The page changes its settings through the kit, which refuses it the
//   downloads folder and the saved servers (MAIN_ONLY_SETTINGS) and holds
//   transfers at once to its range (SETTINGS_CHECKS); main hears each change,
//   and tells the registry when transfers at once changes.
// - The saved servers (core/servers.js) are kept in the settings, in order,
//   each with its settings for new uploads, and one of them the default: a
//   new upload and Share with Dropgate start on it. Main alone changes them,
//   as the page asks (window-channels.js); a server is checked by the
//   transfer window before it's saved, and what a check found is kept in
//   memory only, for Settings > Servers to show.
// - The fallback (fallBack()): an upload that allows it (its Allow Fallback,
//   from its server's), that its server can't take before any byte is sent
//   (not reached, uploads off, too big, full, a lifetime it doesn't allow,
//   needing an update), moves to the next saved server below it, each checked
//   only then, by main, from its own memory of each check: never an address
//   or a word from the page. A server that would be a step down (plain HTTP
//   after HTTPS, not end-to-end encrypted, a shorter lifetime or fewer
//   downloads) is never used without the window asking; answered
//   with anything but yes, the upload stops. Once its server has taken its
//   start, a failure fails it, with Retry. It carries nothing from one server
//   to the next but its files and options.
// - Signing in (core/accounts.js), on a server with accounts on: the page
//   hands main an account number, which the transfer window signs in with and
//   nothing keeps. Main keeps the token it gets, with when it ends and the
//   account's role and name, in one file beside config.json, encrypted whole
//   by the system (core/sign-ins.js), or in memory only where the system has
//   no keyring. An upload is given its server's token as it needs it; with
//   none, or once it has ended, the main window comes forward with Sign In
//   (Share with Dropgate's too), and cancelled, the upload fails, or moves on
//   where it allows fallback. The log says nothing of any of it but that the
//   file couldn't be read or written.
// - A chosen adapter (Settings > Network, network-host.js) holds every request
//   the transfer window makes, and every update check and download, to it,
//   through the network service, and it fails closed. As it goes (or the service exits), everything running is stopped
//   and fails, saying so, with Retry (stopRunning()); one queued fails at its
//   turn, a paused one stays paused and its Resume is refused, and a server
//   check says why, asking nothing. The code is the client's own, so no
//   fallback moves an upload for it: every server would fail the same way.
//   Nothing restarts by itself.
// - The External IP, with its switch on and the app showing a window: asked of
//   the default server's STUN server, from its last check this run
//   (core/external-ip.js). What it finds stays in memory, never written or logged,
//   and so do its country and ISP, looked up on the machine (core/location.js).
//   The bottom bar (networkBar, off by default) draws the same health and
//   addresses: it starts nothing and asks nothing of its own. With its switch
//   on (locationRefresh, off by default), the location data is refreshed from
//   DB-IP once a month, through the adapter, at launch.
// Share with Dropgate (Windows' context menu) launches the app with a file's
// path and --upload. Main makes the upload itself, with no window: to the
// default server, checked by the transfer window, with its settings for new
// uploads, queued in the registry like any other. A server with no
// end-to-end encryption opens the main window to ask first (the Upload
// Security Warning), and the share waits for the answer. A launch made only
// for sharing quits once every share has ended. Windows starts one launch per
// file selected, so the files of every launch reaching the app within 500 ms
// of the last are uploaded together, as one bundle; one launch can carry
// several. Shares gathered apart run side by side.
const wasLaunchedForBackgroundTask = process.argv.includes('--upload');

const kit = require('@diamonddigitaldev/electron-kit/main').start({
    appId: 'com.diamonddigitaldev.dropgateclient',
    // package.json's name, dropgate-client, names the userData folder, so it stays.
    name: APP_NAME,
    settings: {
        defaults: SETTINGS_DEFAULTS,
        version: SETTINGS_SCHEMA_VERSION,
        migrate: migrateSettings,
        obsoleteKeys: V3_STORE_KEYS,
        mainOnly: [...MAIN_ONLY_SETTINGS],
        checks: { ...SETTINGS_CHECKS, ...DIRECT_CHECKS },
    },
    log: 'memory',
    // A Share with Dropgate launch's files are main's to upload (handleArgs()), not Upload's to add.
    files: { except: ['--upload'] },
    credits: {
        lines: [
            ['Created and maintained by ', { text: 'Diamond Digital Development', href: 'https://diamonddigital.dev' }, '.'],
            ['Logo designed by ', { text: 'TheFuturisticIdiot', href: 'https://github.com/TheFuturisticIdiot' }, '.'],
            'This software is licensed under the GNU General Public License v3.0.',
            'Dropgate Server is licensed under the GNU Affero General Public License v3.0.',
            '@dropgate/core is licensed under the Apache License v2.0.',
            // Compiled into core's copy, which this app loads; MIT asks for the notice, which that copy starts with.
            ['Cryptography from ', { text: 'noble', href: 'https://paulmillr.com/noble/' }, ' (@noble/curves, @noble/hashes and @noble/ciphers), licensed under the MIT License.'],
            // CC BY 4.0 asks for the credit and a link to the licence itself.
            ['Location data: ', { text: 'IP Geolocation by DB-IP', href: 'https://db-ip.com' }, ', licensed under the ', { text: 'Creative Commons Attribution 4.0 International License', href: 'https://creativecommons.org/licenses/by/4.0/' }, '.'],
            ['Country flags from ', { text: 'flag-icons', href: 'https://github.com/lipis/flag-icons' }, ', licensed under the MIT License.'],
            ['QR codes from ', { text: 'qr-code-styling', href: 'https://github.com/kozakdenys/qr-code-styling' }, ', licensed under the MIT License.'],
            'Privacy and anonymity is a human right. Nobody should have to give anything for their right to data freedom.',
        ],
        donate: 'https://buymeacoff.ee/willtda',
    },
    menu: { items: menuItems({ openFile: handleOpenDialog }) },
    updates: wasLaunchedForBackgroundTask ? { checkOnLaunch: false } : {},
    openExternal: { allow: ['https://github.com/diamonddigitaldev/Dropgate/'] },
});

// A direct transfer limit edited by hand to one core doesn't take goes back to its default. One that can't be written is left: directOf() leaves it out.
const outOfRange = mended(kit.settings.get(), SETTINGS_DEFAULTS);
if (kit.primary && Object.keys(outOfRange).length > 0) {
    try {
        kit.settings.set(outOfRange);
    } catch (error) {
        kit.log.warn(`Couldn't save a direct transfer limit's default (${error?.code ?? 'error'}).`);
    }
}

/** Transfers at once, as Settings > Transfers has it, held to its range. */
function atOnceSetting() {
    const n = kit.settings.get().transfersAtOnce;
    return Number.isSafeInteger(n) ? Math.min(AT_ONCE_RANGE.MAX, Math.max(AT_ONCE_RANGE.MIN, n)) : TRANSFERS.AT_ONCE;
}

// Transfers at once reaches the registry as it changes.
kit.settings.onChange((changes) => {
    if (Object.hasOwn(changes, 'transfersAtOnce')) transfers.setAtOnce(atOnceSetting());
    if (Object.hasOwn(changes, 'externalIpCheck')) network?.setCheck(changes.externalIpCheck === true);
    if (Object.hasOwn(changes, 'networkBar')) network?.setBar(changes.networkBar === true);
    if (Object.hasOwn(changes, 'locationRefresh')) network?.setRefresh(changes.locationRefresh === true);
});

// The saved servers, and the default, in the settings: main's alone. What
// each one's last check found is kept in memory only. The default's is where
// the External IP is asked, and the launch's check may be waiting for it.
const servers = new Servers(kit.settings);
const checks = new ServerChecks((id) => {
    // Its uploads waiting that it can't take in their mode take the other.
    transfers.switchModes((card) => (card.savedServer?.id === id ? modeInstead(card, checks.get(id), { adapterChosen: adapterChosen() }) : null));
    if (id === servers.default()?.id) network?.serverChecked();
    // Whoever is signed in there is read again: their name may have changed, or the sign-in ended.
    accounts.checked(id, checks.get(id)).catch(() => {});
});

// The sign-ins, read once the app is ready (the system's encryption isn't there before), and who is signed in.
const signIns = new SignIns({
    file: path.join(app.getPath('userData'), SIGN_INS_FILE),
    vault: vaultOf(safeStorage),
    warn: (what) => kit.log.warn(what),
});
const accounts = new Accounts({
    signIns,
    servers,
    ask: async (server, action, secret) => {
        // Nobody would see the new number.
        if (quitting && ['rotate', 'redeem'].includes(action)) return { code: null, message: 'The app is quitting.' };
        // The person uses the window for more than a share's question: it stays once the share ends.
        if (!['sign-in', 'sign-out', 'session'].includes(action)) askWindow = null;
        return host.account(server, action, secret);
    },
    changed: () => sendTo(mainWindow(), IPC.SERVERS_CHANGED, listedServers()),
    bringForward: () => windowToAsk().webContents.id,
    show: (owner, question) => {
        if (readyWindows.has(owner)) sendTo(mainWindow(), IPC.ACCOUNT_ASK, question);
    },
    over: (owner, id) => {
        if (readyWindows.has(owner)) sendTo(mainWindow(), IPC.ACCOUNT_ASK_OVER, { id });
    },
    waits: (upload, waits) => transfers.signingIn(upload, waits),
});

// Where downloads are written until they're whole: emptied at every start and at quit.
const partials = path.join(app.getPath('userData'), PARTIAL_FOLDER);

/** Empty the partial folder: nothing of a download that didn't finish (a crash's, too) is kept. */
function emptyPartials() {
    try {
        fs.rmSync(partials, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
        kit.log.warn(`Couldn't empty the partial downloads folder (${error?.code ?? 'error'}).`);
    }
}

// The folders each window chose with the system's picker (Save to, Settings >
// Transfers), by an ID made here: the window knows a folder by it and its name
// only. In memory only, for this run.
const chosenFolders = new Map();

// Electron 43+ opens file dialogs in Downloads unless told otherwise. Remember the
// last folder for this session only, so it's never written to disk.
let lastOpenDialogDir;

// The files handed to each window, from Open File, a drop or a pick: the
// window gets a handle, and main keeps the path (core/handles.js).
const handles = new Handles();

// The transfer window and the file service (transfer-host.js), once the app is ready.
let host = null;

// The chosen adapter's side of main (network-host.js), once the app is ready.
let network = null;

// The transfers stopped in the transfer window because of the adapter, by ID, with why, until their outcome comes.
const stopped = new Map();

// The registry of transfers: a window's own keep that window (owner); a
// share's has none, keeps the window asked about it while it waits for the
// answer (ask), and its server. Each keeps its files' paths, names and sizes;
// the transfer window gets a read grant for each file, never its path.
const transfers = new Transfers({
    atOnce: atOnceSetting(),
    start: runTransfer,
    resume: resumeQueued,
    changed: transferChanged,
    removed: (card) => {
        pacer.drop(card.id);
        // A finished upload's manage token goes with its card.
        host?.forget(card.id);
        sendTo(mainWindow(), IPC.TRANSFER_REMOVED, [card.id]);
        followGoing();
    },
});

/** The transfers going: running, paused or queued. Waiting and ended ones aren't, nor is a direct one until it's accepted. */
const goingTransfers = () => transfers.list().filter((card) => GOING.includes(card.state) && card.state !== 'sharing');

/** The connection by code under way, if any: the ID its download will have, and the window that asked. */
let codeTry = null;

/** What's going, for the tray and the window's title: a code being tried waits too, with no card yet. */
function countsNow() {
    const counts = transfers.counts();
    if (codeTry) counts.sharing++;
    return counts;
}

/** The view a window is to show once its page is ready, for a notification clicked with no window open. */
let viewDue = null;

// Each transfer as the window draws it: a change of state at once, its progress at most TRANSFERS.UPDATES_PER_SECOND times a second.
const pacer = new Pacer(TRANSFERS.UPDATES_PER_SECOND, (_id, card) => sendTo(mainWindow(), IPC.TRANSFER_CHANGED, card));

// The app's own windows: the main one (the kit's). Share with Dropgate makes none.
const appWindows = new Set();

// The windows whose page has set itself up, by webContents id: a share's question goes to one only once it has.
const readyWindows = new Set();

// Share with Dropgate: the files of the launches arriving now, gathered for
// 500 ms (Windows launches one process per selected file, and they're
// uploaded as one bundle), and the shares under way: being checked, asked
// about, queued or uploading. Each is { notice }, its progress notification.
let batchFiles = [];
let batchTimer = null;
const shares = new Set();
// The main window, when it was opened only to ask a share's question: it closes once no share is left.
let askWindow = null;
// The batch is gathered from once the app is ready, with its own launch's files
// in it: the other launches can arrive while it's still starting.
let readyForShares = false;

// The tray icon, while the main window is closed with transfers going, and whether its notification has been shown this run.
const tray = createTray({ icon: path.join(__dirname, 'img', 'dropgate'), open: openFromTray, quit: () => app.quit() });
let toldOfTray = false;

// Core's code for an upload with no sign-in to give a server that wants one.
const SIGN_IN_NEEDED = 'AUTH_REQUIRED';

// The first direct connection of each run asks the graphics card which video it can encode, and the transfer window stops
// until it answers: seconds, on some. Dropgate sends no video, so it isn't asked.
app.commandLine.appendSwitch('disable-accelerated-video-encode');

// Quitting: from before-quit on, nothing starts and the window no longer hides
// to the tray; once the transfer window has cancelled everything, it quits.
let quitting = false;
let readyToQuit = false;

// Copies the clipboard hasn't finished taking, each settling once it has, or couldn't, or after TRANSFERS.QUIT_WAIT_MS: quitting waits for them.
const copies = new Set();

// A finished upload's link, copied now or once it can be. Electron leaves the display it runs on in this switch.
const onWayland = process.platform === 'linux' && app.commandLine.getSwitchValue('ozone-platform') === 'wayland';
const linkCopies = new LinkCopies({
    copy: copyPrivately,
    linkOf: (id) => transfers.get(id)?.link,
    copied: (id, copied) => {
        // Not told of yet, it's told of as it is now.
        for (const end of ends) if (end.id === id) end.link = copied ? 'copied' : 'failed';
        sendTo(mainWindow(), IPC.UPLOAD_STATUS, { type: 'success', data: { id, copied } });
    },
    needsPress: onWayland,
});

// The power-save blocker's ID while anything runs.
let powerBlocker = null;

// Transfers that ended while nobody was looking, to tell of in one notification.
let ends = [];
let endsTimer = null;
// How many have ended, so they're told of in that order, however long a link took to copy.
let endCount = 0;
// Finished uploads still to be told of, once it's known whether their links were copied.
let telling = 0;

const mainWindow = () => kit.windows.main();

/**
 * Send a window's page a message, unless the window or its page has gone. As
 * a window closes, its page goes before the window does, and a send to it
 * then would throw.
 */
function sendTo(win, channel, payload) {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.send(channel, payload);
}
const ICON = path.join(__dirname, 'img', 'dropgate');

function createWindow({ show } = {}) {
    return watchWindow(kit.windows.createMain({
        page: path.join(__dirname, 'index.html'),
        size: { width: WINDOW.WIDTH, height: WINDOW.HEIGHT },
        min: { width: WINDOW.MIN_WIDTH, height: WINDOW.MIN_HEIGHT },
        title: APP_NAME,
        icon: ICON,
        webPreferences: { preload: path.join(__dirname, 'preload.js') },
        ...(show === undefined ? {} : { show }),
    }));
}

/** Whether Share with Dropgate has anything under way: files gathering, or shares being checked, asked about, queued or uploading. */
const sharing = () => shares.size > 0 || batchFiles.length > 0 || batchTimer !== null;

/** Whether anything keeps the app going with no window: a transfer running, paused, queued or shared directly, or a share under way. */
const going = () => transfers.busy() || sharing();

/** Whether the person is looking at the main window: it's shown and in front. */
const watched = (win = mainWindow()) => Boolean(win) && win.isVisible() && win.isFocused();

/**
 * One of the app's windows. The files handed to it, an upload it made but
 * never started, and a share's question it was asked and never answered (the
 * share is declined), go with it. Closed while anything is going, it hides
 * instead, and the tray icon shows. When the last one closes, the transfer
 * host closes too (its window is hidden, and would keep the app running with
 * nothing open), so the app quits with its windows, as it always has: unless
 * a share is under way, which runs with no window, and quits the app once
 * it's done (settle()). While an account's new number is still to be shown it stays:
 * it shows the number this once, and the old one may be no use already.
 */
function watchWindow(win) {
    if (appWindows.has(win)) return win;
    appWindows.add(win);
    network?.windowOpened();
    const owner = win.webContents.id;
    win.on('close', (event) => {
        if (quitting) return;
        if (accounts.numberDue && !win.webContents.isCrashed()) {
            event.preventDefault();
            // Minimised, it would seem to ignore the press: the number is what it waits for.
            if (win.isMinimized()) toFront(win);
            return;
        }
        // Closing already: declining its questions mustn't close it again.
        if (askWindow === win) askWindow = null;
        declineQuestionsOf(owner);
        if (!going()) return;
        event.preventDefault();
        win.hide();
        tray.show(countsNow());
        if (!toldOfTray) {
            toldOfTray = true;
            // A share still being checked is going too, though it isn't a transfer yet.
            const kinds = transfers.list().filter((card) => GOING.includes(card.state)).map((card) => (isDirect(card) ? 'transfer' : card.kind));
            const count = Math.max(1, kinds.length);
            const noun = kinds.every((kind) => kind === 'upload') ? 'upload' : kinds.every((kind) => kind === 'download') ? 'download' : 'transfer';
            showNotification('Still Running in the Tray', `${countOf(count, noun)} ${count === 1 ? 'goes' : 'go'} on in the background. Open or quit ${APP_NAME} from its tray icon.`);
        }
    });
    win.on('show', () => {
        tray.hide();
        linkCopies.opened();
    });
    win.on('blur', () => linkCopies.left());
    win.webContents.on('input-event', (_event, input) => {
        if (input.type === 'mouseDown') linkCopies.pressed(input.button === 'left');
    });
    win.webContents.on('before-input-event', (_event, input) => {
        if (input.type === 'keyDown') linkCopies.pressed(isPlainKey(input));
    });
    win.webContents.once('destroyed', () => {
        readyWindows.delete(owner);
        // Its Settings > Network went with it.
        network?.watch(false);
        handles.dropOwner(owner);
        declineQuestionsOf(owner);
        cancelCode(owner);
        for (const card of transfers.list()) {
            if (card.owner === owner && ['reading', 'waiting'].includes(card.state)) transfers.withdraw(card.id);
        }
        for (const [folder, chosen] of chosenFolders) if (chosen.owner === owner) chosenFolders.delete(folder);
    });
    win.on('closed', () => {
        appWindows.delete(win);
        if (askWindow === win) askWindow = null;
        setImmediate(() => {
            // A server asked for a sign-in or told of a sign-out answers first.
            const close = () => {
                if (appWindows.size > 0 || going()) return;
                // Closing the transfer window quits the app: a link just copied comes first (settle()).
                if (copies.size > 0) settle();
                else host?.close();
            };
            if (appWindows.size === 0 && !going() && host?.busy) host.quit().finally(close);
            else close();
        });
    });
    return win;
}

/** A window closing: every question it was asked and never answered is declined: a share's, a fallback's (the upload stops), or a sign-in's. */
function declineQuestionsOf(owner) {
    accounts.declineOwner(owner);
    for (const card of transfers.list()) {
        if (card.ask?.owner !== owner || card.state !== 'waiting') continue;
        if (card.ask.fallback) declineFallback(card.id);
        else declineShare(card.id);
    }
}

/**
 * @param {string} title
 * @param {string} body
 * @param {'upload' | 'download' | null} [view] - The view it's about: a click opens the window on it, and with none, as it was.
 */
function showNotification(title, body, view = null) {
    const notification = new Notification({ title, body });
    notification.on('click', () => {
        const win = mainWindow() ?? createWindow();
        toFront(win);
        if (view === null) return;
        if (readyWindows.has(win.webContents.id)) sendTo(win, IPC.VIEW_SHOW, view);
        else viewDue = { owner: win.webContents.id, view };
    });
    notification.show();
    return notification;
}

/** The tray's Open Dropgate Client: the main window, shown again (and the icon goes). */
function openFromTray() {
    const win = mainWindow() ?? createWindow();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
}

/** A file on disk, handed to a window as a handle: it may upload it from now on, as it is now. */
const handOver = (win, filePath) => handles.add(win.webContents.id, filePath);

if (kit.primary) {
    // A second launch: the kit restores and focuses the main window, if there is
    // one. A share is uploaded in the background; anything else opens the main
    // window if it isn't open.
    app.on('second-instance', (_event, commandLine) => {
        if (commandLine.includes('--upload')) {
            handleArgs(commandLine);
        } else if (!mainWindow()) {
            createWindow();
        }
    });

    kit.ready.then(() => {
        // Anything a run before left part-written (a crash's) goes before anything runs.
        emptyPartials();
        // Who is signed in reaches the window once it's read, which nothing waits for but an upload that needs it.
        accounts.load();
        // Before anything can make a request: a saved adapter holds the session from here on.
        network = createNetworkHost({
            kit,
            session: kit.sessions.isolated('transfer'),
            onUnavailable: (reason) => stopRunning(reason, INTERFACE_UNAVAILABLE),
            onChanging: () => stopRunning('The network interface changed.', INTERFACE_CHANGED),
            onChanged: (state) => sendTo(mainWindow(), IPC.NETWORK_CHANGED, state),
            stunSource: () => {
                const saved = servers.default();
                return stunSourceOf(saved, saved ? checks.get(saved.id) : null);
            },
        });
        app.on('will-quit', () => network.close());
        host = createTransferHost({
            kit,
            network,
            appInfo: { name: APP_NAME, version: app.getVersion() },
            onUpdate: (id, snapshot) => transfers.updated(id, snapshot),
            onShare: (id, share) => transfers.shared(id, share),
            onPauseEnding: pauseEnding,
            onTokensLost: tokensLost,
            onSaved: (id, filePath) => transfers.saved(id, filePath),
            onCredential: (id, { reason, begun }) => {
                const card = transfers.get(id);
                // Cancelled, it moves on: only where it allows that, nothing was sent, and there's a server below.
                const fallback = !isDirect(card) && card.options.allowFallback === true && !begun && serversBelow(servers.list().servers, card.savedServer.id).length > 0;
                return accounts.credential(id, card.savedServer.id, { reason, fallback }, () => !quitting && transfers.has(id) && GOING.includes(transfers.get(id).state));
            },
            partials,
            onFinished: (id, finished) => {
                accounts.release(id);
                const transfer = transfers.get(id);
                if (!transfer || isDirect(transfer)) {
                    endDirect(id, finished);
                    return;
                }
                // Stopped for the adapter, or failed with it gone: that's why, whatever the transfer window saw.
                const why = stopped.get(id) ?? (finished.status === 'error' && network.refusal() ? { message: network.refusal(), code: INTERFACE_UNAVAILABLE } : null);
                stopped.delete(id);
                const outcome = why && finished.status !== 'success' ? { status: 'error', message: why.message, code: why.code } : finished;
                const { status, link } = outcome;
                // An upload asks for a sign-in again once: one that ends after that needs another as much as one never given.
                const code = outcome.code === 'AUTH_EXPIRED' ? SIGN_IN_NEEDED : outcome.code;
                const message = messageOf(transfer, outcome.message, code);
                // Refused before any byte was sent, an upload that allows it moves on.
                if (transfer.kind === 'upload' && !quitting && movesOn(transfer, outcome)) {
                    kit.log.info(`An upload's server couldn't take it (${outcome.code}): Trying the next saved server.`);
                    fallBackOrFail(transfer, message, code);
                    return;
                }
                const result = status === 'error' ? { status, error: message, ...(code ? { code } : {}) } : { status, ...(link ? { link } : {}) };
                const card = transfers.ended(id, result);
                if (card?.kind === 'download') finishDownload(result, card);
                else finishUpload(result, card);
            },
        });
        app.on('before-quit', beforeQuit);
        if (!wasLaunchedForBackgroundTask) createWindow();
        readyForShares = true;
        handleArgs(process.argv);
        // A share that reached the app while it started, from another launch.
        scheduleBatch();
    });
}

answerWindowChannels({
    kit,
    handles,
    transfers,
    servers,
    checks,
    accounts,
    host: () => host,
    network: () => network,
    adapterChosen: () => adapterChosen(),
    windowReady,
    start: startUpload,
    pause: (id) => (transfers.pause(id) ? host.pause(id) : Promise.resolve({})),
    resume: (id) => {
        // Refused while the adapter's gone: it stays paused, and the server's deadline still applies.
        const refused = network?.refusal();
        if (refused) return Promise.resolve({ message: refused });
        return transfers.resume(id) ? host.resume(id).finally(() => transfers.resumed(id)) : Promise.resolve({});
    },
    cancel: cancelUpload,
    delete: deleteUpload,
    busy: going,
    failed: (result) => finishUpload(result),
    copyLink: (link) => {
        linkCopies.replaced();
        return copyPrivately(link);
    },
    copyCode: (code) => {
        linkCopies.replaced();
        return copyPrivately(code);
    },
    numberShown,
    // In its groups of four, as the page shows it.
    copyNumber: (number) => {
        linkCopies.replaced();
        return copyPrivately(number.replace(/(\d{4})(?=\d)/g, '$1 '));
    },
    addDownload,
    connectByCode,
    cancelCode,
    decline: (id) => host.directDecline(id),
    saveTo: (ids, folder, owner) => transfers.saveTo(ids, saveToOf(folder, owner)),
    show: showSaved,
    chooseFolder,
    chose: (owner, folder) => chosenFolders.get(folder)?.owner === owner,
    defaultFolder,
    setDefaultFolder,
});

/**
 * Show in Folder: the folder a finished download was saved in, with its file
 * (or ZIP) selected. Open Folder, for a bundle saved as files: its own folder,
 * opened, once it's checked to be a folder still (never a file, or a link to
 * one: nothing received is ever opened).
 * @param {string} id
 */
function showSaved(id) {
    const card = transfers.get(id);
    if (!inFolder(card)) {
        shell.showItemInFolder(card.saved);
        return;
    }
    let folder = false;
    try {
        folder = fs.lstatSync(card.saved).isDirectory();
    } catch {
        // Moved or deleted since.
    }
    if (!folder) throw new Error("The download's folder isn't there any more.");
    shell.openPath(card.saved);
}

/** A folder's name for the window: its own, or a drive's root as it's written. */
const labelOf = (folder) => path.basename(folder) || folder;

/** Where new downloads are saved: Settings > Transfers' folder, or the system's Downloads. */
function defaultFolder() {
    const { downloadFolder } = kit.settings.get();
    const folder = typeof downloadFolder === 'string' && path.isAbsolute(downloadFolder) ? downloadFolder : app.getPath('downloads');
    return { path: folder, label: labelOf(folder), chosen: folder === downloadFolder };
}

/** A download's Save to, as the window knows it: the default, or a folder it chose, by ID, with its name. */
function saveToOf(folder, owner) {
    if (folder === 'default') return { folder, label: defaultFolder().label };
    const chosen = chosenFolders.get(folder);
    if (chosen?.owner !== owner) throw new Error('Expected a folder this window chose.');
    return { folder, label: chosen.label };
}

/**
 * The system's folder picker, over the window that asked: the folder it
 * picks gets an ID for that window, for this run, and the window is told the
 * ID and the folder's own name, never its path.
 * @param {Electron.WebContents} sender
 */
async function chooseFolder(sender) {
    const win = BrowserWindow.fromWebContents(sender) ?? mainWindow();
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        properties: ['openDirectory', 'createDirectory'],
        title: 'Choose a Folder',
        buttonLabel: 'Choose',
        defaultPath: defaultFolder().path,
    });
    if (canceled || filePaths.length === 0) return null;
    const folder = randomUUID();
    chosenFolders.set(folder, { owner: sender.id, path: filePaths[0], label: labelOf(filePaths[0]) });
    return { folder, label: labelOf(filePaths[0]) };
}

/**
 * Settings > Transfers' Browse (a folder the window chose) or Reset (null:
 * the system's Downloads): saved, and every download still waiting on the
 * default shows its new name.
 */
function setDefaultFolder(owner, folder) {
    kit.settings.set({ downloadFolder: folder === null ? null : chosenFolders.get(folder).path });
    const waiting = transfers.list().filter((card) => card.kind === 'download' && card.saveTo?.folder === 'default').map((card) => card.id);
    transfers.saveTo(waiting, saveToOf('default', owner));
    return defaultFolder();
}

/**
 * A link pasted into Download, its shape checked: a download that reads its
 * list of files in the transfer window (with no lease: nothing is counted),
 * then waits for Download, saved to the default folder unless it's changed.
 * The link goes to the transfer window, and main keeps none of it: only the
 * server's address and host, for the card. A direct transfer's link connects
 * to its sender at once, and its files are offered here before any is saved.
 * @param {number} owner
 * @param {{ link: string, server: { url: string, allowInsecure: boolean }, host: string, direct?: true }} download
 */
function addDownload(owner, { link, server, host: linkHost, direct = false }) {
    const card = transfers.add({ kind: 'download', direct, owner, server, host: linkHost, files: [], options: null, saveTo: saveToOf('default', owner) });
    const { id } = card;
    if (direct) {
        host.keepLink(id, link);
        startUpload(id, server);
        return { id };
    }
    host.metadata(id, link).then((answer) => {
        if (answer.message) transfers.ended(id, { status: 'error', error: answer.message });
        else transfers.read(id, answer);
    }, () => transfers.ended(id, { status: 'error', error: "The link's list of files couldn't be read." }));
    return { id };
}

/** Whether an adapter is chosen: no direct transfer runs then, as WebRTC can't be held to one. */
const adapterChosen = () => Boolean(network && network.state().name !== null);

/**
 * Connect to a direct transfer's sender by its code, for a window: the code
 * goes to the transfer window, and main keeps none of it. Its download is made
 * once the files are offered. One at a time: a new one cancels the last.
 * @param {number} owner
 * @param {{ server: { url: string, allowInsecure: boolean }, host: string, code: string }} by
 * @returns {Promise<{ id: string } | { cancelled: true, by?: 'peer' } | { message: string, code?: string }>}
 */
async function connectByCode(owner, { server, host: serverHost, code }) {
    if (codeTry) cancelCode(codeTry.owner);
    if (adapterChosen()) return { message: DIRECT_REFUSED, code: DIRECT_NEEDS_ANY_INTERFACE };
    const id = randomUUID();
    codeTry = { id, owner };
    followGoing();
    const answer = await host.directConnect(id, directOf(kit.settings.get()), { server, code });
    const wanted = codeTry?.id === id;
    if (wanted) codeTry = null;
    followGoing();
    const why = stopped.get(id);
    if (answer.files && wanted && !why) {
        transfers.add({ id, kind: 'download', direct: true, offered: true, owner, server, host: serverHost, files: answer.files, options: null, saveTo: saveToOf('default', owner) });
        tellOfOffer();
        return { id };
    }
    // Offered as it was cancelled: it goes, and its end is nobody's to hear.
    if (answer.files) host.cancel(id);
    else stopped.delete(id);
    // The app may have waited only for this.
    if (wanted) settle();
    if (why) return why;
    if (answer.status === 'error') return { message: answer.message, ...(answer.code ? { code: answer.code } : {}) };
    return { cancelled: true, ...(answer.by ? { by: answer.by } : {}) };
}

/** Stop a window's connecting by code, if it is. */
function cancelCode(owner) {
    if (codeTry?.owner !== owner) return;
    const { id } = codeTry;
    codeTry = null;
    host.cancel(id);
    followGoing();
}

/** A sender's files wait to be accepted, and the person isn't looking: who they're from, and what they are, is for the window to say. */
function tellOfOffer() {
    if (!watched()) showNotification('Files Ready to Accept', 'The offer lasts 10 minutes.', 'download');
}

/**
 * The transfer window stopped by itself, or forgot what it held as the last
 * window closed: the finished uploads' manage tokens went with it, and so did
 * the links of downloads that hadn't started, which can't be downloaded from
 * here any more. As the app quits, no card is left to say so.
 */
function tokensLost(ids) {
    if (quitting) return;
    transfers.tokensLost(ids);
    for (const id of ids) {
        const card = transfers.get(id);
        if (card?.kind === 'download' && ['reading', 'waiting'].includes(card.state)) {
            transfers.ended(id, { status: 'error', error: 'Paste the link again.' });
        }
    }
}

/**
 * The app is quitting, by any way: the tray's Quit, the menu's Exit, the
 * window closing with nothing going, the OS. Nothing new starts; anything
 * the transfer window never had is dropped; the transfer window cancels what
 * runs there, each server told, and then the app quits, with nothing of any
 * transfer kept. A link just copied is on the clipboard first: with no window,
 * the app quits as its upload ends. Whatever ended unseen is told of first. While an account's
 * new number is still to be shown it doesn't quit, as its window doesn't close.
 */
function beforeQuit(event) {
    const main = mainWindow();
    if (!quitting && accounts.numberDue && main && !main.webContents.isCrashed()) {
        event.preventDefault();
        toFront(main);
        return;
    }
    quitting = true;
    tray.hide();
    flushEnds();
    if (readyToQuit) return;
    transfers.close();
    // Running transfers are cancelled there, finished uploads' manage tokens
    // and downloads' links forgotten; then, once the file service has exited
    // (holding no partial file open), the partial folder is emptied. A
    // sign-in just made or gone is written first too, and a copy finished, for as long again at most.
    if (host?.busy || host?.keeping || signIns.writing || copies.size > 0) {
        event.preventDefault();
        Promise.allSettled([host?.quit()]).then(async () => {
            // After it, as a sign-in still being made, or an upload just finished, is there only then.
            await Promise.race([Promise.all([signIns.written(), ...copies]), new Promise((resolve) => setTimeout(resolve, TRANSFERS.QUIT_WAIT_MS))]);
            readyToQuit = true;
            flushEnds();
            await host?.close();
            emptyPartials();
            app.quit();
        });
    } else {
        readyToQuit = true;
        host?.close();
        emptyPartials();
    }
}

/** Every file in a launch's argv: past the executable, not a switch, and a file. */
function filesInArgs(argv) {
    const executablePath = process.execPath.toLowerCase();
    return [...new Set(argv.filter((arg, index) => {
        if (index === 0 || arg.toLowerCase() === executablePath || arg.startsWith('-')) return false;
        try {
            return fs.lstatSync(arg).isFile();
        } catch {
            return false;
        }
    }))];
}

function handleArgs(argv) {
    if (!argv.includes('--upload')) return;

    // Every file in it, bar one already gathering, so none is uploaded twice at once.
    const filePaths = filesInArgs(argv).filter((filePath) => !batchFiles.includes(filePath));
    if (filePaths.length === 0 && batchFiles.length === 0) {
        kit.log.info('Share with Dropgate: No file to upload in the arguments.');
        return;
    }

    // Collect files and debounce — Windows launches one process per selected
    // file, so multi-select arrivals are spaced milliseconds apart.
    batchFiles.push(...filePaths);
    scheduleBatch();
}

/** Share what's gathered 500 ms after the last arrival, once the app is ready. */
function scheduleBatch() {
    if (!readyForShares || batchFiles.length === 0) return;
    if (batchTimer) clearTimeout(batchTimer);
    batchTimer = setTimeout(() => {
        const filePaths = [...batchFiles];
        batchFiles = [];
        batchTimer = null;
        if (filePaths.length > 0 && !quitting) shareBatch(filePaths);
    }, BATCH_DEBOUNCE_MS);
}

/** Share a batch, beside any others under way. */
function shareBatch(filePaths) {
    const share = { notice: null };
    shares.add(share);
    startShare(share, filePaths).catch((error) => {
        kit.log.error(`Share with Dropgate couldn't start (${error?.code ?? error?.name ?? 'error'}).`);
        finishUpload({ status: 'error', error: 'The upload couldn\'t start.' }, { share });
    });
}

/**
 * Share a batch: its files read as they are now, the default server checked
 * by the transfer window, and an upload made with its settings for new
 * uploads, held to what it allows (core/share.js). It's queued at
 * once, or, on a server with no end-to-end encryption, once the person says
 * so in the main window.
 * @param {{ notice: Notification | null }} share
 * @param {string[]} filePaths
 */
async function startShare(share, filePaths) {
    // Filter out any files that no longer exist
    const validPaths = filePaths.filter((filePath) => fs.existsSync(filePath));
    if (validPaths.length === 0) {
        showNotification('Upload Failed', "The files weren't found.");
        endShare(share);
        return;
    }
    if (!watched()) share.notice = showNotification('Initialising Upload', `Preparing ${countOf(validPaths.length, 'file')}…`);

    let files;
    try {
        files = validPaths.map(describeFile);
    } catch (error) {
        kit.log.error(`Couldn't read a file to share (${error?.code ?? 'error'}).`);
        finishUpload({ status: 'error', error: "Couldn't read the file." }, { share });
        return;
    }

    const saved = servers.default();
    if (!saved) {
        finishUpload({ status: 'error', error: 'No server. Add one in Settings › Servers.' }, { share });
        return;
    }
    const server = serverOf(saved.url);
    const check = await host.check(server).catch(() => ({ ok: false }));
    // The default's row says what this check found, as its Test would.
    if (servers.get(saved.id)) checks.set(saved.id, check);
    if (quitting) {
        endShare(share);
        return;
    }
    const decided = shareUpload(saved, check);
    // The default's Allow Fallback: one it can't take moves down the saved order, as any upload does.
    const allowFallback = saved.allowFallback === true;
    if (!decided.ok && !allowFallback) {
        finishUpload({ status: 'error', error: decided.message }, { share });
        return;
    }
    const options = decided.ok
        ? { ...decided.options, allowFallback }
        : { lifetime: { value: saved.lifetime.unit === 'unlimited' ? 0 : saved.lifetime.value, unit: saved.lifetime.unit }, maxDownloads: saved.maxDownloads, allowFallback };

    const { id } = transfers.add({ owner: null, share, server, savedServer: uploadServerOf(saved), files, options });
    if (!decided.ok) {
        transfers.get(id).fallFrom = decided.message;
        startUpload(id, server);
    } else if (decided.options.encrypt) {
        startUpload(id, server);
    } else {
        askInsecure(id);
    }
}

/**
 * The main window, shown to ask about a transfer: opened for it if it isn't
 * open (and closed again once no share is left, as it would never have been
 * opened otherwise). Gives the window asked.
 */
function windowToAsk() {
    let win = mainWindow();
    if (!win) {
        // Shown once, here: the window opens for the question.
        win = createWindow({ show: false });
        askWindow = win;
    } else if (win.isMinimized()) {
        win.restore();
    }
    win.show();
    win.focus();
    return win;
}

/**
 * A share to a server it won't be end-to-end encrypted on: the main window
 * asks the Upload Security Warning, which the page answers with
 * transfer:start (Upload Anyway) or transfer:cancel.
 * @param {string} id
 */
function askInsecure(id) {
    const win = windowToAsk();
    transfers.get(id).ask = { owner: win.webContents.id, sent: false };
    if (readyWindows.has(win.webContents.id)) sendQuestion(id);
}

/** Send a question to the window asked, once: a share's Upload Security Warning, or a fallback's step down. */
function sendQuestion(id) {
    const upload = transfers.get(id);
    const main = mainWindow();
    if (!upload?.ask || upload.ask.sent || main?.webContents.id !== upload.ask.owner) return;
    upload.ask.sent = true;
    if (upload.ask.fallback) sendTo(main, IPC.TRANSFER_ASK_FALLBACK, { id, ...upload.ask.fallback });
    else sendTo(main, IPC.TRANSFER_ASK_INSECURE, { id, host: upload.savedServer.host });
}

/** The saved servers, the default and each one's last check, as the window's server channels answer them. */
const listedServers = () => {
    const list = servers.list();
    return { ...list, checks: checks.of(list.servers), ...accounts.of(list.servers) };
};

/**
 * The fallback, for an upload running that its server couldn't take before
 * any byte was sent (`reason`, core's or main's check's): each saved server
 * below the one it was going to, in order, is checked now (its row says what
 * it found), and the first that can take it gets it, at once where that's no
 * step down from the server it was going to first, or once the window says
 * so. None can: it fails, with why. Cancelled, or the app quitting,
 * meanwhile: it stops there.
 * @param {any} card
 * @param {string} reason
 * @param {string} [code] - Core's, where it refused it.
 */
async function fallBack(card, reason, code) {
    const { id } = card;
    // The server it was going to first, what it asked for there, and which server
    // couldn't take it, and why: kept however often it moves. One the person
    // chose since (Upload There) is the one that couldn't.
    if (card.fellFrom?.chosen) {
        const { server, wanted } = card.fellFrom;
        card.fellFrom = { server, wanted, by: card.savedServer, reason, ...namedCode(code) };
    }
    card.fellFrom ??= {
        server: card.server, wanted: { lifetime: { ...card.options.lifetime }, maxDownloads: card.options.maxDownloads }, by: card.savedServer, reason, ...namedCode(code),
    };
    const { wanted, by } = card.fellFrom;
    // This fallback, until it ends: cancelled meanwhile, the upload drops it (and may be tried again since).
    const run = card.fellFrom;
    const from = card.movedFrom ?? card.savedServer;
    const below = serversBelow(servers.list().servers, card.savedServer?.id);
    for (const next of below) {
        if (!transfers.trying(id, `Trying ${serverLabel(next, servers.list().servers)}…`)) return;
        const check = await host.check(serverOf(next.url)).catch(() => ({ ok: false }));
        if (servers.get(next.id)) {
            checks.set(next.id, check);
            sendTo(mainWindow(), IPC.SERVERS_CHANGED, listedServers());
        }
        if (quitting || card.fellFrom !== run || transfers.get(id)?.state !== 'running') return;
        // The chosen adapter went: no server can be reached, so nothing is tried.
        if (check.code === INTERFACE_UNAVAILABLE) {
            delete card.fellFrom;
            const result = { status: 'error', error: check.message, code: INTERFACE_UNAVAILABLE };
            finishUpload(result, transfers.ended(id, result));
            return;
        }
        if (!canTake(check, card).ok) continue;
        const to = {
            savedServer: uploadServerOf(next),
            server: serverOf(next.url),
            options: { ...heldTo(wanted, check), encrypt: encryptsBy(check, next) },
            from,
        };
        const steps = stepDowns(card.fellFrom.server, next, check, { options: wanted });
        if (!anyStepDown(steps)) {
            kit.log.info('An upload moved to the next saved server.');
            transfers.moveTo(id, to);
            return;
        }
        askFallback(card, to, steps);
        return;
    }
    const said = /[.!?]$/.test(card.fellFrom.reason) ? card.fellFrom.reason : `${card.fellFrom.reason}.`;
    const result = { status: 'error', error: `${said} ${below.length > 0 || by.id !== card.savedServer.id ? 'No server below it in Settings › Servers could take it.' : 'No server is saved below it to try.'}`, ...namedCode(card.fellFrom.code) };
    delete card.fellFrom;
    finishUpload(result, transfers.ended(id, result));
}

/** A reason that starts with a server's address says so with its code, so the page never recases it. */
const namedCode = (code) => (code === SIGN_IN_NEEDED ? { code } : {});

/** The fallback, as an upload starts it: should it ever stop on an error of its own, the upload fails with its server's reason, rather than wait. */
function fallBackOrFail(card, reason, code) {
    fallBack(card, reason, code).catch((error) => {
        kit.log.error(`The fallback stopped (${error?.name ?? 'error'}).`);
        delete card.fellFrom;
        const result = { status: 'error', error: reason, ...namedCode(code) };
        const ended = transfers.ended(card.id, result);
        if (ended) finishUpload(result, ended);
    });
}

/**
 * The fallback's next server would be a step down: the upload waits there,
 * its place given up, and the main window asks whether it goes (which server
 * couldn't take it, and why, and each step down). transfer:start sends it,
 * with the encryption main found; transfer:cancel, or the window closing,
 * stops it (declineFallback()).
 */
function askFallback(card, to, steps) {
    const win = windowToAsk();
    const { fellFrom } = card;
    const named = (savedServer) => ({ id: savedServer.id, name: savedServer.name, host: savedServer.host });
    transfers.hold(card.id, {
        ...to,
        ask: {
            owner: win.webContents.id,
            sent: false,
            fallback: {
                from: named(fellFrom.by),
                to: named(to.savedServer),
                reason: fellFrom.reason,
                ...namedCode(fellFrom.code),
                encrypt: to.options.encrypt,
                ...steps,
                asked: { lifetime: { ...fellFrom.wanted.lifetime }, maxDownloads: fellFrom.wanted.maxDownloads },
            },
        },
    });
    if (readyWindows.has(win.webContents.id)) sendQuestion(card.id);
}

/** A fallback's question answered with anything but yes: the upload stops, as it was before it fell back, with why its server couldn't take it. */
function declineFallback(id) {
    const card = transfers.get(id);
    const { restore, fallback } = card.ask;
    delete card.ask;
    delete card.fellFrom;
    Object.assign(card, { savedServer: restore.savedServer, server: restore.server, options: restore.options, movedFrom: restore.movedFrom });
    const result = { status: 'error', error: fallback.reason, ...namedCode(fallback.code) };
    finishUpload(result, transfers.ended(id, result));
}

/** Bring a window back on screen, wherever it is, in front. */
function toFront(win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
}

/**
 * A window's page shows an account's new number: seen, once the window is on
 * screen too. In one that's in the tray or minimised, nobody has seen it yet.
 */
function numberShown(contents) {
    const win = BrowserWindow.fromWebContents(contents);
    const { page } = accounts;
    const events = ['show', 'restore', 'focus'];
    const seen = () => {
        if (win && !win.isDestroyed()) {
            if (!win.isVisible() || win.isMinimized()) return false;
            for (const event of events) win.off(event, seen);
        }
        // A page set up anew since has no number to show.
        if (accounts.page === page) accounts.numberShown();
        return true;
    };
    if (!seen()) for (const event of events) win.on(event, seen);
}

/** A window's page has set itself up: a question waiting for it is sent now. */
function windowReady(contents) {
    readyWindows.add(contents.id);
    if (viewDue?.owner === contents.id) sendTo(mainWindow(), IPC.VIEW_SHOW, viewDue.view);
    viewDue = null;
    for (const card of transfers.list()) {
        if (card.ask?.owner === contents.id) sendQuestion(card.id);
    }
    accounts.windowReady(contents.id);
}

/** Start an upload waiting, a window's own or a share: it's queued, and runs in the transfer window once it has a place. */
function startUpload(id, server) {
    const upload = transfers.get(id);
    // Going on to the next server: what was put back was for the one before, and it's the person's choice now.
    if (upload.ask?.fallback) {
        upload.putBack = false;
        if (upload.fellFrom) upload.fellFrom.chosen = true;
    }
    delete upload.ask;
    if (transfers.canAccept(id)) acceptOffer(upload);
    else transfers.start(id, server);
}

/** Accept a direct transfer's files, into its Save to folder: it runs from now. With no such folder, they stay offered. */
function acceptOffer(card) {
    const folder = folderFor(card);
    transfers.accept(card.id);
    host.directAccept(card.id, folder, card.asZip, card.files.length);
}

/** The registry gave a transfer its place: it runs in the transfer window now, unless the chosen adapter's gone: then it fails, at its turn. */
function runTransfer(card) {
    const refused = network?.refusal();
    if (isDirect(card)) {
        runDirect(card);
    } else if (refused) {
        // Once the registry has finished starting what it's starting.
        const result = { status: 'error', error: refused, code: INTERFACE_UNAVAILABLE };
        setImmediate(() => (card.kind === 'download' ? finishDownload : finishUpload)(result, transfers.ended(card.id, result)));
    } else if (card.kind === 'download') {
        runDownload(card);
    } else {
        runUpload(card);
    }
}

/**
 * A direct transfer starts: a send opens on its server, and a download's link
 * connects to its sender, whose files are then offered. The settings hold for
 * each, and a send's own limits over them. A receive has none of its own: the
 * other device is told of them as it connects. With an adapter chosen the transfer window isn't told to start.
 */
function runDirect(card) {
    const { id } = card;
    if (adapterChosen()) {
        // Once the registry has finished starting it.
        setImmediate(() => endDirect(id, { status: 'error', message: DIRECT_REFUSED, code: DIRECT_NEEDS_ANY_INTERFACE }));
    } else if (card.kind === 'upload') {
        host.directSend(id, card.server, directOf(kit.settings.get(), card.limits), card.files);
    } else {
        host.directConnect(id, directOf(kit.settings.get())).then((answer) => {
            if (!answer.files) {
                endDirect(id, answer);
                return;
            }
            transfers.offered(id, answer.files);
            if (transfers.canAccept(id)) tellOfOffer();
        }, (error) => endDirect(id, { status: 'error', message: error.message }));
    }
}

/** A failed transfer's reason: no sign-in was given is said of its server by its address, not in core's words. */
const messageOf = (card, message, code) => (code === SIGN_IN_NEEDED && card.savedServer ? `${card.savedServer.host} needs a sign-in.` : message);

/**
 * A direct transfer's one outcome, however it came: its card says it, the
 * window title and taskbar follow, and a notification comes unless the person
 * is looking, or cancelled it here. Nothing is copied, as its link is over. One
 * connected by a code that was cancelled has no card.
 * @param {string} id
 * @param {{ status: 'success', assurance: string } | { status: 'cancelled', by?: 'peer', declined?: boolean } | { status: 'error', message: string, code?: string }} finished
 */
function endDirect(id, finished) {
    const why = stopped.get(id);
    stopped.delete(id);
    const outcome = why && finished.status !== 'success' ? { status: 'error', ...why } : finished;
    const code = outcome.code === 'AUTH_EXPIRED' ? SIGN_IN_NEEDED : outcome.code;
    const transfer = transfers.get(id);
    const card = transfer && transfers.ended(id, outcome.status === 'error' ? { status: 'error', error: messageOf(transfer, outcome.message, code), ...(code ? { code } : {}) } : outcome);
    if (!card) return;
    kit.log.info(`Direct ${card.kind} finished: ${outcome.status}`);
    const main = mainWindow();
    if (main && goingTransfers().length > 0) {
        showProgress();
    } else if (main) {
        main.setTitle(APP_NAME);
        main.setProgressBar(-1);
    }
    if (!watched(main)) {
        // The card names the server, as messageOf() does. No notification does, so this one leaves it out.
        const error = code === SIGN_IN_NEEDED ? "You weren't signed in." : outcome.message;
        ends.push({ ...outcome, kind: card.kind, direct: true, ...(outcome.status === 'error' ? { error } : {}), order: ++endCount });
    }
    tellOfEnds();
    settle();
}

/**
 * Stop what's running in the transfer window, because of the adapter: each
 * ends as a failure, with this reason, as its outcome comes back, and its
 * place goes to the next queued, which meets the same at its turn. One between
 * servers in a fallback has nothing running: its next check says why. Paused
 * ones hold no connection, and stay as they are; but a direct one always holds
 * one, whatever its step, and so does connecting by a code.
 * @param {string} message
 * @param {string} code
 */
function stopRunning(message, code) {
    for (const card of transfers.list()) {
        if (isDirect(card) ? !['sharing', 'running', 'paused'].includes(card.state) : card.state !== 'running' || card.snapshot?.phase === 'fallback') continue;
        stopped.set(card.id, { message, code });
        host?.cancel(card.id);
    }
    if (codeTry) {
        stopped.set(codeTry.id, { message, code });
        host?.cancel(codeTry.id);
    }
}

/** The folder a download's Save to is now. */
function folderFor({ saveTo }) {
    const folder = !saveTo || saveTo.folder === 'default' ? defaultFolder().path : chosenFolders.get(saveTo.folder)?.path;
    if (!folder) throw new Error("The folder to save to isn't there any more.");
    return folder;
}

/**
 * A download runs, into its Save to folder as main resolves it now: the
 * file service is granted that folder, and the transfer window the output.
 */
function runDownload(card) {
    try {
        host.download(card.id, folderFor(card), { files: card.chosen, asZip: card.asZip }, card.files.length);
    } catch (error) {
        // Once the registry has finished starting what it's starting.
        const result = { status: 'error', error: error.message };
        setImmediate(() => finishDownload(result, transfers.ended(card.id, result)));
    }
}

/**
 * The registry gave an upload its place: it runs in the transfer window now,
 * or, where its server can't take it and it allows fallback (fallFrom, as
 * transfer:start or a share found), it moves down the saved order.
 */
function runUpload(card) {
    if (card.share && !watched()) {
        card.share.notice?.close();
        card.share.notice = showNotification('Upload Started', `Uploading ${countOf(card.files.length, 'file')}…`);
    }
    if (card.fallFrom) {
        const reason = card.fallFrom;
        delete card.fallFrom;
        fallBackOrFail(card, reason);
        return;
    }
    host.upload(card.id, card.server, card.options, card.files);
}

/** A paused upload asked to resume while every place was taken has one now. */
function resumeQueued(card) {
    if (network?.refusal()) {
        // Its turn came with the adapter gone: it stays paused.
        setImmediate(() => transfers.resumed(card.id));
        return;
    }
    host.resume(card.id).then(({ message }) => {
        if (message) kit.log.info('A queued upload couldn\'t be resumed: It stays paused.');
    }, () => {}).finally(() => transfers.resumed(card.id));
}

/** A share's question declined, or its window gone before it was answered. */
function declineShare(id) {
    const card = transfers.withdraw(id);
    finishUpload({ status: 'error', error: 'Not encrypted, so it was cancelled.' }, card ?? undefined);
}

// Cancel, from any window: a running upload, one queued, one falling back, or a share's or a fallback's question declined.
function cancelUpload(id) {
    const upload = transfers.get(id);
    if (upload.state === 'waiting' && upload.ask?.fallback) {
        declineFallback(id);
    } else if (upload.state === 'running' && upload.snapshot?.phase === 'fallback') {
        // Between servers, while the next is checked: nothing runs in the transfer window.
        delete upload.fellFrom;
        finishUpload({ status: 'cancelled' }, transfers.ended(id, { status: 'cancelled' }));
    } else if (upload.started) {
        host.cancel(id);
    } else if (upload.state === 'waiting' && upload.share) {
        declineShare(id);
    } else if (upload.state === 'queued') {
        // Never started: it's told of as cancelled, and its card stays, as one cancelled while running does.
        finishUpload({ status: 'cancelled' }, transfers.ended(id, { status: 'cancelled' }));
    }
}

/**
 * Delete, from a window, once it has asked the person: a finished upload, by
 * the transfer window, with the manage token only it holds. Once deleted, its
 * card says so and its link is forgotten. The answer is the reason when it
 * couldn't be, and the upload stays as it was.
 * @param {string} id
 * @returns {Promise<{ message?: string }>}
 */
async function deleteUpload(id) {
    const card = transfers.get(id);
    if (card.state !== 'done' || !card.deletable) throw new Error('Expected a finished upload that can be deleted.');
    if (card.deleting) return { message: 'This upload is already being deleted.' };
    card.deleting = true;
    try {
        const answer = await host.delete(id);
        if (answer.message) return { message: answer.message };
        transfers.deleted(id);
        kit.log.info('A finished upload was deleted from its server.');
        return {};
    } catch {
        return { message: "The upload couldn't be deleted: Dropgate's transfers stopped." };
    } finally {
        card.deleting = false;
    }
}

/**
 * Copy a link, or an account number, marked so the clipboard's history and
 * sync leave it out: a link holds the key, and a number is all it takes to
 * sign in. Windows' clipboard history and cloud clipboard, and the apps
 * that watch the clipboard, skip what carries these formats (Microsoft's
 * "Cloud Clipboard and Clipboard History Formats"); KDE's Klipper skips what
 * carries its password manager hint. It's all written at once. Quitting waits
 * for it, up to a limit (settle(), beforeQuit()), after which it has failed.
 * @param {string} text
 */
async function copyPrivately(text) {
    const raw = (format) => `electron application/osclipboard;format="${format}"`;
    const item = { 'text/plain': text };
    if (process.platform === 'win32') {
        const no = new Blob([new Uint8Array(4)]); // a DWORD of 0
        item[raw('CanIncludeInClipboardHistory')] = no;
        item[raw('CanUploadToCloudClipboard')] = no;
        item[raw('ExcludeClipboardContentFromMonitorProcessing')] = new Blob([new Uint8Array(1)]);
    } else if (process.platform === 'linux') {
        item[raw('x-kde-passwordManagerHint')] = new Blob(['secret']);
    }
    const limit = new Promise((_resolve, reject) => setTimeout(() => reject(new Error('The clipboard took too long.')), TRANSFERS.QUIT_WAIT_MS));
    const written = Promise.race([clipboard.write([new ClipboardItem(item)]), limit]);
    waitFor(written);
    try {
        await written;
    } catch (err) {
        kit.log.warn(`Couldn't copy to the clipboard (${err?.name ?? 'error'}).`);
        throw err;
    }
}

/** Have quitting wait for a copy, or for what's told of it. */
function waitFor(work) {
    const copy = work.catch(() => {}).then(() => copies.delete(copy));
    copies.add(copy);
}

/**
 * A transfer changed in the registry: its state, or its snapshot from the
 * transfer window. The window hears of it at once, or paced when it's only
 * progress, and the tray, the taskbar and the power-save blocker follow what's
 * going.
 */
function transferChanged(card, progress = false) {
    pacer.push(card.id, view(card), { now: !progress });
    followGoing();
}

/** The title, the taskbar, the tray's counts and the power-save blocker, as what's going changes. */
function followGoing() {
    showProgress();
    tray.update(countsNow());
    keepAwake();
}

/** While anything runs, the system isn't let suspend the app; paused or queued, it is. */
function keepAwake() {
    const running = transfers.counts().running > 0;
    if (running && powerBlocker === null) {
        powerBlocker = powerSaveBlocker.start('prevent-app-suspension');
    } else if (!running && powerBlocker !== null) {
        powerSaveBlocker.stop(powerBlocker);
        powerBlocker = null;
    }
}

/**
 * The main window's title and taskbar progress: one transfer's step and
 * percentage, or how many are going and how far those running have got
 * together (the paused ones, while none runs). The
 * taskbar and window switchers show the title, so it never names a file.
 */
function showProgress() {
    const main = mainWindow();
    if (!main) return;
    const active = goingTransfers();
    if (active.length === 0) return;
    if (active.length > 1) {
        const running = active.filter((card) => card.state === 'running');
        const sized = (running.length > 0 ? running : active).filter((card) => card.snapshot?.totalBytes);
        const total = sized.reduce((sum, card) => sum + card.snapshot.totalBytes, 0);
        const done = sized.reduce((sum, card) => sum + (card.snapshot.processedBytes ?? 0), 0);
        main.setTitle(`${APP_NAME} · ${countsLine(countsNow())}`);
        main.setProgressBar(total > 0 ? done / total : 0, { mode: running.length > 0 ? 'normal' : 'paused' });
        return;
    }
    const [card] = active;
    const progressData = {
        step: card.state === 'queued' ? 'Queued' : card.snapshot?.text,
        percent: card.snapshot?.percent,
        paused: card.state === 'paused',
    };
    if (progressData.paused) {
        main.setTitle(`${APP_NAME} · Paused`);
        main.setProgressBar((progressData.percent ?? 0) / 100, { mode: 'paused' });
    } else if (typeof progressData.percent === 'number') {
        const [up, down] = isDirect(card) ? ['Sending', 'Receiving'] : ['Uploading', 'Downloading'];
        main.setTitle(`${APP_NAME} · ${card.kind === 'download' ? down : up} ${Math.floor(progressData.percent)}%`);
        main.setProgressBar(progressData.percent / 100);
    } else if (progressData.step) {
        main.setTitle(`${APP_NAME} · ${progressData.step}`);
    }
}

/**
 * An upload's one outcome, from the transfer window, or the reason it never
 * started (a window stopped it, or a share couldn't go): the link copied, the
 * main window told, and a notification unless the person is looking at it. A
 * share's ends the share. Once nothing is left going, an app with no window,
 * or with its window in the tray, quits.
 * @param {{ status: 'success', link: string } | { status: 'cancelled' } | { status: 'error', error: string }} result
 * @param {{ id?: string, share?: object }} [upload] - The upload it was, if main made one.
 */
function finishUpload(result, upload) {
    kit.log.info(`Upload finished: ${result.status}`);
    const main = mainWindow();

    // Reset window title and taskbar progress, once nothing else is going.
    if (main && goingTransfers().length > 0) {
        showProgress();
    } else if (main) {
        main.setTitle(APP_NAME);
        if (result.status === 'cancelled') {
            main.setProgressBar(-1);
        } else {
            main.setProgressBar(result.status === 'success' ? 1 : 0,
                { mode: result.status === 'success' ? 'none' : 'error' });
            setTimeout(() => {
                if (mainWindow() && goingTransfers().length === 0) mainWindow().setProgressBar(-1);
            }, 3000);
        }
    }

    // A share's progress notification goes as it ends.
    upload?.share?.notice?.close();

    // A window opened only for a share's question closes once no share is left,
    // so the share is told of as one with no window open.
    const ofShare = Boolean(upload?.share);
    const watching = watched(main) && !(ofShare && main === askWindow);
    const id = upload?.id;
    // Its share is over from here, so it doesn't hold back its own notification.
    if (ofShare) shares.delete(upload.share);

    if (result.status === 'success') {
        // Told of once it's known whether its link was copied. One that wasn't waits for the window to be opened from the tray, or on Wayland for a press in it.
        const stays = Boolean(main) && !(ofShare && main === askWindow);
        const canWait = () => stays && !main.isDestroyed() && (onWayland || (staysInTray() && !main.isVisible()));
        const order = ++endCount;
        telling += 1;
        waitFor(linkCopies.finished(id, canWait).then((link) => {
            telling -= 1;
            if (link === 'copied' || link === 'failed') sendTo(main, IPC.UPLOAD_STATUS, { type: 'success', data: { id, copied: link === 'copied' } });
            if (!watching) ends.push({ kind: 'upload', status: 'success', id, link, order });
            tellOfEnds();
        }));
    } else if (result.status === 'cancelled') {
        // Whoever cancelled it knows; nothing to notify.
        sendTo(main, IPC.UPLOAD_STATUS, { type: 'cancelled', data: { id } });
    } else {
        sendTo(main, IPC.UPLOAD_STATUS, { type: 'error', data: { ...result, id } });
        if (!watching) ends.push({ kind: 'upload', status: 'error', error: result.error, order: ++endCount });
        tellOfEnds();
    }

    if (ofShare) endShare(upload.share);
    else settle();
}

/**
 * A download's one outcome, from the transfer window: its card says it, the
 * window title and taskbar follow, and a notification comes unless the person
 * is looking. Nothing is copied: its file is in its folder. Once nothing is
 * left going, an app with its window in the tray quits.
 * @param {{ status: 'success' } | { status: 'cancelled' } | { status: 'error', error: string }} result
 * @param {object | null} card
 */
function finishDownload(result, card) {
    kit.log.info(`Download finished: ${result.status}`);
    const main = mainWindow();
    if (main && goingTransfers().length > 0) {
        showProgress();
    } else if (main) {
        main.setTitle(APP_NAME);
        main.setProgressBar(-1);
    }
    if (card && result.status !== 'cancelled' && !watched(main)) ends.push({ kind: 'download', status: result.status, error: result.error, order: ++endCount });
    tellOfEnds();
    settle();
}

/**
 * The transfers that ended while the person wasn't looking are told of in one
 * notification with any others ending within TRANSFERS.NOTICE_GROUP_MS of
 * the first, or at once when nothing else is running or queued to end.
 */
function tellOfEnds() {
    if (ends.length === 0) return;
    endsTimer ??= setTimeout(flushEnds, TRANSFERS.NOTICE_GROUP_MS);
    const { running, queued } = transfers.counts();
    if (running === 0 && queued === 0 && shares.size === 0 && telling === 0) flushEnds();
}

/** Show the notification for the transfers that ended, if any. */
function flushEnds() {
    clearTimeout(endsTimer);
    endsTimer = null;
    // Quitting, there's no opening the app for a link any more; nor is there once something else was copied.
    for (const end of ends) if (end.link === 'later' && (quitting || !linkCopies.waiting(end.id))) end.link = 'failed';
    const notice = endNotice(ends.sort((a, b) => a.order - b.order));
    const views = new Set(ends.map(({ kind }) => kind));
    ends = [];
    if (notice) showNotification(notice.title, notice.body, views.size === 1 ? [...views][0] : null);
}

/**
 * A share has ended: the window opened only for its question closes once no
 * share is left, and the app may be done (settle()).
 */
function endShare(share) {
    shares.delete(share);
    if (shares.size === 0 && askWindow && !askWindow.isDestroyed()) {
        const opened = askWindow;
        askWindow = null;
        opened.close();
    }
    settle();
}

/**
 * Whether the app stays in the tray with nothing left going: on Linux, what
 * it copied leaves the clipboard with it, so it stays while a finished
 * upload's card has its link, until the person opens or quits it.
 */
const staysInTray = () => process.platform === 'linux' && transfers.list().some((card) => card.kind === 'upload' && card.state === 'done' && !isDirect(card));

/**
 * Once nothing is going: an app with no window (a launch made only for
 * sharing) quits, as one always has, and so does one whose window was closed
 * to the tray, as it would have when it closed, unless it stays there for its
 * links (staysInTray()). A link just copied reaches the
 * clipboard first, and what arrives meanwhile, such as another share, goes
 * ahead: the app isn't quitting yet. Nor is it while it connects by a code.
 */
function settle() {
    if (quitting || going() || codeTry) return;
    if (copies.size > 0) {
        Promise.all(copies).then(settle);
        return;
    }
    const main = mainWindow();
    if (appWindows.size === 0) {
        kit.log.info('Background task complete, quitting app');
        // A server still being told of a sign-out hears of it first, as the app quits.
        if (!host?.busy) host?.close();
        app.quit();
    } else if (main && !main.isVisible() && tray.showing && !staysInTray()) {
        kit.log.info('Every transfer has ended with the window in the tray: Quitting.');
        app.quit();
    }
}

/**
 * A paused upload's server drops it at its deadline, and a paused direct
 * transfer ends at its pause limit. Nothing resumes either by itself, so the
 * transfer window says so 5 minutes before (or as it pauses, when the pause is
 * shorter). The notification gives the time, never a file.
 */
function pauseEnding(id, deadline) {
    // In the app's locale, as the window writes the deadline: main's own is the system's.
    const time = new Date(deadline).toLocaleTimeString(app.getLocale(), { hour: '2-digit', minute: '2-digit' });
    const card = transfers.get(id);
    const view = card?.kind === 'download' ? 'download' : 'upload';
    if (card && isDirect(card)) {
        showNotification('Transfer Ending Soon', `It ends at ${time} unless it's resumed.`, view);
        return;
    }
    showNotification(`${view === 'download' ? 'Download' : 'Upload'} Still Paused`, `The server drops it at ${time} unless it's resumed.`, view);
}

async function handleOpenDialog() {
    const win = BrowserWindow.getFocusedWindow() ?? mainWindow();
    if (!win) return;

    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        properties: ['openFile'],
        title: 'Select a file',
        buttonLabel: 'Select',
        defaultPath: lastOpenDialogDir
    });

    if (canceled || filePaths.length === 0) {
        return;
    }

    const filePath = filePaths[0];
    lastOpenDialogDir = path.dirname(filePath);
    try {
        sendTo(win, IPC.FILE_OPENED, handOver(win, filePath));
    } catch (error) {
        kit.log.warn(`Couldn't read the file picked with Open File (${error?.code ?? 'error'}).`);
        sendTo(win, IPC.FILE_OPEN_ERROR, `Couldn't read ${path.basename(filePath)}.`);
    }
}
