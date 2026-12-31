// The server's accounts: who may upload, the invites that add people, and who
// is signed in. Off unless ENABLE_ACCOUNTS is true.
//
// - Accounts and pending invites are in data/accounts.sqlite. An account is a
//   random ID, a role, an optional name, whether it's disabled, and the hash of
//   its account number. The file has no times, addresses or usage, and nothing
//   in it or here says which account made an upload.
// - An account number is 16 random digits, kept only as an Argon2id hash. An
//   invite's secret and a sign-in's token are 256 random bits, kept only as
//   SHA-256 hashes.
// - Sign-ins are in memory only, so a restart ends them all.
//
// Nothing here logs a number, a secret, a token, a name or an ID. What a
// request can get wrong comes back as { refused: <the API's error code> }.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const FILE_NAME = 'accounts.sqlite';
/** The layout of the accounts file, so a later version can tell. */
const FILE_FORMAT = 1;
/** How long to wait while another process, such as the admin-invite command, has the file. */
const FILE_BUSY_MS = 5000;
/** How long between tries for the file in whenFree(). Windows makes it about 15. */
const FILE_RETRY_MS = 2;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const INVITE_LIFETIME_MS = 7 * DAY_MS;
/** The first admin's invite, and the admin-invite command's. */
const ADMIN_INVITE_LIFETIME_MS = DAY_MS;

const NUMBER_DIGITS = 16;
const SALT_BYTES = 16;
/** OWASP's minimum for Argon2id: 19 MiB, 2 passes, 1 lane. */
const ARGON2 = Object.freeze({ memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 });
/** Hashes at once: two of the four threads Node shares with file reads and writes. */
const MAX_HASHES = 2;
/** Hashes waiting for their turn. One more is refused, to ask again after this many seconds. */
const MAX_WAITING_HASHES = 16;
const HASHES_BUSY_RETRY_SECONDS = 1;
/** Hashed in place of something that isn't an account number, so it takes as long as a wrong one. */
const NOT_A_NUMBER = '0'.repeat(NUMBER_DIGITS);

/** Sign-ins one account holds at once. One more ends its oldest, so nobody can fill the memory with their own. */
const MAX_SIGN_INS = 1000;

const MAX_NAME_CHARACTERS = 64;
const ROLES = new Set(['admin', 'user']);
/** An invite's secret or a sign-in's token: 32 bytes in base64url. */
const SECRET = /^[A-Za-z0-9_-]{43}$/;

// Every key is random and no table has a rowid, so the file doesn't hold the
// order its rows were added in.
const TABLES = `
    CREATE TABLE server (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;
    CREATE TABLE accounts (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
        name TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        number_hash BLOB NOT NULL UNIQUE
    ) WITHOUT ROWID;
    CREATE TABLE invites (
        id TEXT PRIMARY KEY,
        secret_hash BLOB NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
        name TEXT,
        expires_at INTEGER NOT NULL
    ) WITHOUT ROWID;
`;

/** Why accounts can't start, in words for the operator. */
class AccountsError extends Error {
    name = 'AccountsError';
}

const randomId = () => crypto.randomBytes(16).toString('base64url');
const randomSecret = () => crypto.randomBytes(32).toString('base64url');
/** An account's row as the rest of the server sees it. */
const fromRow = ({ id, role, name, disabled }) => ({ id, role, name, disabled: disabled === 1 });
const sha256 = (text) => crypto.createHash('sha256').update(text).digest();

/**
 * A new account number: 16 digits, each equally likely. A random byte of 250 or
 * more is drawn again, as it would make the digits 0 to 5 likelier.
 */
const makeAccountNumber = () => {
    let digits = '';
    while (digits.length < NUMBER_DIGITS) {
        for (const byte of crypto.randomBytes(NUMBER_DIGITS)) {
            if (byte < 250 && digits.length < NUMBER_DIGITS) digits += byte % 10;
        }
    }
    return digits;
};

/** An account number as it was typed, with or without spaces or hyphens, as its 16 digits. Null if it isn't one. */
const parseAccountNumber = (typed) => {
    if (typeof typed !== 'string') return null;
    const digits = typed.replace(/[\s-]/g, '');
    return /^[0-9]{16}$/.test(digits) ? digits : null;
};

/**
 * The name an admin gives an account or an invite, trimmed: null for none, and
 * undefined for one that can't be used.
 */
const parseName = (given) => {
    if (given === undefined || given === null) return null;
    if (typeof given !== 'string') return undefined;
    const name = given.trim();
    if (name === '') return null;
    if ([...name].length > MAX_NAME_CHARACTERS || /\p{Cc}/u.test(name) || !name.isWellFormed()) return undefined;
    return name;
};

const isUnwritable = (err) => ['EACCES', 'EPERM', 'EROFS', 'EEXIST', 'ENOTDIR'].includes(err?.code)
    || /^SQLITE_(READONLY|CANTOPEN)/.test(String(err?.code));

/**
 * Does something that needs the file, as soon as it's free. SQLite's own wait
 * soon tries only every 100 ms, so beside a server that writes again and again,
 * as on a slow disk, it can miss every moment the file is free. This tries far
 * more often. Only for what does nothing if the file is busy.
 */
const whenFree = (db, run) => {
    const until = performance.now() + FILE_BUSY_MS;
    db.pragma('busy_timeout = 0');
    try {
        for (;;) {
            try {
                return run();
            } catch (err) {
                if (err?.code !== 'SQLITE_BUSY' || performance.now() >= until) throw err;
            }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, FILE_RETRY_MS);
        }
    } finally {
        db.pragma(`busy_timeout = ${FILE_BUSY_MS}`);
    }
};

/**
 * Runs `write` in one transaction, once the file is free. Only its start is
 * tried often: the end waits for those reading in SQLite's own way, which keeps
 * new ones out meanwhile.
 */
const writeWhenFree = (db, write) => {
    whenFree(db, () => db.exec('BEGIN IMMEDIATE'));
    try {
        const result = write();
        db.exec('COMMIT');
        return result;
    } finally {
        if (db.inTransaction) db.exec('ROLLBACK');
    }
};

/** Opens the accounts file, making it if there isn't one, and gives it with its salt. */
const openFile = (dataDir) => {
    const file = path.join(dataDir, FILE_NAME);
    let db;
    try {
        fs.mkdirSync(dataDir, { recursive: true });
        // Made here rather than by SQLite, so only the server's own user can read it.
        fs.closeSync(fs.openSync(file, 'a', 0o600));
        db = new Database(file, { timeout: FILE_BUSY_MS });
        // No write-ahead log, which would keep old rows after a change, and a
        // removed row is overwritten with zeros.
        whenFree(db, () => db.pragma('journal_mode = DELETE'));
        db.pragma('secure_delete = ON');
        const salt = writeWhenFree(db, () => {
            if (db.prepare('SELECT count(*) FROM sqlite_schema').pluck().get() === 0) {
                db.exec(TABLES);
                db.prepare(`INSERT INTO server (key, value) VALUES ('format', ${FILE_FORMAT}), ('salt', ?)`).run(crypto.randomBytes(SALT_BYTES));
            }
            const kept = (key) => db.prepare('SELECT value FROM server WHERE key = ?').pluck().get(key);
            if (kept('format') !== FILE_FORMAT || kept('salt')?.length !== SALT_BYTES) throw new AccountsError();
            // Writes at every start, so a folder or a file that can't be
            // written is found now and not at the first invite.
            db.pragma(`user_version = ${FILE_FORMAT}`);
            return kept('salt');
        });
        return { db, salt };
    } catch (err) {
        db?.close();
        if (isUnwritable(err)) throw new AccountsError(`Accounts can't start: The data folder isn't writable. (${dataDir})`);
        // Not an SQLite file, another program's, or a later version's.
        if (err instanceof AccountsError || /^(EISDIR|SQLITE_(NOTADB|CORRUPT|ERROR))$/.test(String(err?.code))) {
            throw new AccountsError(`Accounts can't start: This version can't read the accounts file. (${file})`);
        }
        throw err;
    }
};

/**
 * Opens the accounts in this data folder. Throws an AccountsError, whose message
 * is for the operator, when its file can't be used.
 * @param {object} opts
 * @param {string} opts.dataDir - The folder accounts.sqlite is in.
 * @param {(level: string, message: string) => void} [opts.log]
 * @param {() => number} [opts.now] - The time in milliseconds.
 * @param {number} [opts.sessionDays] - How long a sign-in lasts.
 */
const createAccounts = ({ dataDir, log = () => {}, now = () => Date.now(), sessionDays = 30 }) => {
    const { db, salt } = openFile(dataDir);
    const sql = {
        anyAdmin: db.prepare("SELECT 1 FROM accounts WHERE role = 'admin' LIMIT 1"),
        accountById: db.prepare('SELECT id, role, name, disabled FROM accounts WHERE id = ?'),
        accountByNumber: db.prepare('SELECT id, role, name, disabled FROM accounts WHERE number_hash = ?'),
        addAccount: db.prepare('INSERT INTO accounts (id, role, name, number_hash) VALUES (?, ?, ?, ?)'),
        setNumber: db.prepare('UPDATE accounts SET number_hash = ? WHERE id = ?'),
        // By their random IDs, so a list doesn't show the order they were made in.
        allAccounts: db.prepare('SELECT id, role, name, disabled FROM accounts ORDER BY id'),
        otherWorkingAdmin: db.prepare("SELECT 1 FROM accounts WHERE role = 'admin' AND disabled = 0 AND id <> ? LIMIT 1"),
        changeAccount: db.prepare('UPDATE accounts SET role = ?, name = ?, disabled = ? WHERE id = ?'),
        removeAccount: db.prepare('DELETE FROM accounts WHERE id = ?'),
        allInvites: db.prepare('SELECT id, role, name, expires_at AS expiresAt FROM invites WHERE expires_at > ? ORDER BY id'),
        inviteBySecret: db.prepare('SELECT id, role, name FROM invites WHERE secret_hash = ? AND expires_at > ?'),
        addInvite: db.prepare('INSERT INTO invites (id, secret_hash, role, name, expires_at) VALUES (?, ?, ?, ?, ?)'),
        removeInvite: db.prepare('DELETE FROM invites WHERE id = ?'),
        removeAdminInvites: db.prepare("DELETE FROM invites WHERE role = 'admin'"),
        removeExpiredInvites: db.prepare('DELETE FROM invites WHERE expires_at <= ?'),
    };

    // ===== Hashing account numbers =====

    let hashing = 0;
    const waitingHashes = [];

    const nextHash = () => {
        if (hashing >= MAX_HASHES || waitingHashes.length === 0) return;
        const { digits, resolve, reject } = waitingHashes.shift();
        hashing++;
        crypto.argon2('argon2id', { ...ARGON2, message: digits, nonce: salt }, (err, hash) => {
            hashing--;
            nextHash();
            if (err) reject(err);
            else resolve(hash);
        });
    };

    /** An account number's hash, in its turn, or null with too many waiting already. */
    const hashNumber = (digits) => {
        if (hashing >= MAX_HASHES && waitingHashes.length >= MAX_WAITING_HASHES) return null;
        return new Promise((resolve, reject) => {
            waitingHashes.push({ digits, resolve, reject });
            nextHash();
        });
    };

    const tooManyHashes = () => ({ refused: 'RATE_LIMITED', retryAfterSeconds: HASHES_BUSY_RETRY_SECONDS });

    /**
     * Gives an account a new number through `save(hash)`, which runs in one
     * transaction and answers anything but undefined once it's done. A number
     * another account has is drawn again.
     */
    const withNewNumber = async (save) => {
        for (;;) {
            const number = makeAccountNumber();
            const hash = await hashNumber(number);
            if (!hash) return tooManyHashes();
            const saved = db.transaction(() => (sql.accountByNumber.get(hash) ? undefined : save(hash))).immediate();
            if (saved?.refused) return saved;
            if (saved !== undefined) return { number, ...saved };
        }
    };

    // ===== Sign-ins =====

    // Each token's SHA-256, in base64url, with its account's ID and when it ends.
    const sessions = new Map();

    const startSession = (accountId) => {
        // In the order they were made, as a Map keeps them.
        const own = [];
        for (const [key, held] of sessions) if (held.accountId === accountId) own.push(key);
        for (const key of own.slice(0, Math.max(0, own.length + 1 - MAX_SIGN_INS))) sessions.delete(key);
        const token = randomSecret();
        const expiresAt = now() + sessionDays * DAY_MS;
        sessions.set(sha256(token).toString('base64url'), { accountId, expiresAt });
        return { token, expiresAt };
    };

    const endSessions = (accountId) => {
        for (const [key, held] of sessions) if (held.accountId === accountId) sessions.delete(key);
    };

    /**
     * The sign-in this token is for, as { accountId, expiresAt, role, name }, or
     * null if there's none or it has ended. The account is read from the file, so
     * one removed or disabled there is signed out, whatever changed it.
     */
    const session = (token) => {
        if (typeof token !== 'string' || !SECRET.test(token)) return null;
        const held = sessions.get(sha256(token).toString('base64url'));
        if (!held || held.expiresAt <= now()) return null;
        const account = sql.accountById.get(held.accountId);
        if (!account || account.disabled) {
            endSessions(held.accountId);
            return null;
        }
        return { ...held, role: account.role, name: account.name };
    };

    /** Signs in with an account number: { token, expiresAt, role, name }. */
    const signIn = async (typed) => {
        const digits = parseAccountNumber(typed);
        const hash = await hashNumber(digits ?? NOT_A_NUMBER);
        if (!hash) return tooManyHashes();
        const account = sql.accountByNumber.get(hash);
        if (digits === null || !account) return { refused: 'SIGN_IN_FAILED' };
        if (account.disabled) return { refused: 'ACCOUNT_DISABLED' };
        return { ...startSession(account.id), role: account.role, name: account.name };
    };

    const signOut = (token) => {
        if (typeof token === 'string') sessions.delete(sha256(token).toString('base64url'));
    };

    /**
     * Gives the account this token is signed in to a new number: { number, token,
     * expiresAt }. Its old number and every sign-in it had stop working, and the
     * new token takes this one's place.
     */
    const rotateNumber = async (token) => {
        if (!session(token)) return { refused: 'AUTH_EXPIRED' };
        const rotated = await withNewNumber((hash) => {
            // Hashing takes a moment, in which the sign-in may have ended.
            const held = session(token);
            if (!held || sql.setNumber.run(hash, held.accountId).changes === 0) return { refused: 'AUTH_EXPIRED' };
            return { accountId: held.accountId };
        });
        if (rotated.refused) return rotated;
        endSessions(rotated.accountId);
        return { number: rotated.number, ...startSession(rotated.accountId) };
    };

    // ===== Invites =====

    // The first admin's invite, in memory only: { secretHash, expiresAt }.
    let firstAdmin = null;

    const hasAdmin = () => sql.anyAdmin.get() !== undefined;

    /**
     * Makes an invite: { id, secret, expiresAt }. Only its secret's hash is kept.
     * @param {{ role: 'admin' | 'user', name?: string | null, lifetimeMs?: number }} invite
     */
    const makeInvite = ({ role, name: given, lifetimeMs = INVITE_LIFETIME_MS }) => {
        const name = parseName(given);
        if (!ROLES.has(role) || name === undefined) return { refused: 'INVALID_REQUEST' };
        const invite = { id: randomId(), secret: randomSecret(), expiresAt: now() + lifetimeMs };
        writeWhenFree(db, () => sql.addInvite.run(invite.id, sha256(invite.secret), role, name, invite.expiresAt));
        return invite;
    };

    /**
     * The secret of a new invite for the first admin, or null once there's an
     * admin. It's never written down, so a restart ends it. So does the first
     * admin, however they came, since the log it's in outlives its use.
     */
    const makeFirstAdminInvite = () => {
        if (hasAdmin()) return null;
        const secret = randomSecret();
        firstAdmin = { secretHash: sha256(secret), expiresAt: now() + ADMIN_INVITE_LIFETIME_MS };
        return secret;
    };

    /** The invite with this secret's hash, if it still works. The first admin's has no ID. */
    const findInvite = (secretHash) => {
        if (firstAdmin?.secretHash.equals(secretHash)) {
            return firstAdmin.expiresAt > now() && !hasAdmin() ? { id: null, role: 'admin', name: null } : undefined;
        }
        return sql.inviteBySecret.get(secretHash, now());
    };

    /**
     * Uses up an invite: makes its account and signs in to it, as { number,
     * token, expiresAt, role, name }. One that has been used, withdrawn or has
     * expired, or never was, all get the same answer.
     */
    const redeem = async (secret) => {
        const invalid = { refused: 'INVITE_INVALID' };
        if (typeof secret !== 'string' || !SECRET.test(secret)) return invalid;
        const secretHash = sha256(secret);
        // Looked up first too, so a guess costs no hash.
        if (!findInvite(secretHash)) return invalid;
        const made = await withNewNumber((numberHash) => {
            const invite = findInvite(secretHash);
            if (!invite) return invalid;
            const id = randomId();
            sql.addAccount.run(id, invite.role, invite.name, numberHash);
            if (invite.id !== null) sql.removeInvite.run(invite.id);
            return { id, role: invite.role, name: invite.name };
        });
        if (made.refused) return made;
        return { number: made.number, ...startSession(made.id), role: made.role, name: made.name };
    };

    /** The invites still waiting, as [{ id, role, name, expiresAt }]. The first admin's isn't one of them. */
    const listInvites = () => sql.allInvites.all(now());

    /** Withdraws an invite, so it no longer works. Gives whether there was one with this ID. */
    const withdrawInvite = (id) => sql.removeInvite.run(id).changes > 0;

    // ===== Managing accounts =====

    const accountWith = (id) => {
        const row = sql.accountById.get(id);
        return row ? fromRow(row) : null;
    };

    const listAccounts = () => sql.allAccounts.all().map(fromRow);

    const isWorkingAdmin = ({ role, disabled }) => role === 'admin' && !disabled;
    /** Whether this account is the only admin that isn't disabled. Asked in the transaction that changes it. */
    const isLastAdmin = (account) => isWorkingAdmin(account) && !sql.otherWorkingAdmin.get(account.id);

    /**
     * Changes what's given of an account's name (null for none), role and
     * disabled, and gives the account as it is then. Disabling it ends its
     * sign-ins. The last admin can't be made a user or disabled. Any other who
     * is could have kept an admin invite to come back by, and an invite doesn't
     * say who made it, so every one waiting is withdrawn.
     * @param {string} id
     * @param {{ name?: string | null, role?: 'admin' | 'user', disabled?: boolean }} changes
     */
    const changeAccount = (id, { name: given, role, disabled }) => {
        const name = parseName(given);
        if ((given === undefined && role === undefined && disabled === undefined) || name === undefined
            || (role !== undefined && !ROLES.has(role)) || (disabled !== undefined && typeof disabled !== 'boolean')) {
            return { refused: 'INVALID_REQUEST' };
        }
        const changed = db.transaction(() => {
            const before = accountWith(id);
            if (!before) return { refused: 'NOT_FOUND' };
            const after = {
                id, role: role ?? before.role, name: given === undefined ? before.name : name, disabled: disabled ?? before.disabled,
            };
            if (isLastAdmin(before) && !isWorkingAdmin(after)) return { refused: 'LAST_ADMIN' };
            sql.changeAccount.run(after.role, after.name, after.disabled ? 1 : 0, id);
            if (isWorkingAdmin(before) && !isWorkingAdmin(after)) sql.removeAdminInvites.run();
            return after;
        }).immediate();
        if (changed.disabled) endSessions(id);
        return changed;
    };

    /** Removes an account and ends its sign-ins, withdrawing admin invites as above. The last admin can't be. */
    const removeAccount = (id) => {
        const removed = db.transaction(() => {
            const account = accountWith(id);
            if (!account) return { refused: 'NOT_FOUND' };
            if (isLastAdmin(account)) return { refused: 'LAST_ADMIN' };
            sql.removeAccount.run(id);
            if (isWorkingAdmin(account)) sql.removeAdminInvites.run();
            return {};
        }).immediate();
        if (!removed.refused) endSessions(id);
        return removed;
    };

    // ===== What has expired =====

    const sweep = () => {
        const time = now();
        for (const [key, held] of sessions) if (held.expiresAt <= time) sessions.delete(key);
        if (firstAdmin && firstAdmin.expiresAt <= time) firstAdmin = null;
        try {
            writeWhenFree(db, () => sql.removeExpiredInvites.run(time));
        } catch (err) {
            // They're refused all the same, and the next sweep tries again.
            log('error', `Expired invites couldn't be removed${/^[A-Z_]{1,40}$/.test(String(err?.code)) ? ` (${err.code})` : ''}.`);
        }
    };
    sweep();
    const sweeping = setInterval(sweep, MINUTE_MS);
    sweeping.unref();

    return {
        signIn,
        signOut,
        session,
        rotateNumber,
        makeInvite,
        makeFirstAdminInvite,
        redeem,
        listInvites,
        withdrawInvite,
        /** The account with this ID, as { id, role, name, disabled }, or null. */
        account: accountWith,
        listAccounts,
        changeAccount,
        removeAccount,
        close: () => {
            clearInterval(sweeping);
            db.close();
        },
    };
};

module.exports = { ADMIN_INVITE_LIFETIME_MS, AccountsError, createAccounts, makeAccountNumber };
