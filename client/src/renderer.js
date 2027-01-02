// The page: Dropgate's Upload and Download sections and its Servers, Transfers, Privacy and Network tabs, in the
// kit's frame (kit.ui.mountShell()): the nav rail, the header (with Add
// Files), and the Settings view, with Update and Credits after Dropgate's own
// tabs. The drop zone, the cards, their grid and bulk bar, the action bar, the
// prompts and the toasts are the kit's too. The settings are the kit's
// (window.kitAPI), saved as they change.
//
// Download (below, "--- Download ---") is a card for each download, made from
// a link pasted into its box; Settings > Transfers says where downloads are
// saved, how many transfers run at once, and direct transfers' limits.
//
// Upload is a card for each upload in main's registry: waiting for Upload,
// queued, running, paused, and once ended, done (with its link), failed or
// cancelled, until it's removed. Files dropped, picked or opened together make
// one upload; files dropped onto one still waiting join it (a file already in
// it is skipped), and onto one that has started make a new one. A new upload
// starts on the default server, with its settings for new uploads (Settings >
// Servers); its "To" (or the bulk bar's "Upload all to", for several) moves it
// to another saved server while it waits, and it takes that server's
// settings. A server is checked as an upload picks it, unless this run found
// it already, and again as uploads start on it. Each card starts with its
// Upload, or all waiting with the action bar's Upload All. One waiting can
// have its own options (its Advanced Options, or Bulk Edit on the bulk bar for
// those selected): its file lifetime and download limit, bounded by what its
// server allows, its Allow Fallback, and the files it keeps; its settings line
// says what differs from its server's settings for new uploads. One that
// allows fallback and that its server can't take before it starts moves down
// the saved order, in main, which asks here first before a step down (a less
// private server, or smaller limits); its To then names the server that took
// it, its settings line the one it moved from. One whose options get past that
// (an edited config.json, a server that lowered its limits since) is stopped
// at its start by a warning, which can go on with the server's limits. Its
// encryption, the Upload Security Warning and Pause go by its own server's
// last check. A finished one can be deleted from its server (Delete), with
// the manage token only the transfer window holds.
//
// The page runs no core and makes no request: it holds each file as the
// handle main made for it only until it's handed to an upload, never its
// path, and main runs each server check and upload in the transfer window,
// and tells the page how they go: each transfer as it is (onTransferChanged),
// each one removed (onTransfersRemoved), and each upload's outcome
// (onUploadStatus). Share with Dropgate's uploads are cards too, and the page
// asks the Upload Security Warning for one to a server with no end-to-end
// encryption, when main opens it to (onAskInsecure).
//
// Settings > Servers (below, "--- Settings > Servers ---") is a row for each
// saved server, in order, as main keeps them: its name, its address, its
// status (what its last check this run found, which main holds in memory, or
// "Not Checked"), its limits once checked, its settings for new uploads
// (bounded by its limits), its Account box (Sign In, Redeem Invite, Manage
// Accounts, Rotate Account Number, Sign Out, below, "--- Accounts ---"), Test, Set as Default, Move Up, Move
// Down and Remove; Add Server checks an address before it's added. The page changes
// none of it itself: main does, as it asks.
//
// Settings > Network (below, "--- Settings > Network ---") is the Connection
// card (health, the External IPs and the bottom bar's switch), the Adapter card
// (the adapter every connection is held to, or any) and the External IP card
// (its switch, and which addresses the bar shows). Main holds all of it, as it
// holds the servers, and the network service lists the adapters while the tab
// shows. The bottom bar, off by default, draws the same: the health and the
// External IPs it's let show, opening the details (what's known, the country
// warning, Check Again and Network Settings).
//
// A link's box, on an upload's card and in Invite Ready, shows the link's
// start, and has a button for its QR code (links.js).
//
// An upload goes to its server, or straight to another device, as its Upload
// Mode says: a direct one shows its code and its link while it waits for
// someone to connect (direct-send.js). One is received on Download, by its code
// or its link (direct-receive.js).

import { PAUSE_LIMIT, RECONNECT_TIME, limitField } from './direct-limits.js';
import { offeredFiles, receiveStatus } from './direct-receive.js';
import { NOT_SUPPORTED, OVER_LIMIT, SWITCHED, UPLOAD_MODES, directStatus, heldHere, refusedForAdapter, shareRows } from './direct-send.js';
import { mountDownloadEntry } from './download-entry.js';
import { showQrCode, startInView } from './links.js';
import { hostOf, serverLabel } from './server-names.js';

const api = window.electronAPI;
const kitApi = window.kitAPI;

/** What Restart Now says while an upload runs, from this window or Share with Dropgate. */
const BUSY_REASON = 'An upload is in progress.';


/** A file lifetime in ms, to hold it to the server's limit here: core's lifetime.toMs(), which the upload itself uses. */
const LIFETIME_UNIT_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
const lifetimeToMs = (value, unit) => (Number.isFinite(value) && value > 0 && LIFETIME_UNIT_MS[unit] ? Math.round(value * LIFETIME_UNIT_MS[unit]) : 0);

/** What Bulk Edit shows for an option its uploads differ on. */
const MIXED = '(Mixed)';

/** The states a transfer has once it has ended, and those going. */
const ENDED = ['done', 'failed', 'cancelled', 'deleted'];
const GOING = ['queued', 'running', 'paused'];

/** The code a transfer and a server check have while the chosen adapter isn't there: constants.js' INTERFACE_UNAVAILABLE. Its reason starts with the adapter's name, which is never recased. */
const INTERFACE_UNAVAILABLE = 'INTERFACE_UNAVAILABLE';

/** The code of an upload whose server needs a sign-in it wasn't given (core's). Its reason starts with the server's address, which is never recased either. */
const SIGN_IN_NEEDED = 'AUTH_REQUIRED';

/** An invite: its link, its path as a server's log gives it, or its secret alone. Which server it's for is core's to check. */
const INVITE = /^(?:(?:https?:\/\/[^/\s]+)?\/invite#)?[A-Za-z0-9_-]{43}$/i;
/** An invite's link in Add Server: the server's address, then its secret. */
const INVITE_LINK = /^((?:https?:\/\/)?[^/\s#?]+)\/invite#([A-Za-z0-9_-]{43})$/i;
const INVITE_INVALID = 'This invite is invalid. Ask for a new one.';
/** A server with accounts off. */
const NO_ACCOUNTS = "This server doesn't use accounts.";

/** What a server that can't be reached says, before what to try with its address. */
const CANT_CONNECT = "Couldn't connect to the server. Check the address, and that it's running.";

document.addEventListener('DOMContentLoaded', async () => {
    // The files the app is opened with (#93): "Open with", files dropped on its
    // icon, a second launch. The kit can push them while the page is still
    // setting itself up, so they wait for it.
    const opened = [];
    let addOpened = null;
    kitApi.onFilesOpened((paths) => (addOpened ? addOpened(paths) : opened.push(...paths)));

    try {
        // --- DOM Element References ---
        const $ = (id) => document.getElementById(id);
        const uploadView = $('upload-view');
        const uploadArea = $('upload-area');
        const emptyState = $('empty-state');
        const firstRun = $('first-run');
        const gridElement = $('upload-grid');
        const fileInput = $('file-input');
        const addFilesBtn = $('add-files-btn');
        const { countOf, formatBytes, groupDigits, plural } = kit.format;

        // Share with Dropgate is Windows' right-click entry: elsewhere, the Servers tab doesn't mention it.
        if (!navigator.userAgent.includes('Windows')) {
            $('servers-help').textContent = 'New uploads go to the default server. With fallback on, the others are tried in this order.';
        }

        /** How many transfers run at once: Settings > Transfers' transfersAtOnce, read with the settings. */
        let atOnce = 3;

        /**
         * The saved servers, the default's ID, and what each one's last
         * check this run found, by its ID, as main last answered (main alone
         * changes them, and holds the checks in memory). Settings > Servers
         * shows them.
         * @type {{ servers: any[], defaultServer: string | null, checks: Record<string, any> }}
         */
        let saved = { servers: [], defaultServer: null, checks: {}, signIns: {}, keyring: true };
        /** The default server, as main reads it (the first, if the one named is gone): new uploads and Share with Dropgate start on it. */
        const defaultSaved = () => saved.servers.find((server) => server.id === saved.defaultServer) ?? saved.servers[0] ?? null;
        /** A saved server, by its ID, or null when it isn't saved (removed, or none given). */
        const savedById = (id) => saved.servers.find((server) => server.id === id) ?? null;

        /**
         * Each server's last check this run, by ID, as main answered it: what
         * its uploads are held to, whether they're encrypted, and whether they
         * can pause. Kept here too for a server removed since, whose uploads
         * under way carry on (main forgets a removed server's).
         */
        const seenChecks = new Map();
        const checkOf = (id) => (id ? seenChecks.get(id) ?? null : null);

        // --- The frame ---
        const shell = kit.ui.mountShell({
            title: 'Dropgate Client',
            sections: [
                { view: 'upload', label: 'Upload', icon: 'upload_file', element: uploadView },
                { view: 'download', label: 'Download', icon: 'download', element: $('download-view') },
            ],
            toolbar: $('toolbar'),
            settingsTabs: [
                { id: 'servers', label: 'Servers', render: (pane) => pane.append($('servers-settings')) },
                { id: 'transfers', label: 'Transfers', render: (pane) => pane.append($('transfers-settings')) },
                { id: 'privacy', label: 'Privacy', render: (pane) => pane.append($('privacy-settings')) },
                { id: 'network', label: 'Network', render: (pane) => pane.append($('network-settings')) },
            ],
            credits: { logo: 'img/dropgate.png' },
            // Restart Now asks first while main has an upload running, paused, or waiting to (Share with Dropgate's too).
            busy: async () => (await api.isBusy() ? BUSY_REASON : null),
            // The connection, in a bar along the bottom (Settings > Network, below): hidden until it's turned on.
            statusBar: { items: [{ id: 'connection', label: 'Connection', live: true, panel: { label: 'Connection Details', width: 440 } }] },
        });

        // --- The cards ---

        /**
         * Each upload drawn, by the ID main made: what main last said of it
         * (view), its card, its "To" select, and its link's row once it has one.
         * Its Upload Mode is a menu beside "To", and a direct one's code and link are rows of their own while it waits.
         * @type {Map<string, { view: any, card: any, select: HTMLSelectElement, mode: any, shareRows: ((view: any) => HTMLElement[]) | null, link: { group: HTMLElement, input: HTMLInputElement } | null }>}
         */
        const shown = new Map();
        /** The kit's cards back to their uploads' IDs, for the grid's selection. */
        const idOf = new Map();
        /** Share with Dropgate's uploads this window is asking the Upload Security Warning about now: they aren't started from here. */
        const asking = new Set();

        const grid = kit.ui.cardGrid(gridElement, { view: 'upload', onSelect: () => drawBars() });
        /** The uploads a bar acts on: those selected, or every one when none is. */
        const scope = () => (grid.selection.length > 0 ? grid.selection : grid.cards).map((card) => shown.get(idOf.get(card))).filter(Boolean);

        // "Upload all to" (or "Upload selected to"): the saved server for every upload waiting, or those selected.
        const bulkTarget = document.createElement('select');
        bulkTarget.className = 'form-select form-select-sm';
        bulkTarget.addEventListener('change', () => pickServer(scope().map(({ view }) => view), bulkTarget.value));
        const bulk = kit.ui.bulkBar(grid, {
            noun: 'upload',
            target: { verb: 'Upload', control: bulkTarget, note: () => '' },
            actions: [
                {
                    // Advanced Options for those selected that are still waiting.
                    label: 'Bulk Edit',
                    variant: 'primary',
                    selection: true,
                    enabled: (picked) => picked.some((card) => editable(shown.get(idOf.get(card))?.view)),
                    onClick: (picked) => openAdvanced(picked.map((card) => shown.get(idOf.get(card))).filter((entry) => editable(entry?.view))),
                },
                {
                    label: 'Remove',
                    variant: 'outline-danger',
                    selection: true,
                    enabled: (picked) => picked.some((card) => removable(shown.get(idOf.get(card))?.view)),
                    onClick: (picked) => removeUploads(picked.map((card) => shown.get(idOf.get(card))).filter(Boolean)),
                },
            ],
        });
        $('upload-bulk').append(bulk.element);

        const actions = kit.ui.actionBar({
            run: { label: 'Upload All', onClick: () => startUploads(runScope().map((view) => view.id)) },
            // Each upload has its own Cancel, so the bar never swaps to its abort.
            abort: { onClick: () => {} },
            clear: { label: 'Clear Finished', onClick: () => removeUploads([...shown.values()].filter(({ view }) => ENDED.includes(view.state))) },
            progressLabel: 'Uploads in progress',
        });
        $('action-bar').append(actions.element);

        /** Settings > Network, where an adapter chosen stops every direct transfer. */
        const networkButton = { label: 'Network Settings', onClick: () => shell.showSettings('network') };
        /** Why a direct transfer was refused, in full: a status line would cut it short before it says what to change. */
        const refusedRows = (view) => (refusedForAdapter(view) ? [element('div', 'refused-note', view.message)] : []);
        /** Its status line: that reason takes its place. */
        const statusUnless = (view, status) => (refusedForAdapter(view) ? {} : { status: status(view) });

        /** Whether a card can go: waiting, or ended. One going is cancelled first. */
        const removable = (view) => Boolean(view) && (view.state === 'waiting' || ENDED.includes(view.state));
        /** Whether Upload starts it from here: waiting, and not one being asked about (a share's warning, or a fallback's step down). */
        const startable = (view) => view.state === 'waiting' && !asking.has(view.id) && !view.asking;
        /** Whether its options can be changed here: the same, as its options are sealed once it starts. */
        const editable = (view) => Boolean(view) && startable(view);

        /**
         * Why an upload waiting can't go, as its status says it, or null when
         * it can: no server yet, or one whose last check says it never takes
         * uploads (not a Dropgate server, uploads off, or a version this app
         * can't work with). One allowing fallback moves on, so it can go; so
         * can one on a server not reached or not checked yet, as Upload checks
         * it again.
         */
        function blockedOf(view) {
            const server = savedById(view.server?.id);
            if (!server) return 'No Servers Configured';
            const check = checkOf(server.id);
            if ((view.mode !== 'direct' && view.options?.allowFallback) || !check?.ok) return null;
            const { compatible, message } = compatibilityOf(server, check, view.mode);
            return compatible ? null : `Can't Upload: ${message}`;
        }
        /** Whether Upload, or Upload All, starts it now. */
        const canGo = (view) => startable(view) && blockedOf(view) === null;
        /** What the run button starts: those selected that can go, or, with none selected, every one that can. */
        const runScope = () => scope().map(({ view }) => view).filter(canGo);

        // Files dropped on Upload: onto a waiting upload's card they join it;
        // anywhere else they're a new upload. The drop zone reads the files'
        // paths; which card they fell on is seen first, as the drop passes it.
        let droppedOn = null;
        uploadArea.addEventListener('drop', (event) => {
            droppedOn = event.target instanceof Element ? event.target.closest('.upload-card') : null;
            for (const lit of uploadArea.querySelectorAll('.upload-card.drop-target')) lit.classList.remove('drop-target');
        }, true);
        uploadArea.addEventListener('dragover', (event) => {
            const over = event.target instanceof Element ? event.target.closest('.upload-card') : null;
            for (const lit of uploadArea.querySelectorAll('.upload-card.drop-target')) if (lit !== over) lit.classList.remove('drop-target');
            const entry = over && shown.get(idOf.get(grid.cards.find((card) => card.element === over)));
            if (entry && entry.view.state === 'waiting') over.classList.add('drop-target');
        });
        uploadArea.addEventListener('dragleave', (event) => {
            if (!uploadArea.contains(event.relatedTarget)) {
                for (const lit of uploadArea.querySelectorAll('.upload-card.drop-target')) lit.classList.remove('drop-target');
            }
        });
        const { zone } = kit.ui.dropZone(uploadArea, {
            onPaths: (paths) => {
                const onto = droppedOn ? grid.cards.find((card) => card.element === droppedOn) : null;
                droppedOn = null;
                addPaths(paths, onto ? idOf.get(onto) : null);
            },
            icon: 'upload_file',
            label: 'Drag & Drop Files Here',
            onBrowse: () => fileInput.click(),
        });
        emptyState.append(zone);

        // Delete removes the uploads selected that can go.
        kit.keys.onKey((event) => {
            if (event.key !== 'Delete' || grid.selection.length === 0) return;
            event.preventDefault();
            removeUploads(scope());
        }, { view: 'upload' });

        /** A server's name in a list or on a card, as server-names.js gives it: a saved one's, or an upload's whose server was removed since. */
        const labelOf = (server) => serverLabel(savedById(server.id) ?? server, saved.servers);

        /**
         * Fill a "To" select: every saved server, in order, by name, with
         * `chosen` (a server's ID) chosen, or the default. An upload's server
         * removed since it started (`gone`, as its card names it) is shown
         * for it too. With none saved it's empty: a card hides its "To", and
         * the bulk bar its "Upload all to", until one is added.
         * @param {HTMLSelectElement} select
         * @param {string | null} chosen
         * @param {{ id: string, name: string, host: string } | null} [gone]
         */
        function fillServers(select, chosen, gone = null) {
            const option = (value, label) => {
                const made = element('option', '', label);
                made.value = value;
                return made;
            };
            const options = saved.servers.map((server) => option(server.id, `${labelOf(server)}${server.id === defaultSaved()?.id ? ' (Default)' : ''}`));
            if (gone && !savedById(gone.id)) options.push(option(gone.id, labelOf(gone)));
            select.replaceChildren(...options);
            if (options.length > 0) select.value = options.some((o) => o.value === chosen) ? chosen : defaultSaved()?.id ?? options[0].value;
        }

        /**
         * An upload's "To", or "Upload all to" for several, changed: each
         * waiting goes to that saved server, with its settings for new
         * uploads, as main gives them. The server is checked now unless this
         * run found it already: its row says so meanwhile.
         * @param {any[]} views
         * @param {string} id - The saved server's ID.
         */
        async function pickServer(views, id) {
            const moving = views.filter((view) => editable(view) && view.server?.id !== id);
            if (!savedById(id) || moving.length === 0) return;
            let refused = 0;
            for (const view of moving) await api.setTransferOptions(view.id, { server: id }).catch(() => { refused++; });
            if (refused > 0) {
                kit.ui.toast(refused === 1 ? 'That upload has already started, so its server stays as it was.'
                    : `${countOf(refused, 'upload')} had already started, so their servers stay as they were.`, { type: 'warning' });
            }
            if (!checkOf(id)?.ok && !checking.has(id)) await testServer(id);
        }

        /** An upload's name on its card: its file's, or how many files. A file's name is never recased. */
        const nameOf = (view) => (view.files.length === 1 ? view.files[0].name : countOf(view.files.length, 'file'));

        /** Its meta line: the size, and with several files the first's name and how many more. */
        function metaOf(view) {
            const total = view.files.reduce((sum, file) => sum + file.size, 0);
            const more = view.files.length > 1 ? ` · ${view.files[0].name} and ${view.files.length - 1} more` : '';
            return `${formatBytes(total)}${more}`;
        }

        /** A reason after a colon starts with a capital. */
        const sentence = (text) => (text ? text[0].toUpperCase() + text.slice(1) : text);

        /** Whether a transfer goes straight to or from the other device: an upload's Upload Mode says so, and a download itself. */
        const isDirect = (view) => view.mode === 'direct' || view.direct === true;

        /** Whether a transfer running has lost its server, or a direct one the other device, which is waited for until its deadline. */
        const reconnecting = (view) => typeof view.deadline === 'number'
            && (isDirect(view) ? view.status === 'reconnecting' && ['running', 'paused'].includes(view.state) : view.state === 'running' && view.reconnecting);

        /** Whether an upload is part-way through its files, a piece sent again included. */
        const partWay = (view) => (view.mode === 'direct' || ['chunk', 'retry-wait', 'retry'].includes(view.phase)) && typeof view.percent === 'number';

        /** The status line of one that has: how long is left, as the web pages say it. */
        const reconnectingStatus = (view) => ({ text: `Reconnecting… ${formatTimeLeft(view.deadline)} left.`, tone: 'warning' });

        /** Its speed and ETA, under its bar: only while it's moving, and once they're known. */
        function speedRows(entry) {
            const { state, rate, eta } = entry.view;
            if (state !== 'running' || rate === null || eta === null) return [];
            entry.speedLine ??= element('div', 'speed-line');
            entry.speedLine.textContent = `${formatBytes(rate)}/s · ETA ${eta}`;
            return [entry.speedLine];
        }

        /** While any is reconnecting, each is drawn again every second, so its time left counts down with nothing new from main. */
        let countdown = null;
        function countDown() {
            const lost = () => [...shown.values(), ...downloadsShown.values()].map(({ view }) => view).filter(reconnecting);
            const any = lost().length > 0;
            if (any && countdown === null) {
                countdown = setInterval(() => lost().forEach(draw), 1000);
            } else if (!any && countdown !== null) {
                clearInterval(countdown);
                countdown = null;
            }
        }

        /** Its status line: what it's doing, in the tone of its dot. */
        function statusOf(view) {
            if (view.mode === 'direct' && view.state !== 'waiting') return directStatus(view, { timeLeft: formatTimeLeft, timeAt: formatDeadline });
            switch (view.state) {
                case 'waiting': {
                    const blocked = blockedOf(view);
                    return blocked ? { text: blocked, tone: 'warning' } : { text: 'Ready', tone: 'ready' };
                }
                case 'queued': return { text: 'Queued', tone: 'muted' };
                case 'paused':
                    return { text: view.deadline ? `Paused. Kept until ${formatDeadline(view.deadline)}.` : 'Paused', tone: 'warning' };
                case 'running': {
                    if (view.signingIn) return { text: 'Waiting for Sign-In…', tone: 'warning' };
                    if (reconnecting(view)) return reconnectingStatus(view);
                    // Resuming, core still says paused, and what it's doing.
                    if (partWay(view) && view.status === 'uploading') {
                        const of = view.files.length > 1 && Number.isInteger(view.fileIndex) ? ` · File ${view.fileIndex + 1} of ${view.files.length}` : '';
                        return { text: `Uploading · ${Math.floor(view.percent)}% Complete${of}`, tone: 'running' };
                    }
                    return { text: view.step || 'Starting…', tone: 'running' };
                }
                case 'done':
                    // One that fell back says which server took it.
                    if (view.movedFrom && view.server) {
                        return { text: `Uploaded to ${labelOf(view.server)} · ${view.options?.encrypt ? 'End-to-End Encrypted' : 'Not Encrypted'}`, tone: 'success' };
                    }
                    return { text: view.options?.encrypt ? 'Uploaded · End-to-End Encrypted' : 'Uploaded · Not Encrypted', tone: 'success' };
                case 'failed': return { text: `Failed: ${failedText(view, 'The upload stopped.')}`, tone: 'danger' };
                case 'cancelled': return { text: 'Cancelled', tone: 'muted' };
                case 'deleted': return { text: 'Deleted', tone: 'muted' };
                default: return { text: view.state, tone: 'muted' };
            }
        }

        /**
         * Its settings line, by its own server: that it won't be end-to-end
         * encrypted, or else, once it has fallen back, the server it moved
         * from, then what it has that differs from its server's settings for
         * new uploads ("Moved From Share Space · 3 Days · 10 Downloads · Allow
         * Fallback"), or nothing. A direct one has none of that: only, while it
         * waits, that it was switched for being over the upload limit.
         */
        function settingsOf(view) {
            if (view.mode !== 'direct') return hostedSettingsOf(view);
            return view.state === 'waiting' && view.switched ? { text: SWITCHED[view.switched], tone: 'warning' } : undefined;
        }

        /** One waiting that was turned back to Standard says why in a row of its own, as does one put back by hand over the upload limit: its settings line has its encryption to say. */
        function standardRows(view) {
            if (view.state !== 'waiting' || view.mode === 'direct') return [];
            const says = view.switched ? SWITCHED[view.switched] : view.putBack && tooBig(view, uploadsOf(checkOf(view.server?.id))) ? OVER_LIMIT : null;
            return says ? [element('div', 'share-note text-warning-emphasis', says)] : [];
        }

        /** Whether an upload's files are more than its server takes in one (its check's upload part; 0 for no limit). */
        const tooBig = (view, upload) => upload?.maxSizeMB > 0 && view.files.reduce((sum, file) => sum + file.size, 0) > upload.maxSizeMB * 1024 * 1024;

        function hostedSettingsOf(view) {
            const server = savedById(view.server?.id);
            const check = checkOf(view.server?.id);
            const plain = view.options?.encrypt === false || (view.state === 'waiting' && compatibilityOf(server, check).compatible && !encryptsBy(check, server));
            const plainHttp = plainHttpOf(server?.url ?? check?.baseUrl ?? '');
            if (plain) {
                return { text: plainHttp ? 'Not Encrypted · Plain HTTP' : 'Not Encrypted · Not Supported', tone: 'warning' };
            }
            if (plainHttp && (view.options?.encrypt === true || view.state === 'waiting')) {
                return { text: 'End-to-End Encrypted · Plain HTTP', tone: 'warning' };
            }
            const differs = view.movedFrom ? [`Moved From ${labelOf(view.movedFrom)}`] : [];
            const usual = newUploadOptions(view);
            if (view.options && usual) {
                if (!sameLifetime(view.options.lifetime, usual.lifetime)) differs.push(lifetimeTitle(view.options.lifetime));
                if (view.options.maxDownloads !== usual.maxDownloads) differs.push(downloadsTitle(view.options.maxDownloads));
                if (view.options.allowFallback !== usual.allowFallback) differs.push(view.options.allowFallback ? 'Allow Fallback' : 'No Fallback');
            }
            return differs.length > 0 ? differs.join(' · ') : undefined;
        }

        /**
         * An upload's server's settings for new uploads, as saved: what main
         * gave it (a new server's, with none saved when it was made); null for
         * a server removed since.
         */
        function newUploadOptions(view) {
            if (!view.server) return { lifetime: { value: 24, unit: 'hours' }, maxDownloads: 1, allowFallback: false };
            const server = savedById(view.server.id);
            return server ? { lifetime: server.lifetime, maxDownloads: server.maxDownloads, allowFallback: server.allowFallback === true } : null;
        }

        const sameLifetime = (a, b) => a.unit === b.unit && (a.unit === 'unlimited' || a.value === b.value);

        /** A count that may be part of one, in words: countOf() would round 0.5 hours to 0. */
        const amountOf = (n, one) => (Number.isInteger(n) ? countOf(n, one) : `${n} ${plural(2, one)}`);

        /** A lifetime's unit as one of it, in a sentence and as a bullet-separated item. */
        const UNIT_WORDS = { minutes: ['minute', 'Minute'], hours: ['hour', 'Hour'], days: ['day', 'Day'] };

        /** A lifetime and a download limit as bullet-separated items, in Title Case: "3 Days", "No Time Limit", "10 Downloads". */
        const lifetimeTitle = (lifetime) => (lifetime.unit === 'unlimited' ? 'No Time Limit' : amountOf(lifetime.value, UNIT_WORDS[lifetime.unit][1]));
        const downloadsTitle = (n) => (n === 0 ? 'Unlimited Downloads' : countOf(n, 'Download'));
        /** And in a sentence: "3 days", "no time limit", "10 downloads". */
        const lifetimeText = (lifetime) => (lifetime.unit === 'unlimited' ? 'no time limit' : amountOf(lifetime.value, UNIT_WORDS[lifetime.unit][0]));
        const downloadsText = (n) => (n === 0 ? 'unlimited downloads' : countOf(n, 'download'));

        /** Its buttons, for its state. A click on one that says "…ing…" shows it busy until the next state. */
        function actionsOf(view) {
            const { id } = view;
            if (view.mode === 'direct' && ['sharing', 'running', 'paused', 'done'].includes(view.state)) return directActionsOf(view);
            switch (view.state) {
                case 'waiting':
                    // Shown greyed out while it can't go: its status says why.
                    return startable(view) ? [{ label: view.mode === 'direct' ? 'Start Transfer' : 'Upload', variant: 'primary', disabled: !canGo(view), onClick: () => startUploads([id]) }] : [];
                case 'running': {
                    // Pause, while core says it can be now, on a server that lets uploads pause (its pause length is 0 when its operator turned pausing off).
                    const pausable = (uploadsOf(checkOf(view.server?.id))?.maxPauseMinutes ?? 0) > 0 && view.canPause && ['initializing', 'uploading'].includes(view.status);
                    // A pause or a resume asked from here keeps its busy button until it's seen through.
                    const asked = settling.get(id)?.kind;
                    const toggle = asked === 'resume' ? [{ label: 'Resume', onClick: () => {} }]
                        : pausable || asked === 'pause' ? [{ label: 'Pause', onClick: (button) => pauseOrResume(button, id, true) }] : [];
                    return [...toggle, { label: 'Cancel', variant: 'outline-danger', onClick: () => api.cancelTransfer(id).catch(() => {}) }];
                }
                case 'paused':
                    return [
                        ...(view.canPause || settling.get(id)?.kind === 'resume' ? [{ label: 'Resume', onClick: (button) => pauseOrResume(button, id, false) }] : []),
                        { label: 'Cancel', variant: 'outline-danger', onClick: () => api.cancelTransfer(id).catch(() => {}) },
                    ];
                case 'queued':
                    return [{ label: 'Cancel', variant: 'outline-danger', onClick: () => api.cancelTransfer(id).catch(() => {}) }];
                case 'done':
                    // While the transfer window holds its manage token: from its end until it's removed. Its link has its own buttons.
                    return view.canDelete ? [{ label: 'Delete', variant: 'outline-danger', onClick: (button) => deleteUpload(button, view) }] : [];
                case 'failed':
                case 'cancelled':
                    return [...(refusedForAdapter(view) ? [networkButton] : []), { label: 'Retry', onClick: () => api.retryTransfer(id).catch(() => {}) }];
                default:
                    return [];
            }
        }

        /** A direct one's once it's started. Only this device's own pause is resumed here; the other device's can be joined, so it's held by both. */
        function directActionsOf(view) {
            const { id } = view;
            if (view.state === 'done') return [];
            const asked = settling.get(id)?.kind;
            const held = ['transferring', 'paused'].includes(view.status);
            const toggle = held && (asked === 'resume' || (heldHere(view) && asked !== 'pause')) ? [{ label: 'Resume', onClick: (button) => pauseOrResume(button, id, false) }]
                : held && (asked === 'pause' || view.canPause) ? [{ label: 'Pause', onClick: (button) => pauseOrResume(button, id, true) }] : [];
            return [...toggle, { label: 'Cancel', variant: 'outline-danger', onClick: () => api.cancelTransfer(id).catch(() => {}) }];
        }

        /**
         * The pauses and resumes asked from here and not yet seen through, by
         * upload: { kind, answered }. While one settles, core says the upload
         * can't be paused, which would take its button away; the button stays
         * on the card, busy, until the upload has moved on, or the request was
         * answered and it hasn't (it was refused, or came too late).
         */
        const settling = new Map();

        /** Whether a pause or a resume asked from here has been seen through, as the upload is now. */
        function settled(view, { kind, answered }) {
            if (!['running', 'paused'].includes(view.state)) return true;
            // A direct one stays paused while the other device holds it: what's asked here is whether this one does.
            if (isDirect(view)) return heldHere(view) === (kind === 'pause') || answered;
            if (kind === 'pause') return view.state === 'paused' || (answered && view.canPause);
            return (view.state === 'running' && view.status !== 'paused') || (answered && view.state === 'paused');
        }

        /**
         * Pause or Resume: busy until the upload's next state; the upload
         * moving on before it landed is silent, and any other refusal is
         * core's reason, as a warning.
         */
        async function pauseOrResume(button, id, pause) {
            const asked = { kind: pause ? 'pause' : 'resume', answered: false };
            settling.set(id, asked);
            const restore = kit.ui.busy(button, pause ? 'Pausing…' : 'Resuming…');
            const { message } = await (pause ? api.pauseTransfer(id) : api.resumeTransfer(id)).catch(() => ({}));
            asked.answered = true;
            if (message) {
                settling.delete(id);
                restore();
                kit.ui.toast(message, { type: 'warning' });
            }
            // As it is now: it may have moved on before this answer came.
            const entry = shown.get(id) ?? downloadsShown.get(id);
            if (entry) draw(entry.view);
        }

        /**
         * Delete, once the person has said so: the transfer window deletes it
         * from its server, with its manage token, and its card then says it's
         * gone. Busy until then; the reason, if it couldn't be.
         */
        async function deleteUpload(button, view) {
            const ok = await kit.ui.confirm({
                title: 'Delete This Upload?',
                body: `${view.server?.host ?? 'The server'} removes it at once, and the link stops working.`,
                confirmLabel: 'Delete',
                variant: 'danger',
                icon: 'delete',
            });
            if (!ok || !button.isConnected) return;
            const restore = kit.ui.busy(button, 'Deleting…');
            const { message } = await api.deleteTransfer(view.id).catch((error) => ({ message: error?.message || String(error) }));
            if (message) {
                restore();
                kit.ui.toast(`Couldn't delete ${nameOf(view)}: ${sentence(message)}`, { type: 'danger' });
            }
        }

        /** Copied by main, kept out of the clipboard's history and sync: the link holds the key. Gives whether it was. */
        async function copyLink(link) {
            try {
                await api.copyLink(link);
            } catch {
                kit.ui.toast("Couldn't copy the link.", { type: 'danger' });
                return false;
            }
            kit.ui.toast('Link copied.', { type: 'success' });
            return true;
        }

        /** A direct send's code, copied by main as a link is. */
        async function copyCode(code) {
            try {
                await api.copyCode(code);
            } catch {
                kit.ui.toast("Couldn't copy the code.", { type: 'danger' });
                return false;
            }
            kit.ui.toast('Code copied.', { type: 'success' });
            return true;
        }

        /** An account's new number, copied by main as a link is. */
        async function copyNumber(number) {
            try {
                await api.copyNumber(number);
            } catch {
                kit.ui.toast("Couldn't copy the number.", { type: 'danger' });
                return false;
            }
            kit.ui.toast('Number copied.', { type: 'success' });
            return true;
        }

        /** Draw a transfer as main says it is now, on Upload or on Download. */
        function draw(view) {
            if (view.kind === 'download') drawDownload(view);
            else if (view.kind === 'upload') drawUpload(view);
            countDown();
        }

        /** Upload Mode's choices for an upload: one its server doesn't take, as its last check found it, can't be chosen, unless Allow Fallback may find one that does. */
        function modeChoices(view) {
            const check = checkOf(view.server?.id);
            const direct = !check?.ok || takesDirect(check);
            const standard = !check?.ok || !takesDirect(check) || view.options?.allowFallback || (uploadsOf(check)?.enabled ?? false) !== false;
            return UPLOAD_MODES.map((choice) => ((choice.value === 'direct' ? direct : standard) ? choice : { ...choice, disabled: NOT_SUPPORTED }));
        }

        /** An upload's Upload Mode, chosen on its card. */
        async function chooseMode(id, mode) {
            try {
                await api.setTransferOptions(id, { mode });
            } catch {
                kit.ui.toast('That upload has already started, so its options stay as they were.', { type: 'warning' });
                const entry = shown.get(id);
                if (entry) draw(entry.view);
            }
        }

        /** The focus on a card itself, where what had it has gone from the card: Tab goes on from there. */
        function focusCard(entry) {
            if (!entry?.card.element.isConnected) return;
            entry.card.element.tabIndex = -1;
            entry.card.element.focus({ preventScroll: true });
        }

        /** A card's link, a finished upload's or a direct send's, with its Copy and its QR code. */
        function linkBox(qr) {
            const link = copyBox('', 'Link', 'Copy Link', () => copyLink(link.input.value));
            link.input.classList.add('form-control-sm', 'card-link');
            link.group.classList.add('input-group-sm');
            link.group.append(qrButton(() => link.input.value, qr));
            return link;
        }

        /** What a direct send gives out while it waits: its code and its link, each with its Copy, and the link's QR code. */
        function shareOf(id) {
            const code = copyBox('', 'Sharing code', 'Copy Code', () => copyCode(code.input.value));
            code.group.classList.add('input-group-sm');
            let closeQr = () => {};
            const link = linkBox({
                onShown: (close) => { closeQr = close; },
                onClosed: () => {
                    closeQr = () => {};
                    // Closed as someone connected, it has no button to give the focus back to.
                    if (document.activeElement === document.body) focusCard(shown.get(id));
                },
            });
            link.closeQr = () => closeQr();
            // One region for every card: emptied only of this one's line.
            const say = (text, before) => {
                // A new piece of text each time, so another card's same line is read out too.
                for (const region of document.querySelectorAll('.share-said')) if (text || region.textContent === before) region.replaceChildren(text);
            };
            return shareRows({ code, link, say }, () => {
                const entry = shown.get(id);
                if (entry) draw(entry.view);
            });
        }

        /** Draw an upload as main says it is now: a new card, or the one it has. */
        function drawUpload(view) {
            let entry = shown.get(view.id);
            if (!entry) {
                const select = document.createElement('select');
                select.className = 'form-select form-select-sm';
                select.setAttribute('aria-label', 'Upload to');
                select.addEventListener('change', () => pickServer([shown.get(view.id)?.view].filter(Boolean), select.value));
                const mode = kit.ui.menuButton({ label: 'Upload Mode', choices: modeChoices(view), value: view.mode, onChange: (value) => chooseMode(view.id, value) });
                const card = kit.ui.card({
                    icon: view.files.length > 1 ? 'file_copy' : 'upload_file',
                    name: nameOf(view),
                    onConfigure: () => openAdvanced([shown.get(view.id)]),
                    onRemove: () => removeUploads([shown.get(view.id)]),
                    route: { label: 'To', control: [select, mode.element] },
                });
                // The app's own class, for lighting a waiting one as files are dragged over it.
                card.element.classList.add('upload-card');
                entry = { view, card, select, mode, shareRows: null, link: null };
                shown.set(view.id, entry);
                idOf.set(card, view.id);
                grid.add(card);
            }
            entry.view = view;
            if (settling.has(view.id) && settled(view, settling.get(view.id))) settling.delete(view.id);
            // Its server, as main says, unless the select is in use.
            if (document.activeElement !== entry.select) fillServers(entry.select, view.server?.id ?? null, view.server);
            entry.mode.set({ value: view.mode, choices: modeChoices(view) });
            if (view.share) entry.shareRows ??= shareOf(view.id);
            const sharing = entry.shareRows?.(view) ?? [];
            if (view.link) entry.link ??= linkBox();
            if (entry.link) entry.link.input.value = view.link ?? '';
            const bar = ['running', 'paused'].includes(view.state);
            const focused = document.activeElement;
            const onShare = focused.closest('.kit-card-rows') !== null && entry.card.element.contains(focused);
            entry.card.update({
                name: nameOf(view),
                meta: metaOf(view),
                settings: settingsOf(view),
                ...statusUnless(view, statusOf),
                ...(bar ? { percent: partWay(view) || view.state === 'paused' ? view.percent ?? null : null, paused: view.state === 'paused' } : {}),
                actions: actionsOf(view),
                rows: view.state === 'done' && view.link ? [entry.link.group] : [refusedRows(view), sharing, standardRows(view), speedRows(entry)].find((rows) => rows.length > 0) ?? [],
                // Advanced Options and the server, until it starts (a share being asked about is the share's).
                locked: !editable(view),
                canRemove: removable(view),
                // No "To" until there's a server to send it to.
                route: entry.select.options.length > 0,
            });
            // A row kept as those beside it come and go keeps the focus (the link's buttons, as its code is replaced); one that goes, as a code's does, leaves it to the card.
            if (onShare && focused !== document.activeElement) {
                if (entry.card.element.contains(focused)) focused.focus({ preventScroll: true });
                else focusCard(entry);
            }
            drawBars();
        }

        /** Transfers gone from main's registry. */
        function forget(ids) {
            for (const id of ids) {
                settling.delete(id);
                const entry = shown.get(id);
                if (entry) {
                    shown.delete(id);
                    idOf.delete(entry.card);
                    asking.delete(id);
                    grid.remove(entry.card);
                }
                declined.delete(id);
                const download = downloadsShown.get(id);
                if (download) {
                    downloadsShown.delete(id);
                    downloadIdOf.delete(download.card);
                    downloadGrid.remove(download.card);
                }
            }
            drawBars();
            drawDownloadBars();
            countDown();
        }

        /** Remove uploads that can go: waiting or ended. */
        function removeUploads(entries) {
            const ids = entries.filter((entry) => removable(entry?.view)).map((entry) => entry.view.id);
            if (ids.length > 0) api.removeTransfers(ids).catch(() => {});
        }

        /** The drop zone while there are no uploads; the bars' counts, progress and buttons. */
        function drawBars() {
            const views = [...shown.values()].map(({ view }) => view);
            firstRun.hidden = saved.servers.length > 0;
            emptyState.hidden = views.length > 0;
            gridElement.hidden = views.length === 0;
            const count = (state) => views.filter((view) => view.state === state).length;
            const running = views.filter((view) => view.state === 'running');
            const parts = [[running.length, 'Running'], [count('paused'), 'Paused'], [count('queued'), 'Queued'], [views.filter(canGo).length, 'Ready']]
                .filter(([n]) => n > 0).map(([n, word]) => `${groupDigits(n)} ${word}`);
            const percents = running.map((view) => view.percent).filter((percent) => typeof percent === 'number');
            const going = runScope().length;
            actions.update({
                // With nothing to upload yet, the line says why uploads can't start on the default, if they can't (with none saved, the first-run card says it).
                summary: views.length > 0 ? countOf(views.length, 'Upload') : !defaultSaved() || defaultCompatibility().compatible ? '' : defaultCompatibility().message,
                detail: parts.join(' · '),
                percent: percents.length ? percents.reduce((sum, percent) => sum + percent, 0) / percents.length : 0,
                running: false,
                canRun: going > 0,
                // Every one that can go, or those selected that can.
                runLabel: grid.selection.length === 0 ? 'Upload All' : going > 0 ? `Upload ${groupDigits(going)} Selected` : 'Upload Selected',
                canClear: views.some((view) => ENDED.includes(view.state)),
            });
            bulk.refresh();
        }

        // --- Download ---
        // A link pasted (Add, or Enter) makes a download: main passes the link
        // to the transfer window, which reads its list of files with no lease
        // (nothing is counted), and the page holds the link no longer than it
        // takes to hand it over. The download waits, Ready, with its Save to:
        // the folder new downloads are saved in (Settings > Transfers), or one
        // chosen with the system's picker (Choose Folder…), which the page knows
        // by an ID and its name only. A link to several files (a bundle) is
        // saved as files in a new folder of its own there, or as one ZIP, all
        // its files or those chosen (Advanced Options; Bulk Edit for several).
        // Download starts it; once it's saved, Show in Folder shows it in its
        // folder (Open Folder opens a bundle's own), and nothing received is
        // ever opened.
        //
        // One box (download-entry.js) takes a link or a direct transfer's code. A
        // direct link connects to the sender as it's added, and a code does on
        // the server beside it: the files offered are listed, and all are saved
        // or none: Download or Decline.

        /**
         * Each download drawn, by the ID main made: what main last said of it, its card and its Save to select.
         * @type {Map<string, { view: any, card: any, select: HTMLSelectElement }>}
         */
        const downloadsShown = new Map();
        const downloadIdOf = new Map();
        const downloadGrid = kit.ui.cardGrid($('download-grid'), { view: 'download', onSelect: () => drawDownloadBars() });
        const downloadScope = () => (downloadGrid.selection.length > 0 ? downloadGrid.selection : downloadGrid.cards)
            .map((card) => downloadsShown.get(downloadIdOf.get(card))).filter(Boolean);

        /** Where new downloads are saved, as main says (Settings > Transfers): its path, shown there, and its name, shown on each download. */
        let defaultFolder = { path: '', label: 'Downloads', chosen: false };
        /** The folders this window chose with the system's picker, by the ID main made: each one's name. */
        const chosenFolders = [];

        /** Fill a Save to select: the default folder, those chosen, then Choose Folder…. */
        function fillFolders(select, current = 'default') {
            const option = (value, label) => {
                const made = element('option', '', label);
                made.value = value;
                return made;
            };
            select.replaceChildren(option('default', defaultFolder.label), ...chosenFolders.map(({ folder, label }) => option(folder, label)), option('choose', 'Choose Folder…'));
            select.value = current;
        }

        /**
         * Save to changed, on one download or (the bulk bar's "Save all to")
         * several: a folder known already, or one chosen now with the
         * system's picker; picking none leaves them as they were.
         * @param {HTMLSelectElement} select
         * @param {() => any[]} views - The downloads it's for.
         * @param {string} was - What the select said before.
         * @returns {Promise<string>} What it says now.
         */
        async function changeSaveTo(select, views, was) {
            let folder = select.value;
            if (folder === 'choose') {
                const picked = await api.chooseFolder().catch(() => null);
                if (!picked) {
                    select.value = was;
                    return was;
                }
                chosenFolders.push(picked);
                folder = picked.folder;
                refreshFolders();
                // The select has the focus, so a redraw won't bring it up to date.
                select.value = folder;
            }
            const ids = views().filter(saveable).map((view) => view.id);
            // A download that started or ended while its folder was being chosen keeps the one it had.
            if (ids.length === 0 && select !== saveAllTo) {
                const [view] = views();
                folder = view?.saveTo?.folder ?? 'default';
                select.value = folder;
                // With no list of files it never started, and one removed has no card.
                if (view?.files.length > 0) saveToKept();
                return folder;
            }
            try {
                if (ids.length > 0) await api.saveDownloadsTo(ids, folder);
            } catch {
                saveToKept();
                folder = was;
                select.value = was;
            }
            return folder;
        }

        const saveToKept = () => kit.ui.toast('Those downloads have started, so where they are saved stays as it was.', { type: 'warning' });

        /** Every Save to select, and the bulk bar's, with the folders as they are now. */
        function refreshFolders() {
            fillFolders(saveAllTo, saveAllTo.value === 'choose' ? 'default' : saveAllTo.value);
            for (const entry of downloadsShown.values()) fillFolders(entry.select, entry.view.saveTo?.folder ?? 'default');
        }

        /** Whether a direct one is connecting, or its files are offered: nothing of it is accepted yet. */
        const connecting = (view) => view.direct === true && view.state === 'sharing';
        /** Whether it waits for its Download: its list is read, or its sender's files are offered. */
        const downloadReady = (view) => (view.state === 'waiting' && !view.direct) || (connecting(view) && view.offered);
        /** Whether a download's Save to can change: it hasn't started. */
        const saveable = (view) => Boolean(view) && (['reading', 'waiting'].includes(view.state) || connecting(view));
        /** Whether its files (a direct one saves them all) and Save as one ZIP can be chosen: a bundle's, waiting. A direct one may turn out to be one, until its files are offered. */
        const choosable = (view) => Boolean(view) && (view.state === 'waiting' || connecting(view)) && (view.files.length > 1 || (view.direct && (view.files.length === 0 || view.asZip)));
        /** Whether it can go: reading, waiting, or ended. One going is cancelled first. */
        const downloadRemovable = (view) => Boolean(view) && (['reading', 'waiting'].includes(view.state) || ENDED.includes(view.state));
        /** The direct ones whose files were declined here. */
        const declined = new Set();

        const saveAllTo = element('select', 'form-select form-select-sm');
        let saveAllWas = 'default';
        saveAllTo.addEventListener('focus', () => { saveAllWas = saveAllTo.value; });
        saveAllTo.addEventListener('change', async () => {
            saveAllWas = await changeSaveTo(saveAllTo, () => downloadScope().map(({ view }) => view), saveAllWas);
        });
        fillFolders(saveAllTo);
        const downloadBulk = kit.ui.bulkBar(downloadGrid, {
            noun: 'download',
            target: { verb: 'Save', control: saveAllTo, note: () => '' },
            actions: [{
                // Advanced Options for those selected that are still waiting: Save as one ZIP, for a bundle's.
                label: 'Bulk Edit',
                variant: 'primary',
                selection: true,
                enabled: (picked) => picked.some((card) => choosable(downloadsShown.get(downloadIdOf.get(card))?.view)),
                onClick: (picked) => openDownloadOptions(picked.map((card) => downloadsShown.get(downloadIdOf.get(card))?.view)),
            }, {
                label: 'Remove',
                variant: 'outline-danger',
                selection: true,
                enabled: (picked) => picked.some((card) => downloadRemovable(downloadsShown.get(downloadIdOf.get(card))?.view)),
                onClick: (picked) => removeDownloads(picked.map((card) => downloadsShown.get(downloadIdOf.get(card))).filter(Boolean)),
            }],
        });
        $('download-bulk').append(downloadBulk.element);

        const downloadActions = kit.ui.actionBar({
            run: { label: 'Download All', onClick: () => startDownloads(downloadScope().map(({ view }) => view).filter(downloadReady)) },
            // Each download has its own Cancel, so the bar never swaps to its abort.
            abort: { onClick: () => {} },
            clear: { label: 'Clear Finished', onClick: () => removeDownloads([...downloadsShown.values()].filter(({ view }) => ENDED.includes(view.state))) },
            progressLabel: 'Downloads in progress',
        });
        $('download-action-bar').append(downloadActions.element);

        // Delete removes the downloads selected that can go.
        kit.keys.onKey((event) => {
            if (event.key !== 'Delete' || downloadGrid.selection.length === 0) return;
            event.preventDefault();
            removeDownloads(downloadScope());
        }, { view: 'download' });

        const downloadEntry = mountDownloadEntry($('download-entry'), {
            addLink: (link) => api.addDownload(link),
            connect: (server, code) => api.connectByCode(server, code),
            cancel: () => api.cancelCode().catch(() => {}),
            show: (id) => downloadsShown.get(id)?.card.element.scrollIntoView({ block: 'nearest' }),
            openNetwork: networkButton.onClick,
        });
        /** The servers a code can be tried on, as they're saved now. */
        const refreshCodeServers = () => downloadEntry.servers((select, chosen) => {
            const made = element('select');
            fillServers(made, chosen);
            const { value } = made;
            // Left as it is while nothing it says has changed: it may be open.
            const words = ({ options }) => JSON.stringify([...options].map((option) => [option.value, option.text]));
            if (words(made) !== words(select)) select.replaceChildren(...made.options);
            select.value = value;
        });
        refreshCodeServers();

        /** A download's name on its card: its file's, or how many files; while its list is read, that. */
        function downloadName(view) {
            if (view.state === 'reading') return 'Reading the link…';
            if (view.files.length === 0) return view.direct ? 'Direct Transfer' : `Link from ${view.host}`;
            return view.files.length === 1 ? view.files[0].name : countOf(view.files.length, 'file');
        }

        /** Its meta line: the size, and with several files the first's name and how many more; and an upload's server, and whether it's encrypted. */
        function downloadMeta(view) {
            if (view.files.length === 0) return view.direct ? `From ${view.host}` : view.host;
            const total = view.files.reduce((sum, file) => sum + file.size, 0);
            const more = view.files.length > 1 ? ` · ${view.files[0].name} and ${view.files.length - 1} more` : '';
            if (view.direct) return `${formatBytes(total)}${more}`;
            return `${formatBytes(total)}${more} · ${view.host}${view.encrypted ? ' · Encrypted' : ''}`;
        }

        /**
         * Its settings line, for a bundle: how many of its files it saves, if
         * not all, and whether as one ZIP ("3 of 8 Files · As One ZIP"), or nothing.
         */
        function downloadSettings(view) {
            if (view.direct) return view.asZip ? 'As One ZIP' : undefined;
            if (view.files.length < 2) return undefined;
            const parts = [];
            if (view.chosen) parts.push(`${view.chosen.length} of ${view.files.length} Files`);
            if (view.asZip) parts.push('As One ZIP');
            return parts.length > 0 ? parts.join(' · ') : undefined;
        }

        /** Which file of those it saves is coming now, and of how many (" · File 2 of 8"), for a bundle's; or nothing. */
        function fileOf(view) {
            const saving = view.chosen ?? view.files.map((_, index) => index);
            const at = saving.indexOf(view.fileIndex);
            return saving.length > 1 && at >= 0 ? ` · File ${at + 1} of ${saving.length}` : '';
        }

        /** Its status line. */
        function downloadStatus(view) {
            if (view.direct && view.state !== 'done') return receiveStatus(view, { timeLeft: formatTimeLeft, timeAt: formatDeadline, declinedHere: declined.has(view.id) });
            switch (view.state) {
                case 'reading': return { text: 'Reading Files…', tone: 'running' };
                case 'waiting': return { text: 'Ready', tone: 'ready' };
                case 'queued': return { text: 'Queued', tone: 'muted' };
                case 'paused':
                    return { text: view.deadline ? `Paused. Kept until ${formatDeadline(view.deadline)}.` : 'Paused', tone: 'warning' };
                case 'running':
                    // Finishing is moving it into its folder, which on another drive is a copy.
                    if (view.status === 'completing') return { text: 'Saving…', tone: 'running' };
                    if (reconnecting(view)) return reconnectingStatus(view);
                    if (view.phase === 'downloading' && typeof view.percent === 'number' && view.status === 'downloading') {
                        return { text: `Downloading · ${Math.floor(view.percent)}% Complete${fileOf(view)}`, tone: 'running' };
                    }
                    return { text: view.step || 'Starting…', tone: 'running' };
                case 'done': {
                    const where = `Saved to ${view.saveTo?.label ?? defaultFolder.label}`;
                    return { text: view.inFolder ? `${where} · In Its Own Folder` : where, tone: 'success' };
                }
                case 'failed': return { text: `Failed: ${view.code === INTERFACE_UNAVAILABLE ? view.message : sentence(view.message || 'The download stopped.')}`, tone: 'danger' };
                case 'cancelled': return { text: 'Cancelled', tone: 'muted' };
                default: return { text: view.state, tone: 'muted' };
            }
        }

        /** Its buttons, for its state. */
        function downloadButtons(view) {
            const { id } = view;
            const cancel = { label: 'Cancel', variant: 'outline-danger', onClick: () => api.cancelTransfer(id).catch(() => {}) };
            if (view.direct && ['running', 'paused'].includes(view.state)) return directActionsOf(view);
            switch (view.state) {
                case 'sharing': return !view.offered ? [cancel] : [
                    { label: 'Download', variant: 'primary', onClick: () => startDownloads([view]) },
                    { label: 'Decline', variant: 'outline-danger', onClick: () => { declined.add(id); api.declineTransfer(id).catch(() => {}); } },
                ];
                // A direct one connects as it's added.
                case 'waiting': return view.direct ? [] : [{ label: 'Download', variant: 'primary', onClick: () => startDownloads([view]) }];
                case 'running': {
                    // Saving, it's finishing: nothing to pause, and too late to cancel.
                    if (view.status === 'completing') return [];
                    const asked = settling.get(id)?.kind;
                    const pausable = view.canPause && ['initializing', 'downloading'].includes(view.status);
                    const toggle = asked === 'resume' ? [{ label: 'Resume', onClick: () => {} }]
                        : pausable || asked === 'pause' ? [{ label: 'Pause', onClick: (button) => pauseOrResume(button, id, true) }] : [];
                    return [...toggle, cancel];
                }
                case 'paused':
                    return [...(view.canPause || settling.get(id)?.kind === 'resume' ? [{ label: 'Resume', onClick: (button) => pauseOrResume(button, id, false) }] : []), cancel];
                case 'queued': return [cancel];
                // A bundle saved as files opens its own folder; anything else shows its folder, with it selected.
                case 'done': return view.canShow ? [{
                    label: view.inFolder ? 'Open Folder' : 'Show in Folder',
                    onClick: () => api.showInFolder(id).catch(() => kit.ui.toast(view.inFolder ? "Couldn't open the folder: It was moved or deleted." : "Couldn't show the folder.", { type: 'danger' })),
                }] : [];
                case 'failed':
                case 'cancelled':
                    // A direct link works once: it can be tried again only if its sender's files were never offered.
                    return [
                        ...(refusedForAdapter(view) ? [networkButton] : []),
                        ...(view.direct === (view.files.length === 0) ? [{ label: 'Retry', onClick: () => api.retryTransfer(id).catch(() => {}) }] : []),
                    ];
                default: return [];
            }
        }

        /** Draw a download as main says it is now: a new card, or the one it has. */
        function drawDownload(view) {
            let entry = downloadsShown.get(view.id);
            if (!entry) {
                const select = element('select', 'form-select form-select-sm');
                select.setAttribute('aria-label', 'Save to');
                let was = 'default';
                select.addEventListener('focus', () => { was = select.value; });
                select.addEventListener('change', async () => {
                    was = await changeSaveTo(select, () => [downloadsShown.get(view.id)?.view], was);
                });
                const card = kit.ui.card({
                    icon: view.direct ? 'sync_alt' : 'download',
                    name: downloadName(view),
                    onConfigure: () => openDownloadOptions([downloadsShown.get(view.id)?.view]),
                    onRemove: () => removeDownloads([downloadsShown.get(view.id)]),
                    route: { label: 'Save to', control: select },
                });
                entry = { view, card, select, offer: null };
                downloadsShown.set(view.id, entry);
                downloadIdOf.set(card, view.id);
                downloadGrid.add(card);
            }
            entry.view = view;
            if (settling.has(view.id) && settled(view, settling.get(view.id))) settling.delete(view.id);
            if (document.activeElement !== entry.select) fillFolders(entry.select, view.saveTo?.folder ?? 'default');
            const bar = ['running', 'paused'].includes(view.state);
            const offering = connecting(view) && view.files.length > 1;
            entry.offer = offering ? entry.offer ?? offeredFiles(view.files, formatBytes) : null;
            const percent = view.status === 'completing' ? null : view.status === 'finalising' ? 100 : view.percent ?? null;
            const focused = document.activeElement;
            const onCard = entry.card.element.contains(focused);
            entry.card.update({
                name: downloadName(view),
                meta: downloadMeta(view),
                settings: downloadSettings(view),
                ...statusUnless(view, downloadStatus),
                ...(bar ? { percent, paused: view.state === 'paused' } : {}),
                rows: offering ? [entry.offer] : refusedForAdapter(view) ? refusedRows(view) : speedRows(entry),
                actions: downloadButtons(view),
                // Save to, while its list is read and it waits; hidden until there's a file to save, or a direct one to come.
                ...(view.files.length === 0 && !(view.direct && saveable(view)) ? { route: false } : {}),
                locked: !saveable(view),
                canRemove: downloadRemovable(view),
            });
            // A direct one's button pressed gives way to the next step's: the card keeps the focus.
            if (view.direct && onCard && !focused.isConnected) focusCard(entry);
            drawDownloadBars();
        }

        /** Remove downloads that can go: reading, waiting, or ended. Their links go from the transfer window with them. */
        function removeDownloads(entries) {
            const ids = entries.filter((entry) => downloadRemovable(entry?.view)).map((entry) => entry.view.id);
            if (ids.length > 0) api.removeTransfers(ids).catch(() => {});
        }

        /** Start downloads waiting: each is queued, and runs as soon as it has a place. */
        async function startDownloads(views) {
            if (views.length === 0) return;
            try {
                await api.startTransfers(views.map((view) => view.id));
            } catch (error) {
                kit.ui.toast(`Couldn't start the download: ${sentence(error?.message || String(error))}`, { type: 'danger' });
            }
        }

        /** The bars under and over the downloads: the counts, progress and buttons; and where the box is, in the middle while there are none. */
        function drawDownloadBars() {
            const views = [...downloadsShown.values()].map(({ view }) => view);
            $('download-view').classList.toggle('is-empty', views.length === 0);
            downloadEntry.slim(views.length > 0);
            $('download-grid').hidden = views.length === 0;
            const count = (state) => views.filter((view) => view.state === state).length;
            const running = views.filter((view) => view.state === 'running');
            const ready = views.filter(downloadReady).length;
            const parts = [[running.length, 'Running'], [count('sharing') + count('waiting') - ready, 'Connecting'], [count('paused'), 'Paused'], [count('queued'), 'Queued'], [ready, 'Ready']]
                .filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`);
            const percents = running.map((view) => view.percent).filter((percent) => typeof percent === 'number');
            const going = downloadScope().filter(({ view }) => downloadReady(view)).length;
            downloadActions.update({
                summary: views.length > 0 ? countOf(views.length, 'Download') : '',
                detail: parts.join(' · '),
                percent: percents.length ? percents.reduce((sum, percent) => sum + percent, 0) / percents.length : 0,
                running: false,
                canRun: going > 0,
                // Every one waiting, or those selected that are, as Upload's.
                runLabel: downloadGrid.selection.length === 0 ? 'Download All' : going > 0 ? `Download ${groupDigits(going)} Selected` : 'Download Selected',
                canClear: views.some((view) => ENDED.includes(view.state)),
            });
            downloadBulk.refresh();
        }

        /**
         * Advanced Options on downloads waiting. For a bundle (its card's): its
         * files, each ticked to download or not (at least one), and Save as
         * one ZIP. For several (Bulk Edit, those selected): Save as one ZIP,
         * for each bundle among them. A direct one has only Save as one ZIP, as
         * all its files are saved or none, and its limits were told to its
         * sender as it connected. A single file has nothing more to
         * choose: where it's saved is its Save to. Apply sets them on main's
         * download; Cancel leaves it as it was.
         * @param {any[]} views
         */
        function openDownloadOptions(views) {
            const waiting = views.filter((view) => view && (view.state === 'waiting' || connecting(view)));
            if (waiting.length === 0) return;
            const bundles = waiting.filter(choosable);
            const many = waiting.length > 1;
            const body = [optionsFor(!many && waiting[0].direct ? 'sync_alt' : 'download', many ? `For the ${countOf(waiting.length, 'download')} selected.` : downloadName(waiting[0]))];

            if (bundles.length === 0) {
                body.push(element('p', 'kit-dialog-detail', many
                    ? 'Single files have nothing more to choose.'
                    : 'A single file has nothing more to choose.'));
                kit.ui.dialog({ title: 'Advanced Options', icon: 'tune', body, actions: [{ label: 'Close', value: false, cancel: true }] });
                return;
            }

            // The files of one bundle: each ticked to download, or not.
            const [first] = bundles;
            const picking = !many && !first.direct;
            const chosen = new Set(first.chosen ?? first.files.map((_, index) => index));
            const filesHelp = element('div', 'form-text reserved');
            filesHelp.id = 'options-download-files-help';
            let apply = null;
            const check = () => {
                filesHelp.textContent = picking && chosen.size === 0 ? 'Choose at least one file to download.' : '';
                if (apply) apply.disabled = picking && chosen.size === 0;
            };
            if (picking) {
                const list = element('div', 'options-files');
                list.setAttribute('role', 'group');
                list.setAttribute('aria-label', 'Files to download');
                list.setAttribute('aria-describedby', filesHelp.id);
                first.files.forEach((file, index) => {
                    const row = element('label', 'options-file options-file-pick');
                    const box = element('input', 'form-check-input m-0');
                    box.type = 'checkbox';
                    box.checked = chosen.has(index);
                    box.addEventListener('change', () => {
                        if (box.checked) chosen.add(index);
                        else chosen.delete(index);
                        check();
                    });
                    row.append(box, element('span', 'options-file-name', file.name), element('span', 'options-file-size', formatBytes(file.size)));
                    list.append(row);
                });
                body.push(element('div', 'form-label mb-0', 'Files to download'), list, filesHelp);
            }
            const zip = kit.ui.switchField({
                id: 'options-zip',
                label: 'Save as one ZIP',
                checked: bundles.every((view) => view.asZip),
                help: {
                    on: 'Saved as one ZIP file.',
                    off: 'Saved in a new folder.',
                },
            });
            body.push(zip.element);

            // Apply closes it once main has the options, so a card never shows the old ones after it's gone.
            const dialog = kit.ui.dialog({
                title: 'Advanced Options',
                icon: 'tune',
                body,
                actions: [{ label: 'Cancel', value: false, cancel: true }, { label: 'Apply', value: true, variant: 'primary', close: false }],
            });
            apply = dialog.action(true);
            apply.addEventListener('click', async () => {
                const asZip = zip.input.checked;
                const files = [...chosen].sort((a, b) => a - b);
                let refused = 0;
                for (const view of bundles) {
                    await api.setTransferOptions(view.id, picking ? { files, asZip } : { asZip }).catch(() => { refused++; });
                }
                if (refused > 0) {
                    kit.ui.toast(many ? 'Some of those downloads have started, so their options stay as they were.' : 'That download has started, so its options stay as they were.', { type: 'warning' });
                }
                dialog.close(true);
            });
            check();
        }

        // --- The server ---
        // The app's own version, for display only.
        const appVersion = await kitApi.getVersion();
        // Checks are asked of a server by the transfer window, through main,
        // which keeps what each saved server's found in memory.

        /** Whether an address is plain HTTP, as typed: one without a scheme is HTTPS. */
        const isPlainHttp = (serverUrl) => /^http:\/\//i.test(serverUrl);

        /** Whether an address is plain HTTP to another machine: loopback by name (localhost, 127.0.0.1, [::1]) is as secure as HTTPS (as main reads it too). */
        const plainHttpOf = (serverUrl) => {
            if (typeof serverUrl !== 'string' || !isPlainHttp(serverUrl)) return false;
            try {
                return !['localhost', '127.0.0.1', '[::1]'].includes(new URL(serverUrl).hostname);
            } catch {
                return true;
            }
        };

        /** Whether a server has end-to-end encryption, as a check found it. */
        const e2eeBy = (check) => Boolean(check?.ok && check.serverInfo?.capabilities?.upload?.e2ee);

        /**
         * Whether uploads go end-to-end encrypted to a saved server, as a check
         * found it: it has it, and was reached over HTTPS, at loopback, or over
         * plain HTTP on a server the person said to use anyway (as main reads it too).
         */
        const encryptsBy = (check, server) => e2eeBy(check) && (!plainHttpOf(check.baseUrl) || server?.plainHttpAccepted === true);

        /** Whether a server takes direct transfers this version can make, as a check found it (as main reads it too). */
        const takesDirect = (check) => Boolean(check?.ok && check.serverInfo?.version && check.dgdtp?.compatible) && check.serverInfo.capabilities?.p2p?.enabled === true;

        /** "Connection Not Secure": before a plain-HTTP server is saved (Save Anyway), naming its address. */
        function askPlainHttp(host, confirmLabel) {
            return kit.ui.confirm({
                title: 'Connection Not Secure',
                body: `${host} isn't using HTTPS. Use it only on a network you trust.`,
                confirmLabel,
                variant: 'warning',
                icon: 'warning',
            });
        }

        /** Why a check couldn't connect, and what to try. */
        function connectionFailedText(serverUrl, error) {
            if (error?.code === 'REDIRECT_NOT_FOLLOWED' || error?.code === INTERFACE_UNAVAILABLE) return error.message;
            return isPlainHttp(serverUrl) ? CANT_CONNECT : `${CANT_CONNECT} For a server with no HTTPS, start the address with http://.`;
        }

        // --- Settings > Servers ---
        // A row for each saved server, in main's order: its name (its own, or
        // its address's host) with Default on the default's, its address under
        // it (many servers keep the name "Dropgate Server"), its status line in
        // its tone, and once checked, its limits. Shown, its settings for new
        // uploads: File lifetime and Max downloads, offering only what its
        // last check said it allows (off until it's checked), saved through
        // main as each becomes a value it allows; its Allow Fallback, saved as
        // it's flipped; and its Account box (below, "--- Accounts ---"). Then Test, Set as Default, Move Up, Move Down (the order a
        // fallback tries them in) and Remove (which asks first). A row is built once and
        // drawn again as the list or a check changes, so a field being typed
        // in keeps its focus and what's in it.

        const serverList = $('server-list');
        /** Each saved server's row, by its ID. */
        const rows = new Map();
        /** The rows whose settings for new uploads are shown, by server ID: the default's as the window opens, and one just added. */
        const openRows = new Set();
        /** The saved servers being checked now, by ID: their rows say so, with Test busy. */
        const checking = new Set();

        /** Take main's answer: the list, the default and the checks as they are now; every row, and what uploads go by, follow. */
        function takeList(list) {
            saved = { servers: list.servers, defaultServer: list.defaultServer, checks: list.checks ?? {}, signIns: list.signIns ?? {}, keyring: list.keyring !== false };
            for (const [id, check] of Object.entries(saved.checks)) seenChecks.set(id, check);
            renderServers();
            refreshServer();
        }

        /** Check a saved server again, through main, which keeps what it finds in memory: its row says Checking… until then. */
        async function testServer(id) {
            checking.add(id);
            renderServers();
            try {
                const answer = await api.testServer(id);
                checking.delete(id);
                takeList(answer);
                return answer.check;
            } catch {
                // Removed meanwhile: there's nothing to say of it.
                checking.delete(id);
                renderServers();
                return { ok: false };
            }
        }

        /** Every row, in the list's order, with the count above them; a removed server's row goes. */
        function renderServers() {
            $('servers-count').textContent = saved.servers.length > 0 ? countOf(saved.servers.length, 'server') : 'No servers configured';
            for (const [id, row] of rows) {
                if (!saved.servers.some((server) => server.id === id)) {
                    row.element.remove();
                    rows.delete(id);
                    openRows.delete(id);
                }
            }
            saved.servers.forEach((server, index) => {
                if (!rows.has(server.id)) rows.set(server.id, serverRow(server.id));
                rows.get(server.id).paint(server, index);
            });
            // In order, moved only when the order changed: a button just pressed keeps its focus.
            const order = saved.servers.map((server) => rows.get(server.id).element);
            if (order.some((row, index) => serverList.children[index] !== row)) {
                const focused = document.activeElement;
                serverList.replaceChildren(...order);
                if (focused instanceof HTMLElement && serverList.contains(focused)) focused.focus();
            }
        }

        /**
         * What a server's last check found, as its status line's items and
         * tone: "Online", its version, then how uploads go there; or why it
         * can't be used. detail is the reason in full, for its tooltip.
         * @returns {{ items: string[], tone: string, detail?: string }}
         */
        function serverState(server, check) {
            if (!check) return { items: ['Not Checked'], tone: 'muted' };
            if (!check.ok) return { items: ['Not Reachable'], tone: 'danger', detail: connectionFailedText(server.url, check) };
            const info = check.serverInfo;
            if (!info?.version || !info?.capabilities) return { items: ['Not a Dropgate Server'], tone: 'danger' };
            const online = ['Online', `Dropgate ${check.serverVersion ?? info.version}`];
            if (!check.dgup?.compatible) return { items: [...online, 'Update Needed'], tone: 'danger', detail: check.dgup?.message };
            if (info.capabilities.upload?.enabled === false) return { items: [...online, 'Uploads Off'], tone: 'warning', detail: 'File uploads are disabled on this server.' };
            // Loopback shows as HTTPS does.
            if (plainHttpOf(check.baseUrl ?? server.url)) return { items: [...online, 'Plain HTTP', ...(info.capabilities.upload?.e2ee ? [] : ['Not Encrypted'])], tone: 'warning' };
            if (!info.capabilities.upload?.e2ee) return { items: [...online, 'Not Encrypted'], tone: 'warning' };
            return { items: [...online, 'End-to-End Encrypted'], tone: 'success' };
        }

        /** A number of hours as a bullet-separated item: "24 Hours". */
        const hoursTitle = (n) => (Number.isInteger(n) ? countOf(n, 'Hour') : `${n} Hours`);

        /** A server's limits, as bullet-separated items in Title Case: "Keeps Files Up to 24 Hours · Up to 5 Downloads · Up to 500 MB". */
        function limitsTitle(upload) {
            const limits = limitsOf(upload);
            const size = upload.maxSizeMB;
            return [
                limits.hours === 0 ? 'No Time Limit' : `Keeps Files Up to ${hoursTitle(limits.hours)}`,
                limits.downloads === 0 ? 'Any Number of Downloads' : `Up to ${countOf(limits.downloads, 'Download')}`,
                size === 0 ? 'Any Size' : Number.isFinite(size) ? `Up to ${formatBytes(size * 1024 * 1024)}` : null,
            ].filter(Boolean).join(' · ');
        }

        /** What a server allows uploads, from its last check: its capabilities' upload part, or null until a check found one. */
        const uploadsOf = (check) => (check?.ok && check.serverInfo?.version && check.serverInfo?.capabilities?.upload) || null;

        /** A small button of a row's own. */
        function rowButton(label, variant, onClick) {
            const button = element('button', `btn ${variant}`, label);
            button.type = 'button';
            button.addEventListener('click', onClick);
            return button;
        }

        /** A button that's an icon alone, named for screen readers and its tooltip. */
        function iconButton(icon, label, onClick) {
            const button = rowButton(undefined, 'btn-outline-secondary icon-btn', onClick);
            button.append(glyph(icon));
            button.setAttribute('aria-label', label);
            button.title = label;
            return button;
        }

        /** A link box's QR code button, on its end. onShown is given what closes the popup, and onClosed called once it has. */
        function qrButton(linkOf, { onShown = () => {}, onClosed } = {}) {
            return iconButton('qr_code_2', 'Show QR Code', () => {
                const close = showQrCode(linkOf(), onClosed);
                if (close) onShown(close);
                else kit.ui.toast("The QR code couldn't be shown.", { type: 'warning' });
            });
        }

        /** A saved server's row, the kit's settings card, built once: paint() draws it as the server, its place and its check are now. */
        function serverRow(id) {
            const address = element('div', 'server-address selectable');
            const status = kit.ui.statusLine({ text: 'Not Checked', tone: 'muted' });
            const limitsLine = element('div', 'server-limits');

            // Its settings for new uploads: no unit allows more than it does, and Unlimited only where it has no limit.
            const lifetimeValue = element('input', 'form-control');
            lifetimeValue.type = 'number';
            lifetimeValue.id = `server-${id}-lifetime`;
            lifetimeValue.min = '0';
            lifetimeValue.step = 'any';
            const lifetimeUnit = element('select', 'form-select');
            lifetimeUnit.id = `server-${id}-lifetime-unit`;
            lifetimeUnit.setAttribute('aria-label', 'Unit');
            for (const [value, label] of [['minutes', 'Minutes'], ['hours', 'Hours'], ['days', 'Days'], ['unlimited', 'Unlimited']]) {
                const option = element('option', '', label);
                option.value = value;
                lifetimeUnit.append(option);
            }
            const lifetimeGroup = element('div', 'input-group input-group-sm');
            lifetimeGroup.append(lifetimeValue, lifetimeUnit);
            const lifetimeField = formField('File lifetime', lifetimeGroup, `server-${id}-lifetime`);
            const downloads = element('input', 'form-control form-control-sm');
            downloads.type = 'number';
            downloads.id = `server-${id}-downloads`;
            downloads.step = '1';
            const downloadsField = formField('Max downloads', downloads, `server-${id}-downloads`);
            const fields = element('div', 'row g-2');
            const lifetimeColumn = element('div', 'col-sm-7');
            const downloadsColumn = element('div', 'col-sm-5');
            lifetimeColumn.append(lifetimeField.wrap);
            downloadsColumn.append(downloadsField.wrap);
            fields.append(lifetimeColumn, downloadsColumn);

            // Allow Fallback, for new uploads to it: saved through main as it's flipped.
            const fallback = kit.ui.switchField({
                id: `server-${id}-fallback`,
                label: 'Allow Fallback',
                help: {
                    on: "If this server can't take a new upload before it starts, the next one below is tried.",
                    off: 'New uploads go to this server only.',
                },
                onChange: async (checked) => takeList(await api.setServerOptions(id, { allowFallback: checked }).catch(() => saved)),
            });

            const account = accountBox(id);

            const heading = element('div', 'small fw-semibold', 'New uploads to this server');

            const test = rowButton('Test', 'btn-outline-secondary', () => testServer(id));
            const makeDefault = rowButton('Set as Default', 'btn-outline-secondary', async () => {
                takeList(await api.setDefaultServer(id).catch(() => saved));
            });
            const up = iconButton('arrow_upward', 'Move Up', async () => takeList(await api.moveServer(id, -1).catch(() => saved)));
            const down = iconButton('arrow_downward', 'Move Down', async () => takeList(await api.moveServer(id, 1).catch(() => saved)));
            const remove = rowButton('Remove', 'btn-outline-danger ms-auto', async () => {
                const server = saved.servers.find((s) => s.id === id);
                if (!server) return;
                // Main refuses one an upload uses, waiting or going, too: one waiting could otherwise be left with nowhere to go.
                const refusal = `Can't remove ${hostOf(server.url)} while an upload uses it.`;
                if ([...shown.values()].some(({ view }) => view.server?.id === id && !ENDED.includes(view.state))) {
                    kit.ui.toast(refusal, { type: 'warning' });
                    return;
                }
                const ok = await kit.ui.confirm({
                    title: 'Remove This Server?',
                    body: `${hostOf(server.url)} and its settings are removed.${saved.signIns[id] ? " You're signed out of it." : ''}`,
                    confirmLabel: 'Remove',
                    variant: 'danger',
                    icon: 'delete',
                });
                if (!ok) return;
                try {
                    takeList(await api.removeServer(id));
                } catch (error) {
                    // An upload added while it asked; any other refusal is one removed meanwhile, with nothing to say.
                    if (String(error?.message).includes('An upload uses this server.')) kit.ui.toast(refusal, { type: 'warning' });
                }
            });
            for (const button of [up, down]) button.classList.replace('icon-btn', 'kit-icon-button');
            const card = kit.ui.settingsCard({
                icon: 'dns',
                title: titleOf(savedById(id)),
                summary: [address, status.element, limitsLine],
                body: [heading, fields, fallback.element, account.element],
                footer: [test, makeDefault, up, down, remove],
                onToggle: (open) => {
                    if (open) openRows.add(id);
                    else openRows.delete(id);
                },
            });

            /** Test's busy state, while the server is checked from anywhere: as the window opens, before an upload, or Test itself. */
            let restoreTest = null;
            /** What it allows, as its last check said, for its fields. */
            let limits = null;

            /** The lifetime as the fields say it, or null when it isn't one. */
            const readLifetime = () => {
                if (lifetimeUnit.value === 'unlimited') return { value: 0, unit: 'unlimited' };
                const value = Number(lifetimeValue.value);
                return lifetimeValue.value.trim() !== '' && Number.isFinite(value) && value > 0 ? { value, unit: lifetimeUnit.value } : null;
            };
            /** The download limit as its field says it, or null when it isn't a whole number. */
            const readDownloads = () => {
                const n = Number(downloads.value);
                return downloads.value.trim() !== '' && Number.isSafeInteger(n) && n >= 0 ? n : null;
            };

            /**
             * Each help line says what the server allows, or why a value is
             * outside it; each value it allows is what's saved. Nothing is
             * saved until a check has said what it allows.
             * @returns {{ lifetime?: object, maxDownloads?: number }} the values within its limits
             */
            const checkFields = () => {
                if (!limits) {
                    setHelp(lifetimeField.help, 'Test the server to see its limits.');
                    setHelp(downloadsField.help, '');
                    return {};
                }
                const most = Number(lifetimeUnit.selectedOptions[0]?.dataset.most ?? 0);
                if (lifetimeUnit.value === 'unlimited') lifetimeValue.value = '';
                if (limits.hours !== 0) lifetimeValue.max = String(most);
                else lifetimeValue.removeAttribute('max');
                const within = {};

                const life = readLifetime();
                let lifeWhy = null;
                if (!life) lifeWhy = 'Enter a lifetime of more than 0.';
                else if (lifetimeOutside(life, limits)) {
                    lifeWhy = life.unit === 'unlimited'
                        ? `This server doesn't allow unlimited. It keeps files up to ${hours(limits.hours)}.`
                        : `Too long: This server keeps files up to ${hours(limits.hours)}.`;
                } else within.lifetime = life;
                setHelp(lifetimeField.help, lifeWhy ?? (limits.hours === 0 ? 'No time limit on this server.' : `Up to ${hours(limits.hours)}.`), Boolean(lifeWhy));

                const n = readDownloads();
                let downloadsWhy = null;
                if (n === null) downloadsWhy = limits.downloads === 0 ? 'Enter a whole number: 0 or more.' : `Enter a whole number from 1 to ${limits.downloads}.`;
                else if (downloadsOutside(n, limits)) {
                    downloadsWhy = n === 0
                        ? `This server doesn't allow unlimited downloads. It allows up to ${countOf(limits.downloads, 'download')}.`
                        : `Too many: This server allows up to ${countOf(limits.downloads, 'download')}.`;
                } else within.maxDownloads = n;
                const allows = limits.downloads === 0 ? '0 means unlimited.' : limits.downloads === 1 ? 'This server allows 1\u00a0download.' : `Up to ${countOf(limits.downloads, 'download')}.`;
                setHelp(downloadsField.help, downloadsWhy ?? allows, Boolean(downloadsWhy));
                return within;
            };

            /** A field changed: what's now within the server's limits is saved, through main. */
            const changed = async () => {
                lifetimeValue.disabled = lifetimeUnit.value === 'unlimited';
                const within = checkFields();
                const server = saved.servers.find((s) => s.id === id);
                if (!server) return;
                const options = {};
                if (within.lifetime && !sameLifetime(within.lifetime, server.lifetime)) options.lifetime = within.lifetime;
                if (within.maxDownloads !== undefined && within.maxDownloads !== server.maxDownloads) options.maxDownloads = within.maxDownloads;
                if (Object.keys(options).length > 0) takeList(await api.setServerOptions(id, options).catch(() => saved));
            };
            for (const control of [lifetimeValue, downloads]) control.addEventListener('input', changed);
            lifetimeUnit.addEventListener('change', changed);

            /** The fields as the server's settings are, and as far as its limits let them go. One being typed in is left as it is. */
            function paintFields(server, upload) {
                limits = upload ? limitsOf(upload) : null;
                const typing = [lifetimeValue, lifetimeUnit, downloads].includes(document.activeElement);
                if (!typing) {
                    lifetimeUnit.value = server.lifetime.unit;
                    lifetimeValue.value = server.lifetime.unit === 'unlimited' ? '' : String(server.lifetime.value);
                    downloads.value = String(server.maxDownloads);
                }
                for (const option of lifetimeUnit.options) {
                    const most = limits ? { minutes: limits.hours * 60, hours: limits.hours, days: limits.hours / 24, unlimited: 0 }[option.value] : 0;
                    option.dataset.most = String(most);
                    option.disabled = Boolean(limits) && ((option.value === 'unlimited' && limits.hours !== 0) || (option.value === 'days' && limits.hours !== 0 && limits.hours < 24));
                    if (option.value === 'unlimited') option.textContent = limits && limits.hours !== 0 ? 'Unlimited (Not allowed by the server)' : 'Unlimited';
                }
                downloads.min = limits?.downloads === 0 ? '0' : '1';
                if (limits && limits.downloads > 0) downloads.max = String(limits.downloads);
                else downloads.removeAttribute('max');
                lifetimeUnit.disabled = !limits;
                lifetimeValue.disabled = !limits || lifetimeUnit.value === 'unlimited';
                // Where the server allows 1, and 1 is saved, it's the only value there is.
                if (!typing) downloads.disabled = !limits || (limits.downloads === 1 && server.maxDownloads === 1);
                checkFields();
            }

            function paint(server, index) {
                const check = saved.checks[server.id] ?? null;
                const busy = checking.has(server.id);
                const isDefault = server.id === defaultSaved()?.id;
                card.set({ icon: plainHttpOf(server.url) ? 'lan' : 'dns', title: titleOf(server), badge: isDefault ? 'Default' : '' });
                address.textContent = server.url;
                address.title = server.url;
                const state = busy ? { items: ['Checking…'], tone: 'running' } : serverState(server, check);
                status.set({ text: state.items.join(' · '), tone: state.tone, ...(state.detail ? { title: state.detail } : {}) });
                const upload = uploadsOf(check);
                limitsLine.hidden = !upload || busy;
                limitsLine.textContent = upload ? limitsTitle(upload) : '';
                const open = openRows.has(server.id);
                if (open !== card.opened) (open ? card.open : card.close)();
                paintFields(server, upload);
                if (fallback.input.checked !== (server.allowFallback === true)) fallback.set(server.allowFallback === true);
                account.paint(check);
                makeDefault.hidden = isDefault;
                up.disabled = index === 0;
                down.disabled = index === saved.servers.length - 1;
                if (busy && !restoreTest) restoreTest = kit.ui.busy(test, 'Testing…');
                if (!busy && restoreTest) {
                    restoreTest();
                    restoreTest = null;
                }
            }

            return { element: card.element, paint };
        }

        // --- Accounts ---
        // A saved server with accounts on takes uploads only from someone
        // signed in: its row's Account box signs in and out, redeems an invite
        // and rotates the account's number, and main asks here for a sign-in as
        // an upload needs one. The page has an account number, or an invite, only
        // while its field, or the box a new one is shown in, does: it goes to main
        // once, and never comes back. An admin manages the server's accounts there
        // too (Manage Accounts), and the page has them only while that's open.

        /** Uploads failing for want of a sign-in: core's code, whose reason starts with the server's address. */
        const failedText = (view, otherwise) => ([INTERFACE_UNAVAILABLE, SIGN_IN_NEEDED].includes(view.code) ? view.message : sentence(view.message ?? otherwise));

        /** A server row's Account box, built once: its buttons keep the focus as it's painted. */
        function accountBox(id) {
            const slot = element('div', 'server-slot');
            const text = element('div', 'server-slot-text');
            const kept = element('div', 'form-text m-0', "This computer has no keyring, so you're signed out when Dropgate closes.");
            const signIn = rowButton('Sign In', 'btn-primary', async () => {
                if (await openSignIn(id)) rotate.focus();
            });
            const redeem = rowButton('Redeem Invite', 'btn-outline-secondary', async () => {
                if (await openRedeem(id)) rotate.focus();
            });
            const manage = rowButton('Manage Accounts', 'btn-outline-secondary', async () => {
                await manageAccounts(id);
                if (manage.hidden) (rotate.hidden ? signIn : rotate).focus();
            });
            const rotate = rowButton('Rotate Account Number', 'btn-outline-secondary', async () => {
                await rotateNumber(id);
                if (rotate.hidden) signIn.focus();
            });
            const signOut = rowButton('Sign Out', 'btn-outline-secondary', async () => {
                const server = savedById(id);
                try {
                    takeList(await api.signOut(id));
                } catch {
                    // Removed meanwhile: signed out with it.
                    return;
                }
                signIn.focus();
                kit.ui.toast(`Signed out of ${hostOf(server.url)}.`, { type: 'info' });
            });
            const buttons = element('div', 'server-actions');
            buttons.append(signIn, redeem, manage, rotate, signOut);
            slot.append(element('div', 'server-slot-caption', 'Account'), text, kept, buttons);

            return {
                element: slot,
                /** As the server's last check, and main's word on who is signed in, are now. It shows once a check has reached the server. */
                paint(check) {
                    slot.hidden = !uploadsOf(check);
                    const accounts = check?.serverInfo?.capabilities?.accounts?.enabled === true;
                    const who = accounts ? saved.signIns[id] ?? null : null;
                    text.classList.toggle('text-body-secondary', !accounts);
                    if (!accounts) text.textContent = NO_ACCOUNTS;
                    else if (!who) text.textContent = 'Sign in to upload to this server.';
                    else text.textContent = who.name ? `Signed in as ${who.name}.` : who.role === 'admin' ? 'Signed in as an admin.' : 'Signed in.';
                    kept.hidden = !who || saved.keyring;
                    buttons.hidden = !accounts;
                    signIn.hidden = Boolean(who);
                    redeem.hidden = Boolean(who);
                    manage.hidden = who?.role !== 'admin';
                    rotate.hidden = !who;
                    signOut.hidden = !who;
                },
            };
        }

        /**
         * Hold a dialog open while its answer matters: neither the action
         * given, its close button nor Escape closes it until what this gives is
         * called. Escape is stopped as its key goes down: Chromium closes a
         * dialog at a second one, whatever its cancel event was told.
         */
        function holdOpen(dialog, action) {
            const closers = [dialog.action(action), dialog.element.querySelector('.btn-close')];
            const swallow = (event) => {
                event.preventDefault();
                event.stopImmediatePropagation();
            };
            // Before its turn, the dialog showing is another.
            const onKey = (event) => {
                if (event.key === 'Escape' && dialog.element.open) swallow(event);
            };
            for (const button of closers) button.disabled = true;
            dialog.element.addEventListener('cancel', swallow, true);
            window.addEventListener('keydown', onKey, true);
            return () => {
                for (const button of closers) button.disabled = false;
                dialog.element.removeEventListener('cancel', swallow, true);
                window.removeEventListener('keydown', onKey, true);
            };
        }

        /** Hold a dialog open for its first half second, as a second press meant for what was there before would close it unread. Another may show first. */
        function holdAtFirst(dialog, action, shown = () => {}) {
            const letGo = holdOpen(dialog, action);
            dialog.element.addEventListener('toggle', () => setTimeout(() => {
                letGo();
                shown();
            }, 500), { once: true });
        }

        /** A box with something to copy, shown this once, and its Copy, which ticks once `copyIt` says it's copied. */
        function copyBox(value, label, copyLabel, copyIt) {
            const input = element('input', 'form-control selectable');
            input.type = 'text';
            input.readOnly = true;
            input.value = value;
            input.setAttribute('aria-label', label);
            startInView(input);
            let untick = null;
            const copy = iconButton('content_copy', copyLabel, async () => {
                if (!(await copyIt())) return;
                clearTimeout(untick);
                copy.replaceChildren(glyph('check'));
                untick = setTimeout(() => copy.replaceChildren(glyph('content_copy')), 1_500);
            });
            const group = element('div', 'input-group');
            group.append(input, copy);
            return { group, input };
        }

        /**
         * What a field says under it: its usual help, or what's wrong in its
         * place, which is said aloud as it's shown, as the help line isn't.
         * Typing puts the help back.
         * @returns {(error: string | null) => void}
         */
        function fieldSays({ wrap, help }, input, usual) {
            const alert = element('div', 'visually-hidden');
            alert.setAttribute('role', 'alert');
            wrap.append(alert);
            const say = (error) => {
                setHelp(help, error ?? usual, Boolean(error));
                alert.textContent = error ?? '';
                if (error) input.setAttribute('aria-invalid', 'true');
                else input.removeAttribute('aria-invalid');
            };
            say(null);
            input.addEventListener('input', () => say(null));
            return say;
        }

        /** Before an account number or an invite goes over plain HTTP to another machine: asked every time. */
        const askPlainSignIn = () => kit.ui.confirm({
            title: 'Connection Not Secure',
            body: 'Someone on this network could read your account number.',
            confirmLabel: 'Sign In Anyway',
            variant: 'warning',
            icon: 'warning',
        });

        /** What went wrong with an account's request, in core's words but for too many attempts and a server that can't be reached. */
        function accountFailedText(answer) {
            if (answer?.code === 'RATE_LIMITED') return `Too many attempts. Try again in ${countOf(Math.max(1, Math.ceil((answer.retryAfterMs ?? 0) / 60_000)), 'minute')}.`;
            if (!answer?.code || ['SERVER_UNREACHABLE', 'TIMED_OUT'].includes(answer.code)) return CANT_CONNECT;
            return answer.message;
        }

        /**
         * The Sign In dialogs open, or about to be, by their server's ID: what
         * uploads wait for it (ask), or null for the Account box's own.
         * @type {Map<string, { ask: { reason: string, fallback: boolean } | null, over: boolean, next: object | null, paint: () => void, close: () => void }>}
         */
        const signingIn = new Map();

        // Uploads wait for a sign-in: one dialog for each server, whatever opened it.
        api.onAskSignIn(({ id, reason, fallback }) => {
            const ask = { reason, fallback };
            const open = signingIn.get(id);
            if (!open) openSignIn(id, ask);
            else if (open.over) open.next = ask;
            else {
                open.ask = ask;
                open.paint();
            }
        });
        // Nothing waits for it any more (cancelled from their cards): it closes, unless the Account box opened it.
        api.onAskSignInOver(({ id }) => {
            const open = signingIn.get(id);
            if (!open) return;
            open.next = null;
            open.ask = null;
            if (open.forUploads) {
                open.over = true;
                open.close();
            } else {
                open.paint();
            }
        });

        /**
         * Sign In, for a saved server: from its Account box, or because uploads
         * wait for it (ask), which are declined when it's cancelled. One on
         * plain HTTP to another machine is asked about first, every time.
         * @returns {Promise<boolean>} whether it's signed in
         */
        async function openSignIn(id, ask = null) {
            const server = savedById(id);
            if (!server || signingIn.has(id)) return false;
            const state = { ask, forUploads: Boolean(ask), over: false, next: null, paint() {}, close() {} };
            signingIn.set(id, state);
            let signedIn = false;
            try {
                const plain = plainHttpOf(server.url);
                const goOn = !plain || await askPlainSignIn();
                if (goOn && !state.over) signedIn = await signInForm(server, state, plain);
            } finally {
                signingIn.delete(id);
                if (!signedIn && state.ask) api.declineSignIn(id).catch(() => {});
                if (!signedIn && state.next) openSignIn(id, state.next);
            }
            return signedIn;
        }

        /** Sign In's own form: an account number, which main signs in with. It gives whether it did. */
        async function signInForm(server, state, plain) {
            const why = element('p', 'mb-0 text-break');
            const input = element('input', 'form-control selectable number-input');
            input.id = 'sign-in-number';
            input.type = 'password';
            input.inputMode = 'numeric';
            input.autocomplete = 'off';
            input.spellcheck = false;
            const eye = iconButton('visibility', 'Show Number', () => {
                const show = input.type === 'password';
                input.type = show ? 'text' : 'password';
                eye.replaceChildren(glyph(show ? 'visibility_off' : 'visibility'));
                eye.title = show ? 'Hide Number' : 'Show Number';
                eye.setAttribute('aria-label', eye.title);
            });
            const group = element('div', 'input-group');
            group.append(input, eye);
            const field = formField('Account number', group, input.id);
            const usual = 'An account number is 16 digits.';
            const say = fieldSays(field, input, usual);
            const next = element('p', 'form-text m-0', 'If you cancel, the next server is tried.');

            const dialog = kit.ui.dialog({
                title: 'Sign In',
                icon: 'login',
                body: [why, field.wrap, next],
                actions: [{ label: 'Cancel', value: false, cancel: true }, { label: 'Sign In', value: true, variant: 'primary', close: false }],
            });
            let busy = false;
            const host = hostOf(server.url);
            state.paint = () => {
                why.textContent = !state.ask ? `Sign in to ${host}.`
                    : state.ask.reason === 'expired' ? `Your sign-in to ${host} has expired. Sign in again to carry on.`
                        : `Sign in to ${host} to start your upload.`;
                next.hidden = !state.ask?.fallback;
            };
            // While it's signing in, what comes of that counts: it closes after.
            state.close = () => {
                if (!busy) dialog.close(false);
            };
            state.paint();

            const go = dialog.action(true);
            input.required = true;
            needs(go, input);
            go.addEventListener('click', async () => {
                if (busy) return;
                const number = input.value.replace(/[\s-]/g, '');
                if (!/^\d{16}$/.test(number)) {
                    say(usual);
                    input.focus();
                    return;
                }
                busy = true;
                const restore = kit.ui.busy(go, 'Signing In…');
                const letGo = holdOpen(dialog, false);
                input.disabled = true;
                const answer = await api.signIn(server.id, number, plain).catch(() => null);
                busy = false;
                letGo();
                restore();
                input.disabled = false;
                if (answer) takeList(answer);
                if (answer && answer.message === undefined) {
                    input.value = '';
                    dialog.close(true);
                } else if (state.over) {
                    dialog.close(false);
                } else {
                    say(accountFailedText(answer));
                    input.focus();
                }
            });
            const signedIn = await dialog.closed;
            input.value = '';
            return signedIn;
        }

        /**
         * Redeem Invite, for a saved server: the invite, which main redeems,
         * then the new account's number, shown this once. One on plain HTTP to
         * another machine is asked about first.
         * @returns {Promise<boolean>} whether it was redeemed
         */
        async function openRedeem(id) {
            const server = savedById(id);
            if (!server) return false;
            const plain = plainHttpOf(server.url);
            if (plain && !(await askPlainSignIn())) return false;
            const input = textField('redeem-invite-link');
            const field = formField('Invite link', input, input.id);
            const say = fieldSays(field, input, 'Paste the link you were sent.');
            const dialog = kit.ui.dialog({
                title: 'Redeem Invite',
                icon: 'mail',
                body: [field.wrap],
                actions: [{ label: 'Cancel', value: false, cancel: true }, { label: 'Redeem', value: true, variant: 'primary', close: false }],
            });
            let answer = null;
            const go = dialog.action(true);
            input.required = true;
            needs(go, input);
            go.addEventListener('click', async () => {
                const invite = input.value.trim();
                if (!INVITE.test(invite)) {
                    say("That isn't an invite link for this server.");
                    input.focus();
                    return;
                }
                const restore = kit.ui.busy(go, 'Redeeming…');
                const letGo = holdOpen(dialog, false);
                input.disabled = true;
                answer = await api.redeemInvite(id, invite, plain).catch(() => null);
                letGo();
                restore();
                input.disabled = false;
                if (answer) takeList(answer);
                if (answer?.number) {
                    dialog.close(true);
                } else {
                    say(accountFailedText(answer));
                    input.focus();
                }
            });
            await dialog.closed;
            input.value = '';
            if (!answer?.number) return false;
            await showNumber(answer.number);
            return true;
        }

        /** A line of text to type, in a form. */
        function textField(id) {
            const input = element('input', 'form-control selectable');
            input.type = 'text';
            input.id = id;
            input.spellcheck = false;
            input.autocomplete = 'off';
            return input;
        }

        /** Rotate Account Number: asked first, then the new number, shown this once. */
        async function rotateNumber(id) {
            const dialog = kit.ui.dialog({
                title: 'Rotate Account Number?',
                icon: 'autorenew',
                body: [element('p', 'mb-0', 'Your old number stops working. Your other devices are signed out.')],
                actions: [{ label: 'Cancel', value: false, cancel: true }, { label: 'Rotate', value: true, variant: 'primary', close: false }],
            });
            let asked = null;
            const go = dialog.action(true);
            go.addEventListener('click', async () => {
                const restore = kit.ui.busy(go, 'Rotating…');
                const letGo = holdOpen(dialog, false);
                asked = api.rotateNumber(id).catch(() => ({ code: null }));
                const answer = await asked;
                letGo();
                restore();
                if (answer.servers) takeList(answer);
                dialog.close(true);
            });
            await dialog.closed;
            if (!asked) return;
            // Once asked for, a new number is shown however its question closed: the old one is no use.
            const answer = await asked;
            if (answer.number) await showNumber(answer.number);
            else if (answer.ended) await openSignIn(id, null);
            else kit.ui.toast(accountFailedText(answer), { type: 'danger' });
        }

        /** An account's new number, once, to copy or write down. */
        async function showNumber(number) {
            const { group, input } = copyBox(number.replace(/(\d{4})(?=\d)/g, '$1 '), 'Account number', 'Copy Number', () => copyNumber(number));
            input.classList.add('number-box');
            const dialog = kit.ui.dialog({
                title: 'Your Account Number',
                icon: 'key',
                body: [group, element('p', 'form-text text-center m-0', "Save it somewhere safe. It won't be shown again.")],
                actions: [{ label: 'Done', value: true, variant: 'primary' }],
            });
            // Until then, main keeps the window open for it.
            holdAtFirst(dialog, true, () => api.numberShown().catch(() => {}));
            await dialog.closed;
            input.value = '';
        }

        // Manage Accounts, for an admin: the server's accounts and the invites
        // nobody has used, as the web UI's Accounts view has them. The kit shows
        // one dialog at a time, so New Invite, Rename and Remove close the list,
        // and it opens again after; what they ask of the server is asked from the
        // list, one request at a time, and what went wrong is said there too, where
        // it stays until the next.

        /** Whether an admin is signed in to a saved server, as far as main knows. */
        const isAdmin = (id) => saved.signIns[id]?.role === 'admin';

        /** A name as its field has it, or null for none. One pasted with a tab or a line in it has a space there. */
        const nameIn = (input) => input.value.replace(/\p{Cc}+/gu, ' ').trim() || null;

        /** When an invite ends, to the nearest of its largest unit: "Ends in 6 days", "Ends in 23 hours". */
        function endsIn(expiresAt) {
            const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
            const hours = Math.round(minutes / 60);
            if (minutes < 60) return `Ends in ${countOf(minutes, 'minute')}`;
            if (hours < 24) return `Ends in ${countOf(hours, 'hour')}`;
            return `Ends in ${countOf(Math.round(minutes / 1440), 'day')}`;
        }

        /**
         * What Manage Accounts has while it's open, its other forms included.
         * @typedef {object} Managed
         * @property {{ accounts: object[], invites: object[] } | null} lists - As the server gave them, with what's been changed since; null, to ask for them.
         * @property {string | null} problem - What went wrong last.
         * @property {{ act: string, item: object, ask: () => Promise<object>, took: (answer: object) => void } | null} next - What to ask for once the list shows.
         * @property {{ act: string, id: string } | null} at - The button the focus goes back to.
         */

        async function manageAccounts(id) {
            /** @type {Managed} */
            const state = { lists: null, problem: null, next: null, at: null };
            while (isAdmin(id)) {
                const step = await showAccounts(id, state);
                if (!step) return;
                await step();
            }
        }

        /** One of its requests: main's answer, whose list is taken. */
        async function askManaged(request) {
            const answer = await request.catch(() => ({ message: CANT_CONNECT, code: null }));
            if (answer.servers) takeList(answer);
            return answer;
        }

        /**
         * What a request that failed leads to: a sign-in that has ended is
         * asked for again, and someone who's no longer an admin leaves.
         * Anything else is for the list to say.
         * @returns {(() => Promise<unknown>) | null} The step that comes next, in the list's place.
         */
        function managedFailed(id, state, answer) {
            if (answer.ended) {
                state.lists = null;
                return () => openSignIn(id);
            }
            if (answer.code === 'AUTH_DENIED') return async () => kit.ui.toast('Only an admin can do this.', { type: 'danger' });
            state.problem = accountFailedText(answer);
            return null;
        }

        /** The list itself. It gives the step pressed that needs a form of its own, or false once it's closed. */
        async function showAccounts(id, state) {
            const problem = element('div', 'form-text field-error m-0');
            problem.setAttribute('role', 'alert');
            const lists = element('div', 'account-lists');
            const inviteStep = () => newInvite(id, state);
            const dialog = kit.ui.dialog({
                title: 'Manage Accounts',
                icon: 'group',
                body: [problem, lists],
                actions: [{ label: 'Close', value: false, cancel: true }, { label: 'New Invite', value: inviteStep, variant: 'primary' }],
            });
            const inviteButton = dialog.action(inviteStep);
            let open = true;
            dialog.closed.then(() => {
                open = false;
            });
            let busy = false;

            const say = (text) => {
                state.problem = text;
                problem.textContent = text ?? '';
                problem.hidden = !text;
            };

            const buttonFor = ({ act, id: item }) => lists.querySelector(`button[data-act="${act}"][data-item="${item}"]`);

            /** The focus, on the button it was on last, drawn again, or on New Invite where its row has gone. */
            const focusBack = () => {
                if (!state.at || !dialog.element.open) return;
                if (document.activeElement !== document.body && !dialog.element.contains(document.activeElement)) return;
                (buttonFor(state.at) ?? inviteButton).focus();
            };

            /** A row: who it's for, then its buttons, each described by the name so they can be told apart. */
            const rowOf = (item, icon, details, buttons) => {
                const row = element('li', 'account-row');
                const name = element('span', `account-name kit-beside-icon${item.name ? '' : ' none'}`, item.name || 'No name');
                name.id = `account-name-${item.id}`;
                const kind = glyph(icon);
                kind.classList.add('kind-icon');
                const line = element('div', 'account-line');
                line.append(kind, name, ...details);
                const actions = element('div', 'server-actions');
                for (const { act, label, variant = 'btn-outline-secondary', press } of buttons) {
                    const button = rowButton(label, variant, (event) => {
                        // A double-click's second press may land on another row, drawn in the first's place.
                        if (busy || event.detail > 1) return;
                        state.at = { act, id: item.id };
                        press();
                    });
                    button.dataset.act = act;
                    button.dataset.item = item.id;
                    button.setAttribute('aria-describedby', name.id);
                    actions.append(button);
                }
                row.append(line, actions);
                return row;
            };
            const pill = (kind, text) => element('span', kind, text);

            const accountRow = (account) => {
                const admin = account.role === 'admin';
                return rowOf(account, admin ? 'admin_panel_settings' : 'person', [
                    ...(admin ? [pill('pill-default', 'Admin')] : []),
                    ...(account.you ? [pill('pill-quiet', 'You')] : []),
                    ...(account.disabled ? [pill('pill-quiet pill-off', 'Disabled')] : []),
                ], [
                    { act: 'rename', label: 'Rename', press: () => dialog.close(() => renameAccount(id, state, account)) },
                    { act: 'role', label: admin ? 'Make User' : 'Make Admin', press: () => run(changeOf(id, state, 'role', account, { role: admin ? 'user' : 'admin' })) },
                    { act: 'disable', label: account.disabled ? 'Enable' : 'Disable', press: () => run(changeOf(id, state, 'disable', account, { disabled: !account.disabled })) },
                    { act: 'remove', label: 'Remove', variant: 'btn-outline-danger ms-auto', press: () => dialog.close(() => removeAccount(id, state, account)) },
                ]);
            };
            const inviteRow = (invite) => {
                const row = rowOf(invite, 'mail', [
                    invite.role === 'admin' ? pill('pill-default', 'Admin') : pill('pill-quiet', 'User'),
                    element('span', 'account-ends', endsIn(invite.expiresAt)),
                ], [{
                    act: 'withdraw', label: 'Withdraw', variant: 'btn-outline-danger', press: () => run({
                        act: 'withdraw', item: invite, ask: () => api.withdrawInvite(id, invite.id),
                        took: () => {
                            state.lists.invites = state.lists.invites.filter((one) => one.id !== invite.id);
                        },
                    }),
                }]);
                row.classList.add('one-line');
                return row;
            };
            const listOf = (label, rows) => {
                const list = element('ul', 'account-list');
                list.setAttribute('role', 'list');
                list.setAttribute('aria-label', label);
                list.append(...rows);
                return list;
            };

            const paint = () => {
                inviteButton.disabled = busy || !state.lists;
                if (!state.lists) {
                    lists.replaceChildren(...(busy ? [element('div', 'form-text m-0', 'Loading…')] : []));
                    return;
                }
                const { accounts, invites } = state.lists;
                lists.replaceChildren(listOf('Accounts', accounts.map(accountRow)), element('h3', 'account-heading', 'Invites'),
                    invites.length > 0 ? listOf('Invites', invites.map(inviteRow)) : element('div', 'account-list account-row form-text m-0', 'No invites waiting.'));
                for (const button of lists.querySelectorAll('button')) button.disabled = busy;
            };

            /** After a request: whether the list goes on, or the next step has its place. */
            const goesOn = (answer) => {
                if (answer.message !== undefined) {
                    const step = managedFailed(id, state, answer);
                    if (step) {
                        dialog.close(step);
                        return false;
                    }
                    say(state.problem);
                }
                // Their own account, made a user, disabled or removed: there's no more to manage.
                if (!isAdmin(id)) dialog.close(false);
                return isAdmin(id);
            };

            async function load() {
                busy = true;
                paint();
                const answer = await askManaged(api.listAccounts(id));
                if (!open) return;
                busy = false;
                if (answer.message === undefined) state.lists = { accounts: answer.accounts, invites: answer.invites };
                if (!goesOn(answer)) return;
                paint();
                focusBack();
            }

            /** Ask for one change, its button busy and the others off until it's answered. */
            async function run({ act, item, ask, took }) {
                say(null);
                busy = true;
                paint();
                const button = buttonFor({ act, id: item.id });
                if (button) kit.ui.busy(button, button.textContent);
                const answer = await askManaged(ask());
                if (!open) {
                    // Closed meanwhile: a change that wasn't made is said all the same.
                    if (answer.message !== undefined) kit.ui.toast(answer.code === 'AUTH_DENIED' ? 'Only an admin can do this.' : accountFailedText(answer), { type: 'danger' });
                    return;
                }
                busy = false;
                const done = answer.message === undefined;
                if (done) took(answer);
                if (!goesOn(answer)) return;
                paint();
                focusBack();
                // One that has gone since, or an admin's going, which takes every admin's invite with it: the list as it is now.
                const adminWent = done && act !== 'withdraw' && item.role === 'admin' && !(answer.account?.role === 'admin' && !answer.account.disabled);
                if (answer.code === 'NOT_FOUND' || (adminWent && state.lists.invites.some(({ role }) => role === 'admin'))) await load();
            }

            say(state.problem);
            dialog.element.addEventListener('toggle', focusBack, { once: true });
            const { next } = state;
            state.next = null;
            if (next) run(next);
            else if (state.lists) paint();
            else load();
            return dialog.closed;
        }

        /** A change to an account, for the list to ask for: the account goes in as the server then has it. */
        const changeOf = (id, state, act, account, changes) => ({
            act, item: account, ask: () => api.changeAccount(id, account.id, changes),
            took: ({ account: now }) => {
                state.lists.accounts = state.lists.accounts.map((one) => (one.id === now.id ? now : one));
            },
        });

        /** Rename Account: its new name, which the list then asks for. */
        async function renameAccount(id, state, account) {
            state.problem = null;
            const input = textField('rename-account-name');
            input.maxLength = 64;
            input.value = account.name ?? '';
            const field = formField('Name', input, input.id);
            setHelp(field.help, 'Up to 64 characters.');
            const dialog = kit.ui.dialog({
                title: 'Rename Account',
                icon: 'edit',
                body: [field.wrap],
                actions: [{ label: 'Cancel', value: false, cancel: true }, { label: 'Save', value: true, variant: 'primary' }],
            });
            if (!(await dialog.closed)) return;
            const name = nameIn(input);
            if (name !== account.name) state.next = changeOf(id, state, 'rename', account, { name });
        }

        /** Remove: asked first, then the list asks for it. */
        async function removeAccount(id, state, account) {
            state.problem = null;
            const { you, name } = account;
            const goOn = await kit.ui.confirm({
                title: you ? 'Remove Your Account?' : 'Remove This Account?',
                body: you ? "You're signed out at once." : `${name || 'This account'} is signed out and can't sign in again.`,
                confirmLabel: 'Remove',
                variant: 'danger',
                icon: 'delete',
            });
            // The kit's prompt stays in the page with its last text: the name goes from it.
            document.getElementById('kit-dialog-body')?.replaceChildren();
            if (!goOn) return;
            state.next = {
                act: 'remove', item: account, ask: () => api.removeAccount(id, account.id, you),
                took: () => {
                    state.lists.accounts = state.lists.accounts.filter((one) => one.id !== account.id);
                },
            };
        }

        /** New Invite: who it's for, then its link, shown this once. */
        async function newInvite(id, state) {
            state.problem = null;
            state.at = null;
            const input = textField('new-invite-name');
            input.maxLength = 64;
            const field = formField('Name (Optional)', input, input.id);
            setHelp(field.help, 'Shown to them and to admins.');
            const role = element('div');
            const choices = element('div', 'd-flex gap-4');
            choices.setAttribute('role', 'radiogroup');
            choices.setAttribute('aria-label', 'Role');
            const [user, admin] = [['user', 'User'], ['admin', 'Admin']].map(([value, label]) => {
                const radio = element('input', 'form-check-input');
                radio.type = 'radio';
                radio.name = 'new-invite-role';
                radio.id = `new-invite-${value}`;
                radio.checked = value === 'user';
                const text = element('label', 'form-check-label', label);
                text.htmlFor = radio.id;
                const check = element('div', 'form-check');
                check.append(radio, text);
                choices.append(check);
                return radio;
            });
            const roleHelp = element('div', 'form-text', 'Admins can manage accounts.');
            roleHelp.id = 'new-invite-role-help';
            choices.setAttribute('aria-describedby', roleHelp.id);
            role.append(element('div', 'form-label', 'Role'), choices, roleHelp);

            const dialog = kit.ui.dialog({
                title: 'New Invite',
                icon: 'person_add',
                body: [field.wrap, role],
                actions: [{ label: 'Cancel', value: false, cancel: true }, { label: 'Make Invite', value: true, variant: 'primary', close: false }],
            });
            const wanted = () => ({ role: admin.checked ? 'admin' : 'user', name: nameIn(input) });
            let made = null;
            let answer = null;
            const go = dialog.action(true);
            go.addEventListener('click', async () => {
                made = wanted();
                kit.ui.busy(go, 'Making Invite…');
                const letGo = holdOpen(dialog, false);
                for (const control of [input, user, admin]) control.disabled = true;
                answer = await askManaged(api.makeInvite(id, made.role, made.name));
                letGo();
                dialog.close(true);
            });
            await dialog.closed;
            if (!answer) return;
            if (answer.message !== undefined) {
                await managedFailed(id, state, answer)?.();
                return;
            }
            // The server's lists are in the order of their IDs.
            const { id: invite, link, expiresAt } = answer.invite;
            state.lists.invites = [...state.lists.invites, { id: invite, ...made, expiresAt }].sort((a, b) => (a.id < b.id ? -1 : 1));
            await showInvite(link);
        }

        /** Invite Ready: a new invite's link, once, to copy, or show as a QR code, and send. */
        async function showInvite(link) {
            const { group, input } = copyBox(link, 'Invite link', 'Copy Link', () => copyLink(link));
            group.append(qrButton(() => link));
            const dialog = kit.ui.dialog({
                title: 'Invite Ready',
                icon: 'link',
                body: [element('p', 'mb-0', 'Send this link. It works once, within 7 days.'), group],
                actions: [{ label: 'Done', value: true, variant: 'primary' }],
            });
            holdAtFirst(dialog, true);
            await dialog.closed;
            input.value = '';
        }

        /**
         * Add Server: an address, checked by the transfer window (Check),
         * showing what it found (its name and version, how uploads go there,
         * its limits) before it's added; Add Server then asks main, which
         * checks it again and saves it, as the default if it's the first.
         * Nothing is saved until then. One on plain HTTP to another machine
         * is asked about first ("Connection Not Secure"): Save Anyway saves it,
         * kept as accepted. An invite's link does for an address: its secret
         * goes to main apart from it, only once Add and Sign In is pressed, and
         * the server is saved once the invite has been redeemed there, its new
         * account's number then shown. Check leaves the form open (close:
         * false), and Enter in the address presses it, as the kit's form does.
         */
        function openAddServer() {
            const input = textField('add-server-address');
            input.placeholder = 'https://drop.example.com';
            const field = formField('Server address or invite link', input, input.id);
            const say = fieldSays(field, input, 'Starts with https://, or http:// for a server with no HTTPS.');
            const found = element('div', 'server-found');
            found.hidden = true;
            found.setAttribute('aria-live', 'polite');

            const dialog = kit.ui.dialog({
                title: 'Add Server',
                icon: 'dns',
                body: [field.wrap, found],
                actions: [{ label: 'Cancel', value: false, cancel: true }, { label: 'Check', value: 'check', variant: 'primary', close: false }],
            });
            const go = dialog.action('check');
            input.required = true;
            const syncGo = needs(go, input);
            let open = true;
            dialog.closed.then(() => {
                open = false;
                input.value = '';
            });

            /** What was typed as its check found a Dropgate server there: Add Server adds it. */
            let checked = null;
            /** Whether that's plain HTTP to another machine, as its check reached it: Add Server asks first. */
            let plain = false;
            /** The address it was found at, for that question. */
            let foundAt = '';
            const reset = () => {
                checked = null;
                plain = false;
                found.hidden = true;
                go.textContent = 'Check';
                say(null);
            };
            input.addEventListener('input', reset);

            /** What a check found: its name and version, how uploads go there, its limits, and the address it was found at; and, with an invite, what that gives. */
            function showFound(check, invited) {
                const info = check.serverInfo;
                const state = serverState({ url: check.baseUrl }, check);
                const upload = uploadsOf(check);
                const how = element('div', `small text-${state.tone}-emphasis`, state.items.filter((item) => !item.startsWith('Dropgate ')).join(' · '));
                found.replaceChildren(element('div', 'fw-semibold', `${info.name || hostOf(check.baseUrl)} · Dropgate ${check.serverVersion ?? info.version}`), how,
                    ...(upload ? [element('div', 'small text-body-secondary', limitsTitle(upload))] : []),
                    ...(state.detail ? [element('div', 'small', state.detail)] : []),
                    element('div', 'server-address selectable', check.baseUrl),
                    ...(invited ? [element('div', 'small mt-1', 'Your invite gives you an account here.')] : []));
                found.hidden = false;
            }

            go.addEventListener('click', async () => {
                const value = input.value.trim();
                const [, address = value, invite = null] = INVITE_LINK.exec(value) ?? [];
                // An invite's secret alone says no server, and mustn't be asked for as one.
                if (/^[A-Za-z0-9_-]{43}$/.test(value)) {
                    say('Enter an address such as https://drop.example.com.');
                    return;
                }
                // An invite's link cut short, or with more after it: no address, and no invite.
                if (!invite && /[^/]\/invite\/?#/i.test(value)) {
                    say(INVITE_INVALID);
                    return;
                }
                if (checked !== value) {
                    // Check: asked of the server, and nothing saved.
                    const restore = kit.ui.busy(go, 'Checking…');
                    const check = await api.checkServer(address).catch(() => null);
                    restore();
                    // The address may have been cleared meanwhile.
                    syncGo();
                    if (!open || input.value.trim() !== value) return;
                    if (!check) say('Enter an address such as https://drop.example.com.');
                    else if (!check.ok) say(connectionFailedText(address, check));
                    else if (!check.serverInfo?.version || !check.serverInfo?.capabilities) say("That isn't a Dropgate server.");
                    else if (invite && check.serverInfo.capabilities.accounts?.enabled !== true) say(NO_ACCOUNTS);
                    else {
                        showFound(check, Boolean(invite));
                        checked = value;
                        plain = plainHttpOf(check.baseUrl);
                        foundAt = check.baseUrl;
                        go.textContent = invite ? 'Add and Sign In' : 'Add Server';
                        say(null);
                        setHelp(field.help, '');
                    }
                    return;
                }
                // Add Server: main checks it again, and saves it once it answers as a Dropgate server.
                // One on plain HTTP is asked about first, the form closed (the kit asks one thing at a time): Cancel saves nothing.
                const asked = plain;
                if (asked) {
                    dialog.close(false);
                    // An invite brings an account number, so it's asked about as any sign-in is, which covers saving the server too.
                    if (!(await (invite ? askPlainSignIn() : askPlainHttp(hostOf(foundAt), 'Save Anyway')))) return;
                }
                const before = new Set(saved.servers.map((server) => server.id));
                const restore = asked ? () => {} : kit.ui.busy(go, 'Adding…');
                const letGo = invite && !asked ? holdOpen(dialog, false) : () => {};
                input.disabled = Boolean(invite);
                const answer = await api.addServer(address, asked, invite).catch(() => null);
                letGo();
                restore();
                input.disabled = false;
                syncGo();
                if (answer?.number) {
                    if (answer.server) openRows.add(answer.server.id);
                    takeList(answer);
                    dialog.close(false);
                    await showNumber(answer.number);
                    if (!answer.server) kit.ui.toast("The server couldn't be saved.", { type: 'danger' });
                    return;
                }
                if (!answer?.server) {
                    const why = answer?.refused ? accountFailedText(answer.refused)
                        : answer && !answer.check?.ok ? connectionFailedText(address, answer.check) : 'That address no longer answers as a Dropgate server.';
                    if (open) {
                        reset();
                        say(why);
                    } else if (asked) {
                        kit.ui.toast(why, { type: 'danger' });
                    }
                    if (answer) takeList(answer);
                    return;
                }
                openRows.add(answer.server.id);
                takeList(answer);
                dialog.close(answer.server.id);
                if (before.has(answer.server.id)) kit.ui.toast(`${hostOf(answer.server.url)} is saved already.`, { type: 'info' });
            });
        }

        /** A server's name on its card, which must have one: its host, if its saved name is blank or gone. */
        function titleOf(server) {
            return String(server.name || hostOf(server.url));
        }

        // --- Initial Settings Load ---
        const settings = await kitApi.getSettings();
        const directLimits = await api.getDirectLimits();
        const formParts = { element, formField, setHelp };
        saved = { ...saved, servers: settings.servers, defaultServer: settings.defaultServer };
        refreshCodeServers();
        // The default's row opens with its settings for new uploads shown.
        if (defaultSaved()) openRows.add(defaultSaved().id);
        renderServers();
        // The kit's own setting: on, the redacted log is kept in debug.log too; off, that file is deleted.
        const keepLog = kit.ui.switchField({
            id: 'keep-log-on-disk',
            label: 'Keep log on disk for troubleshooting',
            checked: settings.keepLogOnDisk,
            help: {
                on: 'Saves a log for bug reports, without your file names, folders or links. Turning it off deletes it.',
                off: 'The log is kept in memory until the app closes.',
            },
            onChange: (checked) => kitApi.setSettings({ keepLogOnDisk: checked }),
        });
        // The setting is whether one is asked; the switch turns that off.
        const noStun = kit.ui.switchField({
            id: 'no-stun',
            label: "Don't use a STUN server",
            checked: settings.directStun === false,
            help: {
                on: 'Direct transfers may then work only on the same network.',
                off: "Direct transfers ask the server's STUN server for a way through. It sees your IP address.",
            },
            onChange: (checked) => kitApi.setSettings({ directStun: !checked }),
        });
        $('privacy-settings').append(keepLog.element, noStun.element);

        // --- Settings > Network ---
        // The Adapter card: Network interface, Any interface or one adapter by
        // name, with its address; a chosen one that's gone stays chosen, marked
        // not connected, until the person changes it. Nothing here changes it:
        // main does, as it's asked, and only to one the network service lists now.
        const OS = navigator.userAgent.includes('Windows') ? 'Windows' : 'Linux';
        const interfaceSelect = $('network-interface');
        /** The network as main last said: the adapter chosen, whether it's there, the adapters listed while the tab shows, the location data's month, and the connection. */
        let network = {
            name: null, present: null, adapters: null, location: null, connection: { on: false, checking: false, result: null, stun: null, server: null, health: { tone: 'running', text: 'Checking…', short: 'Checking…', title: 'Checking…' } },
        };

        /** An adapter's address to show: its IPv4 one, else one with no scope. */
        const addressOf = ({ addresses }) => addresses.find((address) => !address.includes(':')) ?? addresses.find((address) => !/^fe[89ab]/i.test(address)) ?? addresses[0] ?? '';

        function drawNetwork(state) {
            network = state;
            const { name, adapters } = network;
            const gone = name !== null && network.present === false;
            const options = [new Option(`Any interface (As ${OS} chooses)`, '')];
            for (const adapter of adapters ?? []) {
                if (gone && adapter.name === name) continue;
                options.push(new Option(`${adapter.name} · ${addressOf(adapter)}`, adapter.name));
            }
            if (gone) options.push(new Option(`${name} (Not connected)`, name));
            else if (name !== null && !adapters?.some((adapter) => adapter.name === name)) options.push(new Option(name, name));
            interfaceSelect.replaceChildren(...options);
            interfaceSelect.value = name ?? '';
            interfaceSelect.classList.toggle('is-invalid', gone);
            let help = `${OS} chooses the adapter for each connection.`;
            if (gone) help = `${name} isn't connected. Connect it again, or choose another adapter.`;
            else if (name !== null) help = `Dropgate connects only through ${name}. If it disconnects, nothing connects until it's back.`;
            $('network-interface-help').textContent = help;
            drawLocation(network.location);
            drawConnection(network.connection);
        }

        // The Connection card: main's health, in the kit's status line, and what
        // the last check found, or why there's nothing to show. The page holds it
        // for as long as it's drawn, and it's asked for through main alone. The
        // bottom bar and its details draw the same, in their own words: the bar
        // the health's short form, the details its long one.
        const connectionLine = kit.ui.statusLine({ text: 'Connected', tone: 'success' });
        $('connection-status').append(connectionLine.element);
        const checkAgainBtn = $('connection-check');
        /** Check Again, on the card and in the details, and each one's label to put back while it's busy. */
        const checkButtons = [checkAgainBtn, $('details-check')];
        const restoreChecks = new Map();
        /** Whether Check Again has been pressed and hasn't had its answer: it may check the default server first. */
        let checkPressed = false;

        /** The bottom bar's switches, as saved: the bar (off by default), and the External IPs it shows. */
        const bar = { on: settings.networkBar === true, v4: settings.barShowsIpv4 !== false, v6: settings.barShowsIpv6 !== false };
        const connectionItem = shell.statusBar.item('connection');
        const barLine = kit.ui.statusLine({ text: 'Connected', tone: 'success' });
        connectionItem.button.append(barLine.element);
        // The details: the page's own parts, in the kit's panel, its Close beside the first.
        const detailsLine = kit.ui.statusLine({ text: 'Connected', tone: 'success' });
        $('details-status').append(detailsLine.element);
        connectionItem.panel.append(...$('connection-details').children);
        $('connection-details').remove();
        /** The kit's panel around them, which takes the focus as it opens. */
        const detailsPanel = connectionItem.panel.closest('[role="dialog"]');

        /** A status line's words, from main's health: the kit's line takes nothing else. */
        const lineOf = ({ tone, title }, text) => ({ tone, text, title });

        /** Whether the last check's answer shows: the check on, a connection, nothing being asked, and an answer. */
        const showsIps = ({ on, checking, result, health }) => on && health.tone !== 'danger' && !checking && result?.ok === true;

        /** The month the location data is from, as "November 2026". */
        const monthName = (month) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

        /**
         * A country's flag: flag-icons' 4x3 SVG, bundled, the one exception to Material Icons Round,
         * and its tooltip the country code. A country it has no flag for shows its code instead.
         */
        function flagOf(code) {
            const flag = Object.assign(document.createElement('img'), { className: 'network-flag', src: `../node_modules/flag-icons/flags/4x3/${code.toLowerCase()}.svg`, alt: code, title: code, draggable: false });
            flag.addEventListener('error', () => flag.replaceWith(Object.assign(document.createElement('span'), { className: 'network-flag-code', textContent: code, title: code })));
            return flag;
        }

        /** An External IP, with its flag where its country is known: the card's, or (network-addr) the bar's and the details'. */
        function externalIpOf(ip, place, className = 'network-ip') {
            const entry = Object.assign(document.createElement('span'), { className });
            if (place?.code) entry.append(flagOf(place.code));
            entry.append(ip);
            return entry;
        }

        /** "<Country> · <ISP> (<ASN>) · Latency 18 ms", with what's known of the first address that has anything. */
        function resultLineOf({ places, latency }) {
            const place = places?.v4 ?? places?.v6;
            const isp = [place?.isp, place?.asn && `(AS${place.asn})`].filter(Boolean).join(' ');
            return [place?.country, isp, `Latency ${latency} ms`].filter(Boolean).join(' · ');
        }

        /** What's known of each address, as lines: one, where they say the same, else "IPv4: …" and "IPv6: …" for those known. */
        function perAddress(result, textOf) {
            const all = [['v4', 'IPv4'], ['v6', 'IPv6']].filter(([family]) => result[family]).map(([family, label]) => [label, textOf(result.places?.[family])]);
            const known = all.filter(([, text]) => text);
            if (known.length === 0) return [];
            if (all.every(([, text]) => text === known[0][1])) return [known[0][1]];
            return known.map(([label, text]) => `${label}: ${text}`);
        }
        const countryOf = (place) => (place?.country ? (place.code ? `${place.country} (${place.code})` : place.country) : place?.code ?? null);
        const ispOf = (place) => (place?.isp ? [place.isp, place.asn && `(AS${place.asn})`].filter(Boolean).join(' ') : place?.asn ? `AS${place.asn}` : null);

        /** The bottom bar's item: the health's short form, its tooltip what the colour means, then each External IP it's let show. */
        function drawBar(connection) {
            const { result, health } = connection;
            barLine.set(lineOf(health, health.short));
            const ips = showsIps(connection) ? [['v4', result.v4], ['v6', result.v6]].filter(([family, ip]) => ip && bar[family]) : [];
            connectionItem.button.replaceChildren(barLine.element, ...ips.flatMap(([family, ip]) => [
                Object.assign(document.createElement('span'), { className: 'network-bar-sep' }),
                externalIpOf(ip, result.places?.[family], 'network-addr'),
            ]));
        }

        /** The details: the health's long form, what's known (the mockup's rows), the country warning, and the data's month. */
        function drawDetails(connection) {
            const { on, checking, result, warning, stun, health } = connection;
            const { name, present, adapters } = network;
            detailsLine.set(lineOf(health, health.text));
            const shows = showsIps(connection);
            const facts = [];
            const fact = (term, ...lines) => {
                const value = document.createElement('dd');
                value.append(...lines.map((line) => {
                    const row = document.createElement('div');
                    row.append(line);
                    return row;
                }));
                facts.push(Object.assign(document.createElement('dt'), { textContent: term }), value);
            };
            if (shows) {
                fact('External IP', ...[['v4', result.v4], ['v6', result.v6]].filter(([, ip]) => ip).map(([family, ip]) => externalIpOf(ip, result.places?.[family], 'network-addr')));
                const countries = perAddress(result, countryOf);
                if (countries.length > 0) fact('Country', ...countries);
                const isps = perAddress(result, ispOf);
                if (isps.length > 0) fact('ISP', ...isps);
            } else if (!on) {
                fact('External IP', 'Not checked. Turn on Check my External IP in Settings > Network.');
            } else if (health.tone === 'danger') {
                fact('External IP', "Not known while there's no connection.");
            } else if (checking) {
                fact('External IP', stun ? `Asking ${stun}…` : 'Asking for your address…');
            } else {
                fact('External IP', result?.reason ?? 'Not checked since the app started.');
            }
            if (name === null) {
                fact('Adapter', `Any interface, as ${OS} chooses`);
            } else {
                const listed = adapters?.find((adapter) => adapter.name === name);
                fact('Adapter', present === false ? `${name} · Not Connected` : listed ? `${name} · ${addressOf(listed)}` : name, 'Dropgate uses only this adapter.');
            }
            if (shows) {
                fact('Latency', `${result.latency} ms to ${result.stun}`);
                fact('Checked', `${timeOf(result.at)}, by asking ${result.stun}`);
            }
            $('details-facts').replaceChildren(...facts);
            $('details-warning').hidden = !(shows && warning);
            $('details-warning-text').textContent = shows && warning ? warning : '';
            // The month main read as the window opened; until then, the one the last check looked in.
            const month = network.location?.month ?? (result?.ok ? result.month : null);
            $('details-data').hidden = !month;
            $('details-data').textContent = month ? `Location data: DB-IP, ${monthName(month)}` : '';
        }

        /** Check Again, on the card and in the details: busy for as long as anything's being asked; its label's the kit's to put back, with it enabled. */
        function drawCheckButtons({ on, checking, health }) {
            for (const button of checkButtons) {
                if (on && (checking || checkPressed)) {
                    if (!restoreChecks.has(button)) restoreChecks.set(button, kit.ui.busy(button, 'Checking…'));
                } else if (restoreChecks.has(button)) {
                    restoreChecks.get(button)();
                    restoreChecks.delete(button);
                    button.disabled = !on || health.tone === 'danger';
                    // The details' focus, held by the panel while it was busy, goes back to it.
                    if (button === $('details-check') && document.activeElement === detailsPanel && !button.disabled) button.focus();
                } else {
                    button.disabled = !on || health.tone === 'danger';
                }
            }
        }

        function drawConnection(connection) {
            const { on, checking, result, stun, health } = connection;
            connectionLine.set(lineOf(health, health.text));
            const cutOff = health.tone === 'danger';
            const shows = showsIps(connection);
            $('connection-ips').replaceChildren(...(shows ? [['v4', result.v4], ['v6', result.v6]].filter(([, ip]) => ip).map(([family, ip]) => externalIpOf(ip, result.places?.[family])) : []));

            let meta = "Your External IP isn't known while there's no connection.";
            if (!on) meta = 'Not checked. Turn on Check my External IP below.';
            else if (shows) meta = resultLineOf(result);
            else if (!cutOff && checking) meta = stun ? `Asking ${stun}…` : 'Asking for your address…';
            else if (!cutOff && result) meta = result.reason;
            else if (!cutOff) meta = "Your External IP hasn't been checked since the app started.";
            $('connection-meta').textContent = meta;

            const checked = $('connection-checked');
            checked.hidden = !shows;
            checked.textContent = shows ? `Checked at ${timeOf(result.at)}${result.via ? ` through ${result.via}` : ''}, by asking ${result.stun}.` : '';

            $('connection-actions').hidden = !on;
            drawCheckButtons(connection);
            drawExternalIpSwitch(connection);
            drawBarSwitches();
            drawBar(connection);
            drawDetails(connection);
        }

        /**
         * Check Again, from the card or the details: the answer's pushed when it comes.
         * Busy, the button can't hold the focus, so in the details it's the panel's
         * (Escape still closes it) until the button's back.
         */
        async function checkAgain() {
            checkPressed = true;
            if (connectionItem.panel.contains(document.activeElement)) detailsPanel.focus();
            drawConnection(network.connection);
            try {
                network = await api.checkExternalIp();
            } finally {
                checkPressed = false;
                drawConnection(network.connection);
            }
        }
        for (const button of checkButtons) button.addEventListener('click', checkAgain);

        // Network Settings, in the details: they close, and the tab shows.
        $('details-settings').addEventListener('click', () => {
            connectionItem.close();
            shell.showSettings('network');
        });

        // The External IP card: Check my External IP, off by default. Its help says who sees
        // the address, by name once a check has found it, so it's made again when that changes:
        // the kit's switch keeps the words it was made with.
        let externalIpSwitch = null;
        let externalIpOnHelp = null;
        function drawExternalIpSwitch({ stun, server }) {
            const asks = stun && server ? `Dropgate asks ${server}'s STUN server, ${stun},` : "Dropgate asks your default server's STUN server";
            const onHelp = `${asks} for your address. That server sees your IP address.`;
            if (onHelp === externalIpOnHelp) return;
            externalIpOnHelp = onHelp;
            const focused = externalIpSwitch && document.activeElement === externalIpSwitch.input;
            externalIpSwitch = kit.ui.switchField({
                id: 'external-ip-check',
                label: 'Check my External IP',
                checked: externalIpSwitch ? externalIpSwitch.input.checked : settings.externalIpCheck === true,
                help: { on: onHelp, off: "Your External IP isn't checked." },
                onChange: (checked) => {
                    kitApi.setSettings({ externalIpCheck: checked });
                    drawBarSwitches();
                },
            });
            $('external-ip-switch').replaceChildren(externalIpSwitch.element);
            if (focused) externalIpSwitch.input.focus();
        }

        // The Location Data card: where country and ISP come from, and the month, as
        // main read it (nothing shows till then), and Refresh location data monthly,
        // off by default. Off, the app's own data is used (main deletes any
        // refreshed), so its month is the one said; its help names it, so the
        // switch is made again when that's known: the kit's keeps its words.
        let refreshSwitch = null;
        let refreshOffHelp = null;
        function drawLocation(location) {
            const on = refreshSwitch ? refreshSwitch.input.checked : settings.locationRefresh === true;
            const month = on ? location?.month : location?.own;
            const line = $('location-data-line');
            if (!location) line.textContent = '';
            else if (!month) line.textContent = "This copy of Dropgate has no location data, so country and ISP aren't shown.";
            else line.textContent = `Country and ISP come from DB-IP's location data for ${monthName(month)}, looked up on this computer.`;

            const offHelp = `Dropgate uses the location data that came with this version${location?.own ? ` (${monthName(location.own)})` : ''}.`;
            if (offHelp === refreshOffHelp) return;
            refreshOffHelp = offHelp;
            const focused = refreshSwitch && document.activeElement === refreshSwitch.input;
            refreshSwitch = kit.ui.switchField({
                id: 'location-refresh',
                label: 'Refresh location data monthly',
                checked: on,
                help: { on: "Once a month, Dropgate downloads DB-IP's newest location data from db-ip.com, which sees your IP address.", off: offHelp },
                onChange: (checked) => {
                    kitApi.setSettings({ locationRefresh: checked });
                    drawLocation(network.location);
                },
            });
            $('location-refresh-switch').replaceChildren(refreshSwitch.element);
            if (focused) refreshSwitch.input.focus();
        }

        // The bottom bar's switches: the bar itself, on the Connection card, and the
        // addresses it shows, on the External IP card, greyed while the bar or the
        // check is off, as neither does anything then. The bar is the kit's, hidden
        // until it's turned on.
        const barSwitch = kit.ui.switchField({
            id: 'network-bar',
            label: 'Show the connection in the bottom bar',
            checked: bar.on,
            help: {
                on: 'Click the bar for the details.',
                off: "The connection's health shows here only.",
            },
            onChange: (checked) => {
                bar.on = checked;
                kitApi.setSettings({ networkBar: checked });
                drawBarSwitches();
            },
        });
        $('network-bar-switch').append(barSwitch.element);
        const showSwitches = {
            v4: kit.ui.switchField({
                id: 'network-bar-ipv4',
                label: 'Show IPv4',
                checked: bar.v4,
                help: { on: 'Shown with its flag.', off: 'Still shown here and in the details.' },
                onChange: (checked) => {
                    bar.v4 = checked;
                    kitApi.setSettings({ barShowsIpv4: checked });
                    drawBar(network.connection);
                },
            }),
            v6: kit.ui.switchField({
                id: 'network-bar-ipv6',
                label: 'Show IPv6',
                checked: bar.v6,
                help: { on: 'Shown with its flag, where the adapter has one.', off: 'Still shown here and in the details.' },
                onChange: (checked) => {
                    bar.v6 = checked;
                    kitApi.setSettings({ barShowsIpv6: checked });
                    drawBar(network.connection);
                },
            }),
        };
        $('network-bar-ipv4-switch').append(showSwitches.v4.element);
        $('network-bar-ipv6-switch').append(showSwitches.v6.element);

        /** The bar shown or hidden, as its switch is, and Show IPv4 and Show IPv6 greyed while it or the check is off. */
        function drawBarSwitches() {
            shell.statusBar.show(bar.on);
            const checkOn = externalIpSwitch ? externalIpSwitch.input.checked : settings.externalIpCheck === true;
            for (const shown of Object.values(showSwitches)) shown.input.disabled = !bar.on || !checkOn;
        }

        $('network-interface-note').textContent = `While one is chosen, Dropgate doesn't use ${OS === 'Windows' ? "Windows'" : "Linux's"} proxy settings or direct transfers.`;

        interfaceSelect.addEventListener('change', async () => {
            const name = interfaceSelect.value || null;
            // What's running can't carry on on its old route, so it stops, and the person says so first.
            // A direct one holds its connection whatever its step, and can't be picked up where it was.
            const stopping = [...shown.values(), ...downloadsShown.values()].map(({ view }) => view)
                .filter((view) => view.state === 'running' || (isDirect(view) && ['sharing', 'paused'].includes(view.state)));
            // A code being tried is one too, with no card yet.
            const connecting = downloadEntry.connecting();
            const running = stopping.length + (connecting ? 1 : 0);
            if (running > 0) {
                const body = connecting || stopping.some(isDirect)
                    ? `This stops ${countOf(running, 'transfer')}. Direct transfers need a new code or link to start again.`
                    : `This stops ${countOf(running, 'running transfer')}. Retry starts ${running === 1 ? 'it' : 'them'} again.`;
                const ok = await kit.ui.confirm({
                    title: 'Change the Network Interface?',
                    body,
                    confirmLabel: 'Change and Stop',
                    variant: 'warning',
                    icon: 'lan',
                });
                if (!ok) {
                    drawNetwork(network);
                    return;
                }
            }
            interfaceSelect.disabled = true;
            try {
                drawNetwork(await api.setNetworkInterface(name));
            } catch {
                kit.ui.toast(`${name ?? 'That adapter'} isn't connected.`, { type: 'warning' });
                drawNetwork(network);
            } finally {
                interfaceSelect.disabled = false;
            }
        });

        // The network service lists the adapters only while this tab shows: with none chosen, it isn't started before then.
        // The observer's first word, as the page sets itself up, is that it doesn't: main's answer is the state the
        // bottom bar is first drawn from, with nothing started for it.
        drawLocation(network.location);
        drawConnection(network.connection);
        api.onNetworkChanged(drawNetwork);
        new IntersectionObserver(([entry]) => {
            api.watchNetwork(entry.isIntersecting).then(drawNetwork, () => {});
        }).observe($('network-settings'));

        // Settings > Transfers: where new downloads are saved, shown whole
        // (Browse is the system's folder picker, in main; Reset goes back to
        // the system's Downloads), and how many transfers run at once.
        const foldersInput = $('downloads-folder');
        const resetFolderBtn = $('downloads-reset-btn');
        /** Show where new downloads are saved, and on every download waiting on it. */
        function showDefaultFolder(folder) {
            defaultFolder = folder;
            foldersInput.value = folder.path;
            resetFolderBtn.disabled = !folder.chosen;
            refreshFolders();
        }
        showDefaultFolder(await api.getDownloadFolder());
        $('downloads-browse-btn').addEventListener('click', async () => {
            const picked = await api.chooseFolder().catch(() => null);
            if (!picked) return;
            chosenFolders.push(picked);
            showDefaultFolder(await api.setDownloadFolder(picked.folder));
        });
        resetFolderBtn.addEventListener('click', async () => showDefaultFolder(await api.setDownloadFolder(null)));

        atOnce = settings.transfersAtOnce;
        const atOnceSlider = kit.ui.stepSlider({
            id: 'transfers-at-once',
            label: 'Transfers at once',
            min: 1,
            max: 6,
            value: atOnce,
            valueText: (n) => countOf(n, 'transfer'),
            help: (n) => `Up to ${countOf(n, 'transfer')} at once, uploads and downloads together.`,
            onChange: (n) => {
                atOnce = n;
                kitApi.setSettings({ transfersAtOnce: n });
                // Each queued one says how many run.
                for (const entry of [...shown.values(), ...downloadsShown.values()]) if (entry.view.state === 'queued') draw(entry.view);
            },
        });
        $('at-once-field').append(atOnceSlider.element);

        // Direct transfers' two limits, saved as they change while they're in core's range: one that isn't says so, and the last saved holds.
        for (const [key, limit, id, range] of [['directPauseLimitMs', PAUSE_LIMIT, 'direct-pause-limit', directLimits.pauseLimitMs], ['directReconnectMs', RECONNECT_TIME, 'direct-reconnect', directLimits.reconnectMs]]) {
            const field = limitField(limit, { id, values: [settings[key]], range }, formParts, () => {
                const ms = field.read();
                if (ms === null || ms === settings[key]) return;
                settings[key] = ms;
                kitApi.setSettings({ [key]: ms });
            });
            $('direct-limits').append(field.element);
        }

        // A notification clicked: the view it was about.
        api.onShowView((view) => shell.showView(view));

        // Each upload and download as it is now, and those removed, from main's registry: heard
        // before the check below, which a server that doesn't answer holds up.
        api.onTransferChanged((view) => draw(view));
        api.onTransfersRemoved((ids) => forget(ids));

        await checkDefaultServer();

        // --- Event Listeners ---
        addFilesBtn.addEventListener('click', () => fileInput.click());
        // Files picked with Add Files or the drop zone: by their paths, as a drop's are, together one upload.
        fileInput.addEventListener('change', (e) => {
            const picked = Array.from(e.target.files ?? []);
            fileInput.value = '';
            const paths = picked.map((file) => kitApi.getPathForFile(file)).filter(Boolean);
            // Picked from Download's header too: they're an upload, shown on Upload.
            if (paths.length) {
                shell.showView('upload');
                addPaths(paths, null);
            }
        });

        $('add-server-btn').addEventListener('click', () => openAddServer());
        // First run's, on Upload: the same form, opened where it's asked for.
        $('first-run-add').addEventListener('click', () => openAddServer());

        // --- IPC Listeners (Communication from Main Process) ---

        // An upload's outcome: its card says it, and this says what needs saying now.
        api.onUploadStatus((event) => {
            const { id } = event.data ?? {};
            if (event.type === 'success') {
                // Main has copied it, kept out of the clipboard's history, or couldn't.
                const entry = id ? shown.get(id) : null;
                if (event.data.copied) kit.ui.toast(entry ? `Link to ${nameOf(entry.view)} copied.` : 'Link copied.', { type: 'success' });
                else kit.ui.toast("Couldn't copy the link.", { type: 'danger' });
            } else if (event.type === 'error') {
                kit.ui.toast(`Upload failed: ${event.data.error}`, { type: 'danger' });
            }
        });

        // A file picked with the menu's Open File: an upload of its own.
        api.onFileOpened((file) => {
            if (file && file.handle) newUpload([file]);
        });
        api.onFileOpenError((message) => kit.ui.toast(message, { type: 'danger' }));

        // Share with Dropgate, to a server with no end-to-end encryption: main
        // opened this window to ask. Upload Anyway starts it; anything else
        // declines it.
        api.onAskInsecure(async ({ id, host }) => {
            asking.add(id);
            if (shown.has(id)) draw(shown.get(id).view);
            const go = await askUploadAnyway(host);
            asking.delete(id);
            if (go) api.startTransfers([id]).catch(() => {});
            else api.cancelTransfer(id).catch(() => {});
        });

        // An upload falling back, to a server that would be a step down from
        // the one it was going to: main holds it there and asks, with what
        // that server said and each step down. Yes sends it, with the
        // encryption main found; anything else stops it, with that server's
        // reason.
        api.onAskFallback(async (question) => {
            const { id } = question;
            asking.add(id);
            if (shown.has(id)) draw(shown.get(id).view);
            const go = await askFallback(question);
            asking.delete(id);
            if (go) api.startTransfers([id], question.encrypt, question.to.id).catch(() => api.cancelTransfer(id).catch(() => {}));
            else api.cancelTransfer(id).catch(() => {});
        });

        /** The fallback's question: whether an upload goes to the next server, which would be a step down. */
        function askFallback({ id, from, to, reason, code, encrypt, plain, unencrypted, lifetime, downloads, asked }) {
            const view = shown.get(id)?.view;
            const steps = [];
            if (plain && encrypt) steps.push(`End-to-end encrypted, but ${to.host} is plain HTTP.`);
            else if (plain) steps.push(`${to.host} is plain HTTP, so the server can read your files.`);
            else if (unencrypted) steps.push(`${to.host} doesn't support end-to-end encryption, so the server can read your files.`);
            if (lifetime !== null) steps.push(`It keeps files up to ${hours(lifetime)}, and this upload asks for ${lifetimeText(asked.lifetime)}.`);
            if (downloads !== null) steps.push(`It allows up to ${countOf(downloads, 'download')}, and this upload asks for ${downloadsText(asked.maxDownloads)}.`);
            if (lifetime !== null || downloads !== null) steps.push("It would go with the server's limits instead.");
            return kit.ui.confirm({
                title: `Upload to ${to.host} Instead?`,
                body: `${from.host} couldn't take ${view ? nameOf(view) : 'this upload'}: ${code === SIGN_IN_NEEDED ? reason : sentence(reason)}`,
                detail: steps.join(' '),
                confirmLabel: 'Upload There',
                variant: 'warning',
                icon: 'warning',
            });
        }

        // A saved server checked by main itself (a fallback trying it): its row, and the uploads going there, say what it found.
        api.onServersChanged((list) => takeList(list));

        /** The Upload Security Warning, before an upload that won't be end-to-end encrypted, naming its server. */
        function askUploadAnyway(host) {
            return kit.ui.confirm({
                title: 'Upload Security Warning',
                body: `${host} doesn't support end-to-end encryption.`,
                detail: 'Its administrator could read your files.',
                confirmLabel: 'Upload Anyway',
                variant: 'warning',
                icon: 'warning',
            });
        }

        /**
         * Files by path, from a drop, a pick or the app's launch: main checks
         * each, and hands them over as handles, which make a new upload, or
         * join `onto` (an upload's ID) while it's waiting.
         */
        async function addPaths(paths, onto) {
            const { files, folders } = await api.addFiles(paths);
            if (folders > 0) kit.ui.toast(`Skipped ${countOf(folders, 'folder')}: Folders can't be uploaded.`, { type: 'warning' });
            const valid = files.filter((file) => file.size > 0);
            const empty = files.length - valid.length;
            if (empty > 0) kit.ui.toast(`Skipped ${countOf(empty, 'empty file')}.`, { type: 'warning' });
            if (valid.length === 0) {
                revoke(files);
                return;
            }
            const target = onto ? shown.get(onto)?.view : null;
            if (target?.state === 'waiting' && !asking.has(target.id)) {
                const added = await api.addToUpload(target.id, valid.map((file) => file.handle)).catch(() => ({ started: true }));
                if (!added.started) {
                    revoke(files);
                    if (added.skipped > 0) kit.ui.toast(`Skipped ${countOf(added.skipped, 'file')} already in that upload.`, { type: 'warning' });
                    return;
                }
            }
            if (target) {
                kit.ui.toast(valid.length === 1 ? 'That upload has already started, so this file is a new upload.' : 'That upload has already started, so these files are a new upload.', { type: 'info' });
            }
            await newUpload(valid);
            revoke(files);
        }

        /** Files the app was opened with: one upload, shown on Upload. */
        async function addOpenedPaths(paths) {
            shell.showView('upload');
            await addPaths(paths, null);
        }

        /** A new upload of files handed to this window: it waits, with the server's settings for new uploads. */
        async function newUpload(files) {
            try {
                await api.addUpload({ files: files.map((file) => file.handle) });
            } catch (error) {
                kit.ui.toast(`Couldn't add the files: ${error?.message || error}`, { type: 'danger' });
            }
        }

        /** Main forgets the files this window has handed to an upload, or no longer needs: the upload keeps them. */
        function revoke(files) {
            for (const f of files) api.revokeFileAccess(f.handle).catch(() => {});
        }

        /**
         * Start uploads waiting, each server's together, in the order first
         * met: each server checked first; any whose lifetime or download limit
         * is outside what it allows now stops them, with a warning that can go
         * on with the server's limits instead (or leave them waiting); and the
         * Upload Security Warning is asked once for a server they won't be
         * end-to-end encrypted on. Main runs them in the transfer window, as
         * places free. One stopped before it starts is told to main, and stays
         * waiting.
         */
        async function startUploads(ids) {
            const left = new Set(ids);
            const waiting = () => [...left].map((id) => shown.get(id)?.view).filter((view) => view && startable(view));
            const serverOf = (view) => view.server?.id ?? '';
            while (waiting().length > 0) {
                // The first one's server, as main last said: one moved meanwhile goes with its new server's, next time round.
                const server = serverOf(waiting()[0]);
                const group = waiting().filter((view) => serverOf(view) === server).map((view) => view.id);
                for (const id of group) left.delete(id);
                await startOn(savedById(server), group);
                for (const view of group.map((id) => shown.get(id)?.view)) if (view && startable(view) && serverOf(view) !== server) left.add(view.id);
            }
        }

        /**
         * Start uploads waiting that go to one saved server (null: none saved,
         * so they can't). Those that allow fallback and that it can't take, by
         * its check now (not reached, uploads off, too small for them, or
         * outside its limits), go to main as they are, which moves them down
         * the saved order: no warning about this server is asked for them.
         */
        async function startOn(server, ids) {
            // Each goes only as it was when this was pressed: one whose mode the check switches waits, and it's said why.
            const modes = new Map(ids.map((id) => [id, shown.get(id)?.view.mode]));
            const check = server ? await testServer(server.id) : null;
            const direct = await startDirect(server, check, ids.filter((id) => modes.get(id) === 'direct'));
            ids = ids.filter((id) => modes.get(id) === 'standard');
            const compatible = compatibilityOf(server, check);
            // With uploads here that can't go either, it's said once, below.
            if (direct && (ids.length === 0 || compatible.compatible)) kit.ui.toast(direct, { type: 'warning' });
            if (ids.length === 0) return;
            const upload = uploadsOf(check);
            /** Those handed to main to fall back: main's word on them may reach this page a moment later. */
            const handed = new Set();
            // Still waiting, on this server: one picked another meanwhile goes with that one's.
            const current = () => ids.map((id) => shown.get(id)?.view).filter((view) => view && startable(view) && view.server?.id === server?.id && view.mode === 'standard' && !handed.has(view.id));
            const falling = server ? current().filter((view) => view.options?.allowFallback && (!compatible.compatible || tooBig(view, upload) || outsideLimits(view.options, upload))) : [];
            for (const view of falling) handed.add(view.id);
            if (falling.length > 0) {
                // Nobody was asked about encryption here, so never without it.
                await api.startTransfers(falling.map((view) => view.id), true, server.id).catch((error) => api.uploadFinished({ status: 'error', error: error?.message || String(error) }));
            }
            if (!compatible.compatible) {
                const why = compatible.message || "This version of Dropgate can't work with the server.";
                // Still standard, its card says why. One the check has just turned direct has nothing on it to say so.
                const turned = ids.some((id) => shown.get(id)?.view.mode === 'direct');
                const said = current().length > 0;
                if (said) api.uploadFinished({ status: 'error', error: why });
                const other = direct ?? (turned ? why : null);
                if (other && !(said && other === why)) kit.ui.toast(other, { type: 'warning' });
                return;
            }
            const outside = current().filter((view) => outsideLimits(view.options, upload));
            if (outside.length > 0) {
                if (!(await askServerLimits(outside, server, upload))) return;
                try {
                    for (const view of outside) await api.setTransferOptions(view.id, withinLimits(view.options, upload));
                } catch {
                    // One started or went meanwhile: what's left goes on as it is, and the server refuses anything outside its limits.
                }
            }
            if (current().length === 0) return;
            const encrypt = encryptsBy(check, savedById(server.id));
            if (!encrypt && !(await askUploadAnyway(current()[0].server.host))) {
                api.uploadFinished({ status: 'error', error: 'Not encrypted, so it was cancelled.' });
                return;
            }
            const waiting = current().map((view) => view.id);
            if (waiting.length === 0) return;
            try {
                const left = await api.startTransfers(waiting, encrypt, server.id);
                if (left?.message) api.uploadFinished({ status: 'error', error: left.message });
            } catch (error) {
                api.uploadFinished({ status: 'error', error: error?.message || String(error) });
            }
        }

        /**
         * Start direct sends waiting on one saved server, by its check now.
         * They're asked nothing: every one is encrypted, and none falls back.
         * @returns {Promise<string | null>} Why they couldn't, or null.
         */
        async function startDirect(server, check, ids) {
            const waiting = ids.map((id) => shown.get(id)?.view).filter((view) => view && startable(view) && view.server?.id === server?.id && view.mode === 'direct');
            if (waiting.length === 0) return null;
            const { compatible, message } = compatibilityOf(server, check, 'direct');
            if (!compatible) return message || "This version of Dropgate can't work with the server.";
            try {
                await api.startTransfers(waiting.map((view) => view.id));
                return null;
            } catch (error) {
                return error?.message || String(error);
            }
        }

        /** The server's limits on a lifetime (in hours, 0 for none) and on downloads (0 for none), as it last said. */
        function limitsOf(upload) {
            return { hours: upload.maxLifetimeHours, downloads: upload.maxFileDownloads ?? 1 };
        }

        /** Whether a lifetime is longer than the server allows: unlimited, or past its limit. */
        function lifetimeOutside(lifetime, limits) {
            if (limits.hours === 0) return false;
            const ms = lifetime.unit === 'unlimited' ? 0 : lifetimeToMs(lifetime.value, lifetime.unit);
            return ms === 0 || ms > limits.hours * 3_600_000;
        }

        /** Whether a download limit is more than the server allows: unlimited, or past its limit. */
        function downloadsOutside(n, limits) {
            return limits.downloads > 0 && (n === 0 || n > limits.downloads);
        }

        /** Whether an upload's options are outside its server's limits, as it last said them (its capabilities' upload part). */
        function outsideLimits(options, upload) {
            if (!options || !upload) return false;
            const limits = limitsOf(upload);
            return lifetimeOutside(options.lifetime, limits) || downloadsOutside(options.maxDownloads, limits);
        }

        /** An upload's options held to its server's limits: each one outside becomes its limit. */
        function withinLimits(options, upload) {
            const limits = limitsOf(upload);
            return {
                lifetime: lifetimeOutside(options.lifetime, limits) ? { value: limits.hours, unit: 'hours' } : options.lifetime,
                maxDownloads: downloadsOutside(options.maxDownloads, limits) ? limits.downloads : options.maxDownloads,
            };
        }

        /** What the server allows, in a sentence: "keeps files up to 24 hours and allows up to 5 downloads". */
        function limitsSentence(upload) {
            const limits = limitsOf(upload);
            const keeps = limits.hours === 0 ? 'keeps files with no time limit' : `keeps files up to ${hours(limits.hours)}`;
            return `${keeps} and allows ${limits.downloads === 0 ? 'any number of downloads' : `up to ${countOf(limits.downloads, 'download')}`}`;
        }

        /**
         * The warning before uploads whose options are outside their server's
         * limits as it says them now: true to go on with its limits instead.
         * @param {any[]} views - Those outside them.
         * @param {{ url: string }} server - The saved server they go to.
         * @param {any} upload - What it allows uploads, from its check.
         */
        function askServerLimits(views, server, upload) {
            const [one] = views;
            const asks = views.length === 1
                ? `This upload asks for ${lifetimeText(one.options.lifetime)} and ${downloadsText(one.options.maxDownloads)}.`
                : `${countOf(views.length, 'upload')} here ask for more than that.`;
            return kit.ui.confirm({
                title: "Outside This Server's Limits",
                body: `${hostOf(server.url)} ${limitsSentence(upload)}. ${asks}`,
                detail: views.length === 1
                    ? 'The server may have lowered its limits since this upload was added.'
                    : 'The server may have lowered its limits since these uploads were added.',
                confirmLabel: "Use the Server's Limits",
                variant: 'warning',
                icon: 'warning',
            });
        }

        /**
         * Advanced Options, for one upload waiting (its card's) or several
         * (Bulk Edit, for those selected): its file lifetime and download
         * limit, offering only what its server allows (Apply is off, with the
         * help line saying why, for a value outside); how it will be sent,
         * shown, never switched off; and for one of several files, the files,
         * each with its own Remove. Several going to different servers are
         * held to the tightest of their limits, each help line naming the
         * server that sets it. Each server is checked first unless this run
         * found it already. Its Allow Fallback, from its server's. A direct
         * one has its files and its own two limits, Settings > Transfers' until
         * they're changed here. Several have Upload Mode first, "(Mixed)" where
         * theirs differ, and what fits the mode chosen under it. Apply sets
         * what was changed on main's upload; Cancel leaves it as it was.
         * @param {any[]} entries
         */
        async function openAdvanced(entries) {
            let views = entries.map((entry) => entry?.view).filter(editable);
            if (views.length === 0) return;
            for (const id of new Set(views.map((view) => view.server?.id ?? ''))) {
                const server = savedById(id);
                if (server && !checkOf(id)?.ok) await testServer(id);
                const compatible = compatibilityOf(server, checkOf(id));
                // A direct one asks nothing of its server until it starts.
                const hosted = views.some((view) => (view.server?.id ?? '') === id && shown.get(view.id)?.view.mode === 'standard');
                if (hosted && !compatible.compatible) {
                    kit.ui.toast(compatible.message || "Couldn't connect to the server.", { type: 'warning' });
                    return;
                }
            }
            // As they are now: one may have moved on while its server was checked.
            views = views.map((view) => shown.get(view.id)?.view).filter(editable);
            if (views.length === 0) return;
            const servers = [...new Map(views.map((view) => [view.server?.id, savedById(view.server?.id)])).values()];
            const [first] = views;
            const many = views.length > 1;
            const body = [optionsFor(many || first.files.length > 1 ? 'file_copy' : 'upload_file', many ? `For the ${countOf(views.length, 'upload')} selected.` : nameOf(first))];

            // Several: how they go, "(Mixed)" where they differ. One has it on its card.
            const mode = many ? modeField(views, servers) : null;
            if (mode) body.push(mode.wrap);
            const modeNow = () => (mode ? mode.select.value : first.mode);
            const modeAtOpen = modeNow();

            // The files of one upload of several (a direct one's always, as it has nothing else): each can be taken out, but the last.
            let kept = first.files.map((file, index) => ({ ...file, index }));
            const fileList = element('div', 'options-files');
            fileList.setAttribute('role', 'list');
            fileList.setAttribute('aria-label', 'Files');
            const drawFiles = () => fileList.replaceChildren(...kept.map((file) => {
                const row = element('div', 'options-file');
                row.setAttribute('role', 'listitem');
                const remove = element('button', 'options-file-remove');
                remove.type = 'button';
                remove.title = 'Remove';
                remove.setAttribute('aria-label', `Remove ${file.name}`);
                remove.disabled = kept.length === 1;
                remove.append(glyph('close'));
                remove.addEventListener('click', () => {
                    kept = kept.filter((other) => other !== file);
                    drawFiles();
                });
                row.append(glyph('insert_drive_file', 'text-secondary'), element('span', 'options-file-name', file.name), element('span', 'options-file-size', formatBytes(file.size)), remove);
                return row;
            }));
            if (!many && (first.files.length > 1 || first.mode === 'direct')) {
                drawFiles();
                body.push(element('div', 'form-label mb-0', 'Files'), fileList);
            }

            // What only an upload to a server has: shown for Standard alone, and not made where a server here can't take one, or hasn't said what it allows.
            const hosted = servers.every((server) => compatibilityOf(server, checkOf(server?.id)).compatible) ? hostedOptions(views, servers) : null;
            const hostedPart = element('div', 'options-hosted');
            if (hosted) hostedPart.append(...hosted.body);
            if (hosted && (many || first.mode === 'standard')) body.push(hostedPart);

            // And what only a direct one has: shown for Direct Transfer alone.
            const limitOf = (own, setting) => views.map((view) => view.limits?.[own] ?? settings[setting]);
            const limited = [
                ['pauseLimitMs', limitOf('pauseLimitMs', 'directPauseLimitMs'), PAUSE_LIMIT],
                ['reconnectMs', limitOf('reconnectMs', 'directReconnectMs'), RECONNECT_TIME],
            ].map(([own, values, limit]) => ({ own, values, field: limitField(limit, { id: `options-${own}`, values, range: directLimits[own] }, formParts, () => check()) }));
            const directPart = element('div', 'direct-limits');
            directPart.append(...limited.map(({ field }) => field.element));
            if (many || first.mode === 'direct') body.push(directPart);

            const dialog = kit.ui.dialog({
                title: 'Advanced Options',
                icon: 'tune',
                body,
                actions: [{ label: 'Cancel', value: false, cancel: true }, { label: 'Apply', value: true, variant: 'primary' }],
            });
            const apply = dialog.action(true);
            const check = () => {
                const standard = modeNow() === 'standard';
                const direct = modeNow() === 'direct';
                hostedPart.hidden = !standard;
                directPart.hidden = !direct;
                apply.disabled = (standard && hosted !== null && !hosted.fits()) || (direct && !limited.every(({ field }) => field.fits()));
            };
            hosted?.onChange(check);
            mode?.select.addEventListener('change', check);
            check();

            // Apply closes it (the kit's own listener, first), and the options go to main as it fades.
            apply.addEventListener('click', async () => {
                const chosen = modeNow();
                const options = { ...(chosen === 'standard' && hosted ? hosted.read() : {}) };
                // Only what was changed, so the rest still follow Settings.
                if (chosen === 'direct') {
                    for (const { own, values, field } of limited) {
                        const ms = field.read();
                        if (ms !== null && values.some((was) => was !== ms)) options[own] = ms;
                    }
                }
                if (!many && kept.length !== first.files.length) options.files = kept.map((file) => file.index);
                const refused = [];
                for (const view of views) {
                    // The mode, only once picked here. Standard goes to every one, so those that had it stay there too; Direct only where a card's is another, so one switched goes on saying why.
                    const picked = chosen !== modeAtOpen && (chosen === 'standard' || chosen !== (shown.get(view.id)?.view.mode ?? view.mode));
                    const own = { ...(picked ? { mode: chosen } : {}), ...options };
                    if (Object.keys(own).length === 0) continue;
                    await api.setTransferOptions(view.id, own).catch(() => refused.push(view));
                }
                if (refused.length > 0) {
                    kit.ui.toast(refused.length === 1 ? 'That upload has already started, so its options stay as they were.'
                        : `${countOf(refused.length, 'upload')} had already started, so their options stay as they were.`, { type: 'warning' });
                }
            });
        }

        /** Bulk Edit's Upload Mode: the one these uploads have, or "(Mixed)" where they differ, which leaves each its own. One that a server of theirs doesn't take, by its last check, can't be chosen. */
        function modeField(views, servers) {
            const select = element('select', 'form-select form-select-sm');
            select.id = 'options-mode';
            const same = views.every((view) => view.mode === views[0].mode);
            const able = {
                standard: servers.every((server) => !checkOf(server?.id)?.ok || compatibilityOf(server, checkOf(server.id)).compatible),
                direct: servers.every((server) => !checkOf(server?.id)?.ok || takesDirect(checkOf(server.id))),
            };
            for (const { value, name } of [...(same ? [] : [{ value: '', name: MIXED }]), ...UPLOAD_MODES]) {
                const option = element('option', '', able[value] === false ? `${name} (${NOT_SUPPORTED})` : name);
                option.value = value;
                option.disabled = able[value] === false;
                option.hidden = value === '';
                select.append(option);
            }
            select.value = same ? views[0].mode : '';
            const field = formField('Upload Mode', select, select.id);
            const say = () => setHelp(field.help, UPLOAD_MODES.find(({ value }) => value === select.value)?.help ?? '');
            select.addEventListener('change', say);
            say();
            return { wrap: field.wrap, select };
        }

        /**
         * Show one of the kit's switches (switchField()) as mixed until it's
         * first pressed, which turns it on: a dash for its knob (styles.css),
         * with a help line of its own. A switch is only ever on or off to a
         * screen reader, so until then it's a checkbox, which can be mixed.
         * @param {{ element: HTMLElement, input: HTMLInputElement }} field - Made with `checked` false.
         * @param {string} help
         */
        function showMixed({ element: field, input }, help) {
            input.indeterminate = true;
            input.removeAttribute('role');
            field.querySelector('.form-text').textContent = help;
            // Its knob comes from the dash, this once.
            const settled = () => input.classList.remove('from-mixed');
            input.addEventListener('change', () => {
                input.setAttribute('role', 'switch');
                input.classList.add('from-mixed');
                input.addEventListener('change', settled, { once: true });
            }, { once: true });
            input.addEventListener('transitionend', ({ propertyName, pseudoElement }) => {
                if (pseudoElement === '::before' && propertyName === 'transform') settled();
            });
        }

        /**
         * Advanced Options for uploads that go to a server: their fields, what
         * those say, whether each is one their servers allow (its help line says
         * why not), and what to call as they change. Where several differ, a
         * field says "(Mixed)" and Allow Fallback shows a dash: left so, each
         * keeps its own. read() gives only what was changed.
         * @param {any[]} views
         * @param {any[]} servers - The saved servers they go to, each one's last check having found it takes uploads.
         * @returns {{ body: HTMLElement[], read: () => object, fits: () => boolean, onChange: (listener: () => void) => void }}
         */
        function hostedOptions(views, servers) {
            const allowing = servers.map((server) => ({ server, host: hostOf(server.url), limits: limitsOf(uploadsOf(checkOf(server.id))) }));
            /** The server whose limit on this is tightest (0 is none). */
            const tightest = (of) => allowing.reduce((best, one) => ((one.limits[of] !== 0 && (best.limits[of] === 0 || one.limits[of] < best.limits[of])) ? one : best));
            const [first] = views;
            const many = views.length > 1;
            const lifetimeBy = tightest('hours');
            const downloadsBy = tightest('downloads');
            const limits = { hours: lifetimeBy.limits.hours, downloads: downloadsBy.limits.downloads };

            // File lifetime: no unit allows more than the server does, and Unlimited only where it has no limit.
            const lifetime = first.options.lifetime;
            const lifetimeValue = element('input', 'form-control');
            lifetimeValue.type = 'number';
            lifetimeValue.id = 'options-lifetime';
            lifetimeValue.min = '0';
            lifetimeValue.step = 'any';
            const valueOf = ({ options }) => (options.lifetime.unit === 'unlimited' ? '' : String(options.lifetime.value));
            const mixedValue = views.some((view) => valueOf(view) !== valueOf(first));
            const mixedUnit = views.some((view) => view.options.lifetime.unit !== lifetime.unit);
            lifetimeValue.value = mixedValue ? '' : valueOf(first);
            const lifetimeUnit = element('select', 'form-select');
            lifetimeUnit.id = 'options-lifetime-unit';
            lifetimeUnit.setAttribute('aria-label', 'Unit');
            if (mixedUnit) {
                const option = element('option', '', MIXED);
                option.value = '';
                option.hidden = true;
                lifetimeUnit.append(option);
            }
            for (const [value, label, most] of [['minutes', 'Minutes', limits.hours * 60], ['hours', 'Hours', limits.hours], ['days', 'Days', limits.hours / 24],
                ['unlimited', limits.hours === 0 ? 'Unlimited' : 'Unlimited (Not allowed by the server)', 0]]) {
                const option = element('option', '', label);
                option.value = value;
                option.dataset.most = String(most);
                option.disabled = (value === 'unlimited' && limits.hours !== 0) || (value === 'days' && limits.hours !== 0 && limits.hours < 24);
                lifetimeUnit.append(option);
            }
            lifetimeUnit.value = mixedUnit ? '' : lifetime.unit;
            const atFirst = { value: lifetimeValue.value, unit: lifetimeUnit.value };
            const lifetimeGroup = element('div', 'input-group input-group-sm');
            lifetimeGroup.append(lifetimeValue, lifetimeUnit);
            const lifetimeField = formField('File lifetime', lifetimeGroup, 'options-lifetime');

            // Max downloads: up to the server's limit, 0 (unlimited) only where it has none, and fixed where it allows one.
            const downloads = element('input', 'form-control form-control-sm');
            downloads.type = 'number';
            downloads.id = 'options-downloads';
            downloads.min = limits.downloads === 0 ? '0' : '1';
            if (limits.downloads > 0) downloads.max = String(limits.downloads);
            downloads.step = '1';
            // Where the server allows 1, it's the only value there is, whatever the upload had. Several that differ keep their own unless it's changed here.
            const mixedDownloads = views.some((view) => view.options.maxDownloads !== first.options.maxDownloads);
            downloads.disabled = limits.downloads === 1 && (!many || (!mixedDownloads && first.options.maxDownloads === 1));
            downloads.value = mixedDownloads ? '' : String(downloads.disabled ? 1 : first.options.maxDownloads);
            if (mixedDownloads) downloads.placeholder = MIXED;
            const downloadsField = formField('Max downloads', downloads, 'options-downloads');

            // How it will be sent: shown, and never switched off here, in the web UI's security card. Going to several servers, the first that won't encrypt is named.
            // Amber, as the web UI's: encrypted, but to a plain-HTTP server.
            const plainOn = allowing.find(({ server }) => !encryptsBy(checkOf(server.id), server));
            const httpOn = allowing.find(({ server }) => plainHttpOf(checkOf(server.id)?.baseUrl ?? server.url));
            const who = servers.length > 1 ? 'Their servers' : allowing[0].host;
            const plainHttp = plainOn && plainHttpOf(checkOf(plainOn.server.id)?.baseUrl ?? plainOn.server.url);
            const [kind, icon, tone, says] = !plainOn && httpOn ? ['yellow', 'warning', 'text-warning', `End-to-end encrypted, but ${httpOn.host} is plain HTTP.`]
                : !plainOn ? ['green', 'verified', 'text-success', `End-to-end encrypted. ${who} can't read your files or their names.`]
                    : plainHttp ? ['red', 'gpp_bad', 'text-danger', `Not encrypted: ${plainOn.host} is plain HTTP, so the server can read your files.`]
                        : ['yellow', 'warning', 'text-warning', `Not encrypted: ${plainOn.host} doesn't support end-to-end encryption, so the server can read your files.`];
            const encryption = element('div', `options-encryption security-${kind}`);
            encryption.append(glyph(icon, tone), element('span', '', says));
            // Allow Fallback, for these: its server's to start with. Several that differ show a dash until it's pressed.
            const falls = views.map((view) => view.options.allowFallback === true);
            const mixedFallback = falls.includes(true) && falls.includes(false);
            const fallback = kit.ui.switchField({
                id: 'options-fallback',
                label: 'Allow Fallback',
                checked: falls.every(Boolean),
                help: servers.length > 1 || many ? {
                    on: "If an upload's server can't take it before it starts, the next one in Settings › Servers is tried. You're asked first if it's less private or has smaller limits.",
                    off: 'Each upload goes to its own server only.',
                } : {
                    on: `If ${allowing[0].host} can't take this upload before it starts, the next one in Settings › Servers is tried. You're asked first if it's less private or has smaller limits.`,
                    off: `This upload goes to ${allowing[0].host} only.`,
                },
            });
            if (mixedFallback) showMixed(fallback, 'On for some of these uploads.');
            for (const field of [lifetimeField, downloadsField]) field.wrap.classList.add('options-field');

            /** Whether these uploads differ here and still will: nothing was typed or picked. Text that isn't a number has no value either, but isn't nothing. */
            const lifetimeLeft = () => (mixedValue || mixedUnit) && lifetimeValue.value === atFirst.value && lifetimeUnit.value === atFirst.unit && !lifetimeValue.validity.badInput;
            const downloadsLeft = () => mixedDownloads && downloads.value === '' && !downloads.validity.badInput;

            /** The lifetime as the fields say it, or null when it isn't one. */
            const readLifetime = () => {
                if (lifetimeUnit.value === 'unlimited') return { value: 0, unit: 'unlimited' };
                const value = Number(lifetimeValue.value);
                return lifetimeValue.value.trim() !== '' && Number.isFinite(value) && value > 0 ? { value, unit: lifetimeUnit.value } : null;
            };
            /** The download limit as its field says it, or null when it isn't a whole number. */
            const readDownloads = () => {
                const n = Number(downloads.value);
                return downloads.value.trim() !== '' && Number.isSafeInteger(n) && n >= 0 ? n : null;
            };

            /** Each help line says what the server allows, or why a value is outside it. Whether none is. */
            const fits = () => {
                const unit = lifetimeUnit.value;
                const most = Number(lifetimeUnit.selectedOptions[0]?.dataset.most ?? 0);
                lifetimeValue.disabled = unit === 'unlimited';
                if (unit === 'unlimited') lifetimeValue.value = '';
                lifetimeValue.placeholder = mixedValue && unit === atFirst.unit ? MIXED : '';
                if (limits.hours !== 0 && unit !== '') lifetimeValue.max = String(most);
                else lifetimeValue.removeAttribute('max');

                const host = lifetimeBy.host;
                const allows = limits.hours === 0 ? (servers.length > 1 ? 'Their servers have no time limit.' : `${host} has no time limit.`) : `${host} keeps files up to ${hours(limits.hours)}.`;
                const life = readLifetime();
                let lifeWhy = null;
                if (!life) lifeWhy = 'Enter a lifetime of more than 0.';
                else if (lifetimeOutside(life, limits)) {
                    lifeWhy = life.unit === 'unlimited'
                        ? `${host} doesn't allow unlimited. It keeps files up to ${hours(limits.hours)}.`
                        : `Too long for ${host}, which keeps files up to ${hours(limits.hours)}.`;
                }
                if (lifetimeLeft()) lifeWhy = null;
                else if (life?.unit === '') lifeWhy = 'Choose a unit.';
                setHelp(lifetimeField.help, lifeWhy ?? allows, Boolean(lifeWhy));

                const n = readDownloads();
                const by = downloadsBy.host;
                let downloadsWhy = null;
                if (n === null) downloadsWhy = limits.downloads === 0 ? 'Enter a whole number: 0 or more.' : `Enter a whole number from 1 to ${limits.downloads}.`;
                else if (downloadsOutside(n, limits)) {
                    downloadsWhy = n === 0
                        ? `${by} doesn't allow unlimited downloads. It allows up to ${countOf(limits.downloads, 'download')}.`
                        : `Too many for ${by}, which allows up to ${countOf(limits.downloads, 'download')}.`;
                }
                const downloadsAllow = limits.downloads === 0 ? '0 means unlimited downloads.'
                    : limits.downloads === 1 ? `${by} allows 1\u00a0download.` : `${by} allows up to ${countOf(limits.downloads, 'download')}.`;
                if (downloadsLeft()) downloadsWhy = null;
                setHelp(downloadsField.help, downloadsWhy ?? downloadsAllow, Boolean(downloadsWhy));
                return !lifeWhy && !downloadsWhy;
            };
            return {
                body: [lifetimeField.wrap, downloadsField.wrap, encryption, fallback.element],
                read: () => {
                    const life = readLifetime();
                    const n = readDownloads();
                    const on = fallback.input.checked;
                    const lifeChanged = !lifetimeLeft() && views.some(({ options }) => options.lifetime.unit !== life.unit || (life.unit !== 'unlimited' && options.lifetime.value !== life.value));
                    return {
                        ...(lifeChanged ? { lifetime: life } : {}),
                        ...(!downloadsLeft() && views.some(({ options }) => options.maxDownloads !== n) ? { maxDownloads: n } : {}),
                        ...(!fallback.input.indeterminate && falls.some((was) => was !== on) ? { allowFallback: on } : {}),
                    };
                },
                fits,
                onChange: (listener) => {
                    for (const control of [lifetimeValue, downloads]) control.addEventListener('input', listener);
                    lifetimeUnit.addEventListener('change', listener);
                },
            };
        }

        /** An element of the page's own, with its class and its text: never markup. */
        function element(tag, className, text) {
            const made = document.createElement(tag);
            if (className) made.className = className;
            if (text !== undefined) made.textContent = text;
            return made;
        }

        /** A Material Icons Round glyph, hidden from screen readers, in a tone if given. */
        function glyph(name, tone) {
            const icon = document.createElement('span');
            icon.className = 'material-icons-round';
            if (tone) icon.classList.add(tone);
            icon.setAttribute('aria-hidden', 'true');
            icon.textContent = name;
            return icon;
        }

        /** Advanced Options' first line: what it's for, after its kind's glyph. A file's name is never recased. */
        function optionsFor(icon, text) {
            const line = element('p', 'options-for');
            line.append(glyph(icon), element('span', 'options-for-name kit-beside-icon', text));
            return line;
        }

        /** A form row: its label above, the control, and its help line with its height kept, which describes it. */
        function formField(label, control, id) {
            const wrap = element('div');
            const labelElement = element('label', 'form-label', label);
            labelElement.htmlFor = id;
            const help = element('div', 'form-text reserved');
            help.id = `${id}-help`;
            for (const input of control.matches('input, select') ? [control] : control.querySelectorAll('input, select')) {
                input.setAttribute('aria-describedby', help.id);
            }
            wrap.append(labelElement, control, help);
            return { wrap, help };
        }

        /**
         * A button that sends what's typed in a field: greyed out while there's
         * nothing in it but spaces, so Enter there does nothing either. What's
         * wrong with what is typed is said once it's pressed. A busy button is
         * left alone. Typing keeps it right; where the app itself changes the
         * text, or stops the button being busy, it calls the function given
         * back. A button that had the focus gives it to the field.
         * Each field it's given is marked `required`.
         * @returns {() => void}
         */
        function needs(button, input) {
            const sync = () => {
                if (button.classList.contains('kit-busy')) return;
                const had = document.activeElement === button;
                button.disabled = input.value.trim() === '';
                if (button.disabled && had) input.focus();
            };
            input.addEventListener('input', sync);
            sync();
            return sync;
        }

        // --- Utility Functions ---

        /** When a paused upload's server stops holding it, as a local time: "03:29", or "03:29 tomorrow". */
        function formatDeadline(ms) {
            const at = new Date(ms);
            const time = timeOf(at);
            const today = new Date();
            if (at.toDateString() === today.toDateString()) return time;
            const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
            if (at.toDateString() === tomorrow.toDateString()) return `${time} tomorrow`;
            return at.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        }

        /** How long is left until a deadline, in minutes and seconds, rounded up: "4:32". */
        function formatTimeLeft(ms) {
            const seconds = Math.max(0, Math.ceil((ms - Date.now()) / 1000));
            return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
        }

        /** A time of day as the person's clock shows it, always with a 2-digit hour: "03:29", or "03:29 AM". */
        function timeOf(at) {
            return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        }

        /**
         * The saved servers on the bulk bar's "Upload all to" (what it says
         * kept, or the default) and every upload's "To", and each upload
         * drawn again by its server's last check.
         */
        function refreshServer() {
            fillServers(bulkTarget, bulkTarget.value || null);
            refreshCodeServers();
            for (const entry of shown.values()) draw(entry.view);
            drawBars();
        }

        /**
         * Check the default server, through main (its row says so while it's
         * checked), as the window opens: no other is asked anything until
         * it's used. With none saved, nothing is asked of any server.
         */
        async function checkDefaultServer() {
            const server = defaultSaved();
            if (server) await testServer(server.id);
            else refreshServer();
        }

        /** Whether uploads can start on the default server, in either mode, from its last check, or why not. */
        function defaultCompatibility() {
            const check = checkOf(defaultSaved()?.id);
            return compatibilityOf(defaultSaved(), check, takesDirect(check) ? 'direct' : 'standard');
        }

        /** Whether uploads can start on a server in a mode, from its last check, or why not. */
        function compatibilityOf(server, check, mode = 'standard') {
            if (!server) return { compatible: false, message: 'No server. Add one in Settings › Servers.' };
            if (!check) return { compatible: false, message: '' };
            if (!check.ok) return { compatible: false, message: check.code === INTERFACE_UNAVAILABLE ? check.message : "Couldn't connect to the server." };
            const { serverInfo } = check;
            if (!serverInfo?.version || !serverInfo?.capabilities) return { compatible: false, message: "That isn't a Dropgate server." };
            if (mode === 'direct') {
                return takesDirect(check) ? { compatible: true, message: '' }
                    : { compatible: false, message: serverInfo.capabilities.p2p?.enabled ? check.dgdtp?.message ?? '' : 'Direct transfer is disabled on this server.' };
            }
            if (serverInfo.capabilities.upload?.enabled === false) return { compatible: false, message: 'File uploads are disabled on this server.' };
            // Uploads need the server's hosted transfer protocol to work with this app's.
            if (!check.dgup?.compatible) return { compatible: false, message: check.dgup?.message ?? "This version of Dropgate can't work with the server." };
            return { compatible: true, message: `Server: v${check.serverVersion}${serverInfo.name ? ` (${serverInfo.name})` : ''}, Client: v${appVersion}.` };
        }

        /** A number of hours: a server's limit can be part of one, which countOf() would round. */
        function hours(n) {
            return Number.isInteger(n) ? countOf(n, 'hour') : `${n} hours`;
        }

        /** A field's help line, or what's wrong with the field in its place. */
        function setHelp(element, text, wrong = false) {
            element.textContent = text;
            element.className = `form-text reserved${wrong ? ' field-error' : ''}`;
        }

        // From now on the files the app is opened with go straight in; any that came early, now.
        addOpened = (paths) => addOpenedPaths(paths);
        if (opened.length > 0) addOpened(opened.splice(0));

        // Every upload main has: those going on with no window until now (Share with Dropgate's), and any this window left.
        for (const view of await api.listTransfers().catch(() => [])) draw(view);
        drawBars();

        await shell.ready;
        await api.rendererReady();
    } catch (error) {
        console.error('The page could not set itself up:', error);
        window.kit?.ui.toast(`Dropgate Client couldn't start: ${error.message}`, { type: 'danger', timeout: 0 });
    }
});
