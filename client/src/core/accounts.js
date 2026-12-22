'use strict';

const { plainHttpOf, serverOf } = require('./servers');

// Signing in to the saved servers that have accounts on: main's side of it.
//
// - Each request is core's, made in the transfer window (`ask`). Main passes
//   an account number on and keeps none; the token it gets is kept with the
//   sign-ins (core/sign-ins.js), and the page is only ever told who is signed
//   in.
// - Who that is, is asked again with each check of a server signed in to: a
//   new name shows then, and a sign-in that has ended goes.
// - An upload whose server wants a sign-in is given the one kept. With none,
//   or once the server says it has ended, the main window is brought forward
//   to ask, once for every upload waiting on that server, and each waits until
//   someone signs in there, cancels, or the upload itself ends.
// - A sign-in is only ever changed by an answer about that same sign-in: one
//   that comes after Sign Out, a newer sign-in or the server's removal changes
//   nothing here, and a token it brought is ended at the server too.
//
// Kept apart from Electron, so the client's tests can drive it.

/** Core's codes for a sign-in that's over, so asking again is the way on. */
const ENDED_CODES = Object.freeze(['AUTH_EXPIRED', 'AUTH_REQUIRED', 'ACCOUNT_DISABLED', 'CAPABILITY_UNSUPPORTED']);

class Accounts {
    /** @type {Map<string, { reason: 'upload' | 'expired', owner: number, waiting: Map<string, { fallback: boolean, resolve: (token: string | null) => void }> }>} The sign-ins asked for, by their server's ID. */
    #questions = new Map();
    /** @type {Map<string, Promise<unknown>>} The numbers being rotated, by their server's address: until it's known, a token that stopped working may only have been replaced. */
    #rotating = new Map();
    /** @type {Map<string, { over: boolean }>} Each upload's latest wish for a sign-in: over once that run of it has ended, as Retry runs it again under the same ID. */
    #asking = new Map();
    /** Whether the page has a new number it hasn't shown yet: another dialog may be in front of it. */
    #unseen = false;
    /** Which page the window is on: a new number goes with the page that asked for it. */
    #page = 0;

    /**
     * @param {object} options
     * @param {import('./sign-ins').SignIns} options.signIns
     * @param {import('./servers').Servers} options.servers
     * @param {(server: { url: string, allowInsecure: boolean }, action: string, secret: object) => Promise<any>} options.ask - One of core's account calls, in the transfer window: what it gave, or { message, code, retryAfterMs? }.
     * @param {() => void} options.changed - Who is signed in changed, by itself: the page is told.
     * @param {() => number} options.bringForward - The main window, brought forward to ask: its webContents' ID.
     * @param {(owner: number, question: { id: string, reason: 'upload' | 'expired', fallback: boolean }) => void} options.show - Ask it, or ask it again as what waits changes.
     * @param {(owner: number, id: string) => void} options.over - Nothing waits for that one any more.
     * @param {(upload: string, waits: boolean) => void} options.waits - An upload waits for a sign-in, or does no more.
     */
    constructor({ signIns, servers, ask, changed, bringForward, show, over, waits }) {
        Object.assign(this, { signIns, servers, ask, changed, bringForward, show, over, waits });
    }

    /** Read the sign-ins kept. One whose server was removed before they were read is ended there now, as removing it says. */
    async load() {
        const left = await this.signIns.load(() => this.servers.list().servers.map(({ url }) => url));
        for (const { url, token } of left) this.#end(url, token);
        this.changed();
    }

    /**
     * Who is signed in to each server, for the page: never a token. And
     * whether that outlasts the app.
     */
    of(servers) {
        const signIns = {};
        for (const { id, url } of servers) {
            const signIn = this.signIns.get(url);
            if (signIn) signIns[id] = { role: signIn.role, name: signIn.name };
        }
        return { signIns, keyring: Object.keys(signIns).length === 0 || this.signIns.keeps };
    }

    /**
     * Sign in to a saved server. What waits for it goes on.
     * @returns {Promise<{ message: string, code: string | null, retryAfterMs?: number } | null>} Why it couldn't, or null once signed in.
     */
    async signIn(id, number, { plainHttpAccepted = false } = {}) {
        await this.signIns.ready;
        const url = this.servers.get(id)?.url;
        if (!url) return null;
        if (plainHttpOf(url) && !plainHttpAccepted) throw new Error('This server is on plain HTTP: The person is asked first.');
        const answer = await this.ask(serverOf(url), 'sign-in', { number });
        if (answer.message !== undefined) return answer;
        if (this.servers.get(id)?.url !== url) {
            // Removed meanwhile.
            this.#end(url, answer.token);
            return null;
        }
        const before = this.signIns.drop(url);
        this.signIns.set(url, answer);
        if (before && before.token !== answer.token) this.#end(url, before.token);
        this.#settle(id, answer.token);
        // Only as it's written is it known whether it can be.
        this.signIns.written().then(() => {
            if (!this.signIns.keeps) this.changed();
        });
        return null;
    }

    /** Sign out of a server: forgotten here, and the server told, which isn't waited for. Gives whether it was signed in. */
    signOut(id) {
        const { url } = this.servers.get(id);
        const held = this.signIns.drop(url);
        if (held) this.#end(url, held.token);
        return Boolean(held);
    }

    /**
     * Give the account a new number. This sign-in goes on with its new token,
     * and every other one ends.
     * @returns {Promise<{ number: string } | { message: string, code: string | null, retryAfterMs?: number, ended: boolean }>}
     */
    async rotate(id) {
        const { url } = this.servers.get(id);
        const held = this.signIns.get(url);
        if (!held) return { message: 'Your sign-in has ended.', code: 'AUTH_EXPIRED', ended: true };
        const page = this.#page;
        const asked = this.ask(serverOf(url), 'rotate', { token: held.token });
        const key = url.toLowerCase();
        const rotating = (async () => {
            const answer = await asked;
            if (answer.message !== undefined) return answer;
            const { number, token, expiresAt } = answer;
            // Signed out, or in again, meanwhile: the new token has no use here. The number is still theirs, and shown.
            if (!this.signIns.update(url, held.token, { token, expiresAt })) this.#end(url, token);
            return { number };
        })();
        this.#rotating.set(key, rotating);
        try {
            const answer = await rotating;
            if (answer.message === undefined) {
                this.#unseen = page === this.#page;
                return answer;
            }
            const ended = ENDED_CODES.includes(answer.code);
            if (ended) this.signIns.drop(url, held.token);
            return { ...answer, ended };
        } finally {
            if (this.#rotating.get(key) === rotating) this.#rotating.delete(key);
        }
    }

    /** The page has shown the new number, long enough that no press meant for what was there before it closes it. */
    numberShown() {
        this.#unseen = false;
    }

    /** Whether a new number is on its way, or not shown yet: the window that shows it, this once, has to stay. */
    get rotating() {
        return this.#rotating.size > 0 || this.#unseen;
    }

    /**
     * A saved server has just been checked: who is signed in to it is read
     * again, and the page told if that changed.
     */
    async checked(id, check) {
        await this.signIns.ready;
        const url = this.servers.get(id)?.url;
        const held = url && check?.ok ? this.signIns.get(url) : null;
        if (held) await this.#stillIn(url, held.token);
    }

    /**
     * An upload running wants a sign-in for its server: the one kept, or, with
     * none, or once it has ended, the one someone gives now.
     * @param {string} upload - Its ID.
     * @param {string} id - Its saved server's.
     * @param {{ reason: 'required' | 'expired', fallback: boolean }} asked - fallback: cancelled, it moves to the next server.
     * @param {() => boolean} running - Whether the upload still runs.
     * @returns {Promise<string | null>} The token, or null for none.
     */
    async credential(upload, id, { reason, fallback }, running) {
        const ask = this.#asking.get(upload) ?? { over: false };
        this.#asking.set(upload, ask);
        await this.signIns.ready;
        const url = this.servers.get(id)?.url;
        if (!url) return null;
        const held = this.signIns.get(url);
        // The server's word is that a token ended, not that this one did: Rotate, or signing in again, gives a new one while an upload holds the old.
        if (held && (reason === 'required' || await this.#stillIn(url, held.token))) return this.signIns.get(url)?.token ?? held.token;
        if (ask.over || !running()) return null;
        return new Promise((resolve) => this.#wait(id, upload, { fallback, resolve }, reason === 'expired' ? 'expired' : 'upload'));
    }

    /** The upload has ended: it waits for no sign-in. */
    release(upload) {
        const ask = this.#asking.get(upload);
        if (ask) ask.over = true;
        this.#asking.delete(upload);
        for (const [id, question] of this.#questions) {
            const waiting = question.waiting.get(upload);
            if (!waiting) continue;
            question.waiting.delete(upload);
            this.waits(upload, false);
            waiting.resolve(null);
            if (question.waiting.size === 0) {
                this.#questions.delete(id);
                this.over(question.owner, id);
            } else {
                this.#show(id, question);
            }
        }
    }

    /** The person cancelled: what waits for this server goes without. */
    decline(id) {
        this.#settle(id, null);
    }

    /** A window is closing: what it was asked is cancelled, and its dialog goes, as it may only hide to the tray. */
    declineOwner(owner) {
        for (const [id, question] of this.#questions) {
            if (question.owner !== owner) continue;
            this.#settle(id, null);
            this.over(owner, id);
        }
    }

    /** A window's page has set itself up: it's asked what waits for it. */
    windowReady(owner) {
        this.#page++;
        this.#unseen = false;
        for (const [id, question] of this.#questions) if (question.owner === owner) this.#show(id, question);
    }

    #wait(id, upload, waiting, reason) {
        const question = this.#questions.get(id) ?? { reason, owner: 0, waiting: new Map() };
        question.waiting.set(upload, waiting);
        this.#questions.set(id, question);
        this.waits(upload, true);
        question.owner = this.bringForward();
        this.#show(id, question);
    }

    #show(id, { owner, reason, waiting }) {
        this.show(owner, { id, reason, fallback: [...waiting.values()].some(({ fallback }) => fallback) });
    }

    #settle(id, token) {
        const question = this.#questions.get(id);
        this.#questions.delete(id);
        for (const [upload, { resolve }] of question?.waiting ?? []) {
            this.waits(upload, false);
            resolve(token);
        }
    }

    /**
     * Whether a sign-in still stands, asked of its server: its role and name
     * are kept as they are now, and one that has ended goes; the page is told
     * of either. Where the server can't say, it stands.
     */
    async #stillIn(url, token) {
        const answer = await this.ask(serverOf(url), 'session', { token });
        if (answer.message === undefined) {
            const before = this.signIns.get(url);
            if (this.signIns.update(url, token, answer) && (before.role !== answer.role || before.name !== answer.name)) this.changed();
            return true;
        }
        if (!ENDED_CODES.includes(answer.code)) return true;
        await this.#rotating.get(url.toLowerCase())?.catch(() => {});
        if (this.signIns.drop(url, token)) this.changed();
        return this.signIns.get(url) !== null;
    }

    /** End a token at its server. It's forgotten here whatever the answer. */
    #end(url, token) {
        this.ask(serverOf(url), 'sign-out', { token }).catch(() => {});
    }
}

module.exports = { Accounts, ENDED_CODES };
