'use strict';

const { randomUUID } = require('crypto');

// Main's registry of transfers: every upload the app makes, a
// window's own or Share with Dropgate's, and every download, by the ID main
// made, in the order added, in memory only. Up to `atOnce` run at once,
// uploads and downloads together; the rest wait as queued, and start in the
// order added as places free. A paused one takes no place: resumed with none
// free, it waits as queued, and is resumed when one frees.
//
// A download starts out reading (its link's list of files, read with no
// lease, so the server counts nothing), then waits like an upload, with the
// folder it's saved to (Save to), and once done can be shown in its folder.
// A bundle's download saves all its files or those chosen (by index), as
// files in a folder of their own, or as one ZIP (Advanced Options), and once
// done that folder can be opened. It holds no link: the transfer window keeps
// that.
//
// A transfer's states here: reading (a download's list of files), waiting
// (made, not started: it waits for Upload or Download, and an upload can
// still take more files and new options), queued, running (in the
// transfer window, from its first step to its last), paused, and once it has
// ended, done, failed or cancelled, and a done upload deleted from its server,
// deleted. An ended one stays, with its link or its reason, until it's
// removed (Remove, Clear Finished) or the app quits; its place goes to the
// next queued as it ends. A failed or cancelled one can be tried again, and
// waits once more. A done upload can be deleted while the transfer window
// holds its manage token (deletable): from its end until its card is removed,
// unless the transfer window stopped first. Main never holds the token.
//
// A direct transfer goes straight to the other device: an upload in direct
// mode, or a direct download, made from a link or a code. It isn't queued.
// Started, it's sharing (waiting for the other device, connecting, or its
// files offered), which takes no place and doesn't keep the computer awake. Once accepted it's
// running, even with every place taken: it counts in them from then, so the
// queued wait for it. Paused, it gives its place up, and resumed by either
// device it runs at once, as the other one won't wait for a place here. Its
// link and code, on the side that sends, are here (gives) only until a
// recipient is accepted; a download's link never is.
//
// It runs nothing itself: `start` and `resume` hand a transfer to the
// transfer window, and `changed` hears each change, for the window, the tray,
// the taskbar and the power-save blocker. Kept apart from Electron, so the
// client's tests can drive it.

/** The states a transfer is going in: these keep the app running, and Restart Now asks. */
const GOING = Object.freeze(['queued', 'sharing', 'running', 'paused']);

/** The states a transfer has once it has ended: it stays until it's removed. */
const ENDED = Object.freeze(['done', 'failed', 'cancelled', 'deleted']);

/** The state an outcome ends a transfer in. */
const ENDED_AS = Object.freeze({ success: 'done', error: 'failed', cancelled: 'cancelled' });

/** Whether a transfer goes straight to or from the other device, rather than through the server. */
const isDirect = (card) => card.mode === 'direct' || card.direct === true;

/** What a direct transfer has of its own that a new try starts without. */
const DIRECT_FRESH = Object.freeze({ offered: false, accepted: false, gives: null, assurance: null, endedBy: null, declined: false });

/**
 * The state a direct transfer's snapshot puts it in: sharing until it's
 * accepted. Held while it reconnects, it's paused still: nothing moves once
 * it's back. Its last snapshot leaves it as it is, for its outcome to end.
 */
function directState(card, { status, pausedBy }) {
    switch (status) {
        case 'waiting':
        case 'connecting':
        case 'offered': return card.accepted ? 'running' : 'sharing';
        case 'transferring':
        case 'finalising': return 'running';
        case 'paused': return 'paused';
        case 'reconnecting': return pausedBy ? 'paused' : 'running';
        default: return card.state;
    }
}

class Transfers {
    /** @type {Map<string, any>} */
    #cards = new Map();
    #closed = false;

    /**
     * @param {object} options
     * @param {number} options.atOnce - How many run at once.
     * @param {(card: any) => void} options.start - Start one in the transfer window. A direct download's: connect to its sender.
     * @param {(card: any) => void} options.resume - Resume a paused one there, now that it has a place.
     * @param {(card: any, progress: boolean) => void} [options.changed] - One changed. `progress` when it's only how far it has got: anything else, the window is told at once.
     * @param {(card: any) => void} [options.removed] - One left: removed, or taken back.
     */
    constructor({ atOnce, start, resume, changed = () => {}, removed = () => {} }) {
        this.atOnce = atOnce;
        this.startOne = start;
        this.resumeOne = resume;
        this.changed = changed;
        this.removed = removed;
    }

    /**
     * A transfer, waiting to start: an upload, or a download reading its list of files.
     * An upload names the saved server it goes to (savedServer); where it goes
     * (server) is read from that as it starts, or a share's is given now.
     * A direct download made from a link is started as it's added; one made by a code
     * is made once its files are offered (offered), with the ID it connected by.
     * @param {{ id?: string, direct?: boolean, offered?: boolean, kind?: 'upload' | 'download', owner: number | null, share?: boolean, server?: object, savedServer?: object | null, files: object[], options: object | null, host?: string, saveTo?: object }} fields
     * @returns {any} the transfer, with its new ID
     */
    add(fields) {
        const kind = fields.kind ?? 'upload';
        const offered = fields.offered === true;
        const card = {
            id: randomUUID(), ...DIRECT_FRESH, ...fields, kind, state: offered ? 'sharing' : kind === 'download' && !fields.direct ? 'reading' : 'waiting', started: offered, snapshot: null,
            resumeWhenFree: false, resuming: false, link: null, message: null, deletable: false, ...(kind === 'download' ? { encrypted: null, saved: null, chosen: null, asZip: false, direct: fields.direct === true, byLink: fields.direct === true && !offered } : { mode: fields.mode ?? 'standard', switched: null, putBack: false, limits: {} }),
        };
        this.#cards.set(card.id, card);
        this.changed(card);
        return card;
    }

    /**
     * A download's list of files is read: it waits for Download. Returns it,
     * or null when it isn't reading (it was removed, or the app is quitting).
     * @param {string} id
     * @param {{ files: { name: string, size: number }[], encrypted: boolean }} list
     */
    read(id, { files, encrypted }) {
        const card = this.#cards.get(id);
        if (!card || card.kind !== 'download' || card.state !== 'reading') return null;
        card.files = files.map(({ name, size }) => ({ name, size }));
        card.encrypted = encrypted;
        this.#set(card, 'waiting');
        return card;
    }

    /**
     * Where downloads waiting are saved: their Save to. Those not waiting keep theirs.
     * @param {string[]} ids
     * @param {{ folder: string, label: string }} saveTo
     */
    saveTo(ids, saveTo) {
        for (const id of ids) {
            const card = this.#cards.get(id);
            if (card?.kind !== 'download' || !canSaveTo(card)) continue;
            card.saveTo = { ...saveTo };
            this.changed(card);
        }
    }

    /**
     * Advanced Options on a download waiting: which of its files it saves (by
     * their indexes, in order; all of them is null), and whether as one ZIP.
     * Returns it, or null when it isn't waiting any more (it has started). A
     * direct one takes all its sender's files or none, and its choice until
     * they're accepted.
     * @param {string} id
     * @param {{ files?: number[], asZip?: boolean }} choice
     */
    choose(id, { files, asZip }) {
        const card = this.#cards.get(id);
        if (!card || card.kind !== 'download' || card.state === 'reading' || !canSaveTo(card) || (files && card.direct)) return null;
        if (files && files.some((index) => index >= card.files.length)) return null;
        if (files) card.chosen = files.length === card.files.length ? null : [...files];
        if (asZip !== undefined) card.asZip = asZip;
        this.changed(card);
        return card;
    }

    /** An upload waits for someone to sign in to its server, or does no more. */
    signingIn(id, waits) {
        const card = this.#cards.get(id);
        if (!card || Boolean(card.signingIn) === waits) return;
        card.signingIn = waits;
        this.changed(card);
    }

    /** A finished download is in its folder, at this path (a bundle saved as files: its own folder): for Show in Folder or Open Folder. */
    saved(id, filePath) {
        const card = this.#cards.get(id);
        if (card?.kind === 'download') card.saved = filePath;
    }

    /** How many run at once changed (Settings > Transfers): more may start now. */
    setAtOnce(atOnce) {
        this.atOnce = atOnce;
        this.#pump();
    }

    get(id) {
        return this.#cards.get(id);
    }

    has(id) {
        return this.#cards.has(id);
    }

    /** Every transfer, in the order added. */
    list() {
        return [...this.#cards.values()];
    }

    /** How many run (and of them, how many are downloads, and direct ones sent and received), are paused, are queued, and share (direct ones not accepted yet). */
    counts() {
        const counts = { running: 0, paused: 0, queued: 0, sharing: 0, downloading: 0, sending: 0, receiving: 0 };
        for (const card of this.#cards.values()) {
            const { state, kind } = card;
            if (Object.hasOwn(counts, state)) counts[state]++;
            if (state !== 'running') continue;
            if (isDirect(card)) counts[kind === 'download' ? 'receiving' : 'sending']++;
            else if (kind === 'download') counts.downloading++;
        }
        return counts;
    }

    /** Whether any transfer runs, is paused, is queued or shares. */
    busy() {
        return this.list().some((card) => GOING.includes(card.state));
    }

    /**
     * Start a waiting transfer: it's queued, and runs as soon as it has a
     * place. A direct one starts at once, sharing: it takes no place yet.
     * @param {string} id
     * @param {object} server - Where it goes, if it has no server of its own yet.
     */
    start(id, server) {
        const card = this.#cards.get(id);
        if (!card || card.state !== 'waiting') return;
        card.server ??= server;
        if (isDirect(card)) {
            if (this.#closed) return;
            card.started = true;
            this.#set(card, 'sharing');
            this.startOne(card);
            return;
        }
        this.#set(card, 'queued');
        this.#pump();
    }

    /** What a direct send's sender gives out now, its link and code: null once a recipient is accepted. */
    shared(id, share) {
        const card = this.#cards.get(id);
        if (!card || card.kind !== 'upload' || card.state !== 'sharing') return;
        card.gives = share && { ...share };
        this.changed(card);
    }

    /** A direct download made from a link has connected, and its sender's files are offered: they can be accepted or declined. */
    offered(id, files) {
        const card = this.#cards.get(id);
        if (!card?.direct || card.state !== 'sharing' || card.offered) return;
        card.files = files.map(({ name, size }) => ({ name, size }));
        card.offered = true;
        this.changed(card);
    }

    /** Whether a direct download's files are offered, and not accepted yet. */
    canAccept(id) {
        const card = this.#cards.get(id);
        return card?.direct === true && card.state === 'sharing' && card.offered;
    }

    /** The offer is accepted: it runs from now, whatever places are taken. Returns it, or null when there's none to accept. */
    accept(id) {
        if (!this.canAccept(id)) return null;
        const card = this.#cards.get(id);
        card.accepted = true;
        this.#set(card, 'running');
        return card;
    }

    /**
     * The transfer window's snapshot of a transfer: running, or paused (a paused
     * one frees its place). One queued to resume stays queued until it has one.
     */
    updated(id, snapshot) {
        const card = this.#cards.get(id);
        if (!card) return;
        const before = card.snapshot;
        card.snapshot = snapshot;
        const progress = sameStep(before, snapshot);
        if (isDirect(card)) {
            const state = directState(card, snapshot);
            // A recipient accepted: the link and code are nobody else's to use.
            if (state !== 'sharing') card.gives = null;
            this.#set(card, state, { always: true, progress });
            if (state === 'paused') this.#pump();
            return;
        }
        if (card.state === 'queued') {
            this.changed(card, progress);
            return;
        }
        // While a resume is asked of the server, core still says paused ("Resuming…"): its place is kept.
        this.#set(card, snapshot.status === 'paused' && !card.resuming ? 'paused' : 'running', { always: true, progress });
        if (card.state === 'paused') this.#pump();
    }

    /**
     * The transfer window has answered a resume: done, it runs on; refused,
     * core's snapshot says paused again, and its place goes.
     */
    resumed(id) {
        const card = this.#cards.get(id);
        if (!card?.resuming) return;
        card.resuming = false;
        if (card.snapshot?.status === 'paused') this.updated(id, card.snapshot);
    }

    /**
     * Resume a paused transfer: true when it has a place and the transfer
     * window should be asked now; false when it waits as queued for one (or
     * isn't paused here). A direct one never waits, and says itself when it runs
     * again: the other device may still hold it.
     */
    resume(id) {
        const card = this.#cards.get(id);
        if (!card) return false;
        if (card.state !== 'paused') return card.state === 'running';
        if (isDirect(card)) return true;
        if (this.counts().running >= this.atOnce) {
            card.resumeWhenFree = true;
            this.#set(card, 'queued');
            return false;
        }
        // Its place is kept from now, until the transfer window answers (resumed()).
        card.resuming = true;
        this.#set(card, 'running');
        return true;
    }

    /**
     * Pause a transfer: true when it's in the transfer window and should be
     * asked there; a paused one queued to resume just stays paused. A direct
     * one the other device paused can be paused here too.
     */
    pause(id) {
        const card = this.#cards.get(id);
        if (!card) return false;
        if (card.state === 'queued' && card.resumeWhenFree) {
            card.resumeWhenFree = false;
            this.#set(card, 'paused');
            return false;
        }
        return card.state === 'running' || (card.state === 'paused' && isDirect(card));
    }

    /**
     * Take back a transfer the transfer window never had, as if it had never
     * been made: a share declined, or a window's waiting one as the window
     * goes. Returns it, or null when it has started or ended.
     */
    withdraw(id) {
        const card = this.#cards.get(id);
        if (!card || card.started || ENDED.includes(card.state)) return null;
        this.#cards.delete(id);
        this.#pump();
        this.removed(card);
        return card;
    }

    /**
     * A transfer has ended: in the transfer window, or cancelled while queued.
     * It stays, done (with its link), failed (with its reason) or cancelled,
     * and its place goes to the next queued.
     * @param {string} id
     * @param {{ status: 'success', link?: string, assurance?: string } | { status: 'cancelled', by?: 'peer', declined?: boolean } | { status: 'error', error: string, code?: string }} outcome
     */
    ended(id, outcome) {
        const card = this.#cards.get(id);
        if (!card || ENDED.includes(card.state)) return null;
        card.link = outcome.status === 'success' ? outcome.link ?? null : null;
        card.message = outcome.status === 'error' ? outcome.error : null;
        card.code = outcome.status === 'error' ? outcome.code ?? null : null;
        // A finished upload's manage token stays in the transfer window, for its Delete.
        card.deletable = outcome.status === 'success' && card.kind === 'upload' && !isDirect(card);
        // A direct one's: nothing left to give out, how sure it is of the files, and whether the other device ended it.
        card.gives = null;
        card.assurance = outcome.assurance ?? null;
        card.endedBy = outcome.by ?? null;
        card.declined = outcome.declined === true;
        card.resumeWhenFree = false;
        card.resuming = false;
        this.#set(card, ENDED_AS[outcome.status], { always: true });
        this.#pump();
        return card;
    }

    /**
     * Files added to a waiting transfer (dropped onto its card): each one not
     * in it already, by its path. Returns how many were added and skipped, or
     * null when it isn't waiting any more (it has started: they make a new one).
     * @param {string} id
     * @param {{ path: string }[]} files
     */
    addFiles(id, files) {
        const card = this.#cards.get(id);
        if (!card || card.kind !== 'upload' || card.state !== 'waiting') return null;
        const known = new Set(card.files.map((file) => file.path));
        const fresh = files.filter((file) => {
            if (known.has(file.path)) return false;
            known.add(file.path);
            return true;
        });
        card.files.push(...fresh);
        if (fresh.length > 0) {
            card.putBack = false;
            this.changed(card);
        }
        return { added: fresh.length, skipped: files.length - fresh.length };
    }

    /**
     * Advanced Options on a waiting transfer: its lifetime and download limit,
     * its Allow Fallback, its mode, a direct one's own pause limit (0 for none) and
     * reconnect time, and the files it keeps (by their indexes, in order).
     * Returns it, or null when it isn't waiting any more (it has started: its
     * options are sealed).
     * @param {string} id
     * @param {{ lifetime?: { value: number, unit: string }, maxDownloads?: number, allowFallback?: boolean, mode?: 'standard' | 'direct', pauseLimitMs?: number, reconnectMs?: number, files?: number[] }} options
     */
    setOptions(id, { lifetime, maxDownloads, allowFallback, mode, pauseLimitMs, reconnectMs, files }) {
        const card = this.#cards.get(id);
        if (!card || card.kind !== 'upload' || card.state !== 'waiting') return null;
        if (files && files.some((index) => index >= card.files.length)) return null;
        if (lifetime) card.options.lifetime = { value: lifetime.value, unit: lifetime.unit };
        if (maxDownloads !== undefined) card.options.maxDownloads = maxDownloads;
        if (allowFallback !== undefined) card.options.allowFallback = allowFallback;
        if (pauseLimitMs !== undefined) card.limits.pauseLimitMs = pauseLimitMs;
        if (reconnectMs !== undefined) card.limits.reconnectMs = reconnectMs;
        if (files) {
            if (files.length !== card.files.length) card.putBack = false;
            card.files = files.map((index) => card.files[index]);
        }
        if (mode) {
            // Standard by hand stays, over the limit too, with these files on this server: its Allow Fallback can then be turned on.
            Object.assign(card, { mode, switched: null, putBack: mode === 'standard' });
        }
        this.changed(card);
        return card;
    }

    /**
     * An upload waiting goes to another saved server (its "To"): it takes
     * that server's settings for new uploads, and where it goes is read from
     * the server again as it starts. Returns it, or null when it isn't
     * waiting any more (it has started: its server is sealed).
     * @param {string} id
     * @param {{ id: string, name: string, host: string }} savedServer - The saved server, as the window names it.
     * @param {{ lifetime: { value: number, unit: string }, maxDownloads: number, allowFallback: boolean }} options - Its settings for new uploads.
     */
    setServer(id, savedServer, { lifetime, maxDownloads, allowFallback }) {
        const card = this.#cards.get(id);
        if (!card || card.kind !== 'upload' || card.state !== 'waiting') return null;
        card.savedServer = { ...savedServer };
        card.server = null;
        card.options = { ...card.options, lifetime: { value: lifetime.value, unit: lifetime.unit }, maxDownloads, allowFallback };
        // The word on encryption was for the server before.
        delete card.options.encrypt;
        card.switched = null;
        card.putBack = false;
        this.changed(card);
        return card;
    }

    /**
     * Each window's upload waiting whose server can't take it in its mode, as
     * its last check found it, takes the other, and keeps why. A share, or one
     * the window is being asked about, keeps its own.
     * @param {(card: any) => { mode: 'standard' | 'direct', why: 'no-direct' | 'over-limit' | null } | null} insteadOf - servers.js' modeInstead(), by each one's server's check.
     */
    switchModes(insteadOf) {
        for (const card of this.#cards.values()) {
            if (card.kind !== 'upload' || card.state !== 'waiting' || card.owner === null || card.ask) continue;
            const instead = insteadOf(card);
            if (!instead) continue;
            Object.assign(card, { mode: instead.mode, switched: instead.why });
            this.changed(card);
        }
    }

    /**
     * An upload running that its server couldn't take, before any byte was
     * sent, while the next server is checked: it keeps its place, and says so
     * (`text`) until it moves on, is held for the window's answer, or fails.
     * Returns it, or null when it isn't running (cancelled meanwhile).
     * @param {string} id
     * @param {string} text
     */
    trying(id, text) {
        const card = this.#cards.get(id);
        if (!card || card.kind !== 'upload' || card.state !== 'running') return null;
        card.snapshot = { status: 'initializing', phase: 'fallback', text, canPause: false };
        this.changed(card);
        return card;
    }

    /**
     * The fallback: an upload running goes on at once to another saved server,
     * in its place, with what it goes there with: where it goes (server), its
     * options held to that server, and the server it was going to first
     * (movedFrom), which it keeps however often it moves.
     * Returns it, or null when it isn't running (cancelled meanwhile).
     * @param {string} id
     * @param {{ savedServer: object, server: object, options: object, from: { id: string, name: string, host: string } }} to
     */
    moveTo(id, { savedServer, server, options, from }) {
        const card = this.#cards.get(id);
        if (!card || card.kind !== 'upload' || card.state !== 'running') return null;
        Object.assign(card, { savedServer: { ...savedServer }, server: { ...server }, options: { ...card.options, ...options }, snapshot: null, putBack: false });
        card.movedFrom ??= { ...from };
        this.changed(card);
        this.startOne(card);
        return card;
    }

    /**
     * The fallback, where the next server would be a step down: an upload
     * running waits, its place given up, on that server, until the window
     * answers its question (ask): transfer:start goes on there, and anything
     * else stops it, as it was (ask.restore). Returns it, or null when it isn't
     * running (cancelled meanwhile).
     * @param {string} id
     * @param {{ savedServer: object, server: object, options: object, from: { id: string, name: string, host: string }, ask: object }} to
     */
    hold(id, { savedServer, server, options, from, ask }) {
        const card = this.#cards.get(id);
        if (!card || card.kind !== 'upload' || card.state !== 'running') return null;
        const restore = { savedServer: card.savedServer, server: card.server, options: { ...card.options }, movedFrom: card.movedFrom ?? null };
        Object.assign(card, {
            savedServer: { ...savedServer }, server: { ...server }, options: { ...card.options, ...options }, snapshot: null, started: false, ask: { ...ask, restore },
        });
        card.movedFrom ??= { ...from };
        this.#set(card, 'waiting');
        this.#pump();
        return card;
    }

    /**
     * A done upload was deleted from its server: its link no longer works,
     * so it's forgotten, and the transfer window has forgotten its token.
     */
    deleted(id) {
        const card = this.#cards.get(id);
        if (!card || card.state !== 'done') return null;
        card.link = null;
        card.deletable = false;
        this.#set(card, 'deleted');
        return card;
    }

    /** The transfer window stopped: the done uploads whose manage tokens it held can't be deleted from here any more. */
    tokensLost(ids) {
        for (const id of ids) {
            const card = this.#cards.get(id);
            if (!card?.deletable) continue;
            card.deletable = false;
            this.changed(card);
        }
    }

    /**
     * Remove transfers that are waiting or have ended (Remove, Clear
     * Finished). One queued, running or paused stays: it's cancelled instead.
     * Returns those removed.
     * @param {string[]} ids
     */
    remove(ids) {
        const removed = [];
        for (const id of ids) {
            const card = this.#cards.get(id);
            if (!card || !(['reading', 'waiting'].includes(card.state) || ENDED.includes(card.state))) continue;
            this.#cards.delete(id);
            removed.push(card);
            this.removed(card);
        }
        return removed;
    }

    /**
     * Try a failed or cancelled transfer again: it waits once more, for the
     * window that asked to start it, with its files, server and options as
     * they were. A direct download can be only when it was made from a link,
     * and ended before its files were offered: its link works no more after.
     * Returns it, or null when it can't be.
     * @param {string} id
     * @param {number} owner - The window that asked.
     */
    retry(id, owner) {
        const card = this.#cards.get(id);
        if (!card || !['failed', 'cancelled'].includes(card.state) || (card.direct ? !card.byLink || card.offered : card.kind === 'download' && card.files.length === 0)) return null;
        // An upload that fell back waits on the server it went to, which it now goes to first.
        Object.assign(card, DIRECT_FRESH, { owner, started: false, snapshot: null, link: null, message: null, code: null, resumeWhenFree: false, resuming: false, deletable: false, movedFrom: null });
        // Nothing of a fallback before carries over: main's note of the server it fell from, or one still to make.
        delete card.ask;
        delete card.fellFrom;
        delete card.fallFrom;
        // Nor its word on encryption: its start says it again.
        if (card.kind === 'upload') {
            card.options = { ...card.options };
            delete card.options.encrypt;
        }
        this.#set(card, 'waiting');
        return card;
    }

    /**
     * The app is quitting: nothing starts from now, and every transfer the
     * transfer window never had is taken back. Returns those.
     */
    close() {
        this.#closed = true;
        const unstarted = this.list().filter((card) => !card.started && !ENDED.includes(card.state));
        for (const card of unstarted) this.#cards.delete(card.id);
        return unstarted;
    }

    #set(card, state, { always = false, progress = false } = {}) {
        const same = card.state === state;
        if (same && !always) return;
        card.state = state;
        this.changed(card, same && progress);
    }

    /** Start (or resume) the first queued, in the order added, while there's a place. */
    #pump() {
        while (!this.#closed && this.counts().running < this.atOnce) {
            const next = this.list().find((card) => card.state === 'queued');
            if (!next) return;
            this.#set(next, 'running');
            if (next.resumeWhenFree) {
                next.resumeWhenFree = false;
                next.resuming = true;
                this.resumeOne(next);
            } else {
                next.started = true;
                this.startOne(next);
            }
        }
    }
}

/**
 * Whether a snapshot says only how far a transfer has got since the one
 * before: its percentage, its file, its speed and ETA, and core's words and
 * phase for them, which change with every chunk. Its status, whether it can be
 * paused, its deadline, whether it's reconnecting, and a direct one's pause
 * (whose it is), stall and other device gone, are what a card's buttons and
 * its status line go by.
 */
const sameStep = (before, after) => before !== null && ['status', 'canPause', 'deadline', 'reconnecting', 'pausedBy', 'stalled', 'peerAway'].every((field) => before[field] === after[field]);

/** Whether where a download is saved, and how, can still change: until it starts, or a direct one's offer is accepted. */
const canSaveTo = (card) => ['reading', 'waiting'].includes(card.state) || (card.direct === true && card.state === 'sharing');

/** Whether a download is saved as files in a folder of its own: a bundle's, more than one file, not as a ZIP. */
const inFolder = (card) => card.kind === 'download' && !card.asZip && (card.chosen?.length ?? card.files.length) > 1;

/**
 * A transfer as the window draws it: its files' names and sizes (never a
 * path), its state and options, how it's going, from core's snapshot (which
 * names no file and holds no key), and once it has ended, its link or its
 * reason, and whether it can be deleted (never its manage token).
 */
function view(card) {
    const { snapshot } = card;
    return {
        id: card.id,
        kind: card.kind,
        state: card.state,
        files: card.files.map(({ name, size }) => ({ name, size })),
        status: snapshot?.status ?? null,
        step: snapshot?.text ?? null,
        phase: snapshot?.phase ?? null,
        percent: snapshot?.percent ?? null,
        fileIndex: snapshot?.fileIndex ?? null,
        canPause: snapshot?.canPause === true,
        deadline: snapshot?.deadline ?? null,
        reconnecting: snapshot?.reconnecting === true,
        // Its speed, in bytes a second, and when it ends ("14:32"): both, or neither while they aren't known.
        rate: snapshot?.rate ?? null,
        eta: snapshot?.eta ?? null,
        options: card.options
            ? { lifetime: { ...card.options.lifetime }, maxDownloads: card.options.maxDownloads, encrypt: card.options.encrypt ?? null, allowFallback: card.options.allowFallback === true }
            : null,
        link: card.link,
        message: card.message,
        code: card.code ?? null,
        // A direct one's: who holds it while it's paused (self, peer or both), whether its files are stuck, whether the other
        // device has left while it reconnects, and once it has ended, how sure it is of the files (saved, or handed-off to a
        // browser), and whether the other device ended it, by declining it or not.
        ...(isDirect(card) ? {
            pausedBy: snapshot?.pausedBy ?? null,
            stalled: snapshot?.stalled === true,
            peerAway: snapshot?.peerAway === true,
            assurance: card.assurance,
            endedBy: card.endedBy,
            declined: card.declined,
        } : {}),
        canDelete: card.state === 'done' && card.deletable === true,
        // An upload's: the saved server it goes to (its ID, name and host), or null with none saved when it was made.
        // And, once it has fallen back, the saved server it was going to first (movedFrom); and whether the
        // window is asking about it (a share to a server with no end-to-end encryption, or a step down), so
        // it isn't started from there meanwhile; and whether it runs, but waits for a sign-in to that server.
        ...(card.kind === 'upload' ? {
            server: card.savedServer ? { ...card.savedServer } : null,
            movedFrom: card.movedFrom ? { ...card.movedFrom } : null,
            asking: Boolean(card.ask),
            // How it goes, and while a direct one waits for its recipient, what to give them.
            mode: card.mode,
            // A direct one's own limits, where Advanced Options set them: the settings' hold for the rest.
            limits: { ...card.limits },
            // Why it was switched to that mode by itself, or null when it wasn't.
            switched: card.switched,
            // Whether it's Standard by hand, which being over the upload limit doesn't switch.
            putBack: card.putBack,
            share: card.gives ? { link: card.gives.link, code: card.gives.code, codeState: card.gives.codeState, lastTry: card.gives.lastTry } : null,
            signingIn: card.signingIn === true,
        } : {}),
        // A download's: its server's host, whether it's encrypted (once read), where it's saved, the files it
        // saves (null for all) and whether as one ZIP, whether it's saved in a folder of its own, and whether
        // it can be shown there.
        ...(card.kind === 'download' ? {
            host: card.host,
            encrypted: card.encrypted,
            saveTo: card.saveTo ? { folder: card.saveTo.folder, label: card.saveTo.label } : null,
            chosen: card.chosen ? [...card.chosen] : null,
            asZip: card.asZip,
            inFolder: inFolder(card),
            // A direct one's: its files are the sender's, offered to accept or decline.
            direct: card.direct,
            offered: card.offered && card.state === 'sharing',
            canShow: card.state === 'done' && typeof card.saved === 'string',
        } : {}),
    };
}

/**
 * Pass each key's latest value on: at once with `now`, and otherwise at most
 * `perSecond` times a second, at once when it's been long enough since the
 * last, or else when it has been. One passed on at once takes the place of any
 * waiting, so nothing older follows it. `flush()` passes on what's waiting now,
 * and `drop()` forgets it.
 */
class Pacer {
    #last = new Map();
    #waiting = new Map();

    /**
     * @param {number} perSecond
     * @param {(key: string, value: any) => void} send
     * @param {{ now?: () => number, setTimeout?: typeof setTimeout, clearTimeout?: typeof clearTimeout }} [clock]
     */
    constructor(perSecond, send, clock = {}) {
        this.every = 1000 / perSecond;
        this.send = send;
        this.now = clock.now ?? Date.now;
        this.setTimer = clock.setTimeout ?? setTimeout;
        this.clearTimer = clock.clearTimeout ?? clearTimeout;
    }

    push(key, value, { now = false } = {}) {
        const waiting = this.#waiting.get(key);
        if (now) {
            if (waiting) this.clearTimer(waiting.timer);
            this.#waiting.delete(key);
            this.#pass(key, value);
            return;
        }
        const wait = (this.#last.get(key) ?? -Infinity) + this.every - this.now();
        if (wait <= 0 && !waiting) {
            this.#pass(key, value);
        } else if (waiting) {
            waiting.value = value;
        } else {
            this.#waiting.set(key, { value, timer: this.setTimer(() => this.flush(key), wait) });
        }
    }

    flush(key) {
        const waiting = this.#waiting.get(key);
        if (!waiting) return;
        this.clearTimer(waiting.timer);
        this.#waiting.delete(key);
        this.#pass(key, waiting.value);
    }

    drop(key) {
        const waiting = this.#waiting.get(key);
        if (waiting) this.clearTimer(waiting.timer);
        this.#waiting.delete(key);
        this.#last.delete(key);
    }

    #pass(key, value) {
        this.#last.set(key, this.now());
        this.send(key, value);
    }
}

module.exports = { Transfers, Pacer, view, inFolder, isDirect, canSaveTo, GOING, ENDED };
