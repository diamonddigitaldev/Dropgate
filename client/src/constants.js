'use strict';

const { serversFrom } = require('./core/servers');

// The contract between the client's processes: its IPC channels (the window's,
// the transfer window's and the file service's), its settings and their
// defaults, and the main window's size. main.js, the file service and the
// tests require it; the sandboxed preloads can't, so they inline the channel
// names, and test/preload.test.mjs and test/transfer-preload.test.mjs hold
// them to these maps.

/** The app's name, as the kit shows it (Credits, the log's banner). package.json's name is the npm-style one, which names the userData folder. */
const APP_NAME = 'Dropgate Client';

/**
 * The client's own IPC channels between its window and main, "domain:action".
 * The page asks with invoke(), and main answers through kit.ipc.handle(), for
 * the app's own page in the UI session only. The pushes, main to page, are
 * marked. The kit's own channels (settings, links, the updater, the theme)
 * are window.kitAPI's. The window holds no path and runs no core: a file is a
 * handle main made, and every request to a server is the transfer window's
 * (ENGINE, below).
 */
const IPC = Object.freeze({
    // Page to main.
    WINDOW_READY: 'window:ready',               // () the page has set itself up; main sends it a question waiting for it then (transfer:ask-insecure)
    FILES_ADD: 'files:add',                     // (paths) dropped, picked or opened files' paths -> { files: [{ handle, name, size }], folders }
    FILE_REVOKE: 'file:revoke',                 // (handle) the page is done with it
    SERVER_CHECK: 'server:check',               // (url) -> { ok: true, baseUrl, serverVersion, serverInfo, dgup, dgdtp } | { ok: false, code, message }, an address not saved (Add Server's Check), asked of the server by the transfer window; kept nowhere
    // The saved servers: each answers the list as it is now, { servers, defaultServer, checks }, checks being what each one's
    // last check this run found, by its ID (main's memory only), and who is signed in to each (below).
    SERVER_ADD: 'server:add',                   // ({ url, plainHttpAccepted?, invite? }) -> { check, server?, number?, refused?, ...list }: the server checked (by the transfer window), and saved once it answers as a Dropgate server (one saved already is given back); one on plain HTTP only with plainHttpAccepted: true; with an invite's secret, only once that's redeemed: number is the new account's, to show once, or refused ({ message, code, retryAfterMs? }) why not
    SERVER_TEST: 'server:test',                 // ({ id }) -> { check, ...list }: a saved server checked again (Test, the default as the window opens, and before an upload)
    SERVER_REMOVE: 'server:remove',             // ({ id }) -> list: a saved server forgotten, with its settings and its check
    SERVER_MOVE: 'server:move',                 // ({ id, by }) -> list: Move Up (-1) or Move Down (1) in the order
    SERVER_SET_DEFAULT: 'server:set-default',   // ({ id }) -> list: new uploads and Share with Dropgate start on it
    SERVER_SET_OPTIONS: 'server:set-options',   // ({ id, options }) -> list: its settings for new uploads, { lifetime?, maxDownloads?, allowFallback? }
    TRANSFER_ADD_UPLOAD: 'transfer:add-upload', // ({ files: [handle] }) -> { id }, an upload waiting to start, with the server's settings for new uploads
    TRANSFER_ADD_FILES: 'transfer:add-files',   // ({ id, files: [handle] }) -> { added, skipped } onto the page's own upload waiting, or { started: true } once it has started
    TRANSFER_START: 'transfer:start',           // ({ ids, encrypt?, server? }) start them, in the transfer window: the page's own uploads (encrypt: false only once agreed to, and server: the saved server that was said of; a direct one needs neither) and downloads (a direct one's link: connect; its offer: accept it), or a share's it was asked about (Upload Anyway)
    TRANSFER_REMOVE: 'transfer:remove',         // ({ ids }) remove uploads waiting or ended: Remove, Clear Finished
    TRANSFER_RETRY: 'transfer:retry',           // ({ id }) a failed or cancelled upload waits for the page's Upload once more
    TRANSFER_SET_OPTIONS: 'transfer:set-options', // ({ id, options }) Advanced Options on the page's own transfer waiting: an upload's { lifetime?, maxDownloads?, allowFallback?, files? } (the indexes it keeps) or { server } (a saved server's ID), a download's { files?, asZip? } (the indexes it saves, and whether as one ZIP); an upload's { mode } too: 'standard' (through the server) or 'direct' (device to device)
    TRANSFER_DELETE: 'transfer:delete',         // ({ id }) -> { message? }, a finished upload deleted from its server, with the manage token the transfer window holds
    TRANSFER_ADD_DOWNLOAD: 'transfer:add-download', // ({ link }) -> { id }, a download that reads the link's list of files (no lease, nothing counted), then waits; main passes the link on and keeps none of it. A direct transfer's link connects to its sender at once
    TRANSFER_CONNECT_CODE: 'transfer:connect-code', // ({ server, code }) -> { id } once the sender's files are offered: a download to accept (transfer:start) or decline; { message, code? } why not; or { cancelled: true }. One at a time: a new one cancels the last
    TRANSFER_CANCEL_CODE: 'transfer:cancel-code', // () stop connecting by code
    TRANSFER_DECLINE: 'transfer:decline',       // ({ id }) turn down the files a direct transfer's sender offers
    TRANSFER_SAVE_TO: 'transfer:save-to',       // ({ ids, folder }) where downloads waiting are saved: 'default' (Settings > Transfers') or a folder from folder:choose
    TRANSFER_SHOW: 'transfer:show',             // ({ id }) Show in Folder: the folder a finished download was saved in, with it selected; Open Folder: a bundle's own folder; nothing received is ever opened
    FOLDER_CHOOSE: 'folder:choose',             // () -> { folder, label } | null, the system's folder picker: an opaque ID for this run, and the folder's own name
    FOLDER_DEFAULT: 'folder:default',           // () -> { path, label, chosen }, where new downloads are saved (Settings > Transfers): the system's Downloads unless one was chosen
    FOLDER_SET_DEFAULT: 'folder:set-default',   // ({ folder }) Settings > Transfers' Browse (a folder from folder:choose) or Reset (null: the system's) -> folder:default's answer
    TRANSFER_PAUSE: 'transfer:pause',           // ({ id }) -> { message? }, core's reason when it couldn't
    TRANSFER_RESUME: 'transfer:resume',         // ({ id }) -> { message? }
    DIRECT_LIMITS: 'direct:limits',             // () -> { pauseLimitMs, reconnectMs }, each { min, max } in ms: what core lets direct transfers' two limits be
    TRANSFER_CANCEL: 'transfer:cancel',         // ({ id }) a running upload, or one waiting: a share's question declined
    TRANSFER_BUSY: 'transfer:busy',             // () -> whether any transfer runs, is paused or is queued (or a share is under way), for Restart Now
    TRANSFERS_LIST: 'transfers:list',           // () -> every transfer in main's registry, as transfer:changed draws it, as the page sets itself up
    UPLOAD_FINISHED: 'upload:finished',         // ({ status: 'error', error }) an upload the page stopped before it started (no server, the warning declined)
    LINK_COPY: 'link:copy',                     // (link) copy it, kept out of the clipboard's history and sync
    CODE_COPY: 'code:copy',                     // (code) a direct transfer's, copied the same way
    NETWORK_WATCH: 'network:watch',             // ({ on }) -> the network's state: Settings > Network is shown or not; while it is, the network service runs, and the adapters it lists reach the page
    NETWORK_SET_INTERFACE: 'network:set-interface', // ({ name }) -> the network's state: the adapter to hold every connection to, a name the network service lists now, or null for any; anything else is refused
    NETWORK_CHECK_IP: 'network:check-ip',       // () -> the network's state: Check Again, the External IP asked for now, its answer pushed
    // The sign-ins, on servers with accounts on. The list answers above, and these, also say who is signed in to each server
    // (signIns: { [id]: { role, name } }, never a token), and whether sign-ins outlast the app (keyring).
    ACCOUNT_SIGN_IN: 'account:sign-in',         // ({ id, number, plainHttpAccepted? }) -> list, signed in to a saved server, or { message, code, retryAfterMs?, ...list }, why not; the number is sent on and not kept; one on plain HTTP only with plainHttpAccepted: true
    ACCOUNT_DECLINE: 'account:decline',         // ({ id }) the sign-in uploads wait for on this server was cancelled: they go without
    ACCOUNT_SIGN_OUT: 'account:sign-out',       // ({ id }) -> list: the sign-in forgotten, and the server told
    ACCOUNT_ROTATE: 'account:rotate',           // ({ id }) -> { number, ...list }, the account's new number, to show once, or { message, code, retryAfterMs?, ended, ...list }
    ACCOUNT_REDEEM: 'account:redeem',           // ({ id, invite, plainHttpAccepted? }) -> { number, ...list }, an invite redeemed on a saved server: a new account signed in there, its number to show once, or { message, code, retryAfterMs?, ...list }; the invite is sent on and not kept
    ACCOUNT_NUMBER_SHOWN: 'account:number-shown', // () the new number has been shown: until then its window doesn't close
    ACCOUNT_COPY_NUMBER: 'account:copy-number', // (number) copy it, kept out of the clipboard's history and sync
    // Manage Accounts, for an admin signed in to a saved server (id). Each answers what it gave with the list, or
    // { message, code, retryAfterMs?, ended, ...list }: ended, the sign-in is over. Main keeps none of what they give.
    ACCOUNTS_LIST: 'accounts:list',             // ({ id }) -> { accounts: [{ id, role, name, disabled, you }], invites: [{ id, role, name, expiresAt }] }
    ACCOUNTS_INVITE: 'accounts:invite',         // ({ id, role, name }) -> { invite: { id, link, expiresAt } }, the one time its link is given
    ACCOUNTS_WITHDRAW: 'accounts:withdraw',     // ({ id, invite }) its link stops working
    ACCOUNTS_CHANGE: 'accounts:change',         // ({ id, account, changes: { name?, role?, disabled? } }) -> { account }, as it is now
    ACCOUNTS_REMOVE: 'accounts:remove',         // ({ id, account, you }) removed; you: the one signed in here, which is signed out
    // Main to page.
    VIEW_SHOW: 'view:open',                     // push: 'upload' | 'download', the view a notification just clicked is about
    FILE_OPENED: 'file:opened',                 // push: { handle, name, size }, a file picked with Open File
    FILE_OPEN_ERROR: 'file:open-error',         // push: the message, when the file picked can't be read
    TRANSFER_ASK_INSECURE: 'transfer:ask-insecure', // push: { id, host }, a share to a server with no end-to-end encryption: the Upload Security Warning, answered with transfer:start or transfer:cancel
    TRANSFER_ASK_FALLBACK: 'transfer:ask-fallback', // push: { id, from, to, reason, encrypt, plain, unencrypted, lifetime, downloads, asked }, an upload falling back to a server that would be a step down: answered with transfer:start (encrypt, as given, and to's id) or transfer:cancel (it stops)
    TRANSFER_CHANGED: 'transfer:changed',       // push: a transfer as it is now, for drawing (core/transfers.js' view()): a change of state at once, progress at most TRANSFERS.UPDATES_PER_SECOND times a second each
    TRANSFER_REMOVED: 'transfer:removed',       // push: [id], transfers gone from main's registry
    UPLOAD_STATUS: 'upload:status',             // push: { type: 'success' | 'cancelled' | 'error', data: { id?, copied? | error? } }, an upload's outcome, a finished one's once its link was copied (or couldn't be), to the main window
    SERVERS_CHANGED: 'servers:changed',         // push: the saved servers' list answer ({ servers, defaultServer, checks }), when main checked one itself (a fallback trying it)
    ACCOUNT_ASK: 'account:ask',                 // push: { id, reason: 'upload' | 'expired', fallback }, uploads wait for a sign-in to this saved server: answered with account:sign-in or account:decline; sent again as what waits changes
    ACCOUNT_ASK_OVER: 'account:ask-over',       // push: { id }, nothing waits for that sign-in any more
    NETWORK_CHANGED: 'network:changed',         // push: the network's state ({ name, present, adapters, connection }), when the chosen adapter, the list of adapters, the OS's word on being online or the External IP changed
});

/** The pushes, which main sends and the page only listens for. */
const PUSHES = Object.freeze([
    IPC.VIEW_SHOW, IPC.FILE_OPENED, IPC.FILE_OPEN_ERROR, IPC.TRANSFER_ASK_INSECURE, IPC.TRANSFER_ASK_FALLBACK, IPC.TRANSFER_CHANGED, IPC.TRANSFER_REMOVED, IPC.UPLOAD_STATUS, IPC.SERVERS_CHANGED, IPC.ACCOUNT_ASK, IPC.ACCOUNT_ASK_OVER, IPC.NETWORK_CHANGED,
]);

/**
 * The channels between main and the transfer window: a hidden, sandboxed
 * window in its own in-memory session (kit.sessions.isolated()), which runs
 * core and makes every request Dropgate makes. Main sends it work with
 * webContents.send() (its preload's window.engine hears it), and it answers
 * with invoke() on channels main answers for that session only
 * (kit.ipc.handle(…, { session })). Its preload is sandboxed, so it inlines
 * these, and test/transfer-preload.test.mjs holds them to this map. A file's
 * bytes never come this way: the transfer window reads them from the file
 * service over the MessagePort main hands it (engine:port).
 */
const ENGINE = Object.freeze({
    // Main to the transfer window.
    PORT: 'engine:port',                        // the file service's MessagePort, once its page is ready
    UPLOAD: 'engine:upload',                    // { id, server: { url, allowInsecure }, options, files: [{ handle, name, size }] }; handle is a read grant
    METADATA: 'engine:metadata',                // { id, call, link } read a link's list of files, with no lease, and keep its secret for its download; answered with engine:answer ({ files, encrypted } | { message })
    DOWNLOAD: 'engine:download',                // { id, output, files?, asZip } download it (all its files, or those named, by index) into the output main granted the file service
    PAUSE: 'engine:pause',                      // { id, call }, answered with engine:answer
    RESUME: 'engine:resume',                    // { id, call }, answered with engine:answer
    CANCEL: 'engine:cancel',                    // { id }
    CHECK: 'engine:check',                      // { call, server: { url, allowInsecure } }, answered with engine:answer
    ACCOUNT: 'engine:account',                  // { call, server, action, number? | invite? | token?, … } one of core's account or admin calls (transfer.js' ACCOUNT_CALLS), answered with engine:answer (what it gave, or { message, code, retryAfterMs? })
    // Direct transfers, device to device: `direct` is core's settings for the transfer (pauseLimitMs, reconnectWindowMs, stun), each left out core's own.
    DIRECT_SEND: 'engine:direct-send',          // { id, server, direct, files: [{ handle, name, size }] }; handle is a read grant
    DIRECT_LINK: 'engine:direct-link',          // { id, link } keep a direct link for its engine:direct-connect: nothing is asked of its server
    DIRECT_CONNECT: 'engine:direct-connect',    // { id, call, direct, server?, code? } connect to the sender, by the link kept or by a code on that server; answered with engine:answer: the offer ({ files }), or how it ended without one ({ status: 'cancelled' | 'error', … })
    DIRECT_ACCEPT: 'engine:direct-accept',      // { id, output, asZip } take the offer, into the output main granted the file service
    DIRECT_DECLINE: 'engine:direct-decline',    // { id } turn the offer down: the sender is told
    DELETE: 'engine:delete',                    // { id, call } delete a finished upload with its manage token, answered with engine:answer ({ message? })
    FORGET: 'engine:forget',                    // { id } its card is gone: a finished upload's manage token, or a download's link, goes too
    QUIT: 'engine:quit',                        // { call } the app is quitting: cancel everything (its servers told), forget every manage token and link, then answer with engine:answer
    // The transfer window to main.
    READY: 'engine:ready',                      // () its page has set itself up: main hands it the port, then its work
    UPDATE: 'engine:update',                    // (id, snapshot) core's snapshot, which names no file and holds no key
    PAUSE_ENDING: 'engine:pause-ending',        // (id, deadline) a paused upload's or download's server drops it at this time (ms since 1970): notify
    FINISHED: 'engine:finished',                // (id, { status: 'success', link? | assurance? } | { status: 'cancelled', by?, declined? } | { status: 'error', message }): a completed upload's link, a download's nothing, a direct transfer's how sure it is ('saved' or 'handed-off')
    ANSWER: 'engine:answer',                    // (call, value) the answer to a check, a metadata read, an account call, a direct connect, a pause, a resume, a delete or a quit
    CREDENTIAL: 'engine:credential',            // ({ id, operation, reason, begun }) -> { token } | null: an upload running there wants a sign-in for its server; answered once there is one, or the person cancelled
    DIRECT_SHARE: 'engine:direct-share',        // (id, { link, code, codeState, lastTry } | null) what a direct send's sender gives out, as it is now; null from the moment core accepts a recipient
});

/** What main sends the transfer window, which its page only listens for. */
const ENGINE_PUSHES = Object.freeze([ENGINE.PORT, ENGINE.UPLOAD, ENGINE.METADATA, ENGINE.DOWNLOAD, ENGINE.PAUSE, ENGINE.RESUME, ENGINE.CANCEL, ENGINE.CHECK, ENGINE.ACCOUNT,
    ENGINE.DIRECT_SEND, ENGINE.DIRECT_LINK, ENGINE.DIRECT_CONNECT, ENGINE.DIRECT_ACCEPT, ENGINE.DIRECT_DECLINE, ENGINE.DELETE, ENGINE.FORGET, ENGINE.QUIT]);

/**
 * The messages between main and the file service (a utilityProcess, over
 * process.parentPort). The service opens a file only for a read grant main
 * made, with the size and modification time the file had when it was handed
 * over, and writes one only for an output main granted, into the folder main
 * gave it. It makes no network request. Main starts it with the partial
 * folder (PARTIAL_FOLDER) as its one argument.
 */
const FILE_SERVICE = Object.freeze({
    GRANT_READ: 'grant-read',                   // { handle, path, size, mtimeMs }: at an upload's start, for each of its files
    GRANT_OUTPUT: 'grant-output',               // { output, folder, shape: 'file' | 'files' | 'zip', count? }: at a download's start, the folder it's saved in, and how: one file, a bundle's files (count of them) into a folder of their own, or one ZIP
    REVOKE: 'revoke',                           // { handle } | { output }: its transfer has ended (an output's file still being written is deleted)
    PORT: 'port',                               // the transfer window's MessagePort, with postMessage(…, [port])
    SAVED: 'saved',                             // the file service to main: { output, path }, where a download landed (a bundle's: its own folder), for Show in Folder or Open Folder
});

/**
 * The messages between main and the network service (network-service.js), a
 * utility process holding the SOCKS5 proxy that binds every connection to the
 * chosen adapter, over its parentPort.
 */
const NETWORK_SERVICE = Object.freeze({
    // Main to the service.
    SET_INTERFACE: 'set-interface',             // { name: string | null }: the adapter chosen, by name; null for none, and every connection is refused
    CHECK_IP: 'check-ip',                       // { id, stun }: ask this stun: URL for the External IP, through the adapter chosen, or with none as the OS routes it
    REFRESH_LOCATION: 'refresh-location',       // { month }: download DB-IP's two files of that month (2026-11), through the adapter chosen, or with none as the OS routes it, and keep them only if both are DB-IP's
    STOP: 'stop',                               // (): close everything, and exit
    // The service to main.
    LISTENING: 'listening',                     // { port, host }: the proxy, on the machine's loopback: ::1, else 127.0.0.1
    ADAPTERS: 'adapters',                       // { list: [{ name, addresses }] }: the adapters up with an address, whenever the list changes
    STATE: 'state',                             // { name, present, addresses: { v4, v6 } }: the chosen adapter, as it is now, whenever that changes
    GONE: 'gone',                               // { name }: the chosen adapter has gone, and every connection through it is closed
    IP_RESULT: 'ip-result',                     // { id, v4, v6, latency, location? } (null for a family with no answer; location: { month, v4, v6 }, each { code, country, isp, asn } or null, with data to look in), or { id, error: 'timeout' | 'unreachable' }: main's memory only, never written or logged
    LOCATION_REFRESHED: 'location-refreshed',   // { month } once both files are checked and kept, or { error: 'unreachable' | 'refused' }: nothing was kept
});

/**
 * The location data's folder, in the app's resources (from source, in client/,
 * once scripts/location-data.cjs has fetched it): its two files are never committed.
 */
const LOCATION_DATA_FOLDER = 'location-data';

/**
 * Where the monthly refresh keeps DB-IP's files, in the app's profile (userData):
 * used while they're newer than the app's own, and deleted once they aren't, or
 * as the refresh is turned off.
 */
const REFRESHED_DATA_FOLDER = 'Location Data';

/**
 * The code a transfer fails with, and a server check answers, while the chosen
 * adapter isn't there: the client's own, not core's, and not one of the fallback's
 * (core/servers.js' FALLBACK_CODES), as every server would fail the same way.
 */
const INTERFACE_UNAVAILABLE = 'INTERFACE_UNAVAILABLE';

/** The code a transfer running fails with as the person changes the adapter: it can't carry on on its old route, and nothing restarts by itself. */
const INTERFACE_CHANGED = 'INTERFACE_CHANGED';

/** The code a direct transfer is refused with while an adapter is chosen, and why: WebRTC can't be held to one adapter. */
const DIRECT_NEEDS_ANY_INTERFACE = 'DIRECT_NEEDS_ANY_INTERFACE';
const DIRECT_REFUSED = "Direct transfers can't use a chosen network adapter. Change it in Settings › Network.";

/**
 * How main runs the network service (network-host.js):
 * - SETTLE_MS: how long a launch with an adapter chosen waits to hear of it,
 *   holding the transfer window's work, before it's taken as gone;
 * - RESTART_MS: how soon the service is started again after it exits;
 * - IDLE_MS: how long it runs on with no adapter chosen, once Settings >
 *   Network isn't shown;
 * - STOP_MS: how long it's given to stop by itself;
 * - STUN_MS: how long the External IP's STUN server is given to answer;
 * - IP_SETTLE_MS: how long after the network last changed the External IP is
 *   asked: a VPN coming up changes it more than once, each read would be one
 *   more request to the STUN server, and one sent as an address first appears
 *   fails, with nothing to ask again;
 * - ONLINE_MS: how often the OS's word on being online is read, while the
 *   service runs (it has no event).
 */
const NETWORK = Object.freeze({ SETTLE_MS: 5_000, RESTART_MS: 1_000, IDLE_MS: 30_000, STOP_MS: 1_000, STUN_MS: 5_000, IP_SETTLE_MS: 2_000, ONLINE_MS: 1_000 });

/**
 * Where a download is written while it runs: a folder in the app's profile
 * (userData), each file under a random name holding nothing of its own, moved
 * into place once it's whole. Main empties it at every start and at quit.
 */
const PARTIAL_FOLDER = 'Partial Downloads';

/**
 * The sign-ins' file in the app's profile (userData), beside config.json,
 * encrypted whole (core/sign-ins.js). Not there with none.
 */
const SIGN_INS_FILE = 'sign-ins';

/**
 * How the transfer window reads a file from the file service, over their
 * MessagePort: a read in pieces this big at most, assembled to core's range.
 */
const READ_PIECE_BYTES = 1024 * 1024;

/**
 * The client's own settings and their defaults, beside the kit's own. The
 * kit keeps them under one "settings" key in config.json, and refuses a
 * change of kind, so the numbers stay numbers (v3 kept them as text).
 */
const SETTINGS_DEFAULTS = Object.freeze({
    // The saved servers (core/servers.js), in order: each one's ID, address,
    // name and settings for new uploads (file lifetime, max downloads, Allow
    // Fallback); and the default's ID, which new uploads and Share with
    // Dropgate start on (null with none saved). Main alone changes them
    // (MAIN_ONLY_SETTINGS): the page asks it to (server:add and the rest).
    servers: [],
    defaultServer: null,
    // Settings > Transfers: the folder downloads are saved in, null for the
    // system's Downloads folder, chosen with the system's folder picker in
    // main (the page can't set it: MAIN_ONLY_SETTINGS); and how many
    // transfers run at once, uploads and downloads together.
    downloadFolder: null,
    transfersAtOnce: 3,
    // Direct transfers (Settings > Transfers, and Settings > Privacy for the
    // last): how long one may stay paused (0 for no limit) and how long a lost
    // connection is waited for, in ms, and whether the server's STUN server is
    // asked. Core's own, unless they're changed (core/direct-settings.js).
    directPauseLimitMs: 0,
    directReconnectMs: 120_000,
    directStun: true,
    // Settings > Network: the adapter every connection is held to, by the
    // name the OS gives it, null for any (the OS chooses): main's alone
    // (MAIN_ONLY_SETTINGS), as the page asks it to (network:set-interface);
    // and the bottom bar, the External IP check, which addresses the bar shows
    // and the location data's refresh, each off until the person turns it on.
    networkInterface: null,
    networkBar: false,
    externalIpCheck: false,
    barShowsIpv4: true,
    barShowsIpv6: true,
    locationRefresh: false,
});

/**
 * The settings only main changes (the kit's settings.mainOnly): the page may
 * read them, and a change from it naming one is refused whole. A page that
 * could set the downloads folder could choose where every download lands, and
 * one that could set the adapter could choose one that isn't there.
 */
const MAIN_ONLY_SETTINGS = Object.freeze(['servers', 'defaultServer', 'downloadFolder', 'networkInterface']);

/** Transfers at once, as Settings > Transfers' stepped slider offers it. */
const AT_ONCE_RANGE = Object.freeze({ MIN: 1, MAX: 6 });

/** The longest adapter name kept: Windows' allow 256 characters. */
const MAX_INTERFACE_NAME = 256;

/**
 * The values each setting takes beyond its kind (the kit's settings.checks),
 * from the page or main: transfers at once is held to the slider's range, and
 * the adapter is a name or null.
 */
const SETTINGS_CHECKS = Object.freeze({
    transfersAtOnce: (n) => Number.isSafeInteger(n) && n >= AT_ONCE_RANGE.MIN && n <= AT_ONCE_RANGE.MAX,
    networkInterface: (name) => name === null || (typeof name === 'string' && name.length > 0 && name.length <= MAX_INTERFACE_NAME),
});

/**
 * The settings' version. 1: v4's first, under the kit's "settings" key. v3
 * kept its settings as top-level keys of config.json, which v4 doesn't carry
 * over (Will, 2026-10-03): the person enters their server once more. 2: the
 * downloads folder and transfers at once. 3: the saved servers, in place of
 * the one server and its settings for new uploads. 4: Settings > Network's.
 * 5: direct transfers' (migrateSettings()).
 */
const SETTINGS_SCHEMA_VERSION = 5;

/**
 * Bring stored settings up to SETTINGS_SCHEMA_VERSION, once: the kit calls it
 * as its store opens, with the version they were written at. Version 1's
 * gain version 2's at their defaults (the system's Downloads folder, 3 at
 * once); version 1's and 2's one server, with its settings for new uploads,
 * becomes the first saved server, and the default (none, if none was given);
 * and each gains version 4's and 5's at their defaults, where it has none. Nothing older was ever
 * under the kit's key (v3's, version 0, are deleted by V3_STORE_KEYS), so
 * nothing of it is kept.
 * @param {object} settings
 * @param {number} from
 */
function migrateSettings(settings, from) {
    if (from < 1) return {};
    // Version 4's own are kept: among them, the adapter every connection is held to.
    const four = from < 4 ? {
        networkInterface: null, networkBar: false, externalIpCheck: false, barShowsIpv4: true, barShowsIpv6: true, locationRefresh: false,
    } : {};
    const five = { directPauseLimitMs: 0, directReconnectMs: 120_000, directStun: true };
    if (from >= 3) return { ...settings, ...four, ...five };
    const { serverURL, lifetimeValue, lifetimeUnit, maxDownloads, ...rest } = settings;
    const two = from < 2 ? { downloadFolder: null, transfersAtOnce: 3 } : {};
    return { ...rest, ...two, ...serversFrom({ serverURL, lifetimeValue, lifetimeUnit, maxDownloads }), ...four, ...five };
}

/** v3's top-level keys in config.json, deleted once by the kit's migration. windowBounds is the kit's key too, so it carries over. */
const V3_STORE_KEYS = Object.freeze(['serverURL', 'lifetimeValue', 'lifetimeUnit', 'maxDownloads']);

/** The main window: its size the first time, and the least it can be made. v3's was 600 by 900; the nav rail takes room beside it. */
const WINDOW = Object.freeze({ WIDTH: 900, HEIGHT: 900, MIN_WIDTH: 720, MIN_HEIGHT: 700 });

/** How long Share with Dropgate gathers files before it uploads them as one: Windows starts one process per file selected. */
const BATCH_DEBOUNCE_MS = 500;

/**
 * How main's registry runs transfers, and how it tells of them:
 * - up to TRANSFERS_AT_ONCE run at once, uploads and downloads together; the
 *   rest wait as queued, in the order added, and a paused one takes no place
 *   (AT_ONCE until the settings are read: Settings > Transfers' transfersAtOnce);
 * - each transfer's progress reaches the window at most
 *   TRANSFER_UPDATES_PER_SECOND times a second, and a change of its state at
 *   once (transfer:changed);
 * - transfers ending within NOTICE_GROUP_MS of the first are told of in one
 *   notification;
 * - the transfer window closes TRANSFER_WINDOW_IDLE_MS after the last of its
 *   work ends;
 * - quitting waits up to QUIT_WAIT_MS for the transfer window to cancel
 *   everything on its servers, then up to that again for a sign-in to be
 *   written, and up to that for each copy to finish.
 */
const TRANSFERS = Object.freeze({
    AT_ONCE: 3,
    UPDATES_PER_SECOND: 4,
    NOTICE_GROUP_MS: 5_000,
    WINDOW_IDLE_MS: 30_000,
    QUIT_WAIT_MS: 5_000,
});

module.exports = {
    APP_NAME, IPC, PUSHES, ENGINE, ENGINE_PUSHES, FILE_SERVICE, NETWORK_SERVICE, NETWORK, INTERFACE_UNAVAILABLE, INTERFACE_CHANGED, DIRECT_NEEDS_ANY_INTERFACE, DIRECT_REFUSED, LOCATION_DATA_FOLDER, REFRESHED_DATA_FOLDER, PARTIAL_FOLDER, READ_PIECE_BYTES, SIGN_INS_FILE,
    SETTINGS_DEFAULTS, MAIN_ONLY_SETTINGS, AT_ONCE_RANGE, MAX_INTERFACE_NAME, SETTINGS_CHECKS, SETTINGS_SCHEMA_VERSION, migrateSettings, V3_STORE_KEYS, WINDOW, BATCH_DEBOUNCE_MS, TRANSFERS,
};
