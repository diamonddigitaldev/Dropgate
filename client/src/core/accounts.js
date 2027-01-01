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
// - An invite is passed on like a number, and kept nowhere. What it gives is a
//   new account's number, shown once, and a sign-in, kept as any other.
// - An admin's calls (Manage Accounts) go with the sign-in kept. What they
//   give goes to the page, and none of it is kept, but what it says of the
//   admin's own account.
//
// Kept apart from Electron, so the client's tests can drive it.

/** Core's codes for a sign-in that's over, so asking again is the way on. */
const ENDED_CODES = Object.freeze(['AUTH_EXPIRED', 'AUTH_REQUIRED', 'ACCOUNT_DISABLED', 'CAPABILITY_UNSUPPORTED']);
/** Why an invite isn't used, or a number isn't sent, where someone is signed in. */
const ALREADY_IN = Object.freeze({ message: "You're already signed in to this server.", code: 'INVALID_ARGUMENT' });

class Accounts {
    /** @type {Map<string, { reason: 'upload' | 'expired', owner: number, waiting: Map<string, { fallback: boolean, resolve: (token: string | null) => void }> }>} The sign-ins asked for, by their server's ID. */
    #questions = new Map();
    /** @type {Map<string, Promise<unknown>>} The numbers being rotated, by their server's address: until it's known, a token that stopped working may only have been replaced. */
    #rotating = new Map();
    /** @type {Map<string, { over: boolean }>} Each upload's latest wish for a sign-in: over once that run of it has ended, as Retry runs it again under the same ID. */
    #asking = new Map();
    /** How many invites are being redeemed: each may bring a number. */
    #redeeming = 0;
    /** How many new numbers the page has and hasn't shown yet: another dialog may be in front of it. */
    #unseen = 0;
    /** The sign-in or invite under way at each address: the next there waits for it. @type {Map<string, Promise<any>>} */
    #turns = new Map();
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
        return this.#inTurn(url, async () => {
            // An invite redeemed meanwhile signed them in: this would take its account's place. Asked again, too.
            if (this.signIns.get(url)) return ALREADY_IN;
            const answer = await this.ask(serverOf(url), 'sign-in', { number });
            if (answer.message !== undefined) return answer;
            this.#signedIn(id, url, answer);
            return null;
        });
    }

    /** Do this once whatever sign-in or invite is under way at the address has ended. */
    async #inTurn(url, work) {
        const key = url.toLowerCase();
        const turn = (this.#turns.get(key) ?? Promise.resolve()).then(work, work);
        this.#turns.set(key, turn);
        try {
            return await turn;
        } finally {
            if (this.#turns.get(key) === turn) this.#turns.delete(key);
        }
    }

    /**
     * Redeem an invite on a saved server: a new account, signed in. What
     * waits for a sign-in there goes on.
     * @param {string} id
     * @param {string} invite - Its link on that server, its path, or its secret alone: passed on, and not kept.
     * @returns {Promise<{ number: string } | { message: string, code: string | null, retryAfterMs?: number }>} The account's number, which nothing gives again.
     */
    async redeem(id, invite, { plainHttpAccepted = false } = {}) {
        const { url } = this.servers.get(id);
        if (plainHttpOf(url) && !plainHttpAccepted) throw new Error('This server is on plain HTTP: The person is asked first.');
        return this.#redeem(url, invite, this.#page, () => id);
    }

    /**
     * Redeem an invite on a server not saved yet, and save it only then.
     * @param {string} url - The server's address, as its check found it.
     * @param {string} invite
     * @param {number} page - The page that asked (`page`), as it was before the check: with that one gone, nobody would see the number, so nothing is redeemed.
     * @param {() => { id: string }} save - Saves the server, and gives it.
     */
    async join(url, invite, page, save) {
        return this.#redeem(url, invite, page, () => save().id);
    }

    async #redeem(url, invite, page, saved) {
        this.#redeeming++;
        try {
            await this.signIns.ready;
            return await this.#inTurn(url, () => this.#redeemNow(url, invite, page, saved));
        } finally {
            this.#redeeming--;
        }
    }

    async #redeemNow(url, invite, page, saved) {
        // Someone signed in there, as far as the server says: the invite's account would take their place, unasked.
        const held = this.signIns.get(url);
        if (held) {
            const why = await this.#failureOf(url, held.token);
            // Where the server can't say, that's why: they may not be signed in at all.
            if (this.signIns.get(url)) return why && !ENDED_CODES.includes(why.code) ? why : ALREADY_IN;
        }
        if (page !== this.#page) return { message: 'The window was reloaded.', code: null };
        const answer = await this.ask(serverOf(url), 'redeem', { invite });
        if (answer.message !== undefined) return answer;
        const { number, ...signIn } = answer;
        if (page === this.#page) this.#unseen++;
        let id = null;
        try {
            id = saved();
        } catch {
            // The settings couldn't be written. The number is theirs all the same, and shown.
        }
        const question = this.#questions.get(id);
        this.#signedIn(id, url, signIn);
        // The page's own Sign In for them, if it's waiting its turn, isn't needed.
        if (question) this.over(question.owner, id);
        return { number };
    }

    /** Keep a sign-in just given, in place of any before it: what waits for one goes on. With its server removed meanwhile, it's ended instead. */
    #signedIn(id, url, signIn) {
        const server = this.servers.get(id);
        if (server?.url.toLowerCase() !== url.toLowerCase()) {
            this.#end(url, signIn.token);
            return;
        }
        const before = this.signIns.drop(url);
        this.signIns.set(url, signIn);
        if (before && before.token !== signIn.token) this.#end(url, before.token);
        this.#settle(id, signIn.token);
        // Only as it's written is it known whether it can be.
        this.signIns.written().then(() => {
            if (!this.signIns.keeps) this.changed();
        });
    }

    /** A server's accounts, and the invites nobody has used: { accounts, invites }. This and the four after it need an admin's sign-in, and say why they couldn't as `#asAdmin()` does. */
    async list(id) {
        return this.#asAdmin(id, 'accounts');
    }

    /** Make an invite: { id, link, expiresAt }. Its link is given only here. */
    async invite(id, { role, name }) {
        return this.#asAdmin(id, 'invite', { role, name });
    }

    /** Withdraw an invite: its link stops working. */
    async withdraw(id, invite) {
        return this.#asAdmin(id, 'withdraw', { id: invite });
    }

    /** Rename an account, change its role, or disable or enable it: the account as it is now. This app's own changes who is signed in here too. */
    async change(id, account, changes) {
        return this.#asAdmin(id, 'change', { id: account, ...changes }, (url, token, now) => {
            if (!now.you) return;
            if (now.disabled) this.signIns.drop(url, token);
            else this.signIns.update(url, token, { role: now.role, name: now.name });
        });
    }

    /** Remove an account. `you`: it's the one signed in here, which is signed out. */
    async remove(id, account, you) {
        return this.#asAdmin(id, 'remove', { id: account }, (url, token) => {
            if (you) this.signIns.drop(url, token);
        });
    }

    /**
     * One of an admin's calls, with the sign-in kept for that server. One the
     * server says is over goes, and one that isn't an admin's any more is
     * kept as a user's.
     * @returns {Promise<any>} What it gave, or { message, code, retryAfterMs?, ended }.
     */
    async #asAdmin(id, action, request = {}, done = () => {}) {
        await this.signIns.ready;
        const url = this.servers.get(id)?.url;
        const held = url ? this.signIns.get(url) : null;
        if (!held) return { message: 'Your sign-in has expired.', code: 'AUTH_EXPIRED', ended: true };
        const answer = await this.ask(serverOf(url), action, { token: held.token, ...request });
        if (answer.message === undefined) {
            done(url, held.token, answer);
            return answer;
        }
        if (answer.code === 'AUTH_DENIED') this.signIns.update(url, held.token, { role: 'user' });
        return { ...answer, ended: ENDED_CODES.includes(answer.code) && !(await this.#replaced(url, held.token)) };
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
        if (!held) return { message: 'Your sign-in has expired.', code: 'AUTH_EXPIRED', ended: true };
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
                if (page === this.#page) this.#unseen++;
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
        this.#unseen = Math.max(0, this.#unseen - 1);
    }

    /** Whether a new number is on its way, or not shown yet: the window that shows it, this once, has to stay. */
    get numberDue() {
        return this.#rotating.size > 0 || this.#redeeming > 0 || this.#unseen > 0;
    }

    /** Which page the window is on, for join(). */
    get page() {
        return this.#page;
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
        this.#unseen = 0;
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
        const why = await this.#failureOf(url, token);
        return !why || !ENDED_CODES.includes(why.code) || this.signIns.get(url) !== null;
    }

    /** The same question, answered with why the server didn't say yes, or null where it did. */
    async #failureOf(url, token) {
        const answer = await this.ask(serverOf(url), 'session', { token });
        if (answer.message !== undefined) {
            if (ENDED_CODES.includes(answer.code)) await this.#replaced(url, token);
            return answer;
        }
        const before = this.signIns.get(url);
        if (this.signIns.update(url, token, answer) && (before.role !== answer.role || before.name !== answer.name)) this.changed();
        return null;
    }

    /** The server says this token is over: it goes, and the page is told. Gives whether another has taken its place, as Rotate's does. */
    async #replaced(url, token) {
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
