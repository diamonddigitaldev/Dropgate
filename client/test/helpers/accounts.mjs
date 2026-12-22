// Signing in, for the client's tests: the sign-ins (core/sign-ins.js) in a
// folder of the test's own, with a stand-in for the system's encryption, and
// main's side of accounts (core/accounts.js) with a stand-in for core's
// account calls.
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Accounts } = require('../../src/core/accounts.js');
const { SignIns } = require('../../src/core/sign-ins.js');

/** An account number, as typed in groups and as sent. */
export const NUMBER = '1234567890123456';
export const HOUR = 3_600_000;

/** A sign-in, as core gives it. */
export const signInOf = (change = {}) => ({ token: 'token-one', expiresAt: Date.now() + HOUR, role: 'user', name: 'Will', ...change });

/** A stand-in for the system's encryption: every byte changed, so nothing shows in plain. With no keyring, none. */
export function vaultWith({ keyring = true } = {}) {
    const turned = (bytes) => Buffer.from(bytes.map((byte) => byte ^ 0xa5));
    return {
        asked: 0,
        again: false,
        async available() {
            this.asked++;
            return keyring;
        },
        encrypt: async (text) => turned(Buffer.from(text, 'utf8')),
        async decrypt(bytes) {
            return { text: turned(bytes).toString('utf8'), again: this.again };
        },
    };
}

/** The sign-ins, kept in this folder. */
export const signInsIn = (folder, { keyring = true, ...options } = {}) => new SignIns({ file: path.join(folder, 'sign-ins'), vault: vaultWith({ keyring }), ...options });

/**
 * Main's side of accounts, on these servers. `answers` gives each call's
 * answer, by its action (a value, or a function of its secret); `calls` is
 * each one made, and `told` what the page was told.
 */
export function accountsOn(servers, folder, { answers = {}, keyring = true } = {}) {
    const signIns = signInsIn(folder, { keyring });
    const calls = [];
    const told = [];
    const accounts = new Accounts({
        signIns,
        servers,
        ask: async (server, action, secret) => {
            calls.push([action, server.url, secret]);
            const answer = answers[action] ?? {};
            return typeof answer === 'function' ? answer(secret, server) : answer;
        },
        changed: () => told.push(['changed']),
        bringForward: () => {
            told.push(['forward']);
            return 7;
        },
        show: (owner, question) => told.push(['ask', owner, question]),
        over: (owner, id) => told.push(['over', owner, id]),
        waits: (upload, waits) => told.push(['waits', upload, waits]),
    });
    return { accounts, signIns, calls, told, answers };
}
