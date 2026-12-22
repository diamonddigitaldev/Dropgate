'use strict';

const fs = require('fs');
const { isRecord, isText, signInOf } = require('./payloads');

// The sign-ins: for each saved server with one, the token the server gave,
// when it ends, and the account's role and name. Nothing else is ever kept: an
// account number never is. They're in main's memory, and in one file beside
// config.json, encrypted whole by the system (safeStorage), so it shows neither
// a token nor which servers they're for. It's written as each changes, and
// deleted once there are none. The system takes its time to encrypt (a
// keyring may ask to be unlocked), so nothing waits for it but quitting.
//
// Where the system has no keyring to encrypt with (Linux's basic_text, which
// is no secret), nothing is written: they last until the app quits.
//
// Each is kept by its server's address, not its ID: a token only ever goes to
// the address that gave it, whatever config.json says since.
//
// Kept apart from Electron, so the client's tests can drive it.

/** The file's version, in what's encrypted: one of any other is dropped. */
const FILE_VERSION = 1;

class SignIns {
    /** @type {Map<string, { url: string, token: string, expiresAt: number, role: 'user' | 'admin', name: string | null }>} */
    #held = new Map();
    /** @type {boolean | null} Whether the system can encrypt, once known: asked only once there's something to keep, as asking may open a keyring. */
    #keeps = null;
    /** The write under way, and whether they've changed since it began. */
    #writing = null;
    #changed = false;
    /** Once what was kept has been read: nothing is written before then, nor should who is signed in be asked. */
    ready = Promise.resolve();

    /**
     * @param {object} options
     * @param {string} options.file - Where they're kept.
     * @param {{ available: () => Promise<boolean>, encrypt: (text: string) => Promise<Buffer>, decrypt: (bytes: Buffer) => Promise<{ text: string, again: boolean }> }} options.vault - The system's encryption (again: what it read is best encrypted anew).
     * @param {(what: string) => void} [options.warn] - Something went wrong with the file: never what's in it.
     * @param {() => number} [options.now]
     */
    constructor({ file, vault, warn = () => {}, now = Date.now }) {
        this.file = file;
        this.vault = vault;
        this.warn = warn;
        this.now = now;
    }

    /**
     * Read what was kept, once, as the app starts: only for servers still
     * saved, and only those that haven't ended. A file that can't be read is
     * no use to anyone, and goes. One kept with a keyring that isn't there now
     * is left until something changes.
     * is left until something changes. One that can't be read or decrypted
     * just now (held open by something else, the keyring still locked) is left
     * too: the next start may read it.
     * @param {() => string[]} urls - The saved servers' addresses, once it's been read.
     * @returns {Promise<{ url: string, token: string }[]>} those left out as their server is no longer saved.
     */
    load(urls) {
        const read = this.#read(urls);
        this.ready = read.then(() => {});
        return read;
    }

    async #read(urls) {
        if (!fs.existsSync(this.file) || !(await this.#available())) return [];
        let list = [];
        let read;
        try {
            read = await this.vault.decrypt(fs.readFileSync(this.file));
        } catch (error) {
            this.warn(`The sign-ins couldn't be read (${error?.code ?? error?.name ?? 'error'}).`);
            return [];
        }
        try {
            const kept = JSON.parse(read.text);
            if (isRecord(kept, ['version', 'signIns']) && kept.version === FILE_VERSION && Array.isArray(kept.signIns)) list = kept.signIns;
        } catch (error) {
            this.warn(`The sign-ins couldn't be read (${error?.code ?? error?.name ?? 'error'}).`);
        }
        const saved = new Set(urls().map(keyOf));
        const left = [];
        for (const entry of list) {
            try {
                const { url, ...signIn } = entry;
                if (!isText(url, 2_048) || signIn.expiresAt <= this.now()) continue;
                const checked = { url, ...signInOf(signIn) };
                if (saved.has(keyOf(url))) this.#held.set(keyOf(url), checked);
                else left.push({ url, token: checked.token });
            } catch {
                // Not a sign-in: dropped.
            }
        }
        if (read.again || this.#held.size !== list.length || list.length === 0) this.#write();
        return left;
    }

    /** Whether sign-ins outlast the app: the system can encrypt them, as far as is known yet. */
    get keeps() {
        return this.#keeps !== false;
    }

    async #available() {
        this.#keeps ??= await this.vault.available().catch(() => false);
        return this.#keeps;
    }

    /** Whether a change is still to be written. */
    get writing() {
        return this.#writing !== null;
    }

    /** Once every change has been written (or couldn't be). */
    async written() {
        while (this.#writing) await this.#writing;
    }

    /** A server's sign-in, or null with none, or one that has ended (which goes). */
    get(url) {
        const signIn = this.#held.get(keyOf(url));
        if (!signIn) return null;
        if (signIn.expiresAt <= this.now()) {
            this.#held.delete(keyOf(url));
            this.#write();
            return null;
        }
        return signIn;
    }

    /** Keep a server's sign-in, in place of any before it. */
    set(url, signIn) {
        this.#held.set(keyOf(url), { url, ...signInOf(signIn) });
        this.#write();
    }

    /**
     * Change what's known of a server's sign-in, if it still has this token.
     * @returns {boolean} whether it did
     */
    update(url, token, changes) {
        const signIn = this.#held.get(keyOf(url));
        if (signIn?.token !== token) return false;
        const next = { url: signIn.url, ...signInOf({ token, expiresAt: signIn.expiresAt, role: signIn.role, name: signIn.name, ...changes }) };
        if (Object.keys(next).some((key) => next[key] !== signIn[key])) {
            this.#held.set(keyOf(url), next);
            this.#write();
        }
        return true;
    }

    /** Forget a server's sign-in; with a token, only if it's still that one. Gives the one forgotten, or null. */
    drop(url, token) {
        const signIn = this.#held.get(keyOf(url));
        if (!signIn || (token !== undefined && signIn.token !== token)) return null;
        this.#held.delete(keyOf(url));
        this.#write();
        return signIn;
    }

    /** They changed: written as they are now, after any write under way. With none left, the file goes at once. */
    #write() {
        this.#changed = true;
        if (this.#held.size === 0) this.#remove();
        this.#writing ??= this.#flush().finally(() => {
            this.#writing = null;
        });
    }

    /** Write them all, encrypted, in one move, or delete the file where there are none, or nothing may be written; again while they change meanwhile. */
    async #flush() {
        await this.ready;
        const next = `${this.file}.new`;
        while (this.#changed) {
            this.#changed = false;
            try {
                if (this.#held.size === 0 || !(await this.#available())) {
                    this.#remove();
                    continue;
                }
                const bytes = await this.vault.encrypt(JSON.stringify({ version: FILE_VERSION, signIns: [...this.#held.values()] }));
                if (this.#changed) continue;
                fs.writeFileSync(next, bytes, { mode: 0o600 });
                fs.renameSync(next, this.file);
            } catch (error) {
                this.warn(`The sign-ins couldn't be saved (${error?.code ?? error?.name ?? 'error'}).`);
                // One left as it was could bring back a sign-in that has gone.
                this.#remove();
            }
        }
    }

    #remove() {
        for (const file of [`${this.file}.new`, this.file]) {
            try {
                fs.rmSync(file, { force: true });
            } catch {
                // Held open by something else: the next change tries again.
            }
        }
    }
}

/** An address as sign-ins are kept by it: the saved servers' own rule for two being the same. */
const keyOf = (url) => url.toLowerCase();

/**
 * The system's encryption, for SignIns. Linux's basic_text is Chromium's own
 * fixed password, which hides nothing, so it counts as none.
 * @param {Electron.SafeStorage} safeStorage
 * @param {string} [platform]
 */
const vaultOf = (safeStorage, platform = process.platform) => ({
    available: async () => (platform !== 'linux' || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))
        && safeStorage.isAsyncEncryptionAvailable(),
    encrypt: (text) => safeStorage.encryptStringAsync(text),
    decrypt: async (bytes) => {
        const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(bytes);
        return { text: result, again: shouldReEncrypt };
    },
});

module.exports = { SignIns, vaultOf };
