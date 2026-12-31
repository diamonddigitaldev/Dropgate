'use strict';

const { randomUUID } = require('crypto');
const path = require('path');
const { BrowserWindow, MessageChannelMain, utilityProcess } = require('electron');
const { ENGINE, FILE_SERVICE, INTERFACE_UNAVAILABLE, TRANSFERS } = require('./constants');
const { answerOf, credentialRequest, deadlineOf, isId, outcomeOf, savedOf, shareOf, snapshotOf } = require('./core/payloads');

// The transfer host: the hidden transfer window, which runs core and makes
// every request Dropgate makes, and the file service, which reads the files
// it sends and writes the files it downloads. Main starts both together on
// demand, and hands each one end of one MessageChannel, so a file's bytes go
// between the file service and the transfer window and never through main.
//
// - They start with the first server check or upload, and close
//   TRANSFERS.WINDOW_IDLE_MS after the last of the transfer window's work
//   ends (no upload running or paused there, no call waiting, and no
//   finished upload's manage token held for its Delete), unless more comes
//   first. The file service lives as long as the transfer window: it
//   holds no file but those granted for an upload running or paused. (Started
//   only for an upload and stopped after it, the app crashed in CI on Linux.)
//
// - The transfer window is sandboxed, isolated and without Node, in the kit's
//   isolated "transfer" session (in memory, no permission ever granted, no
//   kit bridge), with its own preload and page, whose CSP allows nothing but
//   its own scripts and requests to servers. It can't navigate or open a
//   window, and its timers aren't slowed while it's hidden: core's timeouts
//   and a paused upload's deadline run on them.
// - Its channels are answered for its page in that session only
//   (kit.ipc.handle(…, { session })), each message's upload must be one main
//   started there, and each payload is checked before anything is done with
//   it (core/payloads.js): the page is never trusted.
// - The file service is a utility process with no window and no session. It
//   reads a file only for a grant main made as its upload started, with the
//   path main holds, and writes one only for an output main granted as its
//   download started, into the folder main chose; each is revoked as its
//   transfer ends. It tells main where each download landed (saved: a
//   bundle's own folder, for one saved as files), and nothing else.
// - A finished upload's manage token stays in the transfer window, which
//   deletes the upload with it when asked, until its card is removed
//   (engine:forget) or the app quits (engine:quit); so does a download's
//   link, from the moment main hands it over to read its list of files.
//   Main knows only which transfers it holds one for: neither leaves the
//   transfer window, and main never keeps the link it passed on.
// - Core's account calls are made there too (engine:account): main passes on
//   an account number or a token for each, and keeps the sign-ins itself. An
//   upload whose server wants a sign-in asks main for it (engine:credential),
//   and waits: main says what server that is, never the page.
// - A direct transfer runs there too: its device-to-device connection is the
//   transfer window's own. A link to receive one by goes there, to be kept as
//   a download's is until it has connected; a code is passed on once. What a
//   direct send gives out, its link and code, comes back in a message of its
//   own (engine:direct-share), never in a snapshot.
// - While an adapter is chosen, the transfer session's every request goes
//   through the network service (network-host.js). A launch's work waits to
//   hear whether the adapter's there; with it gone, a check, a list of files
//   and a delete are answered with why, asking nothing, and one that fails as
//   it goes says why too, rather than blaming the server.

/**
 * Start answering the transfer window's channels. Call once the app is ready
 * (after kit.ready): the session is made then.
 * @param {object} options
 * @param {any} options.kit - The kit, from start().
 * @param {{ name: string, version: string }} options.appInfo - For core, for display only.
 * @param {(id: string, snapshot: object) => void} options.onUpdate - An upload's snapshot.
 * @param {(id: string, deadline: number) => void} options.onPauseEnding - A paused upload's server drops it at this time.
 * @param {(id: string, result: object) => void} options.onFinished - An upload's or a download's one outcome.
 * @param {(ids: string[]) => void} [options.onTokensLost] - The transfer window stopped holding these finished uploads' manage tokens, or these downloads' links.
 * @param {(id: string, filePath: string) => void} [options.onSaved] - A download's file is in place, here.
 * @param {(id: string, share: { link: string, code: string | null, codeState: string, lastTry: string | null } | null) => void} [options.onShare] - What a direct send's sender gives out now, or null once a recipient is accepted.
 * @param {(id: string, asked: { reason: 'required' | 'expired', begun: boolean }) => Promise<string | null>} [options.onCredential] - An upload running wants a sign-in for its server: its token, or null for none.
 * @param {string} [options.partials] - The partial folder, where the file service writes a download until it's whole.
 * @param {{ refusal: () => string | null, whenSettled: () => Promise<void> }} [options.network] - The chosen adapter (network-host.js): why nothing can connect now, and when that's known.
 */
function createTransferHost({
    kit, appInfo, onUpdate, onPauseEnding, onFinished, onTokensLost = () => {}, onSaved = () => {}, onShare = () => {}, onCredential = () => Promise.resolve(null), partials = '', network = { refusal: () => null, whenSettled: () => Promise.resolve() },
}) {
    const session = kit.sessions.isolated('transfer');

    /** @type {BrowserWindow | null} */
    let win = null;
    /** @type {Electron.UtilityProcess | null} */
    let fileService = null;
    /** The transfer window's end of the channel to the file service, until it's ready for it. */
    let windowPort = null;
    let ready = false;
    /** What's waiting for the transfer window to be ready: [channel, payload]. */
    let queued = [];
    /** Whether main is closing them: as the app quits, or the transfer window has had nothing to do for a while. */
    let closing = false;
    /** The timer that closes the transfer window once it has had nothing to do for a while. */
    let idleTimer = null;
    /** The transfers running there: each one's kind, whether it's direct, the read grants an upload was given, and a download's output. */
    const running = new Map();
    /** Each download's output, back to the download. */
    const outputs = new Map();
    /** The calls waiting for the transfer window's answer. */
    const calls = new Map();
    /** How many sign-ins, sign-outs and new numbers servers are being asked for: quitting waits for them. */
    let asking = 0;
    /** Whether a hosted transfer ended cancelled since the transfer window started: a request telling its server so may still be going there. */
    let telling = false;
    /** The finished uploads whose manage tokens the transfer window holds, and the downloads whose links it holds, by ID: never the tokens or links. */
    const kept = new Set();
    /** The file service's exit, while it runs. */
    let fileServiceExit = null;

    const known = (id) => isId(id) && running.has(id);

    /** Refuse any page but the transfer window main made: the session is its alone, and so is each channel. */
    const fromTransferWindow = (event) => {
        if (!win || win.isDestroyed() || event.sender !== win.webContents) throw new Error('Not the transfer window.');
    };

    kit.ipc.handle(ENGINE.READY, async (event) => {
        fromTransferWindow(event);
        // Nothing goes out until the session's proxy is what the chosen adapter needs.
        await network.whenSettled();
        fromTransferWindow(event);
        ready = true;
        handPort();
        for (const [channel, payload] of queued.splice(0)) win.webContents.send(channel, payload);
        return { appInfo };
    }, { session });

    /** Refuse a message about an upload main didn't start there, or that has ended. */
    const runningId = (id, refusal) => {
        if (!known(id)) throw new Error(refusal);
        return id;
    };

    kit.ipc.handle(ENGINE.UPDATE, (event, id, snapshot) => {
        fromTransferWindow(event);
        const { direct } = running.get(runningId(id, 'Expected a snapshot of an upload running.'));
        onUpdate(id, snapshotOf(snapshot, { direct }));
    }, { session });

    kit.ipc.handle(ENGINE.DIRECT_SHARE, (event, id, share) => {
        fromTransferWindow(event);
        const refusal = 'Expected what a direct send running gives out.';
        const { kind, direct } = running.get(runningId(id, refusal));
        if (kind !== 'upload' || !direct) throw new Error(refusal);
        onShare(id, shareOf(share));
    }, { session });

    kit.ipc.handle(ENGINE.PAUSE_ENDING, (event, id, deadline) => {
        fromTransferWindow(event);
        onPauseEnding(runningId(id, 'Expected a deadline of an upload running.'), deadlineOf(deadline));
    }, { session });

    kit.ipc.handle(ENGINE.FINISHED, (event, id, result) => {
        fromTransferWindow(event);
        const { kind, direct } = running.get(runningId(id, 'Expected how an upload running finished.'));
        const outcome = outcomeOf(result, { direct });
        // A completed upload has its link, and a download none: its file is in its folder. A direct transfer leaves nothing on a server.
        if (outcome.status === 'success' && Boolean(outcome.link) !== (kind === 'upload' && !direct)) throw new Error('Expected how an upload running finished.');
        // A cancelled one's server may still be told so, or not even have answered yet: quitting waits for that.
        if (outcome.status === 'cancelled' && !direct) telling = true;
        // A completed upload's manage token stays there, for its Delete (a download's link is there already).
        if (outcome.status === 'success' && !direct) kept.add(id);
        end(id);
        onFinished(id, outcome);
    }, { session });

    kit.ipc.handle(ENGINE.ANSWER, (event, call, value) => {
        fromTransferWindow(event);
        const answer = isId(call) ? calls.get(call) : undefined;
        if (!answer) throw new Error('Expected the answer to a call.');
        let checked;
        try {
            checked = answerOf(answer.kind, value);
        } catch (error) {
            // A server's own answer can be refused here, or a sender's offer: what asked would wait for good.
            if (answer.account || answer.kind === 'offer') {
                calls.delete(call);
                answer.reject(error);
                // Main forgets this connecting, so whatever it's at is stopped there.
                if (answer.kind === 'offer') win.webContents.send(ENGINE.CANCEL, { id: answer.id });
                idleSoon();
            }
            throw error;
        }
        calls.delete(call);
        answer.resolve(checked);
        idleSoon();
    }, { session });

    kit.ipc.handle(ENGINE.CREDENTIAL, async (event, request) => {
        fromTransferWindow(event);
        const { id, operation, reason, begun } = credentialRequest(request);
        const upload = known(id) && running.get(id).kind === 'upload' ? running.get(id) : null;
        if (!upload || operation !== (upload.direct ? 'direct.send' : 'hosted.upload')) throw new Error('Expected what a sign-in is for.');
        const token = await onCredential(id, { reason, begun });
        // Ended while it waited: it's given nothing.
        return token && known(id) ? { token } : null;
    }, { session });

    /** Hand the transfer window its port to the file service, once its page is ready for it. */
    function handPort() {
        if (!ready || !windowPort) return;
        win.webContents.postMessage(ENGINE.PORT, null, [windowPort]);
        windowPort = null;
    }

    /** Start the file service, with one end of a new channel; the transfer window gets the other once it's ready. */
    function startFileService() {
        fileService = utilityProcess.fork(path.join(__dirname, 'file-service.js'), [partials], {
            serviceName: 'Dropgate Client File Service',
            stdio: 'ignore',
        });
        const child = fileService;
        fileServiceExit = new Promise((resolve) => child.on('exit', resolve));
        // Where a download landed: for its own output only, an absolute path.
        child.on('message', (message) => {
            let saved;
            try {
                saved = savedOf(message, (output) => outputs.has(output));
            } catch {
                return;
            }
            onSaved(outputs.get(saved.output), saved.path);
        });
        const { port1, port2 } = new MessageChannelMain();
        fileService.postMessage({ type: FILE_SERVICE.PORT }, [port2]);
        windowPort = port1;
    }

    /** Stop the file service, with the transfer window. */
    function stopFileService() {
        fileService?.kill();
        fileService = null;
        fileServiceExit = null;
        windowPort = null;
        outputs.clear();
    }

    /** Whether the transfer window has anything to do or keep: an upload, a call waiting, a manage token. */
    const working = () => running.size > 0 || calls.size > 0 || kept.size > 0;

    /** With nothing running there, no call waiting and no token held, the transfer window closes after a while; any work calls that off. */
    function idleSoon() {
        clearTimeout(idleTimer);
        idleTimer = null;
        if (!win || working()) return;
        idleTimer = setTimeout(() => {
            idleTimer = null;
            if (!working()) close();
        }, TRANSFERS.WINDOW_IDLE_MS);
    }

    /**
     * Stop the transfer window and the file service: whatever runs there ends
     * with them, untold. Gives a promise that resolves once the file service
     * has exited (at most 3 seconds), so nothing holds a partial file open
     * when the partial folder is emptied.
     */
    function close() {
        clearTimeout(idleTimer);
        idleTimer = null;
        closing = true;
        const exited = fileServiceExit;
        if (win && !win.isDestroyed()) win.destroy();
        else stopped('The transfer window stopped.');
        let timer;
        return Promise.race([exited ?? Promise.resolve(), new Promise((resolve) => { timer = setTimeout(resolve, 3_000); })]).finally(() => clearTimeout(timer));
    }

    /** Start the transfer window, if it isn't running. */
    function start() {
        clearTimeout(idleTimer);
        idleTimer = null;
        if (win) return;
        closing = false;
        startFileService();

        win = new BrowserWindow({
            show: false,
            webPreferences: {
                preload: path.join(__dirname, 'transfer-preload.js'),
                session,
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                spellcheck: false,
                backgroundThrottling: false,
            },
        });
        win.removeMenu();
        const contents = win.webContents;
        contents.on('will-navigate', (event) => event.preventDefault());
        contents.on('will-redirect', (event) => event.preventDefault());
        contents.setWindowOpenHandler(() => ({ action: 'deny' }));
        contents.on('will-attach-webview', (event) => event.preventDefault());
        // It stopped (closed by quitting, or its renderer crashed): what ran there ends with it.
        // 'closed' comes inside destroy() however the window goes, so while `ready` is true its page is there to send to.
        win.on('closed', () => stopped('The transfer window stopped.'));
        contents.on('render-process-gone', () => {
            if (win && !win.isDestroyed()) win.destroy();
        });
        win.loadFile(path.join(__dirname, 'transfer.html'));
    }

    /**
     * The transfer window and the file service are gone: every call is
     * answered, and every upload there fails, unless main closed them as the
     * app quits.
     */
    function stopped(message) {
        win = null;
        ready = false;
        queued = [];
        telling = false;
        stopFileService();
        // Its tokens went with it: those uploads can't be deleted from here any more.
        const lost = [...kept];
        kept.clear();
        if (lost.length > 0 && !closing) onTokensLost(lost);
        for (const id of [...running.keys()]) {
            running.delete(id);
            if (!closing) onFinished(id, { status: 'error', message });
        }
        for (const [call, answer] of calls) {
            calls.delete(call);
            answer.reject(new Error(message));
        }
    }

    /** Send the transfer window its work, starting it if need be. */
    function send(channel, payload) {
        start();
        if (ready) win.webContents.send(channel, payload);
        else queued.push([channel, payload]);
    }

    /** Send work that's answered, and wait for its answer: a check's, an account call's (by its action), a direct connect's, or a pause's, a resume's, a delete's or a quit's (each { message? }). */
    function call(channel, payload) {
        const id = randomUUID();
        const kind = channel === ENGINE.CHECK ? 'check' : channel === ENGINE.METADATA ? 'metadata' : channel === ENGINE.DIRECT_CONNECT ? 'offer' : channel === ENGINE.ACCOUNT ? payload.action : 'pause';
        return new Promise((resolve, reject) => {
            calls.set(id, { kind, id: payload.id, account: channel === ENGINE.ACCOUNT, resolve, reject });
            send(channel, { ...payload, call: id });
        });
    }

    /** Grant an upload's files to the file service, and note it as running: what the transfer window gets of each, never its path. */
    function grantFiles(id, files, direct) {
        if (!isId(id) || running.has(id)) throw new Error('Expected a new upload.');
        start();
        const granted = files.map((file) => ({ ...file, handle: randomUUID() }));
        running.set(id, { kind: 'upload', direct, grants: granted.map((file) => file.handle) });
        for (const { handle, path: filePath, size, mtimeMs } of granted) {
            fileService.postMessage({ type: FILE_SERVICE.GRANT_READ, handle, path: filePath, size, mtimeMs });
        }
        return granted;
    }

    /** Grant a download's folder to the file service: as one ZIP, a folder of its own for several files, or one file in it. */
    function grantOutput(id, folder, { asZip, saving }) {
        const shape = asZip ? 'zip' : saving > 1 ? 'files' : 'file';
        const output = randomUUID();
        outputs.set(output, id);
        fileService.postMessage({ type: FILE_SERVICE.GRANT_OUTPUT, output, folder, shape, ...(shape === 'files' ? { count: saving } : {}) });
        return output;
    }

    /** A transfer has ended: an upload's read grants are revoked, and a download's output. */
    function end(id) {
        const { grants = [], output = null } = running.get(id) ?? {};
        running.delete(id);
        for (const handle of grants) fileService?.postMessage({ type: FILE_SERVICE.REVOKE, handle });
        if (output) {
            fileService?.postMessage({ type: FILE_SERVICE.REVOKE, output });
            // Its saved report, if one is still on its way, comes first: the service answers in order.
            setImmediate(() => outputs.delete(output));
        }
        idleSoon();
    }

    return {
        /**
         * Ask a server whether it's there, and what it allows. With the chosen
         * adapter gone, nothing is asked, and it says why.
         * @param {{ url: string, allowInsecure: boolean }} server
         */
        async check(server) {
            const refused = network.refusal();
            if (refused) return { ok: false, code: INTERFACE_UNAVAILABLE, message: refused };
            const answer = await call(ENGINE.CHECK, { server });
            const since = answer.ok ? null : network.refusal();
            return since ? { ok: false, code: INTERFACE_UNAVAILABLE, message: since } : answer;
        },

        /**
         * One of core's account calls: what it gave, or why it couldn't
         * ({ message, code, retryAfterMs? }). With the chosen adapter gone,
         * nothing is asked, and it says why.
         * @param {{ url: string, allowInsecure: boolean }} server
         * @param {'sign-in' | 'sign-out' | 'session' | 'rotate' | 'redeem' | 'accounts' | 'invite' | 'withdraw' | 'change' | 'remove'} action
         * @param {{ number: string } | { invite: string } | { token: string }} secret - Passed on, and not kept, with what an admin's call is about.
         */
        async account(server, action, secret) {
            const refused = network.refusal();
            if (refused) return { code: INTERFACE_UNAVAILABLE, message: refused };
            // Reading holds nothing up: quitting waits for what changes something.
            const counts = !['session', 'accounts'].includes(action);
            if (counts) asking++;
            try {
                const answer = await call(ENGINE.ACCOUNT, { server, action, ...secret });
                const since = answer.message === undefined ? null : network.refusal();
                return since ? { code: INTERFACE_UNAVAILABLE, message: since } : answer;
            } catch (error) {
                return { code: null, message: error.message };
            } finally {
                if (counts) asking--;
            }
        },

        /**
         * Start an upload. Each file is granted to the file service, and the
         * transfer window gets its grant, name and size, never its path.
         * It's sent unencrypted only on a plain "not": with no word, it's
         * encrypted, or core refuses it on a server that can't.
         * @param {string} id - The upload's ID, which main made.
         * @param {{ url: string, allowInsecure: boolean }} server
         * @param {{ encrypt?: boolean }} options - Its lifetime, download limit and whether it's encrypted.
         * @param {{ path: string, name: string, size: number, mtimeMs: number }[]} files
         */
        upload(id, server, { encrypt, ...others }, files) {
            const options = { ...others, encrypt: encrypt !== false };
            const granted = grantFiles(id, files, false);
            send(ENGINE.UPLOAD, { id, server, options, files: granted.map(({ handle, name, size }) => ({ handle, name, size })) });
        },

        /**
         * Read a download's list of files: the transfer window keeps its link
         * (main passes it on and keeps none of it), reads the list with no
         * lease, and answers it, or why it couldn't (then it keeps nothing).
         * @param {string} id - The download's ID, which main made.
         * @param {string} link
         * @returns {Promise<{ files: { name: string, size: number }[], encrypted: boolean } | { message: string }>}
         */
        async metadata(id, link) {
            if (!isId(id) || running.has(id) || kept.has(id)) throw new Error('Expected a new download.');
            const refused = network.refusal();
            if (refused) return { message: refused };
            kept.add(id);
            const answer = await call(ENGINE.METADATA, { id, link }).catch((error) => ({ message: error.message }));
            if (answer.message) kept.delete(id);
            idleSoon();
            return answer.message ? { message: network.refusal() ?? answer.message } : answer;
        },

        /**
         * Start a download whose list of files was read: its folder is granted
         * to the file service as an output, and the transfer window gets the
         * output, never the folder. A bundle's files are saved into a new
         * folder of their own in it, or as one ZIP.
         * @param {string} id
         * @param {string} folder - Where it's saved, as main resolved it.
         * @param {{ files: number[] | null, asZip: boolean }} [how] - Which of its files (by index; null for all
         *   of them, `count` in all), and whether as one ZIP.
         * @param {number} [count] - How many files it has.
         */
        download(id, folder, { files = null, asZip = false } = {}, count = 1) {
            if (!isId(id) || running.has(id)) throw new Error('Expected a new download.');
            if (!kept.has(id)) throw new Error('Paste the link again.');
            start();
            const output = grantOutput(id, folder, { asZip, saving: files ? files.length : count });
            running.set(id, { kind: 'download', direct: false, grants: [], output });
            send(ENGINE.DOWNLOAD, { id, output, ...(files ? { files: [...files] } : {}), asZip });
        },

        /**
         * Start a direct send: its files are granted as an upload's are. The
         * transfer window opens it on the server, and says what to give the
         * recipient (onShare).
         * @param {string} id
         * @param {{ url: string, allowInsecure: boolean }} server
         * @param {{ pauseLimitMs?: number | null, reconnectWindowMs?: number, stun?: boolean }} direct - Core's settings for it: each left out is core's own.
         * @param {{ path: string, name: string, size: number, mtimeMs: number }[]} files
         */
        directSend(id, server, direct, files) {
            const granted = grantFiles(id, files, true);
            send(ENGINE.DIRECT_SEND, { id, server, direct: { ...direct }, files: granted.map(({ handle, name, size }) => ({ handle, name, size })) });
        },

        /** Hand over a direct transfer's link, kept in the transfer window to connect by: main keeps none of it, and nothing is asked of its server. */
        keepLink(id, link) {
            if (!isId(id) || running.has(id) || kept.has(id)) throw new Error('Expected a new download.');
            kept.add(id);
            send(ENGINE.DIRECT_LINK, { id, link });
        },

        /**
         * Connect to a direct transfer's sender, by the link kept for it, or by
         * a code on a server. The answer is the files offered, and then it runs
         * there until it's accepted, declined or ended (onFinished); or how it
         * ended without them, which is all that's told of it.
         * @param {string} id
         * @param {{ pauseLimitMs?: number | null, reconnectWindowMs?: number, stun?: boolean }} direct - Core's settings for it.
         * @param {{ server: { url: string, allowInsecure: boolean }, code: string }} [by] - The code, passed on and not kept; the link, left out.
         * @returns {Promise<{ files: { name: string, size: number }[] } | { status: 'cancelled', by?: 'peer', declined?: boolean } | { status: 'error', message: string, code?: string }>}
         */
        async directConnect(id, direct, by) {
            if (!isId(id) || running.has(id)) throw new Error('Expected a new download.');
            if (!by && !kept.has(id)) throw new Error('Paste the link again.');
            running.set(id, { kind: 'download', direct: true, grants: [], output: null });
            const answer = await call(ENGINE.DIRECT_CONNECT, { id, direct: { ...direct }, ...(by ? { server: by.server, code: by.code } : {}) })
                .catch((error) => ({ status: 'error', message: error.message }));
            // Connected, its link is spent, and the transfer window has forgotten it.
            if (answer.files) kept.delete(id);
            else end(id);
            return answer;
        },

        /**
         * Accept a direct transfer's files, into this folder, as a download's are saved.
         * @param {string} id
         * @param {string} folder
         * @param {boolean} asZip
         * @param {number} count - How many files it has.
         */
        directAccept(id, folder, asZip, count) {
            if (!known(id) || !running.get(id).direct || running.get(id).kind !== 'download' || running.get(id).output) throw new Error('Expected files offered.');
            const output = grantOutput(id, folder, { asZip, saving: count });
            running.get(id).output = output;
            send(ENGINE.DIRECT_ACCEPT, { id, output, asZip });
        },

        /** Turn down a direct transfer's files: its sender is told, and it ends cancelled. */
        directDecline(id) {
            if (known(id)) send(ENGINE.DIRECT_DECLINE, { id });
        },

        /** Whether the transfer window holds a download's link: from its list being read until it's removed, unless the transfer window stopped. */
        holds: (id) => kept.has(id),

        /** Pause or resume an upload: the answer is core's reason when it couldn't, or nothing. */
        pause: (id) => (known(id) ? call(ENGINE.PAUSE, { id }) : Promise.resolve({})),
        resume: (id) => (known(id) ? call(ENGINE.RESUME, { id }) : Promise.resolve({})),

        cancel(id) {
            if (known(id)) send(ENGINE.CANCEL, { id });
        },

        /**
         * Delete a finished upload from its server, with the manage token the
         * transfer window holds: the answer is the reason when it couldn't, or
         * nothing, and then the token is gone.
         * @param {string} id
         */
        async delete(id) {
            if (!kept.has(id)) return { message: "This upload can't be deleted from here any more." };
            const refused = network.refusal();
            if (refused) return { message: refused };
            const answer = await call(ENGINE.DELETE, { id });
            if (!answer.message) kept.delete(id);
            idleSoon();
            return answer.message ? { message: network.refusal() ?? answer.message } : answer;
        },

        /** A finished upload's card is gone: the transfer window forgets its manage token. Nothing is started for it. */
        forget(id) {
            if (!kept.delete(id)) return;
            if (win && ready) win.webContents.send(ENGINE.FORGET, { id });
            else if (win) queued.push([ENGINE.FORGET, { id }]);
            idleSoon();
        },

        /** Whether an upload is running there, paused or not, or one cancelled may still have its server to tell, or a server is being asked for a sign-in, a sign-out or a new number. */
        get busy() {
            return running.size > 0 || asking > 0 || telling;
        },

        /** Whether the transfer window holds a finished upload's manage token: quitting asks it to forget them. */
        get keeping() {
            return kept.size > 0;
        },

        /**
         * The app is quitting: the transfer window cancels everything there,
         * telling each server, forgets every manage token, and answers once it
         * has (or after TRANSFERS.QUIT_WAIT_MS, whichever comes first). Its
         * uploads' outcomes reach onFinished as they end. The app can still be
         * opened again meanwhile, so main hears what can't be deleted any more.
         */
        async quit() {
            if (!win || (running.size === 0 && kept.size === 0 && asking === 0 && !telling)) return;
            const lost = [...kept];
            kept.clear();
            if (lost.length > 0) onTokensLost(lost);
            let timer;
            const waited = new Promise((resolve) => {
                timer = setTimeout(resolve, TRANSFERS.QUIT_WAIT_MS);
            });
            // Only its answer says every server has been told: unanswered in time, it's asked again if the app is opened and quit again.
            await Promise.race([call(ENGINE.QUIT, {}).then(() => { telling = false; }, () => {}), waited]);
            clearTimeout(timer);
        },

        /** Stop the transfer window and the file service, as the app quits: whatever runs there ends with them. */
        close,
    };
}

module.exports = { createTransferHost };
