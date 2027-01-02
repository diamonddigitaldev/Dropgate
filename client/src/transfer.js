import { DropgateClient, DropgateError, TransferStats, filenames, formatEta, lifetime } from './dropgate-core.js';
import { followConnection } from './upload-connection.js';

// The transfer window's page: hidden, sandboxed, in a session of its own, with
// no bridge but window.engine (transfer-preload.js). It runs core, holds every
// upload's key and link while the upload runs, and makes every request
// Dropgate makes, server checks included, downloads and deletes. Main sends it
// work and hears how it goes; the app's window never runs core. A finished
// upload's manage token stays here, and only here, until its card is removed
// or the app quits: main is told the upload's link, never its token. A
// download's link stays here too, from the moment main hands it over to read
// its list of files, until its card is removed or the app quits, so its
// download (and a retry) can be made from it: main keeps none of it. A file's
// bytes go between this page and the file service, over the MessagePort main
// hands this page, by the grant or output main made for it: never through
// main, and never by path.
//
// A direct transfer goes straight between this page and the other device, over
// WebRTC, which core finds through its server. A direct send's link and code go
// to main in a message of their own, never in a snapshot, and stop the moment
// core accepts a recipient. A link to receive one by stays here, as a
// download's does, until it has connected.
//
// Accounts: this page makes core's account calls for main, each with the
// number or the token main gives it, and keeps neither. An upload whose server
// wants a sign-in asks main for it, and holds the token only as long as it runs.

const engine = window.engine;

/** How much of a file one read asks for: constants.js' READ_PIECE_BYTES. */
const READ_PIECE_BYTES = 1024 * 1024;

/** How long before a paused transfer's deadline the notification comes. */
const PAUSE_WARNING_MS = 5 * 60 * 1000;

/** How often a transfer's progress alone is passed on: a change of step goes at once. */
const UPDATE_EVERY_MS = 250;

/** How often a transfer's speed and ETA are worked out: they change with time alone, too. */
const SPEED_EVERY_MS = 1000;

/** The statuses a transfer has while it's still going. */
const GOING = ['initializing', 'uploading', 'downloading', 'paused', 'completing', 'waiting', 'connecting', 'offered', 'transferring', 'reconnecting', 'finalising'];

// --- The file service ---

// The file service's port, taken only from this window's own preload. Main
// starts the file service with this window and stops it with it, and hands
// this page its port once the page is ready, before any work that needs it; a
// new port is taken whenever one comes.
let nextRequest = 0;
const waiting = new Map();
let takePort;
let port = new Promise((resolve) => {
    takePort = resolve;
});
window.addEventListener('message', (event) => {
    if (event.source !== window || event.data !== 'engine:port' || !event.ports?.[0]) return;
    const [p] = event.ports;
    p.onmessage = ({ data }) => {
        const answer = waiting.get(data?.id);
        if (!answer) return;
        waiting.delete(data.id);
        answer(data);
    };
    takePort(p);
    port = Promise.resolve(p);
});

/** Ask the file service, and wait for its answer. */
async function ask(request) {
    const p = await port;
    const id = nextRequest++;
    return new Promise((resolve) => {
        waiting.set(id, resolve);
        p.postMessage({ id, ...request });
    });
}

/** Core's SOURCE_UNAVAILABLE, with what happened to the file. */
const unavailable = (message) => new DropgateError({ code: 'SOURCE_UNAVAILABLE', message });

/**
 * A file main granted this page, as one of core's file sources: core asks for
 * one range at a time, and the file service reads just that, in pieces. Like a
 * browser's File, it can't be read once the file has changed since it was
 * chosen (the file service checks its size and modification time), so a file
 * edited during an upload, or while it's paused, is never sent part old, part
 * new: the upload fails SOURCE_UNAVAILABLE, as core's own sources.fileHandle()
 * does.
 */
class GrantedFile {
    constructor({ handle, name, size }) {
        this.handle = handle;
        this.name = name;
        this.size = size;
    }

    async read(start, end) {
        const bytes = new Uint8Array(end - start);
        for (let at = start; at < end; at += READ_PIECE_BYTES) {
            const answer = await ask({ op: 'read', handle: this.handle, start: at, end: Math.min(end, at + READ_PIECE_BYTES) });
            if (answer.changed) throw unavailable('A file changed after the upload started.');
            if (answer.gone) throw unavailable("A file can't be read any more: It was moved or deleted.");
            if (!answer.bytes) throw unavailable("A file couldn't be read.");
            bytes.set(answer.bytes, at - start);
        }
        return bytes;
    }
}

/** Core's OUTPUT_WRITE_FAILED, with the file service's reason (which names no file or folder). */
const notSaved = (answer) => new DropgateError({ code: 'OUTPUT_WRITE_FAILED', message: answer.failed || "The file couldn't be saved." });

/**
 * A file a download saves, as one of core's sinks: the file service opens it
 * in the output main granted (under the name it makes safe and unique there),
 * writes each piece as core gives it (core waits for each, so a slow disk
 * slows the download instead of filling memory), moves it into place once
 * it's whole (close), or deletes it (abort). Paused, core writes nothing, and
 * the file stays open in the file service.
 */
class OutputSink {
    /**
     * The file's sink. One that couldn't be opened is given all the same, and
     * fails at its first write or close with the file service's reason: core
     * puts a reason of its own on a sink function that throws.
     * @param {string} output
     * @param {{ name: string, size: number, index: number }} file
     */
    static async open(output, { name, size, index }) {
        const answer = await ask({ op: 'open', output, name, size, index });
        return new OutputSink(answer.sink ?? null, answer.sink ? null : notSaved(answer));
    }

    constructor(sink, failure = null) {
        this.sink = sink;
        this.failure = failure;
    }

    async write(chunk) {
        if (this.failure) throw this.failure;
        // A copy of just these bytes: a view's whole buffer would be copied with it otherwise.
        const answer = await ask({ op: 'write', sink: this.sink, bytes: chunk.byteLength === chunk.buffer.byteLength ? chunk : chunk.slice() });
        if (!answer.ok) throw notSaved(answer);
    }

    async close() {
        if (this.failure) throw this.failure;
        const answer = await ask({ op: 'close', sink: this.sink });
        if (!answer.ok) throw notSaved(answer);
    }

    async abort() {
        if (this.sink) await ask({ op: 'abort', sink: this.sink });
    }
}

/**
 * A bundle's ZIP, as core's one sink for it: core's ZIP writer gives it the
 * archive's bytes, and the file service names it for when it's saved. Core
 * takes a sink, not a function giving one, for a ZIP, so the file service's
 * is opened as the first bytes come.
 */
class ZipSink {
    #opening = null;

    constructor(output) {
        this.output = output;
    }

    /** The file service's sink, opened once. */
    #sink() {
        this.#opening ??= OutputSink.open(this.output, { name: '', size: 0, index: 0 });
        return this.#opening;
    }

    async write(chunk) {
        await (await this.#sink()).write(chunk);
    }

    async close() {
        await (await this.#sink()).close();
    }

    async abort() {
        if (this.#opening) await (await this.#opening).abort();
    }
}

// --- Servers ---

/** Main's answer to this page being ready: the app's name and version, for display only (core never sends them). */
let started = null;

/** Each server's client, by its address: a check makes a new one, as the app's Test always has, and an upload uses it. */
const clients = new Map();
const keyOf = (server) => `${server.allowInsecure ? 'insecure' : 'secure'} ${server.url}`;

/**
 * Every request core has going, so quitting can wait for them: a cancelled
 * upload tells its server as it ends, and the request that does isn't part of
 * its outcome. A POST counts until core has read its answer, which is short:
 * an upload cancelled as its server starts it is dropped only once that answer
 * has said which it is.
 */
const requests = new Set();
function countedFetch(input, init) {
    const request = fetch(input, init);
    const counted = init?.method === 'POST'
        ? request.then((answer) => answer.clone().text())
        : request;
    requests.add(counted);
    counted.then(() => requests.delete(counted), () => requests.delete(counted));
    return request;
}

/** Someone else's files, for a card to list: each by its safe name, as it's saved, so none reads as what it isn't (by a mark that turns the text after it round, say). Two may be the same: they're numbered as they're saved, not here, where a long list of one name would hold up every transfer. */
function filesToList(files) {
    return files.map(({ name, size }) => ({ name: filenames.sanitize(name), size }));
}

/** The clients whose server, as their check found it, takes uploads with no sign-in. */
const open = new WeakSet();

/** A server's client, not kept for others: auth is core's credential provider, for one upload's alone. */
async function makeClient(server, auth) {
    const { appInfo } = await started;
    return new DropgateClient({
        server: server.url,
        // Only an address typed with http:// is used over plain HTTP, and
        // then as it is: an https:// one is never retried over HTTP.
        allowInsecure: server.allowInsecure,
        appInfo,
        fetchFn: countedFetch,
        ...(auth ? { auth } : {}),
    });
}

async function newClient(server) {
    const client = await makeClient(server);
    clients.set(keyOf(server), client);
    return client;
}

const clientFor = async (server) => clients.get(keyOf(server)) ?? newClient(server);

/**
 * The client an upload runs on: its server's, where a check found that uploads
 * there need no sign-in. Otherwise one of its own, as core doesn't say which
 * upload it wants a credential for, and main shows it on that upload.
 */
async function clientForUpload(server, auth) {
    const checked = clients.get(keyOf(server));
    return checked && open.has(checked) ? checked : makeClient(server, auth);
}

// A server check: whether the server is there, and what it allows.
engine.onCheck(async ({ call, server }) => {
    let value;
    try {
        const client = await newClient(server);
        const compat = await client.server.connect({ timeoutMs: 5000 });
        if (compat.serverInfo?.capabilities?.upload?.credentialRequired !== true) open.add(client);
        value = {
            ok: true,
            baseUrl: client.server.baseUrl,
            serverVersion: compat.serverVersion,
            serverInfo: compat.serverInfo ? JSON.parse(JSON.stringify(compat.serverInfo)) : null,
            dgup: { compatible: compat.dgup.compatible, message: compat.dgup.message },
            dgdtp: { compatible: compat.dgdtp.compatible, message: compat.dgdtp.message },
        };
    } catch (error) {
        value = { ok: false, code: error?.code ?? null, message: error?.message || String(error) };
    }
    engine.answer(call, value);
});

// --- Accounts ---

/** Each account call main asks for, as core makes it. */
const ACCOUNT_CALLS = {
    'sign-in': async ({ account }, { number }) => {
        const { token, expiresAt, role, name } = await account.signIn({ number });
        return { token, expiresAt, role, name: name || null };
    },
    'sign-out': async ({ account }, { token }) => {
        await account.signOut({ token });
        return {};
    },
    // Part of a server's check, so it's given as long.
    session: async ({ account }, { token }) => {
        const { role, name, expiresAt } = await account.session({ token, timeoutMs: 5000 });
        return { role, name: name || null, expiresAt };
    },
    rotate: async ({ account }, { token: held }) => {
        const { number, token, expiresAt } = await account.rotateNumber({ token: held });
        return { number, token, expiresAt };
    },
    redeem: async ({ account }, { invite }) => {
        const { number, token, expiresAt, role, name } = await account.redeem({ invite });
        return { number, token, expiresAt, role, name: name || null };
    },
    // An admin's, for Manage Accounts.
    accounts: async ({ admin }, { token }) => {
        const { accounts, invites } = await admin.list({ token });
        return { accounts: accounts.map(listed), invites: invites.map(({ id, role, name, expiresAt }) => ({ id, role, name: name || null, expiresAt })) };
    },
    invite: async ({ admin }, { token, role, name }) => {
        const { id, link, expiresAt } = await admin.invite({ token, role, name });
        return { id, link, expiresAt };
    },
    withdraw: async ({ admin }, { token, id }) => {
        await admin.revokeInvite({ token, id });
        return {};
    },
    change: async ({ admin }, asked) => listed(await admin.update(asked)),
    remove: async ({ admin }, { token, id }) => {
        await admin.remove({ token, id });
        return {};
    },
};

/** An account, as a server's list has it. */
const listed = ({ id, role, name, disabled, you }) => ({ id, role, name: name || null, disabled, you });

/** The account calls under way: quitting waits for them. */
const accountCalls = new Set();

engine.onAccount((asked) => {
    const answered = answerAccount(asked);
    accountCalls.add(answered);
    answered.finally(() => accountCalls.delete(answered));
});

/** Answer one, with core's words and code where it failed, which never hold what it was given. */
async function answerAccount({ call, server, action, ...secret }) {
    let value;
    try {
        value = await ACCOUNT_CALLS[action](await clientFor(server), secret);
    } catch (error) {
        const wait = error?.details?.retryAfterMs;
        value = {
            message: error?.message || 'The request failed. Try again.', code: DropgateError.is(error) ? error.code : null,
            ...(Number.isFinite(wait) && wait >= 0 ? { retryAfterMs: Math.ceil(wait) } : {}),
        };
    }
    engine.answer(call, value);
}

// --- Transfers ---

/**
 * Every transfer main has handed over and that hasn't ended, by the ID main
 * gave it, from the moment this page is told of it: so a Cancel or a quit
 * reaches one that core doesn't have yet. `cancel` aborts the signal core is
 * given with it; `operation` is core's, once there is one; `ended` settles
 * once main has been told how it ended.
 */
const running = new Map();

/** Run a transfer from the moment main hands it over, whatever comes of it. */
function run(id, work) {
    const transfer = {
        cancel: new AbortController(), client: null, operation: null, ended: null, sent: null, lastSent: 0, trailing: null, pauseEnding: { timer: null, deadline: null },
        begun: false, reconnecting: false, stats: new TransferStats(), done: 0, speed: null, share: null,
    };
    running.set(id, transfer);
    transfer.ended = work(transfer).finally(() => running.delete(id));
}

/** Wait for `promise`, but no longer than the transfer's own life: cancelled first, it rejects at once. */
function whileWanted({ cancel: { signal } }, promise) {
    return new Promise((resolve, reject) => {
        const stop = () => reject(signal.reason);
        if (signal.aborted) stop();
        signal.addEventListener('abort', stop, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
}

/** How a transfer that never started in core ended: cancelled, or why it couldn't. */
const neverStarted = (transfer, error) => (transfer.cancel.signal.aborted || DropgateError.is(error, 'OPERATION_CANCELLED') ? { status: 'cancelled' } : failure(error, false));

/**
 * Each finished upload's server, its ID there and its manage token, by the ID
 * main gave it, for its Delete: from its completion until main says its card
 * is gone (engine:forget), it's deleted, or the app quits.
 */
const finished = new Map();

/**
 * Each download's server, the upload's ID there and the secret from its link,
 * by the ID main gave it: from the moment main handed over the link until its
 * card is gone (engine:forget) or the app quits. Main never keeps the link. A
 * direct transfer's is the link whole (direct), until it has connected: it
 * works no more after.
 */
const links = new Map();

/**
 * What main hears of a snapshot: core's own fields, which never name a file or
 * hold a key, whether it's reconnecting, and its speed and ETA, once known. A
 * direct transfer's status says it's reconnecting, and its code's state goes
 * with the code (tellShare()).
 */
const DIRECT_FIELDS = ['status', 'text', 'percent', 'processedBytes', 'totalBytes', 'fileIndex', 'totalFiles', 'canPause', 'deadline', 'pausedBy', 'stalled', 'peerAway'];
const SNAPSHOT_FIELDS = ['status', 'phase', 'text', 'percent', 'processedBytes', 'totalBytes', 'fileIndex', 'totalFiles', 'canPause', 'deadline'];
const pick = (snapshot, { rules: { direct }, reconnecting, speed }) => ({
    ...Object.fromEntries((direct ? DIRECT_FIELDS : SNAPSHOT_FIELDS).filter((field) => snapshot[field] !== undefined).map((field) => [field, snapshot[field]])), ...(direct ? {} : { reconnecting }), ...speed,
});

/** A change of step goes to main at once; progress alone at most every UPDATE_EVERY_MS. */
const stepOf = ({ status, phase, text, canPause, deadline, fileIndex, pausedBy, stalled, peerAway }, reconnecting) => JSON.stringify([status, phase, text, canPause, deadline, fileIndex, pausedBy, stalled, peerAway, reconnecting]);

/** Whether an upload's server answers now, with nothing of the upload in the asking. A redirect is no answer: like core's requests, it's never followed. It never rejects. */
async function serverAnswers(server, signal) {
    try {
        const res = await countedFetch(new URL('/api/info', server.url), { method: 'HEAD', credentials: 'omit', cache: 'no-store', redirect: 'error', signal });
        return res.status < 500;
    } catch {
        return false;
    }
}

/** A download is reconnecting while core gives a deadline: it's paused with one too. */
const downloadConnection = { follow: ({ status, deadline }) => ({ reconnecting: status === 'downloading' && typeof deadline === 'number' }) };

/**
 * Whether bytes are on their way, by the web page's rules: an upload's piece is
 * being sent, or a download's bytes have started to come. Paused, reconnecting,
 * finishing or sending a piece again, a transfer has no speed. Nor has a direct
 * one whose files are stuck.
 */
const uploadMoving = ({ status, phase, deadline }) => status === 'uploading' && phase === 'chunk' && deadline === null;
const downloadMoving = ({ status, processedBytes, deadline }) => status === 'downloading' && processedBytes > 0 && typeof deadline !== 'number';
const directMoving = ({ status, stalled }) => status === 'transferring' && !stalled;

/** What differs between the kinds: when each is moving, and what its connection is followed by. */
const UPLOAD = { isMoving: uploadMoving };
const DOWNLOAD = { isMoving: downloadMoving, connection: downloadConnection };
const DIRECT = { isMoving: directMoving, connection: { follow: () => ({ reconnecting: false }) }, direct: true };

/**
 * Work out a transfer's speed and ETA from here, as core does for the web page
 * too. The ETA goes as text: core writes it, and the app's window runs no core.
 * With no end known, or once it has stalled, there's neither.
 */
function measure(transfer, now) {
    const { speed, endsAt } = transfer.stats.read(now);
    transfer.speed = speed && endsAt !== null ? { rate: Math.round(speed), eta: formatEta(endsAt, now) } : null;
}

/** Take a snapshot into its transfer's speed. `since`: what has come since the last one took from then. */
function count(transfer, { processedBytes = 0, totalBytes = 0 }, moving, since) {
    const now = Date.now();
    if (since !== undefined) transfer.stats.update(transfer, { done: transfer.done, total: totalBytes, state: 'moving' }, since);
    transfer.stats.update(transfer, { done: processedBytes, total: totalBytes, state: moving ? 'moving' : 'waiting' }, now);
    transfer.done = processedBytes;
    if (!moving) transfer.speed = null;
}

/**
 * Why a transfer failed, for main: core's reason, its code, and whether the
 * server had taken the upload's start when it did (begun: from then on, bytes
 * are sent). Main moves an upload that allows it to another server only for
 * one that hadn't begun.
 */
const failure = (error, begun) => ({
    status: 'error', message: error?.message || String(error), ...(DropgateError.is(error) ? { code: error.code } : {}), begun,
});

/**
 * A direct transfer's error, without what the server said: its reason is a
 * notification's too, which names no server or file, and the server is often
 * of the other person's choosing. Core's own words for the code stand in.
 * Core repeats a server only for these statuses here: for any other, such as
 * an address that isn't a Dropgate server's, the words are its own.
 */
const inOurWords = (error) => (DropgateError.is(error) && (error.status === 429 || error.status >= 500) ? new DropgateError({ code: error.code }) : error);

/**
 * Follow a transfer that has started in core: main hears each snapshot, and
 * its one outcome is given back, as main is told of it (`done` puts a
 * completed one's). Once core says an upload is
 * uploading, its server has taken its start (core's status after its POST is
 * answered), and it has begun. Given an upload's server, that's asked whether
 * it's back while the upload is reconnecting (upload-connection.js).
 */
async function follow(id, transfer, operation, rules, done, server = null) {
    Object.assign(transfer, { operation, rules });
    const connection = server ? followConnection({ ask: (signal) => serverAnswers(server, signal), changed: () => report(operation.snapshot) }) : rules.connection;
    const report = (snapshot) => {
        if (!['initializing', 'failed', 'cancelled'].includes(snapshot.status)) transfer.begun = true;
        const { reconnecting, since } = connection.follow(snapshot);
        transfer.reconnecting = reconnecting;
        count(transfer, snapshot, rules.isMoving(snapshot), since);
        // Before the snapshot that says so: the moment a recipient is accepted, there's nothing to give out.
        if (operation.share) tellShare(id, transfer, snapshot);
        send(id, transfer, snapshot);
    };
    report(operation.snapshot);
    operation.subscribe(report);
    // Its speed and ETA, whether or not anything new has come.
    const measuring = setInterval(() => {
        const before = transfer.speed;
        measure(transfer, Date.now());
        if (transfer.speed?.rate !== before?.rate || transfer.speed?.eta !== before?.eta) send(id, transfer, operation.snapshot, { now: true });
    }, SPEED_EVERY_MS);

    // Its one outcome: completed, cancelled or failed.
    const outcome = await operation.result;
    running.delete(id);
    clearInterval(measuring);
    clearTimeout(transfer.trailing);
    warnBeforeDeadline(id, transfer, null);
    if (outcome.status === 'completed') return done(outcome.value);
    if (outcome.status === 'failed') return failure(rules.direct ? inOurWords(outcome.error) : outcome.error, transfer.begun);
    // The other device's doing is said as such: whoever cancelled it here knows.
    const { by, declined } = outcome.cancellation ?? {};
    return { status: 'cancelled', ...(rules.direct && by === 'peer' ? { by, declined: declined === true } : {}) };
}

/** Core's credential provider for one upload or direct send: main gives the sign-in it has for its server, or asks the person for one. */
const signInFor = (id, transfer) => ({ operation, reason }) => engine.credential({ id, operation, reason, begun: transfer.begun });

engine.onUpload(({ id, server, options, files }) => run(id, async (transfer) => {
    let operation;
    try {
        const sources = files.map((file) => new GrantedFile(file));
        operation = (await whileWanted(transfer, clientForUpload(server, signInFor(id, transfer)))).hosted.upload({
            files: sources.length === 1 ? sources[0] : sources,
            lifetimeMs: lifetime.toMs(options.lifetime.value, options.lifetime.unit),
            maxDownloads: options.maxDownloads,
            encrypt: options.encrypt,
            signal: transfer.cancel.signal,
        });
    } catch (error) {
        engine.finished(id, neverStarted(transfer, error));
        return;
    }
    engine.finished(id, await follow(id, transfer, operation, UPLOAD, (value) => {
        finished.set(id, { server, upload: value.id, manageToken: value.manageToken });
        return { status: 'success', link: value.downloadUrl };
    }, server));
}));

// A download's link: read its list of files from its server, with no lease,
// so nothing is counted, and keep the link for its download. One that can't be
// read is answered with why, and nothing of it is kept.
engine.onMetadata(async ({ id, call, link }) => {
    let value;
    try {
        const url = new URL(link);
        // Kept from now, so a card gone while its list is read takes it with it.
        const kept = {
            server: { url: url.origin, allowInsecure: url.protocol === 'http:' },
            upload: url.pathname.slice(1).toLowerCase(),
            secret: url.hash.slice(1) || undefined,
        };
        links.set(id, kept);
        const meta = await (await clientFor(kept.server)).hosted.metadata({ id: kept.upload, secret: kept.secret });
        value = { files: filesToList(meta.files), encrypted: meta.encrypted };
    } catch (error) {
        links.delete(id);
        value = { message: error?.message || "The link's list of files couldn't be read." };
    }
    engine.answer(call, value);
});

// Download one, from the link kept for it, into the output main granted the
// file service: core takes a lease, counted as one download, and gives each
// file to a sink there as it starts, or, as one ZIP, its ZIP writer's bytes to
// one sink. Of a bundle, only the files chosen (by index) are asked for.
engine.onDownload(({ id, output, files, asZip }) => run(id, async (transfer) => {
    const kept = links.get(id);
    let operation;
    try {
        if (!kept) throw new Error('Paste the link again.');
        operation = (await whileWanted(transfer, clientFor(kept.server))).hosted.download({
            id: kept.upload,
            secret: kept.secret,
            ...(files ? { files } : {}),
            asZip,
            sink: sinkOf(output, asZip),
            signal: transfer.cancel.signal,
        });
    } catch (error) {
        engine.finished(id, neverStarted(transfer, error));
        return;
    }
    engine.finished(id, await follow(id, transfer, operation, DOWNLOAD, () => ({ status: 'success' })));
}));

/** Core's sink for an output main granted: one ZIP's, or one for each file as it starts. */
const sinkOf = (output, asZip) => (asZip ? new ZipSink(output) : (file) => OutputSink.open(output, file));

// --- Direct transfers ---

/** How sure a completed direct transfer is of the files: core's word. */
const delivered = ({ assurance }) => ({ status: 'success', assurance });

/**
 * A direct transfer's client: one of its own, so quitting ends that transfer
 * alone, and a send's sign-in is asked for on its own card.
 */
async function directClient(transfer, server, auth) {
    const client = await whileWanted(transfer, makeClient(server, auth));
    transfer.client = client;
    return client.direct;
}

/** Tell main what a direct send gives out, whenever that changes: its link and code, or null once core has accepted a recipient or it's over. */
function tellShare(id, transfer, { code: codeState, lastCodeTry: lastTry }) {
    const { link, code } = transfer.operation.share();
    const share = link === null ? null : { link, code, codeState: code === null && codeState === 'ready' ? 'unavailable' : codeState, lastTry };
    const now = JSON.stringify(share);
    if (now === transfer.share || (share === null && transfer.share === null)) return;
    transfer.share = share === null ? null : now;
    engine.directShare(id, share);
}

// Send files straight to another device: core opens it on the server (asking
// for a sign-in, if sending there needs one), then gives the link and code.
engine.onDirectSend(({ id, server, direct, files }) => run(id, async (transfer) => {
    let operation;
    try {
        const { send: sendDirect } = await directClient(transfer, server, signInFor(id, transfer));
        operation = await sendDirect({ files: files.map((file) => new GrantedFile(file)), direct, signal: transfer.cancel.signal });
    } catch (error) {
        engine.finished(id, neverStarted(transfer, inOurWords(error)));
        return;
    }
    engine.finished(id, await follow(id, transfer, operation, DIRECT, delivered));
}));

// A direct transfer's link: kept for when it connects. Its server is asked nothing.
engine.onDirectLink(({ id, link }) => {
    const { origin, protocol } = new URL(link);
    links.set(id, { server: { url: origin, allowInsecure: protocol === 'http:' }, direct: link });
});

// Connect to a direct transfer's sender, by the link kept for it or by a code,
// and answer with the files it offers. One that ends without offering any is
// answered with how, and nothing more is told of it.
engine.onDirectConnect(({ id, call, direct, server, code }) => run(id, async (transfer) => {
    const kept = links.get(id);
    let operation;
    try {
        if (!code && !kept?.direct) throw new Error('Paste the link again.');
        const { receive } = await directClient(transfer, code ? server : kept.server);
        operation = await receive({ ...(code ? { code } : { link: kept.direct }), direct, signal: transfer.cancel.signal });
    } catch (error) {
        engine.answer(call, neverStarted(transfer, inOurWords(error)));
        return;
    }
    const outcome = follow(id, transfer, operation, DIRECT, delivered);
    // An offer that's too large ends it, as does anything that stops it before it's in.
    const offer = await operation.offer().catch(() => null);
    if (!offer || offer.tooLarge) {
        engine.answer(call, await outcome);
        return;
    }
    links.delete(id);
    engine.answer(call, { files: filesToList(offer.files) });
    // Main makes a code's card only now, so it's told where it is again.
    if (running.get(id) === transfer) send(id, transfer, operation.snapshot, { now: true });
    const ended = await outcome;
    engine.finished(id, transfer.failed ?? ended);
}));

// Take the files, into the output main granted. One that can't be taken ends, with why.
engine.onDirectAccept(async ({ id, output, asZip }) => {
    const transfer = running.get(id);
    try {
        await transfer?.operation?.accept({ sink: sinkOf(output, asZip), asZip });
    } catch (error) {
        transfer.failed = failure(error, true);
        transfer.cancel.abort();
    }
});

// Turn the files down: the sender is told.
engine.onDirectDecline(({ id }) => {
    const transfer = running.get(id);
    transfer?.operation?.decline?.().catch(() => transfer.cancel.abort());
});

/** Tell main where a transfer is: a new step at once, progress alone at most every UPDATE_EVERY_MS. */
function send(id, transfer, snapshot, { now = false } = {}) {
    const { status, canPause, deadline, pausedBy } = snapshot;
    // Paused, the server holds it until its deadline, and nothing resumes it but Resume. Core lets a paused one
    // pause again, but not while it's still asking the server to resume it. No server holds a direct one: its own pause limit, or the other device's, ends it.
    // A direct one's pause limit counts on while it reconnects, held still: its deadline then may be the reconnecting's.
    const { direct } = transfer.rules;
    if (status !== 'paused' && !(direct && pausedBy)) warnBeforeDeadline(id, transfer, null);
    if (status === 'paused' && (direct || canPause) && deadline) warnBeforeDeadline(id, transfer, deadline);

    const step = stepOf(snapshot, transfer.reconnecting);
    clearTimeout(transfer.trailing);
    const wait = transfer.lastSent + UPDATE_EVERY_MS - Date.now();
    if (now || step !== transfer.sent || wait <= 0) {
        transfer.sent = step;
        transfer.lastSent = Date.now();
        engine.update(id, pick(snapshot, transfer));
    } else {
        transfer.trailing = setTimeout(() => send(id, transfer, transfer.operation.snapshot, { now: true }), wait);
    }
}

/**
 * The notification that a paused transfer will end, as its server drops it or
 * its pause limit runs out, 5 minutes before its deadline, or at once when less is left: nothing resumes it by
 * itself. With null, or a new deadline, the one waiting is called off. Pausing
 * again renews the deadline, and so the notification. Its timer is here, where
 * core's own deadline timer is.
 */
function warnBeforeDeadline(id, transfer, deadline) {
    const { pauseEnding } = transfer;
    if (deadline === pauseEnding.deadline) return;
    clearTimeout(pauseEnding.timer);
    transfer.pauseEnding = { timer: null, deadline };
    if (deadline === null) return;
    const wait = Math.max(0, deadline - PAUSE_WARNING_MS - Date.now());
    transfer.pauseEnding.timer = setTimeout(() => engine.pauseEnding(id, deadline), wait);
}

/** Pause or resume a transfer; the answer is core's reason when it couldn't, or nothing. */
async function pauseOrResume({ id, call }, pause) {
    const transfer = running.get(id);
    let value = {};
    if (transfer?.operation) {
        const { operation } = transfer;
        try {
            await (pause ? operation.pause() : operation.resume());
        } catch (error) {
            // It moved on before the click landed: it's finishing, or a pause is already settling.
            const ended = !GOING.includes(operation.snapshot.status);
            if (!ended && !DropgateError.is(error, 'PAUSE_UNAVAILABLE')) {
                // The server refused the pause, or couldn't be asked to resume: nothing changed.
                value = { message: error?.message || (pause ? "It couldn't be paused." : "It couldn't be resumed.") };
            }
        } finally {
            // The buttons, as it is now: a click disabled its own.
            if (running.get(id) === transfer) send(id, transfer, operation.snapshot, { now: true });
        }
    }
    engine.answer(call, value);
}

engine.onPause((work) => pauseOrResume(work, true));
engine.onResume((work) => pauseOrResume(work, false));
engine.onCancel(({ id }) => running.get(id)?.cancel.abort());

// Delete a finished upload from its server, with its manage token, which then
// goes. One the server no longer has (it expired, or reached its download
// limit) is gone all the same: its link no longer works either way.
engine.onDelete(async ({ id, call }) => {
    const kept = finished.get(id);
    let value = {};
    if (!kept) {
        value = { message: "This upload can't be deleted from here any more." };
    } else {
        try {
            await (await clientFor(kept.server)).hosted.delete({ id: kept.upload, manageToken: kept.manageToken });
            finished.delete(id);
        } catch (error) {
            if (DropgateError.is(error, 'NOT_FOUND')) finished.delete(id);
            else value = { message: error?.message || "The upload couldn't be deleted." };
        }
    }
    engine.answer(call, value);
});

// Its card is gone: so is its manage token, or its link.
engine.onForget(({ id }) => {
    finished.delete(id);
    links.delete(id);
});

// The app is quitting: every finished upload's manage token and every
// download's link are forgotten, every transfer is cancelled (an upload's
// server asked to drop it, a download's file deleted and its lease
// released, a direct transfer's other device told the app closed), and main is
// answered once they've all ended and every request still going has finished:
// the ones telling the servers among them. Nothing here outlives the app.
engine.onQuit(async ({ call }) => {
    finished.clear();
    links.clear();
    const transfers = [...running.values()];
    for (const { client, cancel } of transfers) {
        // A direct one core has: its own client ends it, whatever its step.
        if (client) client.direct.appClosing();
        else cancel.abort();
    }
    await Promise.allSettled(transfers.map(({ ended }) => ended));
    // One asked for, or answered, just now may not have made its next request yet.
    do {
        await Promise.allSettled([...requests, ...accountCalls]);
        await new Promise((resolve) => { setTimeout(resolve, 50); });
    } while (requests.size > 0 || accountCalls.size > 0);
    engine.answer(call, {});
});

// Ready: main hands over the file service's port, then the work waiting.
started = engine.ready();
