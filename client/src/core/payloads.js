'use strict';

const path = require('path');
const { MAX_INTERFACE_NAME } = require('../constants');
const { isPauseLimit, isReconnectTime } = require('./direct-settings');

// What each channel takes, checked before main does anything with it: the
// window's, from its page (window.electronAPI), and the transfer window's
// (window.engine). Neither page is trusted: a value of the wrong kind, a
// number that isn't a safe whole number in range, a key nobody sent, or an ID
// main never made is refused here, and the handler goes no further. Each
// check gives back a copy of what it took, so nothing the page sent is kept
// or passed on as it came.

/** A UUID main made: an upload's ID, a handle, a call. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The most files one request may name: far more than anyone drops at once. */
const MAX_FILES = 10_000;

/** Windows' longest path, with its \\?\ prefix: no path is longer anywhere. */
const MAX_PATH = 32_767;

/** The longest server address, link, step or message main takes. */
const MAX_ADDRESS = 2_048;
const MAX_LINK = 8_192;
const MAX_TEXT = 1_000;

/** A file lifetime's units, as the page offers them, in ms (unlimited is 0). */
const LIFETIME_UNIT_MS = Object.freeze({ minutes: 60_000, hours: 3_600_000, days: 86_400_000, unlimited: 0 });

/** An upload's or a download's statuses, as core gives them: the steps while it runs, then its outcome's. */
const TRANSFER_STATUSES = Object.freeze(['initializing', 'uploading', 'downloading', 'paused', 'completing', 'completed', 'cancelled', 'failed']);

/** A direct transfer's: core's steps while it runs, then its outcome's. */
const DIRECT_STATUSES = Object.freeze(['waiting', 'connecting', 'offered', 'transferring', 'paused', 'reconnecting', 'finalising', 'completed', 'cancelled', 'failed']);

/** How an upload goes: through its server, or straight to the other device. */
const UPLOAD_MODES = Object.freeze(['standard', 'direct']);

/** The most bytes a received file's name takes in UTF-16 code units: core refuses one over 255 bytes of UTF-8. */
const MAX_NAME = 255;

/**
 * A hosted upload's link, as Dropgate makes it: http(s), a host, the upload's
 * ID as the whole path, and for an encrypted one its secret after the #, 32
 * bytes in URL-safe base64 (43 characters). Nothing else: no user name or
 * password, no query.
 */
const HOSTED_PATH = /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET = /^#[A-Za-z0-9_-]{43}$/;

/** A direct transfer's link: /p2p on its server, and always its secret after the #. */
const DIRECT_PATH = '/p2p';

/** A direct transfer's code as core writes it (ABCD-1234, with no I or O), and as someone may type it. */
const CODE = /^[A-HJ-NP-Z]{4}-[0-9]{4}$/;
const TYPED_CODE = /^[A-HJ-NP-Z]{4}-?[0-9]{4}$/i;

const isId = (value) => typeof value === 'string' && UUID.test(value);

/** A plain object with these keys at most, and these at least. */
const isRecord = (value, keys, required = keys) => typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).every((key) => keys.includes(key)) && required.every((key) => Object.hasOwn(value, key));

const isText = (value, max) => typeof value === 'string' && value.length <= max;
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isWebLink = (value, max) => isText(value, max) && /^https?:\/\/[^\s]+$/i.test(value);

/**
 * files:add: dropped, picked or opened files' paths, each absolute. The one
 * channel that takes a path.
 * @returns {string[]}
 */
function pathList(paths) {
    const isPath = (p) => typeof p === 'string' && p.length <= MAX_PATH && !p.includes('\0') && path.isAbsolute(p);
    if (!Array.isArray(paths) || paths.length > MAX_FILES || !paths.every(isPath)) throw new Error('Expected a list of paths.');
    return [...paths];
}

/** file:revoke: a handle, as main made it. */
function handleOf(handle) {
    if (!isId(handle)) throw new Error('Expected a file.');
    return handle;
}

/** A list of handles: at least one, none twice. */
const handleList = (files) => Array.isArray(files) && files.length > 0 && files.length <= MAX_FILES && files.every(isId) && new Set(files).size === files.length;

/**
 * transfer:add-upload: the handles of the files to upload, and the server it
 * goes to, if not the default: a saved server, by its ID, never an address.
 * Its options are that server's settings for new uploads, which main gives it.
 * @param {(id: string) => boolean} saved - Whether main has saved a server by this ID.
 * @returns {{ files: string[], server?: string }}
 */
function newUpload(request, saved) {
    if (!isRecord(request, ['files', 'server'], ['files']) || !handleList(request.files)) throw new Error('Expected files to upload.');
    if (Object.hasOwn(request, 'server') && !(isId(request.server) && saved(request.server))) throw new Error('Expected a saved server.');
    return { files: [...request.files], ...(Object.hasOwn(request, 'server') ? { server: request.server } : {}) };
}

/**
 * transfer:add-files: files to add to one of this window's uploads.
 * @param {(id: string) => boolean} own - Whether it's an upload of this window's.
 * @returns {{ id: string, files: string[] }}
 */
function filesToAdd(request, own) {
    if (!isRecord(request, ['id', 'files']) || !isId(request.id) || !own(request.id) || !handleList(request.files)) {
        throw new Error('Expected files to add to an upload of this window\'s.');
    }
    return { id: request.id, files: [...request.files] };
}

/**
 * transfer:remove: uploads main made, none twice.
 * @param {(id: string) => boolean} known
 */
function transfersOf(request, known) {
    const ids = isRecord(request, ['ids']) ? request.ids : null;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_FILES || !ids.every((id) => isId(id) && known(id)) || new Set(ids).size !== ids.length) {
        throw new Error('Expected uploads.');
    }
    return [...ids];
}

/** A file lifetime: a value in a unit, not more than core can count in ms, and 0 for an unlimited one. */
function isLifetime(lifetime) {
    const unitMs = isRecord(lifetime, ['value', 'unit']) && Object.hasOwn(LIFETIME_UNIT_MS, lifetime.unit) ? LIFETIME_UNIT_MS[lifetime.unit] : undefined;
    const { value } = lifetime ?? {};
    return unitMs !== undefined && typeof value === 'number' && Number.isFinite(value) && value >= 0
        && (unitMs === 0 ? value === 0 : value > 0 && value * unitMs <= Number.MAX_SAFE_INTEGER);
}

/**
 * transfer:set-options: Advanced Options on one of this window's uploads
 * waiting: its lifetime, its download limit, its Allow Fallback, its mode
 * (standard or direct), a direct one's pause limit (0 for none) and reconnect
 * time, as core allows them, and the files
 * it keeps (their indexes in it, in order, at least one), any of them, at
 * least one. Or its
 * "To", alone: the server it goes to, a saved server by its ID (never an
 * address), whose settings for new uploads it takes, as main gives them. The
 * server's limits aren't checked here: the window offers only what the server
 * allows, and checks again as the upload starts (the server refuses anything
 * outside them too).
 * @param {(id: string) => boolean} own - Whether it's an upload of this window's, waiting.
 * @param {(id: string) => number} fileCount - How many files it has.
 * @param {(id: string) => boolean} saved - Whether main has saved a server by this ID.
 * @returns {{ id: string, options: { lifetime?: { value: number, unit: string }, maxDownloads?: number, allowFallback?: boolean, mode?: 'standard' | 'direct', pauseLimitMs?: number, reconnectMs?: number, files?: number[], server?: string } }}
 */
function optionsOf(request, own, fileCount, saved) {
    if (!isRecord(request, ['id', 'options']) || !isId(request.id) || !own(request.id)) throw new Error('Expected an upload of this window\'s waiting to start.');
    const { options } = request;
    if (isRecord(options, ['server'])) {
        if (!isId(options.server) || !saved(options.server)) throw new Error('Expected a saved server.');
        return { id: request.id, options: { server: options.server } };
    }
    const keys = ['lifetime', 'maxDownloads', 'allowFallback', 'mode', 'pauseLimitMs', 'reconnectMs', 'files'];
    if (!isRecord(options, keys, []) || Object.keys(options).length === 0) throw new Error('Expected an upload\'s options.');
    if (Object.hasOwn(options, 'lifetime') && !isLifetime(options.lifetime)) throw new Error('Expected a file lifetime.');
    if (Object.hasOwn(options, 'maxDownloads') && !isCount(options.maxDownloads)) throw new Error('Expected a download limit.');
    if (Object.hasOwn(options, 'allowFallback') && typeof options.allowFallback !== 'boolean') throw new Error('Expected whether to allow fallback.');
    if (Object.hasOwn(options, 'mode') && !UPLOAD_MODES.includes(options.mode)) throw new Error('Expected how it goes.');
    if (Object.hasOwn(options, 'pauseLimitMs') && !isPauseLimit(options.pauseLimitMs)) throw new Error('Expected a pause limit.');
    if (Object.hasOwn(options, 'reconnectMs') && !isReconnectTime(options.reconnectMs)) throw new Error('Expected a reconnect time.');
    if (Object.hasOwn(options, 'files') && !indexesOf(options.files, fileCount(request.id))) throw new Error('Expected the files it keeps.');
    const copy = {};
    if (options.lifetime) copy.lifetime = { value: options.lifetime.value, unit: options.lifetime.unit };
    if (Object.hasOwn(options, 'maxDownloads')) copy.maxDownloads = options.maxDownloads;
    if (Object.hasOwn(options, 'allowFallback')) copy.allowFallback = options.allowFallback;
    if (Object.hasOwn(options, 'mode')) copy.mode = options.mode;
    for (const limit of ['pauseLimitMs', 'reconnectMs']) if (Object.hasOwn(options, limit)) copy[limit] = options[limit];
    if (options.files) copy.files = [...options.files];
    return { id: request.id, options: copy };
}

/** Indexes of a transfer's files: at least one, each a safe whole number below `count`, in order, none twice. */
const indexesOf = (files, count) => Array.isArray(files) && files.length > 0
    && files.every((index, i) => Number.isSafeInteger(index) && index >= 0 && index < count && (i === 0 || index > files[i - 1]));

/**
 * transfer:set-options, on a download: Advanced Options (and Bulk Edit, one
 * call each) on one of this window's downloads waiting: the files it saves
 * (their indexes in it, in order, at least one) and whether as one ZIP, either
 * or both.
 * @param {(id: string) => boolean} own - Whether it's a download of this window's, waiting.
 * @param {(id: string) => number} fileCount - How many files it has.
 * @returns {{ id: string, options: { files?: number[], asZip?: boolean } }}
 */
function downloadOptionsOf(request, own, fileCount) {
    if (!isRecord(request, ['id', 'options']) || !isId(request.id) || !own(request.id)) throw new Error('Expected a download of this window\'s waiting to start.');
    const { options } = request;
    if (!isRecord(options, ['files', 'asZip'], []) || Object.keys(options).length === 0) throw new Error('Expected a download\'s options.');
    if (Object.hasOwn(options, 'files') && !indexesOf(options.files, fileCount(request.id))) throw new Error('Expected the files it saves.');
    if (Object.hasOwn(options, 'asZip') && typeof options.asZip !== 'boolean') throw new Error('Expected whether it\'s saved as one ZIP.');
    return {
        id: request.id,
        options: { ...(options.files ? { files: [...options.files] } : {}), ...(Object.hasOwn(options, 'asZip') ? { asZip: options.asZip } : {}) },
    };
}

/**
 * transfer:pause, transfer:resume, transfer:cancel, transfer:delete: one upload main made.
 * @param {(id: string) => boolean} known - Whether main has an upload by this ID.
 */
function uploadOf(request, known) {
    if (!isRecord(request, ['id']) || !isId(request.id) || !known(request.id)) throw new Error('Expected an upload.');
    return request.id;
}

/**
 * transfer:start: uploads main made, each one this window may start, and for
 * the window's own, whether they're end-to-end encrypted, and the saved server
 * (its ID) that was said of: both, or neither.
 * @param {(id: string) => boolean} startable
 * @returns {{ ids: string[], encrypt?: boolean, server?: string }}
 */
function uploadsToStart(request, startable) {
    const ids = isRecord(request, ['ids', 'encrypt', 'server'], ['ids']) ? request.ids : null;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_FILES || !ids.every((id) => isId(id) && startable(id))
        || new Set(ids).size !== ids.length || !(request.encrypt === undefined ? request.server === undefined : typeof request.encrypt === 'boolean' && isId(request.server))) {
        throw new Error('Expected uploads waiting to start.');
    }
    return { ids: [...ids], ...(request.encrypt === undefined ? {} : { encrypt: request.encrypt, server: request.server }) };
}

/**
 * Whether an address's host, as the request would have it, ends in an account
 * number or an invite's secret: whole, with something round it, or cut short
 * (13 digits, three groups of four, and 32 characters are enough). Asked for
 * as a server, it would be in a request's URL and a DNS lookup. No domain ends
 * like that, and next to no name on a home network does.
 */
function isCredential(address) {
    // What ends a sentence comes off as typed, before it's read as part of a name, and a dot before a port or path after.
    let host = address.replace(/[^\p{L}\p{N}\]_-]+$/u, '');
    try {
        host = new URL(/^https?:/i.test(host) ? host : `https://${host}`).hostname;
    } catch { /* No host: as typed. */ }
    if (host.startsWith('[')) return false; // IPv6
    const end = host.replace(/[^\p{L}\p{N}_-]+$/u, '').split('.').at(-1);
    return /[a-z0-9_-]{32}/i.test(end) || /[0-9](?:[^a-z0-9]*[0-9]){12}/i.test(end) || /[0-9]{4}(?:[^a-z0-9]+[0-9]{4}){2}/i.test(end);
}

/**
 * server:check: a server's address, as typed: with http:// or https://, or
 * with no scheme (core reads it as https://), a port after its host's colon.
 * A path (C:\…, C:/…, /…, \\server\…), any other scheme, or a credential
 * (isCredential()) is no address.
 */
function serverAddress(url) {
    const address = typeof url === 'string' ? url.trim() : '';
    // A colon not followed by a digit ends a scheme ("file:", "C:"); "localhost:3000" has a port.
    const scheme = address.match(/^([a-z][a-z0-9+.-]*):(?!\d)/i)?.[1];
    const web = /^https?:\/\/[^/]/i.test(address);
    if (address === '' || address.length > MAX_ADDRESS || /[\s\\\0]/.test(address) || path.isAbsolute(address) || (scheme && !web) || isCredential(address)) {
        throw new Error('Expected a server address.');
    }
    return address;
}

/**
 * server:add: a server's address, as typed (serverAddress()), and, for one on
 * plain HTTP, whether the person said to save it anyway. With an invite to it,
 * the invite's secret alone, which is never part of the address.
 * @returns {{ url: string, plainHttpAccepted: boolean, invite: string | null }}
 */
function serverToAdd(request) {
    if (!isRecord(request, ['url', 'plainHttpAccepted', 'invite'], ['url'])) throw new Error('Expected a server address.');
    if (request.plainHttpAccepted !== undefined && request.plainHttpAccepted !== true) throw new Error('Expected a server address.');
    if (request.invite !== undefined && !(isText(request.invite, 43) && INVITE.test(request.invite))) throw new Error('Expected a server address.');
    return { url: serverAddress(request.url), plainHttpAccepted: request.plainHttpAccepted === true, invite: request.invite ?? null };
}

/**
 * server:remove, server:set-default: a saved server, by its ID.
 * @param {(id: string) => boolean} saved - Whether main has saved a server by this ID.
 */
function savedServerOf(request, saved) {
    if (!isRecord(request, ['id']) || !isId(request.id) || !saved(request.id)) throw new Error('Expected a saved server.');
    return request.id;
}

/**
 * server:move: a saved server, and which way it goes: up (-1) or down (1).
 * @param {(id: string) => boolean} saved
 * @returns {{ id: string, by: -1 | 1 }}
 */
function serverMoveOf(request, saved) {
    if (!isRecord(request, ['id', 'by']) || !isId(request.id) || !saved(request.id) || ![-1, 1].includes(request.by)) {
        throw new Error('Expected a saved server, and which way it moves.');
    }
    return { id: request.id, by: request.by };
}

/**
 * server:set-options: a saved server's settings for new uploads, any of its
 * file lifetime, download limit and Allow Fallback, at least one. Bounded by
 * what the server allows on the page, which the server holds to as well.
 * @param {(id: string) => boolean} saved
 * @returns {{ id: string, options: { lifetime?: { value: number, unit: string }, maxDownloads?: number, allowFallback?: boolean } }}
 */
function serverOptionsOf(request, saved) {
    if (!isRecord(request, ['id', 'options']) || !isId(request.id) || !saved(request.id)) throw new Error('Expected a saved server.');
    const { options } = request;
    if (!isRecord(options, ['lifetime', 'maxDownloads', 'allowFallback'], []) || Object.keys(options).length === 0) throw new Error('Expected a server\'s settings for new uploads.');
    if (Object.hasOwn(options, 'lifetime') && !isLifetime(options.lifetime)) throw new Error('Expected a file lifetime.');
    if (Object.hasOwn(options, 'maxDownloads') && !isCount(options.maxDownloads)) throw new Error('Expected a download limit.');
    if (Object.hasOwn(options, 'allowFallback') && typeof options.allowFallback !== 'boolean') throw new Error('Expected whether to allow fallback.');
    const copy = {};
    if (options.lifetime) copy.lifetime = { value: options.lifetime.value, unit: options.lifetime.unit };
    if (Object.hasOwn(options, 'maxDownloads')) copy.maxDownloads = options.maxDownloads;
    if (Object.hasOwn(options, 'allowFallback')) copy.allowFallback = options.allowFallback;
    return { id: request.id, options: copy };
}

/** link:copy: an upload's link, to the web. */
function linkOf(link) {
    if (!isWebLink(link, MAX_LINK)) throw new Error('Expected a link.');
    return link;
}

/** code:copy: a direct transfer's code, as its card shows it. */
function shownCodeOf(code) {
    if (typeof code !== 'string' || !CODE.test(code)) throw new Error('Expected a code.');
    return code;
}

/**
 * transfer:add-download: a link to a hosted upload, as Dropgate makes it
 * (HOSTED_PATH, SECRET), from a page that holds it until it's sent. Main
 * passes the link on to the transfer window, and keeps only where it points:
 * the server's address (its origin) and host, never the ID or the secret. Or
 * a direct transfer's link (`direct`), the same way.
 * @returns {{ link: string, server: { url: string, allowInsecure: boolean }, host: string, direct?: true }}
 */
function downloadLink(request) {
    const link = isRecord(request, ['link']) ? request.link : null;
    let url = null;
    if (isText(link, MAX_LINK) && /^https?:\/\/[^\s]+$/i.test(link)) {
        try {
            url = new URL(link);
        } catch {
            url = null;
        }
    }
    const plain = url && !url.username && !url.password && url.search === '';
    const direct = plain && url.pathname === DIRECT_PATH && SECRET.test(url.hash);
    const ok = direct || (plain && HOSTED_PATH.test(url.pathname) && (url.hash === '' || SECRET.test(url.hash)));
    if (!ok) throw new Error('Expected a link to an upload.');
    return { link, server: { url: url.origin, allowInsecure: url.protocol === 'http:' }, host: url.host, ...(direct ? { direct } : {}) };
}

/**
 * transfer:connect-code: a direct transfer's code, as typed, and the saved
 * server it's on.
 * @param {(id: string) => boolean} saved - Whether main has saved a server by this ID.
 * @returns {{ server: string, code: string }}
 */
function codeToConnect(request, saved) {
    // Never what was sent: it's someone's code.
    const ok = isRecord(request, ['server', 'code']) && isId(request.server) && saved(request.server) && isText(request.code, 9) && TYPED_CODE.test(request.code);
    if (!ok) throw new Error('Expected a saved server, and a code.');
    return { server: request.server, code: request.code };
}

/** transfer:cancel-code: nothing with it. */
function nothingWith(request) {
    if (request !== undefined) throw new Error('Expected nothing.');
}

/**
 * transfer:decline: a direct transfer of this window's whose files are offered.
 * @param {(id: string) => boolean} offered
 */
function offerOf(request, offered) {
    if (!isRecord(request, ['id']) || !isId(request.id) || !offered(request.id)) throw new Error('Expected files offered to this window.');
    return request.id;
}

/**
 * transfer:save-to: downloads of this window's waiting, and where they're
 * saved: 'default' (Settings > Transfers' folder) or a folder this window
 * chose (folder:choose), by the ID main made for it.
 * @param {(id: string) => boolean} own - Whether it's a download of this window's, waiting.
 * @param {(folder: string) => boolean} chosen - Whether main made this folder's ID for this window.
 * @returns {{ ids: string[], folder: string }}
 */
function saveToOf(request, own, chosen) {
    const ids = isRecord(request, ['ids', 'folder']) ? request.ids : null;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_FILES || !ids.every((id) => isId(id) && own(id)) || new Set(ids).size !== ids.length) {
        throw new Error('Expected downloads of this window\'s waiting to start.');
    }
    if (!(request.folder === 'default' || (isId(request.folder) && chosen(request.folder)))) throw new Error('Expected a folder this window chose.');
    return { ids: [...ids], folder: request.folder };
}

/**
 * folder:set-default: a folder this window chose (folder:choose), or null for
 * the system's Downloads folder.
 * @param {(folder: string) => boolean} chosen
 */
function defaultFolderOf(request, chosen) {
    const folder = isRecord(request, ['folder']) ? request.folder : undefined;
    if (!(folder === null || (isId(folder) && chosen(folder)))) throw new Error('Expected a folder this window chose.');
    return folder;
}

/** upload:finished: why an upload the page made never started. */
function failureOf(result) {
    if (!isRecord(result, ['status', 'error']) || result.status !== 'error' || !isText(result.error, MAX_TEXT)) {
        throw new Error('Expected why the upload never started.');
    }
    return { status: 'error', error: result.error };
}

// --- The transfer window's ---

/** engine:update: core's snapshot of an upload, its own fields only, which never name a file or hold a key, whether it's reconnecting, and its speed (bytes a second) and ETA ("14:32"), which come together. */
function snapshotOf(snapshot, { direct = false } = {}) {
    // A direct transfer's also says who paused it, whether the files are stuck, and whether the other device has left; its
    // status says it's reconnecting. Never its link or code: those have a message of their own (shareOf()).
    const fields = ['status', 'text', 'percent', 'processedBytes', 'totalBytes', 'fileIndex', 'totalFiles', 'canPause', 'deadline', 'rate', 'eta',
        ...(direct ? ['pausedBy', 'stalled', 'peerAway'] : ['phase', 'reconnecting'])];
    const optional = (value, ok) => value === undefined || ok(value);
    const ok = isRecord(snapshot, fields, ['status'])
        && (direct ? DIRECT_STATUSES : TRANSFER_STATUSES).includes(snapshot.status)
        && optional(snapshot.phase, (v) => isText(v, 64))
        && optional(snapshot.text, (v) => isText(v, MAX_TEXT))
        && optional(snapshot.percent, (v) => typeof v === 'number' && v >= 0 && v <= 100)
        && ['processedBytes', 'totalBytes', 'fileIndex', 'totalFiles'].every((field) => optional(snapshot[field], isCount))
        && optional(snapshot.pausedBy, (v) => v === null || ['self', 'peer', 'both'].includes(v))
        && ['canPause', 'reconnecting', 'stalled', 'peerAway'].every((field) => optional(snapshot[field], (v) => typeof v === 'boolean'))
        && optional(snapshot.deadline, (v) => v === null || isCount(v))
        && optional(snapshot.rate, isCount)
        && optional(snapshot.eta, (v) => isText(v, 32))
        && (snapshot.rate === undefined) === (snapshot.eta === undefined);
    if (!ok) throw new Error('Expected a snapshot of an upload running.');
    return Object.fromEntries(fields.filter((field) => snapshot[field] !== undefined).map((field) => [field, snapshot[field]]));
}

/**
 * engine:direct-share: what a direct send's sender gives out: its link, its
 * code while there's one (ready), none is free (unavailable) or its server has
 * codes off (off), and how the last try by code ended. Or null: a recipient has
 * been accepted, or it's over.
 */
function shareOf(share) {
    if (share === null) return null;
    const ok = isRecord(share, ['link', 'code', 'codeState', 'lastTry']) && isDirectLink(share.link)
        && ['ready', 'unavailable', 'off'].includes(share.codeState)
        && (share.codeState === 'ready' ? isText(share.code, 9) && CODE.test(share.code) : share.code === null)
        && [null, 'wrong', 'failed', 'connected'].includes(share.lastTry);
    if (!ok) throw new Error('Expected what a direct send running gives out.');
    return { link: share.link, code: share.code, codeState: share.codeState, lastTry: share.lastTry };
}

/** Whether it's a direct transfer's link, whole. */
function isDirectLink(link) {
    if (!isWebLink(link, MAX_LINK) || !URL.canParse(link)) return false;
    const url = new URL(link);
    return !url.username && !url.password && url.search === '' && url.pathname === DIRECT_PATH && SECRET.test(url.hash);
}

/** engine:pause-ending: when a paused transfer ends unless it's resumed, in ms since 1970. */
function deadlineOf(deadline) {
    if (!Number.isSafeInteger(deadline) || deadline <= 0) throw new Error('Expected a deadline of an upload running.');
    return deadline;
}

/** One of core's error codes, as it names them: capitals and underscores. */
const isCode = (value) => typeof value === 'string' && /^[A-Z][A-Z_]{0,63}$/.test(value);

/**
 * engine:finished: a transfer's one outcome: an upload's link, a download's
 * completion (no link: its file is in its folder), cancelled, or core's
 * reason, with its code if it has one, and for an upload, whether its server
 * had taken its start (begun) when it failed. A direct transfer's: how sure
 * it is of the files (assurance), or whether the other device ended it (by),
 * and by declining it. Which kind may end how is main's to check
 * (transfer-host.js).
 */
function outcomeOf(result, { direct = false } = {}) {
    if (direct && result?.status === 'success') {
        if (!isRecord(result, ['status', 'assurance']) || !['saved', 'handed-off'].includes(result.assurance)) throw new Error('Expected how an upload running finished.');
        return { status: 'success', assurance: result.assurance };
    }
    if (direct && result?.status === 'cancelled' && Object.hasOwn(result, 'by')) {
        if (!isRecord(result, ['status', 'by', 'declined']) || result.by !== 'peer' || typeof result.declined !== 'boolean') throw new Error('Expected how an upload running finished.');
        return { status: 'cancelled', by: 'peer', declined: result.declined };
    }
    if (isRecord(result, ['status', 'link']) && result.status === 'success' && isWebLink(result.link, MAX_LINK)) {
        return { status: 'success', link: result.link };
    }
    if (isRecord(result, ['status']) && result.status === 'success') return { status: 'success' };
    if (isRecord(result, ['status']) && result.status === 'cancelled') return { status: 'cancelled' };
    if (isRecord(result, ['status', 'message', 'code', 'begun'], ['status', 'message']) && result.status === 'error' && isText(result.message, MAX_TEXT)
        && (result.code === undefined || isCode(result.code)) && (result.begun === undefined || typeof result.begun === 'boolean')) {
        return { status: 'error', message: result.message, ...(result.code === undefined ? {} : { code: result.code }), ...(result.begun === undefined ? {} : { begun: result.begun }) };
    }
    throw new Error('Expected how an upload running finished.');
}

/**
 * A download's list of files, as core read it from the server (decrypted):
 * each name (core's file name rule: at most 255 bytes, so as many UTF-16
 * units) and size, at least one file, and whether it's encrypted.
 */
const isFileList = (value) => isRecord(value, ['files', 'encrypted']) && typeof value.encrypted === 'boolean' && isFiles(value.files);

/** Its files alone, as a direct transfer's sender offers them too. */
const isFiles = (files) => Array.isArray(files) && files.length > 0 && files.length <= MAX_FILES
    && files.every((file) => isRecord(file, ['name', 'size']) && isText(file.name, MAX_NAME) && file.name.length > 0 && isCount(file.size));

// --- Accounts ---

/** A sign-in's token, as core takes one (RFC 6750's token68), and as long as it takes. */
const TOKEN = /^[A-Za-z0-9\-._~+/]{1,8192}={0,2}$/;

/** An account number: 16 digits, however it's grouped on screen. */
const NUMBER = /^[0-9]{16}$/;

/** An invite: its link, its path as a server's log gives it, or its secret alone. Which server it's for is core's to check. */
const INVITE = /^(?:(?:https?:\/\/[^/\s]+)?\/invite#)?[A-Za-z0-9_-]{43}$/i;

/** An account's or an invite's ID, as its server gives it: 16 bytes in URL-safe base64. */
const SERVER_ID = /^[A-Za-z0-9_-]{22}$/;
const isServerId = (value) => isText(value, 22) && SERVER_ID.test(value);

/** An account's role, and its name or null, as the server gives them. */
const isWho = ({ role, name }) => ['user', 'admin'].includes(role) && (name === null || (isText(name, 256) && name.length > 0));

/**
 * A sign-in: its token, when it ends (ms since 1970), and the account's role
 * and name. There's no place in it for an account number.
 * @returns {{ token: string, expiresAt: number, role: 'user' | 'admin', name: string | null }}
 */
function signInOf(value) {
    const ok = isRecord(value, ['token', 'expiresAt', 'role', 'name']) && isText(value.token, 8_194) && TOKEN.test(value.token) && isCount(value.expiresAt) && isWho(value);
    if (!ok) throw new Error('Expected a sign-in.');
    return { token: value.token, expiresAt: value.expiresAt, role: value.role, name: value.name };
}

/**
 * account:sign-in: a saved server, the account number typed for it (its 16
 * digits alone), and, for a server on plain HTTP, that the person said to sign
 * in anyway.
 * @param {(id: string) => boolean} saved - Whether main has saved a server by this ID.
 * @returns {{ id: string, number: string, plainHttpAccepted: boolean }}
 */
function signInRequest(request, saved) {
    // Never what was sent: it may be someone's number.
    if (!isRecord(request, ['id', 'number', 'plainHttpAccepted'], ['id', 'number']) || !isId(request.id) || !saved(request.id)) throw new Error('Expected a saved server, and an account number.');
    if (!isText(request.number, 16) || !NUMBER.test(request.number)) throw new Error('Expected a saved server, and an account number.');
    if (request.plainHttpAccepted !== undefined && request.plainHttpAccepted !== true) throw new Error('Expected a saved server, and an account number.');
    return { id: request.id, number: request.number, plainHttpAccepted: request.plainHttpAccepted === true };
}

/**
 * account:redeem: a saved server, the invite pasted for it, and, for a server
 * on plain HTTP, that the person said to sign in anyway.
 * @param {(id: string) => boolean} saved - Whether main has saved a server by this ID.
 * @returns {{ id: string, invite: string, plainHttpAccepted: boolean }}
 */
function redeemRequest(request, saved) {
    // Never what was sent: it may be someone's invite.
    const ok = isRecord(request, ['id', 'invite', 'plainHttpAccepted'], ['id', 'invite']) && isId(request.id) && saved(request.id)
        && isText(request.invite, MAX_LINK) && INVITE.test(request.invite) && (request.plainHttpAccepted === undefined || request.plainHttpAccepted === true);
    if (!ok) throw new Error('Expected a saved server, and an invite.');
    return { id: request.id, invite: request.invite, plainHttpAccepted: request.plainHttpAccepted === true };
}

/** An account's name as an admin gives it, or null for none. How long it may be is core's to say. */
const isNewName = (value) => value === null || (isText(value, 256) && value.length > 0);

/**
 * accounts:invite: a saved server, and the role and name of the account to invite.
 * @returns {{ id: string, role: 'user' | 'admin', name: string | null }}
 */
function inviteToMake(request, saved) {
    const ok = isRecord(request, ['id', 'role', 'name']) && isId(request.id) && saved(request.id) && ['user', 'admin'].includes(request.role) && isNewName(request.name);
    if (!ok) throw new Error('Expected a saved server, and who to invite.');
    return { id: request.id, role: request.role, name: request.name };
}

/** accounts:withdraw: a saved server, and one of its invites. */
function inviteToWithdraw(request, saved) {
    const ok = isRecord(request, ['id', 'invite']) && isId(request.id) && saved(request.id) && isServerId(request.invite);
    if (!ok) throw new Error('Expected a saved server, and an invite.');
    return { id: request.id, invite: request.invite };
}

/**
 * accounts:change: a saved server, one of its accounts, and what changes: one
 * or more of its name, its role and whether it's disabled.
 * @returns {{ id: string, account: string, changes: { name?: string | null, role?: 'user' | 'admin', disabled?: boolean } }}
 */
function accountToChange(request, saved) {
    const { id, account, changes } = isRecord(request, ['id', 'account', 'changes']) ? request : {};
    const given = (key) => Object.hasOwn(changes, key);
    const ok = isId(id) && saved(id) && isServerId(account) && isRecord(changes, ['name', 'role', 'disabled'], []) && Object.keys(changes).length > 0
        && (!given('name') || isNewName(changes.name)) && (!given('role') || ['user', 'admin'].includes(changes.role))
        && (!given('disabled') || typeof changes.disabled === 'boolean');
    if (!ok) throw new Error('Expected a saved server, and what changes of an account.');
    return { id, account, changes: Object.fromEntries(['name', 'role', 'disabled'].filter(given).map((key) => [key, changes[key]])) };
}

/** accounts:remove: a saved server, one of its accounts, and whether it's the one signed in here. */
function accountToRemove(request, saved) {
    const ok = isRecord(request, ['id', 'account', 'you']) && isId(request.id) && saved(request.id) && isServerId(request.account) && typeof request.you === 'boolean';
    if (!ok) throw new Error('Expected a saved server, and an account.');
    return { id: request.id, account: request.account, you: request.you };
}

/** account:copy-number: an account number, its 16 digits alone. */
function numberOf(number) {
    if (!isText(number, 16) || !NUMBER.test(number)) throw new Error('Expected an account number.');
    return number;
}

/**
 * engine:credential: an upload running there, or a direct send opening
 * (which operation is main's to check too), whose server wants a sign-in:
 * for its start (required), or because the last one has ended (expired), and
 * whether its server had taken its start (begun). Which server is main's to
 * say: a token goes nowhere but where main sent the upload.
 * @returns {{ id: string, operation: 'hosted.upload' | 'direct.send', reason: 'required' | 'expired', begun: boolean }}
 */
function credentialRequest(request) {
    const ok = isRecord(request, ['id', 'operation', 'reason', 'begun']) && isId(request.id) && ['hosted.upload', 'direct.send'].includes(request.operation)
        && ['required', 'expired'].includes(request.reason) && typeof request.begun === 'boolean';
    if (!ok) throw new Error('Expected what a sign-in is for.');
    return { id: request.id, operation: request.operation, reason: request.reason, begun: request.begun };
}

/** Why an account call failed: core's reason, its code, and how long to wait after too many attempts. */
const isAccountFailure = (value) => isRecord(value, ['message', 'code', 'retryAfterMs'], ['message', 'code']) && isText(value.message, MAX_TEXT)
    && (value.code === null || isCode(value.code)) && (value.retryAfterMs === undefined || isCount(value.retryAfterMs));

/** An account in a server's list. */
function listedAccount(value) {
    const ok = isRecord(value, ['id', 'role', 'name', 'disabled', 'you']) && isServerId(value.id) && isWho(value) && typeof value.disabled === 'boolean' && typeof value.you === 'boolean';
    if (!ok) throw new Error('Expected the answer to a call.');
    return { id: value.id, role: value.role, name: value.name, disabled: value.disabled, you: value.you };
}

/** An invite in a server's list: never its link. */
function listedInvite(value) {
    if (!isRecord(value, ['id', 'role', 'name', 'expiresAt']) || !isServerId(value.id) || !isWho(value) || !isCount(value.expiresAt)) throw new Error('Expected the answer to a call.');
    return { id: value.id, role: value.role, name: value.name, expiresAt: value.expiresAt };
}

/** A call that gives nothing. */
const nothing = (value) => {
    if (!isRecord(value, [])) throw new Error('Expected the answer to a call.');
    return {};
};

/** What each account call gives once it's done. */
const ACCOUNT_ANSWERS = Object.freeze({
    'sign-in': signInOf,
    'sign-out': nothing,
    redeem: (value) => {
        const { number, ...signIn } = isRecord(value, ['number', 'token', 'expiresAt', 'role', 'name']) ? value : {};
        return { number: numberOf(number), ...signInOf(signIn) };
    },
    accounts: (value) => {
        if (!isRecord(value, ['accounts', 'invites']) || !Array.isArray(value.accounts) || !Array.isArray(value.invites)) throw new Error('Expected the answer to a call.');
        return { accounts: value.accounts.map(listedAccount), invites: value.invites.map(listedInvite) };
    },
    invite: (value) => {
        const ok = isRecord(value, ['id', 'link', 'expiresAt']) && isServerId(value.id) && isWebLink(value.link, MAX_LINK) && INVITE.test(value.link) && isCount(value.expiresAt);
        if (!ok) throw new Error('Expected the answer to a call.');
        return { id: value.id, link: value.link, expiresAt: value.expiresAt };
    },
    withdraw: nothing,
    change: listedAccount,
    remove: nothing,
    session: (value) => {
        if (!isRecord(value, ['role', 'name', 'expiresAt']) || !isCount(value.expiresAt) || !isWho(value)) throw new Error('Expected the answer to a call.');
        return { role: value.role, name: value.name, expiresAt: value.expiresAt };
    },
    rotate: (value) => {
        const ok = isRecord(value, ['number', 'token', 'expiresAt']) && isText(value.number, 16) && NUMBER.test(value.number)
            && isText(value.token, 8_194) && TOKEN.test(value.token) && isCount(value.expiresAt);
        if (!ok) throw new Error('Expected the answer to a call.');
        return { number: value.number, token: value.token, expiresAt: value.expiresAt };
    },
});

/**
 * engine:answer: a server check's answer; a metadata read's (the list of
 * files, or why it couldn't be read); an account call's (what it gave, or why
 * it couldn't); a direct connect's (the files offered, or how it ended without
 * them); or a pause's, a resume's, a delete's or a quit's (core's
 * reason when it couldn't, or nothing).
 */
function answerOf(kind, value) {
    if (Object.hasOwn(ACCOUNT_ANSWERS, kind)) {
        if (!isAccountFailure(value)) return ACCOUNT_ANSWERS[kind](value);
        return { message: value.message, code: value.code, ...(value.retryAfterMs === undefined ? {} : { retryAfterMs: value.retryAfterMs }) };
    }
    if (kind === 'offer') {
        if (isRecord(value, ['files']) && isFiles(value.files)) return { files: value.files.map(({ name, size }) => ({ name, size })) };
        if (!['cancelled', 'error'].includes(value?.status)) throw new Error('Expected the answer to a call.');
        return outcomeOf(value, { direct: true });
    }
    const reason = isRecord(value, ['message'], []) && (value.message === undefined || isText(value.message, MAX_TEXT));
    let ok;
    if (kind === 'check') ok = isRecord(value, ['ok', 'baseUrl', 'serverVersion', 'serverInfo', 'dgup', 'dgdtp', 'code', 'message'], ['ok']) && typeof value.ok === 'boolean';
    else if (kind === 'metadata') ok = isFileList(value) || (reason && typeof value.message === 'string');
    else ok = reason;
    if (!ok) throw new Error('Expected the answer to a call.');
    if (kind === 'metadata' && value.files) {
        return { files: value.files.map(({ name, size }) => ({ name, size })), encrypted: value.encrypted };
    }
    return value;
}

// --- The file service's ---

/**
 * saved: where a download landed, for Show in Folder (a bundle saved as
 * files: its own folder, for Open Folder): its output, as main granted it,
 * and an absolute path.
 * @param {(output: string) => boolean} granted
 */
function savedOf(message, granted) {
    const ok = isRecord(message, ['type', 'output', 'path']) && message.type === 'saved' && isId(message.output) && granted(message.output)
        && isText(message.path, MAX_PATH) && !message.path.includes('\0') && path.isAbsolute(message.path);
    if (!ok) throw new Error('Expected where a download was saved.');
    return { output: message.output, path: message.path };
}

// --- Settings > Network ---

/** network:set-interface: an adapter's name, or null for any. Whether it's one the network service lists now is main's to check (network-host.js). */
function interfaceOf(request) {
    const { name } = isRecord(request, ['name']) ? request : {};
    if (name !== null && !(isText(name, MAX_INTERFACE_NAME) && name.length > 0)) throw new Error('Expected a network adapter\'s name, or none.');
    return name;
}

/** network:watch: whether Settings > Network is shown. */
function watchingOf(request) {
    if (!isRecord(request, ['on']) || typeof request.on !== 'boolean') throw new Error('Expected whether Settings > Network is shown.');
    return request.on;
}

module.exports = {
    UUID,
    LIFETIME_UNIT_MS,
    isId,
    isRecord,
    isText,
    pathList,
    handleOf,
    newUpload,
    filesToAdd,
    transfersOf,
    optionsOf,
    downloadOptionsOf,
    uploadOf,
    uploadsToStart,
    serverAddress,
    serverToAdd,
    savedServerOf,
    serverMoveOf,
    serverOptionsOf,
    linkOf,
    shownCodeOf,
    downloadLink,
    codeToConnect,
    nothingWith,
    offerOf,
    saveToOf,
    defaultFolderOf,
    failureOf,
    snapshotOf,
    shareOf,
    deadlineOf,
    outcomeOf,
    answerOf,
    signInOf,
    signInRequest,
    numberOf,
    redeemRequest,
    inviteToMake,
    inviteToWithdraw,
    accountToChange,
    accountToRemove,
    credentialRequest,
    savedOf,
    interfaceOf,
    watchingOf,
};
