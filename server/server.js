const LOG_LEVELS = { NONE: -1, ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };
const normalizeLogLevel = (value) => {
    const upper = String(value || '').trim().toUpperCase();
    return LOG_LEVELS[upper] !== undefined ? upper : 'INFO';
};
const rawLogLevel = process.env.LOG_LEVEL;
const LOG_LEVEL = normalizeLogLevel(rawLogLevel || 'INFO');
const LOG_LEVEL_NUM = LOG_LEVELS[LOG_LEVEL];

const shouldLog = (level) => {
    const normalized = normalizeLogLevel(level);
    return LOG_LEVELS[normalized] <= LOG_LEVEL_NUM;
};

const log = (level, message) => {
    const normalized = normalizeLogLevel(level);
    if (!shouldLog(normalized)) return;
    const prefix = `[${new Date().toISOString()}] [${normalized}]`;
    const out = `${prefix} ${message}`;
    if (normalized === 'ERROR') return console.error(out);
    if (normalized === 'WARN') return console.warn(out);
    if (normalized === 'INFO') return console.info(out);
    return console.debug(out);
};

/**
 * What kind of error this is, for a log line: its name and its system code, as
 * in " (Error, ENOENT)". Never its message or stack, which can hold a path, an
 * ID or part of a request.
 */
const describeError = (err) => {
    const parts = [];
    if (/^[A-Za-z]{1,40}$/.test(String(err?.name))) parts.push(err.name);
    if (/^[A-Z][A-Z0-9_]{1,40}$/.test(String(err?.code))) parts.push(err.code);
    return parts.length ? ` (${parts.join(', ')})` : '';
};

/**
 * An on/off setting's value: true or false in any case, its default when it's
 * unset or empty, or null for anything else, such as a typo.
 */
const readOnOff = (raw, defaultValue) => {
    const text = String(raw ?? '').trim().toLowerCase();
    if (text === '') return defaultValue;
    return text === 'true' ? true : (text === 'false' ? false : null);
};
const onOffError = (envName) => `Invalid ${envName} environment variable. It must be true or false.`;

const path = require('path');
const fs = require('fs');

// Everything the server keeps is in data/, one folder to map and back up. Its
// uploads are in data/uploads/, which default mode clears; the rest of data/
// is the server's own, never cleaned: the accounts file, with accounts on.
const dataDir = path.join(__dirname, 'data');

/**
 * How to use an admin invite's secret: at the server's address, where the Web
 * UI opens it, or with the Web UI off, in the desktop app's Redeem Invite.
 * The server doesn't know the address people use, so it gives the path.
 */
const openInvite = (secret, webUI) => (webUI
    ? `Open /invite#${secret} at this server's address`
    : `Paste /invite#${secret} into the desktop app's Redeem Invite`);

/**
 * `node server.js admin-invite`: prints an invite for a new admin, and exits.
 * The server can be running: they share the accounts file. What it prints is
 * the command's answer and not the server's log, so LOG_LEVEL doesn't apply.
 */
const runCommand = (command) => {
    const fail = (message) => {
        console.error(message);
        process.exit(1);
    };
    if (command !== 'admin-invite') return fail(`Unknown command: ${command}. The one command is admin-invite.`);
    const enabled = readOnOff(process.env.ENABLE_ACCOUNTS, false);
    if (enabled === null) return fail(onOffError('ENABLE_ACCOUNTS'));
    if (!enabled) return fail('Accounts are off. Set ENABLE_ACCOUNTS=true first.');
    const webUI = readOnOff(process.env.ENABLE_WEB_UI, true);
    if (webUI === null) return fail(onOffError('ENABLE_WEB_UI'));
    try {
        // `docker exec` runs this as root, and the server runs as the data
        // folder's owner. A file root made would be one the server can't write,
        // so this becomes that owner before it opens anything.
        if (process.getuid?.() === 0) {
            const { uid, gid } = fs.statSync(fs.existsSync(dataDir) ? dataDir : __dirname);
            process.setgroups([gid]);
            process.setgid(gid);
            process.setuid(uid);
        }
        const { ADMIN_INVITE_LIFETIME_MS, createAccounts } = require('./accounts');
        const accounts = createAccounts({ dataDir });
        const { secret } = accounts.makeInvite({ role: 'admin', lifetimeMs: ADMIN_INVITE_LIFETIME_MS });
        accounts.close();
        console.log(`${openInvite(secret, webUI)} to become an admin. It works once, within 24 hours.`);
        process.exit(0);
    } catch (err) {
        fail(err?.name === 'AccountsError' ? err.message : `Couldn't make the invite${describeError(err)}.`);
    }
};
if (process.argv[2] !== undefined) runCommand(process.argv[2]);

if (rawLogLevel && normalizeLogLevel(rawLogLevel) === 'INFO' && String(rawLogLevel).trim().toUpperCase() !== 'INFO') {
    log('warn', 'Invalid LOG_LEVEL value. Defaulting to INFO.');
}

// Node would print the error's stack, outside LOG_LEVEL. The server still stops.
const stopOnError = (err) => {
    log('error', `Dropgate Server stopped after an unexpected error${describeError(err)}.`);
    process.exit(1);
};
process.on('uncaughtException', stopOnError);
process.on('unhandledRejection', stopOnError);

log('info', 'Dropgate Server is starting...');
log('info', `Log level: ${LOG_LEVEL}`);

const { version } = require('./package.json');

// The protocol versions this server speaks, each on its own, which clients
// check before anything else: the same major works together, and a minor
// only adds to it. `version` is for display only.
const PROTOCOLS = Object.freeze({
    dgup: Object.freeze({ major: 4, minor: 0 }),
    dgdtp: Object.freeze({ major: 4, minor: 0 }),
});
const crypto = require('crypto');
const http = require('http');
const net = require('net');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const helmet = require('helmet').default;
const cors = require('cors');
const { createAccounts } = require('./accounts');
const { createCountKeys, createCounts, createTries } = require('./address-counts');
const { RENDEZVOUS_PATH, createRendezvous } = require('./rendezvous');
const { create: contentDisposition } = require('content-disposition');
const { QuickDB, MemoryDriver, SqliteDriver } = require('quick.db');
const { v4: uuidv4 } = require('uuid');

const port = process.env.SERVER_PORT || 52443;
const serverName = process.env.SERVER_NAME || 'Dropgate Server';
log('info', `Server Name: ${serverName}`);

/**
 * Read an on/off setting. Anything but true or false stops the server, so a typo can't quietly mean the default.
 * @param {string} envName - Name of the env var for error messages
 * @param {string|undefined} raw - Raw env var value
 * @param {boolean} defaultValue - Default if not set, or empty
 * @returns {boolean}
 */
const parseEnvOnOff = (envName, raw, defaultValue) => {
    const value = readOnOff(raw, defaultValue);
    if (value === null) {
        log('error', onOffError(envName));
        process.exit(1);
    }
    return value;
};

const enableWebUI = parseEnvOnOff('ENABLE_WEB_UI', process.env.ENABLE_WEB_UI, true);
const enableP2P = parseEnvOnOff('ENABLE_P2P', process.env.ENABLE_P2P, true);
const enableUpload = parseEnvOnOff('ENABLE_UPLOAD', process.env.ENABLE_UPLOAD, false);
if (!enableUpload && !enableP2P) {
    log('error', 'Both UPLOAD and P2P are disabled. Enable at least one.');
    process.exit(1);
};

log('info', `Upload Protocol Enabled: ${enableUpload}`);
log('info', `Peer-to-Peer (P2P) Enabled: ${enableP2P}`);
log('info', `Web UI Enabled: ${enableWebUI}`);

// With accounts on, uploading or starting a direct transfer is for the people
// an admin has invited. The settings below are read only with accounts on.
const enableAccounts = parseEnvOnOff('ENABLE_ACCOUNTS', process.env.ENABLE_ACCOUNTS, false);
log('info', `Accounts Enabled: ${enableAccounts}`);
let accountsWebAdmin = false;
let accountsSessionDays = 30;
if (enableAccounts) {
    accountsWebAdmin = parseEnvOnOff('ACCOUNTS_ENABLE_WEB_ADMIN', process.env.ACCOUNTS_ENABLE_WEB_ADMIN, true);
    log('info', `ACCOUNTS_ENABLE_WEB_ADMIN: ${accountsWebAdmin}`);

    // How long a sign-in lasts, in whole days.
    const sessionDaysRaw = (process.env.ACCOUNTS_SESSION_DAYS ?? '').trim();
    if (sessionDaysRaw !== '') {
        accountsSessionDays = Number(sessionDaysRaw);
        if (!/^\d{1,3}$/.test(sessionDaysRaw) || accountsSessionDays < 1 || accountsSessionDays > 365) {
            log('error', 'Invalid ACCOUNTS_SESSION_DAYS environment variable. It must be a whole number of days from 1 to 365.');
            process.exit(1);
        }
    }
    log('info', `ACCOUNTS_SESSION_DAYS: ${accountsSessionDays}`);
}

// Whether the Web UI has the Accounts view, where admins manage accounts.
const accountsView = enableAccounts && enableWebUI && accountsWebAdmin;

// Where Dropgate 3 mounted PeerJS, its direct transfers' signalling. Dropgate 4
// answers anything there with "update" (fromDropgate3, below).
const PEERJS_PATH = '/peerjs';

// ===== P2P (WebRTC) configuration exposed to clients via /api/info =====

const parseList = (raw) => {
    if (!raw) return [];
    return String(raw)
        .split(/[\s,]+/g)
        .map((s) => s.trim())
        .filter(Boolean);
};

/**
 * Parse an environment variable as a non-negative integer.
 * @param {string} envName - Name of the env var for error messages
 * @param {string|undefined} raw - Raw env var value
 * @param {number} defaultValue - Default if not set
 * @returns {number} Parsed integer value
 */
const parseEnvInt = (envName, raw, defaultValue) => {
    const value = raw !== undefined ? raw : defaultValue;
    const num = Number(value);
    if (isNaN(num) || num < 0 || !Number.isInteger(num)) {
        log('error', `Invalid ${envName} environment variable. It must be a non-negative integer.`);
        process.exit(1);
    }
    return num;
};

/**
 * Parse an environment variable as a non-negative number (allows decimals).
 * @param {string} envName - Name of the env var for error messages
 * @param {string|undefined} raw - Raw env var value
 * @param {number} defaultValue - Default if not set
 * @returns {number} Parsed numeric value
 */
const parseEnvNumber = (envName, raw, defaultValue) => {
    const value = raw !== undefined ? raw : defaultValue;
    const num = Number(value);
    if (isNaN(num) || num < 0) {
        log('error', `Invalid ${envName} environment variable. It must be a non-negative number.`);
        process.exit(1);
    }
    return num;
};

// ===== Direct transfer's settings =====
// Each stops the server with a clear error when it's set wrong, as nothing
// about direct transfer should quietly differ from what the operator meant.

/** Stops the server, saying why its settings can't be used. */
const refuseSetting = (message) => {
    log('error', message);
    process.exit(1);
};

/**
 * A STUN server's address (RFC 7064): `stun:` or `stuns:`, then a host (a
 * name, an IPv4 address or an IPv6 one in brackets) and an optional port.
 */
const isStunUrl = (url) => {
    const match = /^stuns?:(\[[^\]]*\]|[^:[\]]+)(?::(\d{1,5}))?$/i.exec(url);
    if (!match) return false;
    const [, host, port] = match;
    if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return false;
    if (host.startsWith('[')) return net.isIPv6(host.slice(1, -1));
    const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
    return host.length <= 253 && host.split('.').every((part) => label.test(part));
};

/**
 * The STUN servers offered to browsers: Cloudflare's by default, so direct
 * transfers work out of the box; none with `none`; else a list of STUN
 * addresses, separated by commas or spaces. An empty value no longer falls
 * back to Cloudflare's, and TURN isn't supported.
 */
const parseStunServers = (raw) => {
    if (raw === undefined) return ['stun:stun.cloudflare.com:3478'];
    if (raw.trim().toLowerCase() === 'none') return [];
    const urls = parseList(raw);
    if (urls.length === 0) {
        refuseSetting('P2P_STUN_SERVERS is empty. Set it to none for no STUN server, or remove it to use Cloudflare\'s.');
    }
    for (const url of urls) {
        if (/^turns?:/i.test(url)) {
            refuseSetting(`P2P_STUN_SERVERS lists a TURN server (${url}). List only STUN servers.`);
        }
        if (!isStunUrl(url)) {
            refuseSetting(`P2P_STUN_SERVERS lists ${JSON.stringify(url)}, which isn't a STUN address such as stun:stun.example.com:3478.`);
        }
    }
    return urls;
};

const p2pStunUrls = enableP2P ? parseStunServers(process.env.P2P_STUN_SERVERS) : [];
const p2pIceServers = p2pStunUrls.length ? [{ urls: p2pStunUrls }] : [];

// How many letters a code's locator has: 576 codes can be waiting at once with
// 2, 13,824 with 3. A code is always four letters and four digits.
let p2pLocatorLetters = 2;
if (enableP2P && process.env.P2P_LOCATOR_LETTERS !== undefined) {
    p2pLocatorLetters = Number(process.env.P2P_LOCATOR_LETTERS.trim());
    if (!['2', '3'].includes(process.env.P2P_LOCATOR_LETTERS.trim())) {
        refuseSetting('Invalid P2P_LOCATOR_LETTERS environment variable. It must be 2 (576 codes at once) or 3 (13,824).');
    }
}

// The most unused codes one address can hold at once; 0 turns codes off, and
// direct transfers go by link only.
let p2pMaxCodesPerIp = 5;
if (enableP2P && process.env.P2P_MAX_CODES_PER_IP !== undefined) {
    const raw = process.env.P2P_MAX_CODES_PER_IP.trim();
    p2pMaxCodesPerIp = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(p2pMaxCodesPerIp)) {
        refuseSetting('Invalid P2P_MAX_CODES_PER_IP environment variable. It must be a whole number, or 0 to turn codes off.');
    }
}

// Dropgate 3's setting for PeerJS's debug output, which was never on in its
// builds. Dropgate 4 has no PeerJS, so it's ignored, with one warning.
if (process.env.PEERJS_DEBUG !== undefined) {
    log('warn', 'PEERJS_DEBUG was removed in Dropgate 4 and is ignored.');
}

const uploadEnableE2EE = enableUpload && parseEnvOnOff('UPLOAD_ENABLE_E2EE', process.env.UPLOAD_ENABLE_E2EE, true);
if (enableUpload) log('info', `Upload End-to-End Encryption (E2EE) Enabled: ${uploadEnableE2EE}`);

// The server can't tell whether a TLS proxy is in front of it, so it says this
// whenever a browser's page would encrypt: one opened over plain HTTP from
// another machine still does, but shows a warning first.
if (uploadEnableE2EE || enableP2P) {
    log('warn', 'Plain HTTP: browsers on other machines will show a warning. Serve it over HTTPS.');
}

if (enableP2P) {
    log('info', `P2P_STUN_SERVERS: ${p2pStunUrls.length ? p2pStunUrls.join(', ') : 'none'}`);
    log('info', `P2P_LOCATOR_LETTERS: ${p2pLocatorLetters} (${(24 ** p2pLocatorLetters).toLocaleString('en-US')} codes at once)`);
    log('info', `P2P_MAX_CODES_PER_IP: ${p2pMaxCodesPerIp === 0 ? '0 (codes off)' : p2pMaxCodesPerIp}`);
}

const app = express();
// The HTTP server is made here so the rendezvous can take its WebSocket
// upgrades on the same port.
// Node would refuse a request with no Host by itself, without waiting its turn.
const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    // Before anything can answer, Express's own middleware included.
    closeAfterLongBody(req, res);
    inTurn(req, res, () => {
        if (req.httpVersion === '1.1' && req.headers.host === undefined) return res.writeHead(400, { Connection: 'close' }).end();
        return app(req, res, (err) => noRouteAnswered(err, res));
    });
});
// Node would answer an Expect it doesn't know the same way, and read all of the body.
server.on('checkExpectation', (req, res) => inTurn(req, res, () => res.writeHead(417, { Connection: 'close' }).end()));

const MIB = 1024 * 1024;

// No request makes the server read a body of any length. A client still sending
// one when its connection closes can lose the answer, so a body no longer than
// the longest a client of ours sends (a chunk, or an upload's start) is read,
// and dropped if the request is refused. A longer one, or one that doesn't say
// its length, has its connection closed with the answer.
const MAX_JSON_BYTES = MIB;
// An upload's start carries its sealed file list, up to 1 MiB before base64url.
const MAX_START_BYTES = 2 * MIB;
const closeAfterLongBody = (req, res) => {
    const declared = req.headers['content-length'];
    const longest = Math.max(uploadChunkSizeBytes + CHUNK_TAG_BYTES, MAX_START_BYTES);
    const hasBody = declared !== undefined || req.headers['transfer-encoding'] !== undefined;
    if (hasBody && !(Number(declared) <= longest)) res.setHeader('Connection', 'close');
};

// The most requests that may wait on one connection for the one before them.
const MAX_WAITING_REQUESTS = 10;
/** How many requests wait on each connection that has had any. */
const waitingRequests = new WeakMap();
/**
 * Runs `answer` once every earlier request on its connection has been answered,
 * so a connection has one request worked on at a time. Those still waiting when
 * it closes are dropped. One more than may wait closes it.
 */
const inTurn = (req, res, answer) => {
    // Node gives an answer its connection's socket when its turn comes.
    if (res.socket) return answer();
    const { socket } = req;
    const waiting = waitingRequests.get(socket) ?? 0;
    if (waiting >= MAX_WAITING_REQUESTS) return socket.destroy();
    waitingRequests.set(socket, waiting + 1);
    res.once('socket', () => {
        waitingRequests.set(socket, waitingRequests.get(socket) - 1);
        process.nextTick(() => { if (socket.writable) answer(); });
    });
    return undefined;
};

/**
 * The answer when no route or handler gave one: to a target with no path, which
 * Express runs nothing for, or when the last handler itself failed. Express's
 * own would read all of the body first, and print an error's stack.
 */
const noRouteAnswered = (err, res) => {
    if (err) log('error', `Unexpected error while answering a request${describeError(err)}.`);
    if (res.headersSent) return res.socket?.destroy();
    return res.writeHead(err ? 500 : 404, { 'Content-Security-Policy': "default-src 'none'", 'X-Content-Type-Options': 'nosniff' }).end();
};

const uploadDir = path.join(dataDir, 'uploads');
const tmpDir = path.join(uploadDir, 'tmp');
// Stored uploads, in Dropgate 4's format.
const objectsDir = path.join(uploadDir, 'objects');
// Says which version's layout uploads/ holds, so a later version can tell.
const storageMarker = path.join(uploadDir, 'dropgate-storage.json');
const STORAGE_FORMAT = 4;

// Sizes count in 1024s: a MB is 1024 × 1024 bytes, and a GB 1024 MB.
const GIB = 1024 * MIB;

const cleanupDir = (dirPath) => {
    if (fs.existsSync(dirPath)) {
        log('info', `Cleaning directory: ${dirPath}`);
        const files = fs.readdirSync(dirPath);
        for (const file of files) {
            fs.rmSync(path.join(dirPath, file), { recursive: true, force: true });
        }
    }
};

const createDirIfNotExists = (dir) => {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
};

// Storage used is the uploads stored, in objects/, and the space reserved for
// those in progress. So uploads in progress (tmp/, counted by their
// reservations), the database and the format marker don't count.
const getStoredSize = () => {
    let size = 0;
    for (const file of fs.readdirSync(objectsDir)) size += fs.statSync(path.join(objectsDir, file)).size;
    return size;
};

// What a persistent Dropgate 3 server left in uploads/: its two databases, with
// SQLite's own files beside them, and its stored files, named by their IDs.
// Dropgate 4 can't serve any of it, and its links stopped working when 4 started.
const V3_DATABASES = ['file-database.sqlite', 'bundle-database.sqlite'];
const SQLITE_SIDE_FILES = ['', '-wal', '-shm', '-journal'];
const V3_FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Delete exactly Dropgate 3's layout in uploads/, and nothing else there.
 * Says how many uploads went, and whether anything did; never which.
 */
const removeV3Leftovers = () => {
    let uploads = 0;
    let removed = false;
    for (const entry of fs.readdirSync(uploadDir, { withFileTypes: true })) {
        if (entry.isFile() && V3_FILE_NAME.test(entry.name)) {
            fs.rmSync(path.join(uploadDir, entry.name), { force: true });
            uploads++;
            removed = true;
        }
    }
    for (const database of V3_DATABASES) {
        for (const suffix of SQLITE_SIDE_FILES) {
            const file = path.join(uploadDir, 'db', database + suffix);
            if (fs.existsSync(file) && fs.statSync(file).isFile()) {
                fs.rmSync(file, { force: true });
                removed = true;
            }
        }
    }
    return { uploads, removed };
};

// Opened before the uploads' folders are cleared or made, so a data folder that
// can't be written stops the server here, saying so, with nothing changed.
let accounts = null;
if (enableAccounts) {
    try {
        accounts = createAccounts({ dataDir, log, sessionDays: accountsSessionDays });
    } catch (err) {
        if (err?.name !== 'AccountsError') throw err;
        refuseSetting(err.message);
    }
}

let preserveUploads = false;
let maxFileSizeMB = 0;
let maxStorageGB = 0;
let maxFileLifetimeHours = 0;
let MAX_FILE_SIZE_BYTES = Infinity;
let MAX_STORAGE_BYTES = Infinity;
let MAX_FILE_LIFETIME_MS = Infinity;
let maxFileDownloads = 1;
let uploadChunkSizeBytes = 5 * 1024 * 1024;
let maxPauseMinutes = 60;
let maxUploadsPerAddress = 5;
let currentDiskUsage = 0;
// Dropgate 4's stored uploads' records, by ID.
let objectDatabase = null;
const OBJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The stored uploads whose file has gone but whose record couldn't be deleted,
// by ID. Each has an empty file, named by its ID and this, so a restart knows.
const REMOVED_SUFFIX = '.removed';
const partlyRemoved = new Set();
// Dropgate 4's uploads in progress, by upload ID, in memory only: what each
// will be, the chunks the server holds with their digests, its deadline, and
// its address's count key (below). Nothing in one says who sent it.
let v4Uploads = null;
// How many uploads each address has in progress, by the address's count key
// (address-counts.js). The address goes no further than its request.
const uploadCountKeyOf = createCountKeys();
const uploadsByAddress = createCounts();
// A finished upload's answer, by upload ID, kept a few minutes so that
// finishing again gets the same answer.
let v4Finished = null;
// Dropgate 4's download leases, by lease ID, and each stored upload's open
// leases, in memory only. A lease says which upload it's for and how far it
// has got, never who holds it, and none survives a restart.
let v4Leases = null;
let v4LeasesByObject = null;

// Security: Mutex for atomic quota checking (prevents TOCTOU race condition)
let quotaLock = Promise.resolve();
const acquireQuotaLock = () => {
    let release;
    const acquire = new Promise(resolve => { release = resolve; });
    const previousLock = quotaLock;
    quotaLock = acquire;
    return previousLock.then(() => release);
};

// The space held for the uploads in progress.
const reservedBytes = () => {
    let total = 0;
    v4Uploads.forEach((u) => { total += u.size; });
    return total;
};

// Security: Limits to prevent DoS attacks
const MAX_CHUNKS = 100000; // Maximum chunks per upload (~500GB at 5MB chunks)
// An upload's chunk requests on their way at once, at most; one more is 429 with a Retry-After of this many seconds.
const MAX_CHUNKS_AT_ONCE = 4;
// How much of a chunk is held for the disk before its request is paused.
const CHUNK_WRITE_BUFFER = 1024 * 1024;
const CHUNKS_BUSY_RETRY_SECONDS = 1;
const MAX_BUNDLE_FILES = 1000; // Maximum files per upload

if (enableUpload) {
    preserveUploads = parseEnvOnOff('UPLOAD_PRESERVE_UPLOADS', process.env.UPLOAD_PRESERVE_UPLOADS, false);
    log('info', `UPLOAD_PRESERVE_UPLOADS: ${preserveUploads}`);

    maxFileSizeMB = parseEnvInt('UPLOAD_MAX_FILE_SIZE_MB', process.env.UPLOAD_MAX_FILE_SIZE_MB, 100);
    MAX_FILE_SIZE_BYTES = maxFileSizeMB === 0 ? Infinity : maxFileSizeMB * MIB;
    log('info', `UPLOAD_MAX_FILE_SIZE_MB: ${maxFileSizeMB} MB`);
    if (maxFileSizeMB === 0) {
        log('warn', 'UPLOAD_MAX_FILE_SIZE_MB is set to 0! Files of any size can be uploaded.');
    }

    // Dropgate 4 removed per-file limits: a bundle is one upload, and the limit
    // applies to all of it. A server set to per-file would allow less than its
    // operator meant, so it doesn't start. This check goes in a later version.
    const bundleSizeModeRaw = process.env.UPLOAD_BUNDLE_SIZE_MODE;
    if (bundleSizeModeRaw !== undefined) {
        if (bundleSizeModeRaw.trim().toLowerCase() === 'per-file') {
            log('error', 'UPLOAD_BUNDLE_SIZE_MODE was removed in Dropgate 4. UPLOAD_MAX_FILE_SIZE_MB now limits the whole upload. Remove UPLOAD_BUNDLE_SIZE_MODE to start the server.');
            process.exit(1);
        }
        log('warn', 'UPLOAD_BUNDLE_SIZE_MODE was removed in Dropgate 4 and is ignored. UPLOAD_MAX_FILE_SIZE_MB limits the whole upload.');
    }

    maxStorageGB = parseEnvNumber('UPLOAD_MAX_STORAGE_GB', process.env.UPLOAD_MAX_STORAGE_GB, 10);
    MAX_STORAGE_BYTES = maxStorageGB === 0 ? Infinity : maxStorageGB * GIB;
    log('info', `UPLOAD_MAX_STORAGE_GB: ${maxStorageGB} GB`);
    if (maxStorageGB === 0) {
        log('warn', 'UPLOAD_MAX_STORAGE_GB is set to 0! Uploads can fill the disk.');
    }

    if (maxFileSizeMB > (maxStorageGB * 1024) && maxStorageGB !== 0) {
        log('warn', 'UPLOAD_MAX_FILE_SIZE_MB is larger than UPLOAD_MAX_STORAGE_GB! Uploads over the storage limit are refused.');
    }

    maxFileLifetimeHours = parseEnvNumber('UPLOAD_MAX_FILE_LIFETIME_HOURS', process.env.UPLOAD_MAX_FILE_LIFETIME_HOURS, 24);
    MAX_FILE_LIFETIME_MS = maxFileLifetimeHours === 0 ? Infinity : maxFileLifetimeHours * 60 * 60 * 1000;
    log('info', `UPLOAD_MAX_FILE_LIFETIME_HOURS: ${maxFileLifetimeHours} hours`);
    if (maxFileLifetimeHours === 0) {
        log('warn', 'UPLOAD_MAX_FILE_LIFETIME_HOURS is set to 0! Files will never expire.');
    }

    maxFileDownloads = parseEnvInt('UPLOAD_MAX_FILE_DOWNLOADS', process.env.UPLOAD_MAX_FILE_DOWNLOADS, 1);
    log('info', `UPLOAD_MAX_FILE_DOWNLOADS: ${maxFileDownloads}`);
    if (maxFileDownloads === 0) {
        log('warn', 'UPLOAD_MAX_FILE_DOWNLOADS is set to 0! Files can be downloaded unlimited times.');
    }

    uploadChunkSizeBytes = parseEnvInt('UPLOAD_CHUNK_SIZE_BYTES', process.env.UPLOAD_CHUNK_SIZE_BYTES, 5 * 1024 * 1024);
    if (uploadChunkSizeBytes < 65536) {
        log('error', 'UPLOAD_CHUNK_SIZE_BYTES must be at least 65536 (64 KB).');
        process.exit(1);
    }
    // The most an upload's object can say it uses.
    if (uploadChunkSizeBytes > 64 * MIB) {
        log('error', 'UPLOAD_CHUNK_SIZE_BYTES must be at most 67108864 (64 MB).');
        process.exit(1);
    }
    log('info', `UPLOAD_CHUNK_SIZE_BYTES: ${uploadChunkSizeBytes} bytes (${(uploadChunkSizeBytes / MIB).toFixed(2)} MB)`);

    // How long a paused upload is kept, in whole minutes: 1 to 1440 (a day), or 0 to turn pausing off.
    const maxPauseMinutesRaw = process.env.UPLOAD_MAX_PAUSE_MINUTES;
    if (maxPauseMinutesRaw !== undefined) {
        const text = maxPauseMinutesRaw.trim();
        if (!/^\d{1,4}$/.test(text) || Number(text) > 1440) {
            log('error', 'Invalid UPLOAD_MAX_PAUSE_MINUTES environment variable. It must be a whole number of minutes from 1 to 1440, or 0 to turn pausing off.');
            process.exit(1);
        }
        maxPauseMinutes = Number(text);
    }
    log('info', `UPLOAD_MAX_PAUSE_MINUTES: ${maxPauseMinutes === 0 ? '0 (pausing is off)' : `${maxPauseMinutes} minutes`}`);

    // The most uploads in progress, paused ones included, one address can have at once; 0 for no limit.
    const maxInProgressRaw = process.env.UPLOAD_MAX_IN_PROGRESS_PER_IP;
    if (maxInProgressRaw !== undefined) {
        const text = maxInProgressRaw.trim();
        if (!/^\d{1,6}$/.test(text)) {
            log('error', 'Invalid UPLOAD_MAX_IN_PROGRESS_PER_IP environment variable. It must be a whole number, or 0 for no limit.');
            process.exit(1);
        }
        maxUploadsPerAddress = Number(text);
    }
    log('info', `UPLOAD_MAX_IN_PROGRESS_PER_IP: ${maxUploadsPerAddress === 0 ? '0 (no limit)' : maxUploadsPerAddress}`);
    if (maxUploadsPerAddress === 0) {
        log('warn', 'UPLOAD_MAX_IN_PROGRESS_PER_IP is set to 0! One address can start any number of uploads.');
    }

    if (!preserveUploads) {
        log('info', 'Clearing any existing uploads on startup...');
        cleanupDir(uploadDir);
    }
    log('info', 'Clearing any uploads left in progress...');
    cleanupDir(tmpDir);

    createDirIfNotExists(uploadDir);
    createDirIfNotExists(tmpDir);
    createDirIfNotExists(objectsDir);
    if (preserveUploads) {
        createDirIfNotExists(path.join(uploadDir, 'db'));
        // Default mode has just cleared them with everything else.
        const leftovers = removeV3Leftovers();
        if (leftovers.removed) {
            log('info', `Removed ${leftovers.uploads} ${leftovers.uploads === 1 ? 'upload' : 'uploads'} left by Dropgate 3. Dropgate 4 can't serve them, and their links stopped working when it started.`);
        }
    }
    fs.writeFileSync(storageMarker, `${JSON.stringify({ format: STORAGE_FORMAT })}\n`);

    for (const file of fs.readdirSync(objectsDir)) {
        const id = file.endsWith(REMOVED_SUFFIX) ? file.slice(0, -REMOVED_SUFFIX.length) : '';
        if (OBJECT_ID.test(id)) partlyRemoved.add(id);
    }

    currentDiskUsage = getStoredSize();
    // Sync every 5 minutes in case of discrepancies. If it can't be read, the figure stays as it was until the next time.
    setInterval(() => {
        try {
            currentDiskUsage = getStoredSize();
        } catch (err) {
            log('error', `Couldn't check the storage used${describeError(err)}. Trying again in 5 minutes.`);
        }
    }, 300000);
    if (maxStorageGB !== 0) {
        log('info', `Current server capacity: ${(currentDiskUsage / GIB).toFixed(2)} GB / ${maxStorageGB} GB`);
    }

    if (preserveUploads) {
        const driver = new SqliteDriver(path.join(uploadDir, 'db', 'objects.sqlite'));
        // SQLite leaves a deleted record's bytes in the file until something
        // overwrites them. This writes zeros over them as it deletes, so an
        // upload that's gone leaves nothing behind.
        driver.database.pragma('secure_delete = ON');
        objectDatabase = new QuickDB({ driver });
    } else {
        objectDatabase = new QuickDB({ driver: new MemoryDriver() });
    }
    v4Uploads = new Map();
    v4Finished = new Map();
    v4Leases = new Map();
    v4LeasesByObject = new Map();
    log('info', `File database is ready. (${preserveUploads ? 'persistent' : 'in-memory'})`);
} else {
    log('info', 'Upload protocol disabled. Cleaning up upload directory...');
    cleanupDir(uploadDir);
}
createDirIfNotExists(dataDir);
log('info', 'Configuring server endpoints and middleware...');

// How many reverse proxies in front of the server add the client's address to
// X-Forwarded-For, so their last that many hops are believed: none unless the
// operator says so, and then the client's address is the socket's. A server
// reached directly that believed the header would let each client name its
// own address, for the rate limiter and every count by address.
const parseTrustProxy = (raw) => {
    const text = raw === undefined ? '' : raw.trim().toLowerCase();
    if (text === '' || text === 'false' || text === '0') return 0;
    if (text === 'true') return 1;
    if (/^\d{1,3}$/.test(text)) return Number(text);
    return refuseSetting('Invalid TRUST_PROXY environment variable. It must be the number of reverse proxies in front of the server, true for 1, or false for none.');
};
const trustProxyHops = parseTrustProxy(process.env.TRUST_PROXY);
log('info', `TRUST_PROXY: ${trustProxyHops === 0
    ? '0 (no reverse proxy)'
    : `${trustProxyHops} (behind ${trustProxyHops === 1 ? 'one reverse proxy' : `${trustProxyHops} reverse proxies`})`}`);
app.set('trust proxy', trustProxyHops === 0 ? false : trustProxyHops);
app.disable('x-powered-by');

// Templating
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Every answer's security headers come first, so the ones given before any
// route below (Dropgate 3's paths) carry them too.
app.use((req, res, next) => {
    res.locals.nonce = crypto.randomBytes(16).toString('base64');
    next();
});

// Use Helmet for security headers, but leave HSTS to the reverse proxy.
app.use(
    helmet({
        hsts: false, // HSTS should be handled by the reverse proxy
        crossOriginOpenerPolicy: { policy: 'same-origin' },
        crossOriginResourcePolicy: { policy: 'same-origin' },
        contentSecurityPolicy: {
            directives: {
                ...helmet.contentSecurityPolicy.getDefaultDirectives(),
                'upgrade-insecure-requests': null, // This should also be managed by the proxy
                'script-src': ["'self'", (req, res) => `'nonce-${res.locals.nonce}'`],
                'style-src': ["'self'", "'unsafe-inline'"], // Required for inline style attributes
                'connect-src': ["'self'"],
                'frame-src': ["'self'"],
                'worker-src': ["'self'", 'blob:'],
                'child-src': ["'self'", 'blob:'],
                'base-uri': ["'self'"],
                'form-action': ["'self'"],
                'object-src': ["'none'"],
                'frame-ancestors': ["'self'"],
                'font-src': ["'self'"],
                'media-src': ["'none'"],
            },
        },
        permittedCrossDomainPolicies: { permittedPolicies: 'none' }, // Block Flash/PDF cross-domain access
    })
);

// Disable unnecessary browser features via Permissions-Policy.
app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=(), autoplay=(), fullscreen=(self)');
    next();
});

// The API answers any origin: the desktop app and other integrators call it
// from their own, and no cookie is ever set or sent, so there's nothing for
// another site to borrow. It allows the headers Dropgate's requests send, and
// lets a script read the ones its answers carry. Pages get no CORS headers.
const API_CORS = {
    allowedHeaders: ['Content-Type', 'Content-Digest', 'Range', 'If-Range', 'Authorization', 'Dropgate-Upload', 'Dropgate-Lease', 'Dropgate-Manage-Token', 'Dropgate-Account', 'Dropgate-Invite'],
    exposedHeaders: ['ETag', 'Content-Range', 'Accept-Ranges', 'Retry-After', 'Content-Length', 'Dropgate-Lease'],
};
app.use('/api', cors(API_CORS));

// No answer under it is cached, one given before a body is read or by the rate
// limiter included.
app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
});

// Dropgate 3's API paths. A Dropgate 3 client stops before them, at /api/info,
// which says this server speaks version 4; anything that asks anyway is told
// to update, whatever it sent, before any body is read.
const fromDropgate3 = (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(410).json({ code: 'VERSION_UNSUPPORTED', error: 'This server runs Dropgate 4. Update the app to use it.' });
};
app.use('/upload', cors(API_CORS));
app.use('/upload', fromDropgate3);
// Dropgate 3's direct transfers signalled through PeerJS here. Dropgate 4 has
// no PeerJS: its rendezvous is its own (rendezvous.js). A WebSocket opened here
// is told the same, below.
app.use(PEERJS_PATH, cors(API_CORS));
app.use(PEERJS_PATH, fromDropgate3);
app.use('/api/file', fromDropgate3);
app.use('/api/bundle', fromDropgate3);

/**
 * Reads a request's JSON body, up to `limit` bytes: only on the routes that take
 * one, after the rate limiter and the sign-in check. Express's parser reads the
 * whole of a body over its limit before it says so, so a longer one is refused
 * here: at once if it says its length, or else as soon as it's past the limit.
 */
const readJson = (limit) => {
    const parse = express.json({ limit });
    return (req, res, next) => {
        if (!req.is('json')) return next();
        let read = 0;
        let answered = false;
        const done = (err) => {
            if (answered) return;
            answered = true;
            next(err);
        };
        const tooLong = () => done(Object.assign(new Error('The body is too long.'), { status: 413, expose: true }));
        // Counted until the request is answered: a compressed body can end before what's sent does.
        const count = (part) => {
            read += part.length;
            if (read <= limit) return;
            // Unpiped too, or the unzipper would start it again.
            req.unpipe();
            req.pause();
            tooLong();
        };
        const declared = req.get('Content-Length');
        if (Number(declared) > limit) return tooLong();
        if (declared === undefined) req.on('data', count);
        return parse(req, res, done);
    };
};
const jsonBody = readJson(MAX_JSON_BYTES);
const uploadStartBody = readJson(MAX_START_BYTES);

// Static assets (after Helmet so headers apply)
app.use(express.static(path.join(__dirname, 'public')));

// The Accounts view's script isn't in public/, so that with the view off it's
// as missing as the view is from the home page.
if (accountsView) {
    app.get('/js/accounts-view.js', (_req, res) => res.sendFile('accounts-view.js', { root: path.join(__dirname, 'views', 'scripts') }));
}

// Helper to serve vendor files
const serveVendorFile = (filePath, contentType) => (req, res) => {
    try {
        const p = path.join(__dirname, 'node_modules', filePath);
        if (!fs.existsSync(p)) return res.status(404).end();
        res.setHeader('Content-Type', contentType);
        res.sendFile(p);
    } catch {
        res.status(404).end();
    }
};

// Vendor files
app.get('/vendor/bootstrap/bootstrap.min.css', serveVendorFile('bootstrap/dist/css/bootstrap.min.css', 'text/css; charset=utf-8'));
app.get('/vendor/bootstrap/bootstrap.min.js', serveVendorFile('bootstrap/dist/js/bootstrap.min.js', 'application/javascript; charset=utf-8'));
app.get('/vendor/streamsaver/streamsaver.js', serveVendorFile('streamsaver/StreamSaver.js', 'application/javascript; charset=utf-8'));
app.get('/vendor/streamsaver/mitm.html', (req, res) => res.render('pages/mitm'));
app.get('/vendor/streamsaver/sw.js', serveVendorFile('streamsaver/sw.js', 'application/javascript; charset=utf-8'));
// Any other request under StreamSaver's folder is a download address that only
// its service worker answers, which a browser has sent here instead: Firefox's
// own Resume does, once the page's stream has gone. Answering it with a page
// would have the browser save that page as the file, marked complete, so the
// connection is dropped, and the browser marks the download failed.
app.use('/vendor/streamsaver/', (req) => req.socket.destroy());
app.get('/vendor/qr-code-styling/qr-code-styling.js', serveVendorFile('qr-code-styling/lib/qr-code-styling.js', 'application/javascript; charset=utf-8'));
app.get('/vendor/material-icons/round.css', serveVendorFile('material-icons/iconfont/round.css', 'text/css; charset=utf-8'));
app.get('/vendor/material-icons/material-icons-round.woff2', serveVendorFile('material-icons/iconfont/material-icons-round.woff2', 'font/woff2'));
app.get('/vendor/material-icons/material-icons-round.woff', serveVendorFile('material-icons/iconfont/material-icons-round.woff', 'font/woff'));

const rateLimitWindowMs = process.env.RATE_LIMIT_WINDOW_MS ? process.env.RATE_LIMIT_WINDOW_MS : 60000;
const rateLimitMaxRequests = process.env.RATE_LIMIT_MAX_REQUESTS ? process.env.RATE_LIMIT_MAX_REQUESTS : 25;
if (isNaN(rateLimitWindowMs) || rateLimitWindowMs < 0 || !Number.isInteger(Number(rateLimitWindowMs))) {
    log('error', 'Invalid RATE_LIMIT_WINDOW_MS environment variable. It must be a non-negative integer.');
    process.exit(1);
}
if (isNaN(rateLimitMaxRequests) || rateLimitMaxRequests < 0 || !Number.isInteger(Number(rateLimitMaxRequests))) {
    log('error', 'Invalid RATE_LIMIT_MAX_REQUESTS environment variable. It must be a non-negative integer.');
    process.exit(1);
}

if (Number(rateLimitMaxRequests) === 0) {
    log('warn', 'RATE_LIMIT_MAX_REQUESTS is set to 0! Rate limiting is disabled.');
}

if (Number(rateLimitWindowMs) === 0) {
    log('warn', 'RATE_LIMIT_WINDOW_MS is set to 0! Rate limiting is disabled.');
}

log('info', `RATE_LIMIT_WINDOW_MS: ${rateLimitWindowMs} ms`);
log('info', `RATE_LIMIT_MAX_REQUESTS: ${rateLimitMaxRequests} requests`);
let limiter = (_req, _res, next) => next();
if (Number(rateLimitMaxRequests) > 0 && Number(rateLimitWindowMs) > 0) {
    limiter = rateLimit({
        windowMs: Number(rateLimitWindowMs),
        max: Number(rateLimitMaxRequests),
        standardHeaders: true,
        legacyHeaders: false,
        // The limiter's own checks, such as a reverse proxy sending a client
        // address it can't read, go through LOG_LEVEL by their code only: their
        // messages can quote the address.
        logger: {
            warn: (err) => log('warn', `The rate limiter reported a problem with the server's setup${describeError(err)}.`),
            // The first request came with X-Forwarded-For, which TRUST_PROXY=0 doesn't believe: most likely a
            // reverse proxy the operator hasn't set it for.
            error: (err) => {
                if (err?.code === 'ERR_ERL_UNEXPECTED_X_FORWARDED_FOR') {
                    return log('warn', 'A request came with X-Forwarded-For, but TRUST_PROXY is 0. Behind a reverse proxy, set TRUST_PROXY=1, or every client shares one address for the limits.');
                }
                // A connection has no address once its client has gone, which says nothing about the setup.
                if (err?.code === 'ERR_ERL_UNDEFINED_IP_ADDRESS') return log('debug', 'A request had no client address. The client had probably left.');
                return log('error', `The rate limiter reported a problem with the server's setup${describeError(err)}.`);
            },
        },
        handler: (_req, res) => {
            log('warn', 'Rate limit triggered. Request blocked.');
            res.status(429).json({ code: 'RATE_LIMITED', error: 'Too many requests. Try again later.' });
        },
    });
}

const apiRouter = express.Router();
// Dropgate 4's routes.
const v4Router = express.Router();

// Express hands a router's error on without the path the router is mounted
// at, so each router notes the route's pattern (never the request's path,
// which can hold an ID) for the last handler's log line.
const noteRoute = (err, req, res, next) => {
    if (req.route?.path && !res.locals.failedRoute) res.locals.failedRoute = `${req.method} ${req.baseUrl}${req.route.path}`;
    next(err);
};

/** Whether an upload has had every download it may have. */
const isUsedUp = (record) => record.maxDownloads > 0 && (record.downloadCount || 0) >= record.maxDownloads;

// An upload is gone the moment it expires or is used up: every route answers as
// if it had never existed. The sweep removes an expired one's bytes later, and
// those of a used-up one that couldn't be removed at once.
const isLive = (record) => Boolean(record) && !(record.expiresAt && record.expiresAt <= Date.now()) && !isUsedUp(record);

// ===== Dropgate 4's uploads =====
// One upload is one object, a file or a bundle alike: started, sent in chunks
// that can be sent again, then finished. Every route after the start names the
// upload in the Dropgate-Upload header, never in its URL.

// An encrypted object starts with a 60-byte header, and every chunk carries a
// 16-byte tag. The server reads only the header's format and chunk size.
const OBJECT_HEADER_BYTES = 60;
const CHUNK_TAG_BYTES = 16;
const OBJECT_MAGIC = Buffer.from('DGUP', 'ascii');
const OBJECT_VERSION = 4;
const OBJECT_SUITE = 1;
// The sealed file list: a 12-byte nonce and a 16-byte tag around at most 1 MiB.
const MAX_META_BYTES = MIB + 28;
// An upload that receives no new chunk for this long ends, unless a pause holds it.
const UPLOAD_QUIET_MS = 5 * 60 * 1000;
// How long a finished upload's answer is kept for a repeated finish.
const FINISHED_ANSWER_MS = 5 * 60 * 1000;

/** The bytes a base64url string (no padding) holds, if it's exactly that, and `length` of them when given. */
const fromBase64url = (value, length) => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) return null;
    return length === undefined || bytes.length === length ? bytes : null;
};

/** The one file name rule: not empty, at most 255 UTF-8 bytes, no control character, no path separator. */
const isValidFileName = (name) => typeof name === 'string'
    && name.trim().length > 0
    && Buffer.byteLength(name, 'utf8') <= 255
    && !/\p{Cc}/u.test(name)
    && !/[/\\]/.test(name);

/** The SHA-256 digest in a Content-Digest header (`sha-256=:<base64>:`), or null. */
const sha256FromContentDigest = (header) => {
    if (typeof header !== 'string') return null;
    for (const member of header.split(',')) {
        const match = /^\s*sha-256=:([A-Za-z0-9+/]+={0,2}):\s*$/.exec(member);
        if (match) {
            const digest = Buffer.from(match[1], 'base64');
            return digest.length === 32 ? digest : null;
        }
    }
    return null;
};

/**
 * How many chunks an upload of `size` stored bytes has at chunk size `chunkSize`,
 * or 0 when no object can be that size: an encrypted object's chunks are each
 * `chunkSize` + 16 bytes, but the last, which is 17 to `chunkSize` + 16.
 */
const chunkCountFor = (encrypted, size, chunkSize) => {
    if (!encrypted) return Math.ceil(size / chunkSize);
    const body = size - OBJECT_HEADER_BYTES;
    if (body <= CHUNK_TAG_BYTES) return 0;
    const stride = chunkSize + CHUNK_TAG_BYTES;
    const count = Math.ceil(body / stride);
    return body - (count - 1) * stride > CHUNK_TAG_BYTES ? count : 0;
};

/** Where chunk `index` of an upload goes in its object, and how long it is. */
const chunkPlace = (upload, index) => {
    const base = upload.encrypted ? OBJECT_HEADER_BYTES : 0;
    const stride = upload.encrypted ? upload.chunkSize + CHUNK_TAG_BYTES : upload.chunkSize;
    const offset = base + index * stride;
    return { offset, length: index === upload.chunks - 1 ? upload.size - offset : stride };
};

/** The chunks an upload holds, as inclusive ranges: [[0, 11], [13, 13]]. */
const receivedRanges = (upload) => {
    const ranges = [];
    for (const index of [...upload.received.keys()].sort((a, b) => a - b)) {
        const last = ranges[ranges.length - 1];
        if (last && last[1] === index - 1) last[1] = index;
        else ranges.push([index, index]);
    }
    return ranges;
};

// Every unknown, ended, dropped or deleted upload, and every unknown or ended
// download, gets the same answer, so nothing says which.
const uploadNotFound = (res) => res.status(404).json({ code: 'NOT_FOUND', error: 'The server has no such upload.' });

// ===== Accounts =====
// With accounts on, uploading and opening a direct transfer's room need a
// sign-in (accounts.js), whose token comes as `Authorization: Bearer`, or in
// the rendezvous's CREATE. Nothing else needs one, and one sent with anything
// else is ignored. What the sign-in is checked for never learns whose it is,
// so no upload or room holds an account. Nothing here may log a token, a
// number, an invite, a name or an account's ID.

const BEARER = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i;
/** The request's bearer token, or null if it has none. */
const bearerToken = (req) => BEARER.exec(req.get('Authorization') ?? '')?.[1] ?? null;

/**
 * Why this token (null for none) can't upload or send: an error code, or null
 * if it can, as anyone can with accounts off. A token the server doesn't hold
 * is AUTH_EXPIRED, as it can't tell one that has ended from one it never gave.
 */
const signInRefusal = (token) => {
    if (!accounts) return null;
    if (token === null) return 'AUTH_REQUIRED';
    return accounts.session(token) ? null : 'AUTH_EXPIRED';
};

/** Each refusal's answer, by its code. */
const ACCOUNT_REFUSALS = {
    AUTH_REQUIRED: (res) => res.status(401).json({ code: 'AUTH_REQUIRED', error: 'Sign in first.' }),
    AUTH_EXPIRED: (res) => res.status(401).json({ code: 'AUTH_EXPIRED', error: 'Your sign-in has ended. Sign in again.' }),
    AUTH_DENIED: (res) => res.status(403).json({ code: 'AUTH_DENIED', error: 'Only an admin can do this.' }),
    SIGN_IN_FAILED: (res) => res.status(401).json({ code: 'SIGN_IN_FAILED', error: 'No account has that number.' }),
    ACCOUNT_DISABLED: (res) => res.status(403).json({ code: 'ACCOUNT_DISABLED', error: 'This account is disabled. Ask the server\'s admin.' }),
    INVITE_INVALID: (res) => res.status(404).json({ code: 'INVITE_INVALID', error: 'This invite is invalid. Ask for a new one.' }),
    LAST_ADMIN: (res) => res.status(409).json({ code: 'LAST_ADMIN', error: 'A server needs at least one admin.' }),
    INVALID_REQUEST: (res) => res.status(400).json({ code: 'INVALID_REQUEST', error: 'A field of the request is missing or wrong.' }),
    NOT_FOUND: (res, { what }) => res.status(404).json({ code: 'NOT_FOUND', error: `The server has no such ${what}.` }),
    RATE_LIMITED: (res, { retryAfterSeconds }) => res.set('Retry-After', String(retryAfterSeconds)).status(429)
        .json({ code: 'RATE_LIMITED', error: 'Too many attempts. Try again later.' }),
};
const refuseAccount = (res, refusal) => ACCOUNT_REFUSALS[refusal.refused](res, refusal);

if (accounts) {
    // An address's failed sign-ins and redeems count together. Past these it
    // waits until its oldest is 15 minutes old. Right ones don't count.
    const MAX_FAILED_TRIES = 10;
    const FAILED_TRY_MEMORY_MS = 15 * 60 * 1000;
    // More than this many in that time, across every address, is warned of.
    const MANY_FAILED_TRIES = 50;

    const tryKeyOf = createCountKeys();
    const failedTries = createTries(FAILED_TRY_MEMORY_MS);
    // Those still being checked, so many at once can't go past the limit.
    const tryingNow = createCounts();

    let warnedAt = -Infinity;
    const warnOfManyFailures = () => {
        if (failedTries.total() <= MANY_FAILED_TRIES || Date.now() - warnedAt < FAILED_TRY_MEMORY_MS) return;
        warnedAt = Date.now();
        log('warn', `More than ${MANY_FAILED_TRIES} sign-ins or invites failed in the last 15 minutes.`);
    };

    /**
     * Answers a sign-in or a redeem, which `attempt` makes.
     * @param {() => Promise<object>} attempt
     * @param {{ worked: string, failed: string }} events - What DEBUG logs of it.
     */
    const answerTry = async (req, res, attempt, events) => {
        const key = tryKeyOf(req.ip);
        const failed = failedTries.of(key);
        if (failed + tryingNow.of(key) >= MAX_FAILED_TRIES) {
            log('debug', 'A sign-in or invite was refused after too many failed.');
            // With some still being checked, there may be room again in a moment.
            const waitMs = failed >= MAX_FAILED_TRIES ? failedTries.msLeft(key) : 0;
            return refuseAccount(res, { refused: 'RATE_LIMITED', retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) });
        }
        tryingNow.add(key, 1);
        let result;
        try {
            result = await attempt();
        } finally {
            tryingNow.add(key, -1);
        }
        if (!result.refused) {
            log('debug', events.worked);
            return res.status(201).json(result);
        }
        // One refused because too many hashes are waiting was never tried.
        if (result.refused !== 'RATE_LIMITED') {
            failedTries.add(key);
            log('debug', events.failed);
            warnOfManyFailures();
        }
        return refuseAccount(res, result);
    };

    /** A route for the person signed in: `handler` is given the request, their token and their sign-in. */
    const forSignedIn = (handler) => (req, res, next) => {
        const token = bearerToken(req);
        if (token === null) return refuseAccount(res, { refused: 'AUTH_REQUIRED' });
        const signedIn = accounts.session(token);
        if (!signedIn) return refuseAccount(res, { refused: 'AUTH_EXPIRED' });
        return handler(req, res, token, signedIn, next);
    };

    /** A route for an admin: `handler` is given the request and the admin's account ID, once they're known to be one. */
    const forAdmin = (handler) => forSignedIn((req, res, _token, { role, accountId }, next) => (
        role === 'admin' ? handler(req, res, accountId, next) : refuseAccount(res, { refused: 'AUTH_DENIED' })
    ));

    // An admin's JSON is read only once they're known to be one. The route checks
    // again after, as a sign-in can end while a body is on its way.
    const adminJson = [forAdmin((_req, _res, _ownId, next) => next()), jsonBody];

    // A wrong, malformed or missing number gets one answer, after the same work.
    v4Router.post('/account/sign-in', limiter, jsonBody, (req, res) => answerTry(req, res, () => accounts.signIn(req.body?.number), {
        worked: 'Signed in.', failed: 'Sign-in failed.',
    }));

    v4Router.post('/account/redeem', limiter, jsonBody, (req, res) => answerTry(req, res, () => accounts.redeem(req.body?.invite), {
        worked: 'Account made from an invite.', failed: 'Invite refused.',
    }));

    v4Router.get('/account', limiter, forSignedIn((_req, res, _token, { role, name, expiresAt }) => res.status(200).json({ role, name, expiresAt })));

    v4Router.post('/account/sign-out', limiter, forSignedIn((_req, res, token) => {
        accounts.signOut(token);
        log('debug', 'Signed out.');
        return res.status(204).end();
    }));

    // The new number comes with a new token for the device that asked. The old
    // number and every other sign-in of the account stop working.
    v4Router.post('/account/number', limiter, forSignedIn(async (_req, res, token) => {
        const rotated = await accounts.rotateNumber(token);
        if (rotated.refused) return refuseAccount(res, rotated);
        log('debug', 'Account number rotated.');
        return res.status(201).json(rotated);
    }));

    // Managing accounts and invites. Which one is named in a header, never in
    // the URL, so a reverse proxy's log doesn't hold its ID.
    v4Router.get('/admin/accounts', limiter, forAdmin((_req, res, ownId) => res.status(200).json({
        accounts: accounts.listAccounts().map((account) => ({ ...account, you: account.id === ownId })),
        invites: accounts.listInvites(),
    })));

    // The only answer that ever holds the invite's secret.
    v4Router.post('/admin/invites', limiter, adminJson, forAdmin((req, res) => {
        const { role, name } = req.body ?? {};
        const invite = accounts.makeInvite({ role, name });
        if (invite.refused) return refuseAccount(res, invite);
        log('debug', 'Invite made.');
        return res.status(201).json(invite);
    }));

    v4Router.delete('/admin/invite', limiter, forAdmin((req, res) => {
        if (!accounts.withdrawInvite(req.get('Dropgate-Invite') ?? '')) return refuseAccount(res, { refused: 'NOT_FOUND', what: 'invite' });
        log('debug', 'Invite withdrawn.');
        return res.status(204).end();
    }));

    v4Router.patch('/admin/account', limiter, adminJson, forAdmin((req, res, ownId) => {
        const { name, role, disabled } = req.body ?? {};
        const account = accounts.changeAccount(req.get('Dropgate-Account') ?? '', { name, role, disabled });
        if (account.refused) return refuseAccount(res, { ...account, what: 'account' });
        log('debug', 'Account changed.');
        return res.status(200).json({ ...account, you: account.id === ownId });
    }));

    v4Router.delete('/admin/account', limiter, forAdmin((req, res) => {
        const removed = accounts.removeAccount(req.get('Dropgate-Account') ?? '');
        if (removed.refused) return refuseAccount(res, { ...removed, what: 'account' });
        log('debug', 'Account removed.');
        return res.status(204).end();
    }));
}

if (enableUpload) {
    // On every upload route, so an upload stops at its next request once its
    // sign-in has ended. It passes on nothing about the account.
    const uploadCredential = (req, res, next) => {
        const refused = signInRefusal(bearerToken(req));
        return refused ? refuseAccount(res, { refused }) : next();
    };

    // The routes after the start skip the rate limiter for an upload that's
    // in progress, or just finished, as Dropgate 3's did.
    const v4UploadAuth = (req, res, next) => {
        const uploadId = req.get('Dropgate-Upload');
        if (uploadId && (v4Uploads.has(uploadId) || v4Finished.has(uploadId))) return next();
        return limiter(req, res, next);
    };

    const sizeInMB = (bytes) => (bytes / MIB).toFixed(2);

    const invalidRequest = (res, field) => res.status(400).json({
        code: 'INVALID_REQUEST',
        error: 'A field of the request is missing or wrong.',
        ...(field ? { details: { field } } : {}),
    });

    /** The upload is no longer in progress: its reservation goes, and its address's count drops. */
    const letGoOfUpload = (upload) => {
        if (v4Uploads.get(upload.id) !== upload) return;
        v4Uploads.delete(upload.id);
        uploadsByAddress.add(upload.counted, -1);
    };

    /** Ends an upload: its timer, its temp file and its reservation go. */
    const dropUpload = (upload) => {
        if (v4Uploads.get(upload.id) !== upload) return false;
        clearTimeout(upload.timer);
        letGoOfUpload(upload);
        // A chunk still being written removes it when it's done (see the chunk route).
        try { fs.rmSync(upload.tempFilePath, { force: true }); } catch { }
        return true;
    };

    /** The upload ends at once `ms` from now, unless something renews it. */
    const setDeadline = (upload, ms) => {
        clearTimeout(upload.timer);
        upload.deadline = Date.now() + ms;
        upload.timer = setTimeout(() => endAtDeadline(upload), ms);
    };

    const endAtDeadline = (upload) => {
        if (v4Uploads.get(upload.id) !== upload) return;
        // A chunk still arriving isn't quiet, unless the upload is paused: a
        // paused one ends as its pause runs out, whatever connection is left open.
        if (upload.busy > 0 && !upload.paused) return setDeadline(upload, UPLOAD_QUIET_MS);
        dropUpload(upload);
        log('debug', `Upload ended at its deadline${upload.paused ? ' while paused' : ''}. Released ${sizeInMB(upload.size)} MB.`);
    };

    // Only progress keeps an upload: a chunk it didn't hold renews its quiet
    // 5 minutes, and lets its next pause hold it. Nothing else moves its
    // deadline later, so an upload that sends nothing can't keep the storage
    // it reserved from others by asking about itself or pausing.

    /** A chunk the upload didn't hold has come: it isn't quiet, and its next pause may hold it. */
    const progressed = (upload) => {
        upload.chunkSincePause = true;
        if (!upload.paused) setDeadline(upload, UPLOAD_QUIET_MS);
    };

    /** The upload the request names, if it's in progress and not being finished. */
    const requestedUpload = (req) => {
        const upload = v4Uploads.get(req.get('Dropgate-Upload'));
        if (!upload || upload.finishing) return null;
        if (upload.deadline <= Date.now()) endAtDeadline(upload);
        return v4Uploads.get(upload.id) === upload ? upload : null;
    };

    // The sign-in is checked before the body is read, and again after, as it can end while the body is on its way.
    v4Router.post('/uploads', limiter, uploadCredential, uploadStartBody, uploadCredential, async (req, res) => {
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) return invalidRequest(res);
        const { encrypted, size, header, meta, files, lifetimeMs, maxDownloads } = body;

        if (typeof encrypted !== 'boolean') return invalidRequest(res, 'encrypted');
        if (!Number.isSafeInteger(size) || size < 1) return invalidRequest(res, 'size');
        let headerBytes = null;
        let manifest = null;
        if (encrypted) {
            headerBytes = fromBase64url(header, OBJECT_HEADER_BYTES);
            if (!headerBytes) return invalidRequest(res, 'header');
            const metaBytes = fromBase64url(meta);
            if (!metaBytes || metaBytes.length <= 28 || metaBytes.length > MAX_META_BYTES) return invalidRequest(res, 'meta');
            if (files !== undefined) return invalidRequest(res, 'files');
        } else {
            if (header !== undefined) return invalidRequest(res, 'header');
            if (meta !== undefined) return invalidRequest(res, 'meta');
            if (!Array.isArray(files) || files.length < 1 || files.length > MAX_BUNDLE_FILES) return invalidRequest(res, 'files');
            manifest = [];
            let total = 0;
            for (const file of files) {
                if (!file || !isValidFileName(file.name) || !Number.isSafeInteger(file.size) || file.size < 1) return invalidRequest(res, 'files');
                total += file.size;
                manifest.push({ name: file.name, size: file.size });
            }
            if (total !== size) return invalidRequest(res, 'files');
        }
        if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 0) return invalidRequest(res, 'lifetimeMs');
        if (maxDownloads !== undefined && (!Number.isSafeInteger(maxDownloads) || maxDownloads < 0)) return invalidRequest(res, 'maxDownloads');
        if (!fromBase64url(body.manageTokenHash, 32)) return invalidRequest(res, 'manageTokenHash');

        if (encrypted && !uploadEnableE2EE) {
            return res.status(400).json({ code: 'E2EE_DISABLED', error: 'This server doesn\'t accept encrypted uploads.' });
        }
        if (encrypted) {
            const known = headerBytes.subarray(0, 4).equals(OBJECT_MAGIC)
                && headerBytes[4] === OBJECT_VERSION && headerBytes[5] === OBJECT_SUITE
                && headerBytes[6] === 0 && headerBytes[7] === 0;
            if (!known) {
                return res.status(400).json({ code: 'UNSUPPORTED_OBJECT', error: 'This upload is in a format this server doesn\'t store.' });
            }
            if (headerBytes.readUInt32BE(8) !== uploadChunkSizeBytes) {
                return res.status(400).json({ code: 'CHUNK_SIZE_MISMATCH', error: 'This upload\'s chunk size isn\'t the server\'s.' });
            }
        }
        const chunks = chunkCountFor(encrypted, size, uploadChunkSizeBytes);
        if (chunks === 0 || chunks > MAX_CHUNKS) return invalidRequest(res, 'size');
        if (size > MAX_FILE_SIZE_BYTES) {
            return res.status(413).json({ code: 'TOO_LARGE', error: `This upload is over the server's limit of ${maxFileSizeMB} MB.` });
        }

        if (MAX_FILE_LIFETIME_MS !== Infinity) {
            if (lifetimeMs === 0) {
                return res.status(400).json({ code: 'LIFETIME_NOT_ALLOWED', error: `This server keeps files up to ${maxFileLifetimeHours} hours.` });
            }
            if (lifetimeMs > MAX_FILE_LIFETIME_MS) {
                return res.status(400).json({ code: 'LIFETIME_NOT_ALLOWED', error: `This server keeps files up to ${maxFileLifetimeHours} hours.` });
            }
        }

        // Dropgate 3's rules: a server limit of 1 is always 1; otherwise the
        // upload's own, within the server's.
        let effectiveMaxDownloads = maxFileDownloads;
        if (maxDownloads !== undefined && maxFileDownloads !== 1) {
            if (maxFileDownloads !== 0 && maxDownloads === 0) {
                return res.status(400).json({ code: 'DOWNLOADS_NOT_ALLOWED', error: `This server allows up to ${maxFileDownloads} downloads.` });
            }
            if (maxFileDownloads !== 0 && maxDownloads > maxFileDownloads) {
                return res.status(400).json({ code: 'DOWNLOADS_NOT_ALLOWED', error: `This server allows up to ${maxFileDownloads} downloads.` });
            }
            effectiveMaxDownloads = maxDownloads;
        }

        // Counted by the address it came from, under its keyed hash; the address goes no further.
        const counted = uploadCountKeyOf(req.ip);
        const releaseLock = await acquireQuotaLock();
        let upload;
        try {
            if (maxUploadsPerAddress !== 0 && uploadsByAddress.of(counted) >= maxUploadsPerAddress) {
                log('debug', 'Upload rejected: its address has as many uploads in progress as it may.');
                return res.status(429).json({ code: 'RATE_LIMITED', error: 'Too many uploads in progress from this address. Finish or cancel one first.' });
            }
            const reserved = reservedBytes();
            if (currentDiskUsage + reserved + size > MAX_STORAGE_BYTES) {
                log('debug', `Upload rejected due to insufficient storage. Current usage: ${(currentDiskUsage / GIB).toFixed(2)} GB, Reserved: ${(reserved / GIB).toFixed(2)} GB, Requested: ${(size / GIB).toFixed(2)} GB.`);
                return res.status(507).json({ code: 'SERVER_FULL', error: 'The server is out of space. Try again later.' });
            }
            const id = uuidv4();
            const tempFilePath = path.join(tmpDir, id);
            fs.writeFileSync(tempFilePath, encrypted ? headerBytes : '');
            upload = {
                id,
                tempFilePath,
                encrypted,
                size,
                chunkSize: uploadChunkSizeBytes,
                chunks,
                meta: encrypted ? meta : undefined,
                files: manifest ?? undefined,
                lifetimeMs,
                maxDownloads: effectiveMaxDownloads,
                manageTokenHash: body.manageTokenHash,
                // Chunk index → SHA-256 digest: those written and checked, and those on their way (the digest they say).
                received: new Map(),
                writing: new Map(),
                paused: false,
                // Whether a chunk it didn't hold has come since its last pause (or its start).
                chunkSincePause: false,
                deadline: 0,
                timer: null,
                busy: 0,
                finishing: null,
                counted,
            };
            v4Uploads.set(id, upload);
            uploadsByAddress.add(counted, 1);
            setDeadline(upload, UPLOAD_QUIET_MS);
        } finally {
            releaseLock();
        }

        log('debug', `Upload started. Reserved ${sizeInMB(size)} MB.`);
        res.status(201).json({ uploadId: upload.id, chunks, chunkSize: upload.chunkSize, deadline: upload.deadline });
    });

    v4Router.put('/upload/chunks/:index', v4UploadAuth, uploadCredential, async (req, res) => {
        const upload = requestedUpload(req);
        if (!upload) return uploadNotFound(res);
        // Only a chunk sent while paused resumes the upload: one already on its
        // way when the pause came was stopped by it, and leaves it paused.
        const sentWhilePaused = upload.paused;

        const index = /^\d{1,6}$/.test(req.params.index) ? Number(req.params.index) : -1;
        if (index < 0 || index >= upload.chunks) {
            return res.status(400).json({ code: 'INVALID_CHUNK', error: 'There is no chunk with that index in this upload.' });
        }
        const { offset, length } = chunkPlace(upload, index);
        const wrongLength = () => res.status(400).json({ code: 'INVALID_CHUNK', error: 'That chunk is the wrong length.' });
        const declared = req.get('Content-Length');
        if (declared !== undefined && Number(declared) !== length) return wrongLength();
        const digest = sha256FromContentDigest(req.get('Content-Digest'));
        const digestMismatch = () => res.status(400).json({ code: 'DIGEST_MISMATCH', error: 'The chunk\'s Content-Digest is missing, or doesn\'t match its bytes.' });
        if (!digest) return digestMismatch();
        // At most a few of an upload's chunks arrive at once, and each index one at a time: another waits a second.
        if (upload.busy >= MAX_CHUNKS_AT_ONCE || upload.writing.has(index)) {
            res.set('Retry-After', String(CHUNKS_BUSY_RETRY_SECONDS));
            return res.status(429).json({ code: 'RATE_LIMITED', error: 'Too many chunks at once. Try again shortly.' });
        }

        // A chunk the server already holds isn't written again: the same bytes are
        // fine, different bytes are refused. It compares the digests it kept.
        const held = upload.received.get(index);
        // One it doesn't goes straight to its place in the temp file as it comes,
        // never held whole in memory, and counts only once it has all come and
        // matches its digest: until then its place may be written again.
        if (!held) upload.writing.set(index, digest);
        upload.busy++;
        let body;
        try {
            // Read no more than the chunk's length, hashing it as it comes: one byte past it, and it's refused.
            body = await new Promise((resolve) => {
                const hash = crypto.createHash('sha256');
                const into = held ? null : fs.createWriteStream(upload.tempFilePath, { flags: 'r+', start: offset, highWaterMark: CHUNK_WRITE_BUFFER });
                let received = 0;
                let fileError = null;
                let settled = false;
                const done = (result) => {
                    if (settled) return;
                    settled = true;
                    req.off('data', onData);
                    req.off('end', onEnd);
                    req.off('close', onClose);
                    req.off('error', onClose);
                    // It may be waiting for the disk, and what's left of it is still read, and dropped. One
                    // that gave no length isn't: it has no end, and the answer that closes its connection
                    // waits for the file to close.
                    if (declared === undefined) req.pause();
                    else req.resume();
                    if (!into) return resolve(result);
                    // The file is closed before anything is answered, whatever happened. Only a whole chunk's
                    // writes count: one stopped part-way is let go, and its writes failing on the way says nothing.
                    const whole = result.received !== undefined;
                    const closed = () => resolve(fileError && whole ? { fileError } : result);
                    if (whole) into.end();
                    else into.destroy();
                    if (into.closed) closed();
                    else into.once('close', closed);
                };
                into?.on('error', (err) => {
                    fileError = err;
                    done({ fileError: err });
                });
                const onData = (part) => {
                    received += part.length;
                    if (received > length) return done({ tooLong: true });
                    hash.update(part);
                    // The request is read no faster than the disk takes it.
                    if (into && !into.write(part)) {
                        req.pause();
                        into.once('drain', () => req.resume());
                    }
                };
                const onEnd = () => done({ received, digest: hash.digest() });
                // The connection went before the whole chunk came: nothing is kept.
                const onClose = () => done({ dropped: true });
                req.on('data', onData);
                req.on('end', onEnd);
                req.on('close', onClose);
                req.on('error', onClose);
            });
        } finally {
            upload.busy--;
            if (!held) upload.writing.delete(index);
        }
        const gone = v4Uploads.get(upload.id) !== upload;
        // It ended while this chunk was being written, so its file is this chunk's to remove.
        if (gone && !held) fs.rm(upload.tempFilePath, { force: true }, () => { });
        if (body.dropped) return undefined;
        if (body.tooLong) return wrongLength();
        // A cancelled or ended upload's file is gone, which isn't the server's fault.
        if (gone) return uploadNotFound(res);
        if (body.fileError) throw body.fileError;
        if (body.received !== length) return wrongLength(res);
        if (!body.digest.equals(digest)) return digestMismatch(res);

        if (held && !held.equals(digest)) {
            return res.status(409).json({ code: 'CHUNK_CONFLICT', error: 'The server already holds different bytes for that chunk.' });
        }
        // A chunk sent while paused resumes the upload.
        if (upload.paused && sentWhilePaused) {
            upload.paused = false;
            log('debug', 'Upload resumed.');
        }
        // A chunk it already held, sent again, is answered as before, and isn't progress.
        if (!held) {
            upload.received.set(index, digest);
            log('debug', `Received chunk ${index + 1}/${upload.chunks}. Size: ${(length / 1024).toFixed(2)} KB`);
            progressed(upload);
        }
        res.status(200).json({ deadline: upload.deadline });
    });

    v4Router.get('/upload', v4UploadAuth, uploadCredential, (req, res) => {
        const upload = requestedUpload(req);
        if (!upload) return uploadNotFound(res);
        res.status(200).json({ chunks: upload.chunks, received: receivedRanges(upload), paused: upload.paused, deadline: upload.deadline });
    });

    v4Router.post('/upload/pause', v4UploadAuth, uploadCredential, (req, res) => {
        const upload = requestedUpload(req);
        if (!upload) return uploadNotFound(res);
        if (maxPauseMinutes === 0) {
            return res.status(409).json({ code: 'PAUSE_DISABLED', error: 'Pausing is turned off on this server.' });
        }
        upload.paused = true;
        // A pause holds the upload for the pause's length from now, if a chunk has come since the last pause (or
        // the start); pausing again after one renews it. Otherwise its deadline stays where it was.
        if (upload.chunkSincePause) {
            upload.chunkSincePause = false;
            setDeadline(upload, maxPauseMinutes * 60 * 1000);
        }
        log('debug', 'Upload paused.');
        res.status(200).json({ paused: true, deadline: upload.deadline });
    });

    v4Router.post('/upload/resume', v4UploadAuth, uploadCredential, (req, res) => {
        const upload = requestedUpload(req);
        if (!upload) return uploadNotFound(res);
        if (upload.paused) log('debug', 'Upload resumed.');
        // Its deadline stays where it was: its next chunk renews it.
        upload.paused = false;
        res.status(200).json({ paused: false, deadline: upload.deadline, received: receivedRanges(upload) });
    });

    v4Router.post('/upload/complete', v4UploadAuth, uploadCredential, async (req, res) => {
        // Finishing again gets the same answer, while it's kept.
        const uploadId = req.get('Dropgate-Upload');
        const finished = uploadId ? v4Finished.get(uploadId) : undefined;
        if (finished) return res.status(201).json({ id: finished.id });
        const finishing = uploadId ? v4Uploads.get(uploadId)?.finishing : null;
        if (finishing) return res.status(201).json({ id: await finishing });

        const upload = requestedUpload(req);
        if (!upload) return uploadNotFound(res);
        if (upload.received.size !== upload.chunks) {
            return res.status(409).json({
                code: 'UPLOAD_INCOMPLETE',
                error: 'The server doesn\'t hold every chunk of this upload yet.',
                details: { received: receivedRanges(upload) },
            });
        }
        upload.finishing = finishUpload(upload);
        res.status(201).json({ id: await upload.finishing });
    });

    /** Stores a whole upload as its object, writes its record, and ends it. Gives the object's ID. */
    const finishUpload = async (upload) => {
        clearTimeout(upload.timer);
        const id = uuidv4();
        const objectPath = path.join(objectsDir, id);
        try {
            if (fs.statSync(upload.tempFilePath).size !== upload.size) throw new Error("The upload isn't the size it was started with.");
            fs.renameSync(upload.tempFilePath, objectPath);
            // The record: only what serving and ending the upload needs. Its ID
            // is the object's file name. No creation time, address or account.
            const record = {
                encrypted: upload.encrypted,
                size: upload.size,
                ...(upload.encrypted ? { meta: upload.meta } : { files: upload.files }),
                expiresAt: upload.lifetimeMs > 0 ? Date.now() + upload.lifetimeMs : null,
                maxDownloads: upload.maxDownloads,
                ...(upload.maxDownloads > 0 ? { downloadCount: 0 } : {}),
                manageTokenHash: upload.manageTokenHash,
            };
            await objectDatabase.set(id, record);
        } catch (err) {
            fs.rmSync(objectPath, { force: true });
            dropUpload(upload);
            throw err;
        }
        currentDiskUsage += upload.size;
        letGoOfUpload(upload);
        const forget = setTimeout(() => v4Finished.delete(upload.id), FINISHED_ANSWER_MS);
        v4Finished.set(upload.id, { id, forget });
        log('debug', `Upload finished.${maxStorageGB !== 0 ? ` Server capacity: ${(currentDiskUsage / GIB).toFixed(2)} GB / ${maxStorageGB} GB.` : ''}`);
        return id;
    };

    // Cancelling never removes a finished upload: that's the uploader's delete, with its manage token.
    v4Router.delete('/upload', v4UploadAuth, uploadCredential, (req, res) => {
        const upload = requestedUpload(req);
        if (!upload) return uploadNotFound(res);
        dropUpload(upload);
        log('debug', `Upload cancelled by client. Released ${sizeInMB(upload.size)} MB.`);
        res.status(204).end();
    });
}

// ===== Dropgate 4's downloads =====
// A stored upload's metadata takes nothing and counts nothing. Its bytes are
// sent under a lease, named in the Dropgate-Lease header, and one lease is one
// download: it counts once, when it ends, if it served any byte, whether it was
// released or ran out. At its download limit the upload goes at once.

// A lease with no request for this long ends, unless it's paused.
const LEASE_QUIET_MS = 5 * 60 * 1000;
// How long a download that has to wait for another to end is asked to wait before trying again.
const DOWNLOADS_BUSY_RETRY_SECONDS = 5;

const capacityNote = () => (maxStorageGB !== 0 ? ` Server capacity: ${(currentDiskUsage / GIB).toFixed(2)} GB / ${maxStorageGB} GB.` : '');

// A stored upload's count, its leases being taken and ended, and its removal
// happen one at a time, so two downloads can't both take a limit's last place.
let objectQueue = Promise.resolve();
const withObjectLock = (fn) => {
    const run = objectQueue.then(fn);
    objectQueue = run.catch(() => { });
    return run;
};

/**
 * A stored upload's record, if it's there and live. An encrypted one is only
 * served while the server has E2EE on; `anyEncryption` finds it either way.
 */
const getLiveObject = async (id, { anyEncryption = false } = {}) => {
    if (typeof id !== 'string' || !OBJECT_ID.test(id)) return null;
    const record = await objectDatabase.get(id);
    if (partlyRemoved.has(id)) return null;
    if (!isLive(record)) return null;
    return record.encrypted && !uploadEnableE2EE && !anyEncryption ? null : record;
};

/** The places leases hold in an upload's limit: those open, and those whose download isn't counted yet. */
const openLeases = (objectId) => v4LeasesByObject.get(objectId)?.size ?? 0;

/** A new lease on a stored upload: which one, how far it has got, and its deadline. Nothing about who took it. */
const newLease = (objectId) => ({
    id: crypto.randomBytes(32).toString('base64url'),
    objectId,
    served: false,
    paused: false,
    deadline: 0,
    timer: null,
    // The answers sending its bytes now, each with the stream it reads.
    sending: new Set(),
});

/** The lease ends `ms` from now, unless something renews it. */
const setLeaseDeadline = (lease, ms) => {
    clearTimeout(lease.timer);
    lease.deadline = Date.now() + ms;
    lease.timer = setTimeout(() => leaseAtDeadline(lease), ms);
};

const leaseAtDeadline = (lease) => {
    if (v4Leases.get(lease.id) !== lease) return undefined;
    // A lease whose bytes are being sent isn't quiet.
    if (lease.sending.size > 0) return setLeaseDeadline(lease, LEASE_QUIET_MS);
    return endLease(lease);
};

/** A request for a lease's bytes, or to renew it, keeps it 5 more minutes, unpaused. */
const renewLease = (lease) => {
    lease.paused = false;
    setLeaseDeadline(lease, LEASE_QUIET_MS);
};

/** Stops a lease, and anything it's sending: no request can use it. It keeps its place in its upload's limit until it's forgotten. */
const stopLease = (lease) => {
    clearTimeout(lease.timer);
    v4Leases.delete(lease.id);
    for (const { res, stream } of lease.sending) {
        stream.destroy();
        res.destroy();
    }
    lease.sending.clear();
};

/** Stops a lease and gives its place back. It counts nothing. */
const forgetLease = (lease) => {
    stopLease(lease);
    const leases = v4LeasesByObject.get(lease.objectId);
    leases?.delete(lease);
    if (leases?.size === 0) v4LeasesByObject.delete(lease.objectId);
};

/**
 * Removes a stored upload at once: its bytes, its record, its storage, and
 * every lease on it, uncounted. If it can't, the leases have still stopped, and
 * the sweep counts them. If only its record is left, it's answered as gone, and
 * the sweep tries again.
 */
const removeObject = async (id) => {
    const leases = [...(v4LeasesByObject.get(id) ?? [])];
    for (const lease of leases) stopLease(lease);
    const file = path.join(objectsDir, id);
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    fs.rmSync(file, { force: true, maxRetries: 3 });
    // With the file, so that trying again can't take it off twice.
    currentDiskUsage = Math.max(0, currentDiskUsage - size);
    try {
        await objectDatabase.delete(id);
    } catch (err) {
        partlyRemoved.add(id);
        try {
            fs.writeFileSync(file + REMOVED_SUFFIX, '');
        } catch {
            // Only a restart needs it, and the sweep tries again before then.
        }
        throw err;
    }
    for (const lease of leases) forgetLease(lease);
    if (partlyRemoved.has(id)) {
        fs.rmSync(file + REMOVED_SUFFIX, { force: true, maxRetries: 3 });
        partlyRemoved.delete(id);
    }
};

/** Removes an upload that has had every download it may have. */
const removeUsedUp = async (id, record) => {
    await removeObject(id);
    log('debug', `Upload deleted at its download limit (${record.downloadCount}/${record.maxDownloads} downloads).${capacityNote()}`);
};

/**
 * Counts a stopped lease's download, if it served any byte, and gives its place
 * back once that's saved. At its limit the upload goes. A failure throws, and
 * the sweep tries again: a count that isn't saved keeps its place until it is.
 */
const countDownload = (lease) => withObjectLock(async () => {
    // Counted already, or gone with its upload.
    if (!v4LeasesByObject.get(lease.objectId)?.has(lease)) return;
    const record = lease.served ? await getLiveObject(lease.objectId, { anyEncryption: true }) : null;
    if (!(record?.maxDownloads > 0)) {
        forgetLease(lease);
        if (record) log('debug', 'Download counted (unlimited downloads).');
        return;
    }
    const counted = { ...record, downloadCount: (record.downloadCount || 0) + 1 };
    try {
        await objectDatabase.set(lease.objectId, counted);
        forgetLease(lease);
    } catch (err) {
        // The last download's count needn't be saved if the upload can go, which also makes room on a full disk.
        if (!isUsedUp(counted)) throw err;
    }
    if (isUsedUp(counted)) await removeUsedUp(lease.objectId, counted);
    else log('debug', `Download counted (${counted.downloadCount}/${counted.maxDownloads} downloads).`);
});

const logUncounted = (err) => log('error', `Couldn't count a download, or remove an upload at its download limit${describeError(err)}. Trying again in a minute.`);

/** Ends a lease, released or run out. If it served any byte, that's one download. */
const endLease = (lease) => {
    if (v4Leases.get(lease.id) !== lease) return Promise.resolve();
    if (!lease.served) {
        forgetLease(lease);
        return Promise.resolve();
    }
    stopLease(lease);
    return countDownload(lease).catch(logUncounted);
};

/**
 * Takes a lease on a stored upload, with its record. Every open lease may yet
 * count, so it's `busy` while they and the counted downloads make the limit,
 * and null if the upload isn't there.
 */
const takeLease = (id) => withObjectLock(async () => {
    const record = await getLiveObject(id);
    if (!record) return null;
    if (record.maxDownloads > 0 && openLeases(id) + (record.downloadCount || 0) >= record.maxDownloads) return { busy: true };
    const lease = newLease(id);
    v4Leases.set(lease.id, lease);
    if (!v4LeasesByObject.has(id)) v4LeasesByObject.set(id, new Set());
    v4LeasesByObject.get(id).add(lease);
    setLeaseDeadline(lease, LEASE_QUIET_MS);
    log('debug', 'Download lease taken.');
    return { lease, record };
});

const downloadsBusy = (res) => {
    res.set('Retry-After', String(DOWNLOADS_BUSY_RETRY_SECONDS));
    return res.status(423).json({ code: 'DOWNLOADS_BUSY', error: 'Someone is downloading this right now. Try again shortly.' });
};

/** The lease a request names, if it's open and its upload is still there, with the upload's record. */
const requestedLease = async (leaseId) => {
    const lease = typeof leaseId === 'string' ? v4Leases.get(leaseId) : undefined;
    if (!lease) return null;
    if (lease.deadline <= Date.now()) await leaseAtDeadline(lease);
    if (v4Leases.get(lease.id) !== lease) return null;
    const record = await getLiveObject(lease.objectId);
    if (v4Leases.get(lease.id) !== lease) return null;
    if (!record) {
        // Expired, or encrypted on a server that has turned E2EE off: nothing more is sent under it.
        forgetLease(lease);
        return null;
    }
    return { lease, record };
};

/**
 * The one byte range a Range header asks for, as [first, last] within `length`
 * bytes, or null when it's anything else or past the end. A last byte past the
 * end is the end, and `bytes=-n` is the last n bytes.
 */
const byteRange = (header, length) => {
    const match = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(header.trim());
    if (!match || (match[1] === '' && match[2] === '')) return null;
    if (match[1] === '') {
        const suffix = Number(match[2]);
        return suffix > 0 ? [Math.max(0, length - suffix), length - 1] : null;
    }
    const first = Number(match[1]);
    const last = match[2] === '' ? length - 1 : Math.min(Number(match[2]), length - 1);
    return first < length && first <= last ? [first, last] : null;
};

// The headers an answer carrying bytes has, which an error answer mustn't.
const BYTES_HEADERS = ['Accept-Ranges', 'ETag', 'Content-Type', 'Content-Length', 'Content-Range', 'Content-Disposition'];

/**
 * Sends `length` bytes of a lease's upload from `offset` (all of it, or one
 * file of a bundle), whole or the one range the request asks for. An If-Range
 * that isn't the upload's ETag gets the whole of them. `name`, when given, is
 * the name the browser saves it under. A HEAD with no lease has none (null),
 * and names the upload in `objectId`. A HEAD is always about the whole of them:
 * only a GET has ranges.
 */
const sendObjectBytes = async (req, res, lease, { offset, length, name, objectId = lease.objectId }) => {
    // An object never changes and its ID is never reused, so the ID is its ETag.
    const etag = `"${objectId}"`;
    let first = 0;
    let last = length - 1;
    const range = req.get('Range');
    const ifRange = req.get('If-Range');
    if (req.method !== 'HEAD' && range !== undefined && (ifRange === undefined || ifRange === etag)) {
        const asked = byteRange(range, length);
        if (!asked) {
            res.set('Content-Range', `bytes */${length}`);
            return res.status(416).json({ code: 'RANGE_NOT_SATISFIABLE', error: 'The server can\'t send that range of bytes.' });
        }
        [first, last] = asked;
        res.status(206);
        res.set('Content-Range', `bytes ${first}-${last}/${length}`);
    }
    res.set({
        'Accept-Ranges': 'bytes',
        ETag: etag,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(last - first + 1),
        'Content-Disposition': name ? contentDisposition(name) : 'attachment',
    });
    // Gone from disk since it was found.
    const gone = () => {
        for (const header of BYTES_HEADERS) res.removeHeader(header);
        return uploadNotFound(res);
    };
    if (lease) renewLease(lease);
    if (req.method === 'HEAD') {
        const stored = await fs.promises.stat(path.join(objectsDir, objectId)).catch(() => null);
        return stored?.isFile() ? res.end() : gone();
    }
    // The client left while its upload was looked up, and nothing would say so again.
    if (req.socket.destroyed) return undefined;

    const stream = fs.createReadStream(path.join(objectsDir, objectId), { start: offset + first, end: offset + last });
    const sending = { res, stream };
    lease.sending.add(sending);
    stream.once('data', () => { lease.served = true; });
    stream.on('error', () => {
        if (res.headersSent) return res.destroy();
        return gone();
    });
    res.on('close', () => {
        stream.destroy();
        lease.sending.delete(sending);
        // Its 5 minutes start again once the bytes stop.
        if (v4Leases.get(lease.id) === lease && !lease.paused) setLeaseDeadline(lease, LEASE_QUIET_MS);
    });
    stream.pipe(res);
    return undefined;
};

if (enableUpload) {
    // An upload's metadata and its leases skip the rate limiter while it's
    // there, as Dropgate 3's downloads did; asking about one that isn't is limited.
    const v4ObjectAuth = async (req, res, next) => ((await getLiveObject(req.params.id)) ? next() : limiter(req, res, next));

    // The requests under a lease skip the rate limiter while it's open.
    const v4LeaseAuth = (req, res, next) => {
        const leaseId = req.params.lease ?? req.get('Dropgate-Lease');
        if (leaseId && v4Leases.has(leaseId)) return next();
        return limiter(req, res, next);
    };

    v4Router.get('/objects/:id', v4ObjectAuth, async (req, res) => {
        const id = req.params.id;
        const record = await getLiveObject(id);
        if (!record) return uploadNotFound(res);
        if (!record.encrypted) return res.status(200).json({ encrypted: false, size: record.size, files: record.files });

        // The header is the object's first 60 bytes, so a client can check it before asking for any of the rest.
        const header = Buffer.alloc(OBJECT_HEADER_BYTES);
        try {
            const file = await fs.promises.open(path.join(objectsDir, id), 'r');
            try {
                const { bytesRead } = await file.read(header, 0, OBJECT_HEADER_BYTES, 0);
                if (bytesRead !== OBJECT_HEADER_BYTES) return uploadNotFound(res);
            } finally {
                await file.close();
            }
        } catch (err) {
            if (err.code === 'ENOENT') return uploadNotFound(res);
            throw err;
        }
        return res.status(200).json({ encrypted: true, size: record.size, header: header.toString('base64url'), meta: record.meta });
    });

    // A request for an upload's bytes with no lease takes one, as this does, so
    // it's under the rate limiter only as this is.
    const v4ContentAuth = (req, res, next) => (req.get('Dropgate-Lease') ? v4LeaseAuth(req, res, next) : v4ObjectAuth(req, res, next));

    // The page that hands a download to the browser takes its lease here first.
    v4Router.post('/objects/:id/leases', v4ObjectAuth, async (req, res) => {
        const id = req.params.id;
        const taken = await takeLease(id);
        if (!taken) return uploadNotFound(res);
        if (taken.busy) return downloadsBusy(res);
        return res.status(201).json({ lease: taken.lease.id, deadline: taken.lease.deadline, etag: `"${id}"` });
    });

    v4Router.post('/lease/renew', v4LeaseAuth, async (req, res) => {
        const found = await requestedLease(req.get('Dropgate-Lease'));
        if (!found) return uploadNotFound(res);
        renewLease(found.lease);
        return res.status(200).json({ deadline: found.lease.deadline });
    });

    v4Router.post('/lease/pause', v4LeaseAuth, async (req, res) => {
        const found = await requestedLease(req.get('Dropgate-Lease'));
        if (!found) return uploadNotFound(res);
        if (maxPauseMinutes === 0) {
            renewLease(found.lease);
            return res.status(409).json({ code: 'PAUSE_DISABLED', error: 'Pausing is turned off on this server.' });
        }
        // Pausing again renews the pause from now.
        found.lease.paused = true;
        setLeaseDeadline(found.lease, maxPauseMinutes * 60 * 1000);
        log('debug', 'Download lease paused.');
        return res.status(200).json({ paused: true, deadline: found.lease.deadline });
    });

    v4Router.delete('/lease', v4LeaseAuth, async (req, res) => {
        const found = await requestedLease(req.get('Dropgate-Lease'));
        if (!found) return uploadNotFound(res);
        await endLease(found.lease);
        return res.status(204).end();
    });

    // A download's first request takes its lease and names it in Dropgate-Lease;
    // its later ones (ranges, retries, a bundle's other files) send it back.
    // Express sends a HEAD here too: it gets no bytes, so it takes no lease.
    v4Router.get('/objects/:id/content', v4ContentAuth, async (req, res) => {
        const leaseId = req.get('Dropgate-Lease');
        let found;
        if (!leaseId && req.method === 'HEAD') {
            const record = await getLiveObject(req.params.id);
            if (!record) return uploadNotFound(res);
            found = { lease: null, record };
        } else if (!leaseId) {
            found = await takeLease(req.params.id);
            if (!found) return uploadNotFound(res);
            if (found.busy) return downloadsBusy(res);
            res.set('Dropgate-Lease', found.lease.id);
        } else {
            found = await requestedLease(leaseId);
            if (!found || found.lease.objectId !== req.params.id) return uploadNotFound(res);
        }
        const { record } = found;
        // Only an unencrypted single file's name is known to the server, so only it is named.
        const name = !record.encrypted && record.files.length === 1 ? record.files[0].name : null;
        return sendObjectBytes(req, res, found.lease, { offset: 0, length: record.size, name, objectId: req.params.id });
    });

    // A page with no secure context hands an unencrypted download to the
    // browser itself, which can't send a header, so these put the lease in the
    // URL. The browser's own resume asks again under the same lease. They never
    // serve an encrypted upload.
    v4Router.get('/leases/:lease', v4LeaseAuth, async (req, res) => {
        const found = await requestedLease(req.params.lease);
        if (!found || found.record.encrypted) return uploadNotFound(res);
        const { record } = found;
        const name = record.files.length === 1 ? record.files[0].name : null;
        return sendObjectBytes(req, res, found.lease, { offset: 0, length: record.size, name });
    });

    v4Router.get('/leases/:lease/files/:index', v4LeaseAuth, async (req, res) => {
        const found = await requestedLease(req.params.lease);
        if (!found || found.record.encrypted) return uploadNotFound(res);
        const { files } = found.record;
        const index = /^\d{1,4}$/.test(req.params.index) ? Number(req.params.index) : -1;
        if (index < 0 || index >= files.length) return uploadNotFound(res);
        // A file of an unencrypted upload is a plain byte range of it, after the files before it.
        const offset = files.slice(0, index).reduce((total, file) => total + file.size, 0);
        return sendObjectBytes(req, res, found.lease, { offset, length: files[index].size, name: files[index].name });
    });

    // The uploader's own delete, with the manage token only the uploader's page
    // or app holds. The record keeps only the token's SHA-256.
    v4Router.delete('/objects/:id', limiter, async (req, res) => {
        const id = req.params.id;
        const token = fromBase64url(req.get('Dropgate-Manage-Token') ?? '', 32);
        const outcome = await withObjectLock(async () => {
            const record = await getLiveObject(id, { anyEncryption: true });
            if (!record) return 'not found';
            const given = crypto.createHash('sha256').update(token ?? Buffer.alloc(0)).digest();
            const matches = crypto.timingSafeEqual(given, Buffer.from(record.manageTokenHash, 'base64url'));
            if (!token || !matches) return 'denied';
            await removeObject(id);
            return 'deleted';
        });
        if (outcome === 'not found') return uploadNotFound(res);
        if (outcome === 'denied') return res.status(403).json({ code: 'MANAGE_DENIED', error: 'That manage token isn\'t this upload\'s.' });
        log('debug', 'Upload deleted by its uploader.');
        return res.status(204).end();
    });
}

apiRouter.get('/info', limiter, (req, res) => {
    // The limits are what the operator set. maxSizeMB counts in 1024s, and
    // maxPauseMinutes is 0 when pausing is off.
    const uploadCapabilities = enableUpload ? {
        enabled: true,
        e2ee: uploadEnableE2EE,
        maxSizeMB: maxFileSizeMB,
        maxLifetimeHours: maxFileLifetimeHours,
        maxFileDownloads: maxFileDownloads,
        chunkSize: uploadChunkSizeBytes,
        maxPauseMinutes: maxPauseMinutes,
        credentialRequired: enableAccounts,
    } : { enabled: false };

    // codeLetters is how many letters of a code are its locator, so a client
    // knows how to split one, or 0 with codes off.
    const p2pCapabilities = enableP2P ? {
        enabled: true,
        iceServers: p2pIceServers,
        codeLetters: p2pMaxCodesPerIp === 0 ? 0 : p2pLocatorLetters,
        credentialRequired: enableAccounts,
    } : { enabled: false };

    res.status(200).json({
        name: serverName,
        version: version,
        protocols: PROTOCOLS,
        logLevel: LOG_LEVEL,
        capabilities: {
            upload: uploadCapabilities,
            p2p: p2pCapabilities,
            webUI: {
                enabled: enableWebUI
            },
            // webAdmin is whether the Web UI has the page admins manage accounts on. Never how many there are.
            accounts: enableAccounts ? {
                enabled: true,
                webAdmin: accountsView
            } : { enabled: false }
        }
    });
});

// Anything under /api that isn't a route is a JSON error, as every API error is.
const apiNotFound = (_req, res) => res.status(404).json({ code: 'NOT_FOUND', error: 'There is nothing here.' });
apiRouter.use(apiNotFound);
v4Router.use(noteRoute);
apiRouter.use(noteRoute);
app.use('/api/v4', v4Router);
app.use('/api/v4', apiNotFound);
app.use('/api', apiRouter);

// ===== Dropgate 4's rendezvous for direct transfers (rendezvous.js) =====
const rendezvous = enableP2P ? createRendezvous({
    version: PROTOCOLS.dgdtp,
    log,
    locatorLetters: p2pLocatorLetters,
    maxCodesPerAddress: p2pMaxCodesPerIp,
    credential: signInRefusal,
}) : null;

/**
 * Runs the rate limiter on a WebSocket upgrade, as on any request: its address
 * is read with the server's own rule (TRUST_PROXY), which the raw request
 * Node hands an upgrade doesn't have. Calls `next` with Express's request and
 * response if it may go on, the response still able to answer it over the
 * socket (detach the socket from it to hand it on); otherwise it has been
 * answered 429, and the socket closed. Once answered, the socket closes. One
 * sent before an earlier request on its connection is answered isn't taken:
 * its socket is closed.
 */
const limitUpgrade = (req, socket, next) => {
    const request = Object.assign(Object.create(app.request), {
        method: req.method, url: req.url, headers: req.headers, socket,
    });
    const response = new http.ServerResponse(req);
    Object.setPrototypeOf(response, app.response);
    try {
        // Node gives a socket to one answer at a time.
        response.assignSocket(socket);
    } catch {
        return socket.destroy();
    }
    response.req = request;
    request.res = response;
    response.setHeader('Connection', 'close');
    response.once('finish', () => socket.destroy());
    limiter(request, response, (err) => {
        if (err || socket.destroyed) return socket.destroy();
        next(request, response);
    });
};

/**
 * Ends a socket that fails before its WebSocket server takes it. A listener
 * stays for the socket's life, so it's made out here: one made inside the
 * upgrade's handler would keep that handler's request, and the address in its
 * headers, for as long as the socket is open.
 */
function destroyOnError() {
    this.destroy();
}

// The rendezvous takes its own upgrades; Dropgate 3's PeerJS path is told to
// update; any other is refused. With direct transfer off there's no listener,
// and an upgrade is answered as any other request (so PeerJS's still gets 410).
if (enableP2P) server.on('upgrade', (req, socket, head) => {
    socket.on('error', destroyOnError);
    // A WebSocket's request has no body. Until one has all come, Node 26 gives a
    // stand-in for the socket, which has no address.
    if (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) !== 0) return socket.destroy();
    let pathname;
    try {
        ({ pathname } = new URL(req.url, 'http://localhost'));
    } catch {
        return socket.destroy();
    }
    if (pathname === RENDEZVOUS_PATH) {
        // The rendezvous counts a sender's codes by the address the rate limiter
        // counts it by, and keeps only a keyed hash of it (address-counts.js).
        return limitUpgrade(req, socket, (request, response) => {
            response.detachSocket(socket);
            rendezvous.handleUpgrade(req, socket, head, request.ip);
        });
    }
    if (pathname === PEERJS_PATH || pathname.startsWith(`${PEERJS_PATH}/`)) {
        // Dropgate 3's PeerJS socket: told to update, as its requests there are.
        return limitUpgrade(req, socket, fromDropgate3);
    }
    socket.destroy();
});

// A direct transfer's receive page. It's the same page for every request:
// what it receives is after the # (a link's secret, or a typed code), which a
// browser never sends, so nothing about the transfer reaches the server here.
app.get('/p2p', limiter, (_req, res) => {
    if (!enableP2P) return res.status(404).render('pages/404', { serverName });
    return res.status(200).render('pages/download-p2p', { serverName });
});

// A Dropgate 3 direct transfer's link, with its code in the path. Nothing
// Dropgate 4 makes has one, and no Dropgate 3 sender can reach this server's
// receivers, so the page says it's from an older version.
app.get('/p2p/:code', limiter, (_req, res) => res.status(410).render('pages/older-version', { serverName }));

// Web UI landing page
app.get('/', limiter, (req, res) => {
    if (!enableWebUI) return res.status(200).send('Dropgate Server is running. Web UI is disabled.');
    return res.status(200).render('pages/index', { serverName, accountsView });
});

// An invite's link: the home page, which opens its invite view. The secret is
// after the #, which a browser never sends, so nothing about the invite reaches
// the server here. Without accounts or the Web UI there's no such page.
// Registered before an upload's page, which would take /invite as an ID.
app.get('/invite', limiter, (_req, res) => {
    if (!enableAccounts || !enableWebUI) return res.status(404).render('pages/404', { serverName });
    return res.status(200).render('pages/index', { serverName, accountsView });
});

// Download pages
if (enableUpload) {
    // An upload's download page, for one file and several alike. It's the same
    // over HTTP and HTTPS: the page reads the upload's metadata itself, which
    // says how many files it has (once decrypted, for an encrypted one), and
    // checks for itself whether it can decrypt here (isSecureContext), which a
    // server can't tell from the request. An encrypted upload on a server with
    // E2EE off isn't there.
    app.get('/:id', limiter, async (req, res) => {
        if (!(await getLiveObject(req.params.id))) return res.status(404).render('pages/404', { serverName });
        return res.status(200).render('pages/download', { serverName });
    });
}

// A Dropgate 3 bundle's link. Nothing Dropgate 4 makes has one, and no upload
// it was made for can be served, so the page says it's from an older version.
app.get('/b/:id', limiter, (_req, res) => res.status(410).render('pages/older-version', { serverName }));

// 404 fallback
app.use((_req, res) => res.status(404).render('pages/404', { serverName }));

// The last handler, for anything that went wrong while answering. The answer
// says only that, in JSON like every API error. The log line goes through
// LOG_LEVEL and names the route's pattern and the error's kind: never its
// message or stack, a header, a body, a path or an ID. Express's own handler
// would print the stack whatever LOG_LEVEL says.
app.use((err, req, res, _next) => {
    // A request body that couldn't be read is the client's: body-parser's errors say so.
    // So is an address whose %-encoding is broken: Express's router marks its own
    // URIError 400, and one from the server's code has no status.
    const badAddress = err instanceof URIError && err.status === 400;
    const clientError = badAddress || (err?.expose === true && err.status >= 400 && err.status < 500);
    if (clientError) {
        log('debug', `Refused a request whose ${badAddress ? 'address' : 'body'} couldn't be read.`);
    } else {
        const route = res.locals.failedRoute ?? (req.route?.path ? `${req.method} ${req.route.path}` : null);
        log('error', `Unexpected error while answering a request${route ? ` to ${route}` : ''}${describeError(err)}.`);
    }
    // Part of an answer has gone already, so the client must see it fail.
    if (res.headersSent) return req.socket.destroy();
    if (clientError && err.status === 413) {
        return res.status(413).json({ code: 'TOO_LARGE', error: 'The request is too large.' });
    }
    if (clientError) {
        return res.status(400).json({ code: 'INVALID_REQUEST', error: "The request couldn't be read." });
    }
    return res.status(500).json({ code: 'SERVER_ERROR', error: 'Something went wrong on the server.' });
});

if (enableUpload) {
    // Every minute, the uploads whose lifetime has ended go: each is one object, a file or a bundle
    // alike. They're already answered as missing; this removes their bytes and records. Their open
    // leases end with them, uncounted.
    // What failed as a download ended is tried again too: its count, or removing an upload at its limit.
    // So is deleting the record of an upload whose file has gone.
    // What can't be done is logged and left for the next time, and the rest still goes.
    const sweep = async () => {
        const now = Date.now();
        // One line of each kind however many fail, with the first one's error.
        let uncounted = null;
        let unremoved = null;
        for (const lease of [...v4LeasesByObject.values()].flatMap((leases) => [...leases])) {
            if (!v4Leases.has(lease.id)) await countDownload(lease).catch((err) => { uncounted ??= err; });
        }
        for (const id of [...partlyRemoved]) {
            await withObjectLock(() => removeObject(id)).catch((err) => { unremoved ??= err; });
        }
        const records = await objectDatabase.all().catch((err) => { unremoved ??= err; }) ?? [];
        // Unless a download or its uploader removed it meanwhile.
        const removeWith = (remove, id) => withObjectLock(async () => {
            const current = await objectDatabase.get(id);
            if (current) await remove(id, current);
        });
        for (const { id, value } of records) {
            // Tried just now.
            if (partlyRemoved.has(id)) continue;
            if (value?.expiresAt && value.expiresAt < now) {
                log('debug', 'Upload expired. Deleting...');
                await removeWith(removeObject, id).catch((err) => { unremoved ??= err; });
            } else if (value && isUsedUp(value)) {
                await removeWith(removeUsedUp, id).catch((err) => { uncounted ??= err; });
            }
        }
        if (uncounted) logUncounted(uncounted);
        if (unremoved) log('error', `Couldn't remove some uploads${describeError(unremoved)}. Trying again in a minute.`);
    };
    setInterval(sweep, 60000);
}

// Not being able to listen, such as when the port is taken, stops the server.
server.on('error', (err) => {
    log('error', `Dropgate Server couldn't listen on port ${port}${describeError(err)}.`);
    process.exit(1);
});

server.listen(port, () => {
    // The only secret the server ever logs, and only until it has an admin.
    const firstAdminInvite = accounts?.makeFirstAdminInvite();
    if (firstAdminInvite) {
        log('info', `No admin yet. ${openInvite(firstAdminInvite, enableWebUI)} to become ${enableWebUI ? 'its' : "this server's"} admin. It works once, within 24 hours.`);
    }
    log('info', `Dropgate Server v${version} is running. | SERVER_PORT: ${port}`);
});

const handleShutdown = () => {
    log('info', 'Dropgate Server is shutting down...');
    if (enableUpload && !preserveUploads) {
        log('info', 'Clearing uploads and temp files upon shutdown...');
        cleanupDir(tmpDir);
        cleanupDir(uploadDir);
        log('info', 'Cleanup complete.');
    }
    // Gracefully stop accepting new connections.
    try {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 1500).unref();
    } catch {
        process.exit(0);
    }
};

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);
