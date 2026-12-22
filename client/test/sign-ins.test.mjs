// The sign-ins (src/core/sign-ins.js): what's kept of each, in one file
// encrypted whole beside config.json, and in memory alone where the system
// has no keyring.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { HOUR, signInOf, signInsIn, vaultWith } from './helpers/accounts.mjs';

const require = createRequire(import.meta.url);
const { SIGN_INS_FILE } = require('../src/constants.js');
const { SignIns, vaultOf } = require('../src/core/sign-ins.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dropgate-sign-ins-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let folders = 0;
const folder = () => {
    const made = path.join(root, String(++folders));
    fs.mkdirSync(made);
    return made;
};
const ONE = 'https://one.test';
const TWO = 'https://two.test';
const fileIn = (at) => path.join(at, SIGN_INS_FILE);
/** What the file holds, decrypted. */
const keptIn = async (at) => JSON.parse((await vaultWith().decrypt(fs.readFileSync(fileIn(at)))).text);

test('one file holds every sign-in, encrypted whole: no token, name or server in plain, and only what a sign-in is', async () => {
    const at = folder();
    const signIns = signInsIn(at);
    assert.equal(fs.existsSync(fileIn(at)), false, 'nothing with nobody signed in');
    const one = signInOf({ token: 'token-one', name: 'Will' });
    signIns.set(ONE, { ...one });
    signIns.set(TWO, signInOf({ token: 'token-two', name: null, role: 'admin' }));
    assert.equal(signIns.writing, true);
    await signIns.written();
    assert.equal(signIns.writing, false);
    assert.deepEqual(fs.readdirSync(at), [SIGN_INS_FILE]);

    const bytes = fs.readFileSync(fileIn(at));
    for (const plain of ['token-one', 'token-two', 'Will', 'one.test', 'two.test', 'token', 'admin', 'version']) {
        assert.equal(bytes.includes(plain), false, `"${plain}" in the file in plain`);
    }
    const kept = await keptIn(at);
    assert.deepEqual(kept.signIns[0], { url: ONE, ...one });
    assert.equal(kept.signIns.length, 2);
    // An account number has no place in it.
    assert.throws(() => signIns.set(ONE, { ...one, number: '1234567890123456' }), /Expected a sign-in\./);
    assert.deepEqual(signIns.get(ONE), { url: ONE, ...one }, 'refused, nothing changes');
});

test('a start reads them back, for servers still saved, bar those that have ended', async () => {
    const at = folder();
    const first = signInsIn(at);
    first.set(ONE, signInOf());
    first.set(TWO, signInOf({ token: 'token-two' }));
    first.set('https://ended.test', signInOf({ token: 'token-three', expiresAt: Date.now() + 50 }));
    await first.written();

    const next = signInsIn(at, { now: () => Date.now() + 1_000 });
    await next.load(() => [ONE.toUpperCase(), 'https://ended.test']);
    assert.equal(next.get(ONE).token, 'token-one', 'whatever the case of its saved address');
    assert.equal(next.get(TWO), null, 'its server was removed');
    assert.equal(next.get('https://ended.test'), null);
    await next.written();
    assert.deepEqual((await keptIn(at)).signIns.map(({ url }) => url), [ONE], 'and the file keeps no others');
});

test('what the system would rather encrypt anew is written again', async () => {
    const at = folder();
    const first = signInsIn(at);
    first.set(ONE, signInOf());
    await first.written();
    const vault = vaultWith();
    vault.again = true;
    const next = new SignIns({ file: fileIn(at), vault });
    await next.load(() => [ONE]);
    assert.equal(next.writing, true);
    await next.written();
    assert.equal((await keptIn(at)).signIns.length, 1);
});

test('the file goes with the last sign-in, at once, and one that ended goes as it is asked for', async () => {
    const at = folder();
    let now = 1_000;
    const signIns = signInsIn(at, { now: () => now });
    signIns.set(ONE, signInOf({ expiresAt: HOUR }));
    await signIns.written();
    assert.equal(signIns.drop(ONE, 'another token'), null, 'only if it is still that one');
    assert.equal(fs.existsSync(fileIn(at)), true);
    assert.equal(signIns.drop(ONE, 'token-one').token, 'token-one');
    assert.equal(fs.existsSync(fileIn(at)), false);
    signIns.set(ONE, signInOf({ expiresAt: HOUR }));
    await signIns.written();
    now = HOUR;
    assert.equal(signIns.get(ONE), null);
    assert.equal(fs.existsSync(fileIn(at)), false);
});

test('one dropped while it is being written is never left in the file', async () => {
    const at = folder();
    const vault = vaultWith();
    const { encrypt } = vault;
    let encrypting;
    const held = new Promise((resolve) => { encrypting = resolve; });
    let go;
    vault.encrypt = async (text) => {
        encrypting();
        await new Promise((resolve) => { go = resolve; });
        return encrypt(text);
    };
    const signIns = new SignIns({ file: fileIn(at), vault });
    signIns.set(ONE, signInOf());
    await held;
    signIns.drop(ONE);
    go();
    await signIns.written();
    assert.deepEqual(fs.readdirSync(at), []);
});

test('a sign-in changes only while it has the token it was asked about', () => {
    const signIns = signInsIn(folder());
    signIns.set(ONE, signInOf());
    assert.equal(signIns.update(ONE, 'token-one', { name: 'William', role: 'admin' }), true);
    assert.deepEqual([signIns.get(ONE).name, signIns.get(ONE).role, signIns.get(ONE).token], ['William', 'admin', 'token-one']);
    assert.equal(signIns.update(ONE, 'token-one', { token: 'token-two' }), true, 'its token too, as its number is rotated');
    assert.equal(signIns.update(ONE, 'token-one', { name: 'Someone' }), false);
    assert.deepEqual([signIns.get(ONE).name, signIns.get(ONE).token], ['William', 'token-two']);
});

test('a file that can\'t be read is no one\'s: it goes, and the log says only that', async () => {
    const written = [await vaultWith().encrypt('not ours'), await vaultWith().encrypt(JSON.stringify({ version: 2, signIns: [{ url: ONE, ...signInOf() }] })), await vaultWith().encrypt(JSON.stringify({ version: 1, signIns: [{ url: ONE, token: 'a b', role: 'user' }] }))];
    const warned = [];
    for (const bytes of written) {
        const at = folder();
        fs.writeFileSync(fileIn(at), bytes);
        const signIns = signInsIn(at, { warn: (what) => warned.push(what) });
        await signIns.load(() => [ONE]);
        assert.equal(signIns.get(ONE), null);
        await signIns.written();
        assert.equal(fs.existsSync(fileIn(at)), false);
    }
    assert.deepEqual(warned, ["The sign-ins couldn't be read (SyntaxError)."]);
});

test('a file that can\'t be opened or decrypted just now is left, for the next start to read', async () => {
    const at = folder();
    const first = signInsIn(at);
    first.set(ONE, signInOf());
    await first.written();
    const warned = [];
    const locked = signInsIn(at, { warn: (what) => warned.push(what) });
    locked.vault.decrypt = async () => { throw Object.assign(new Error('The keyring is locked.'), { code: 'LOCKED' }); };
    assert.deepEqual(await locked.load(() => [ONE]), []);
    assert.equal(locked.get(ONE), null);
    await locked.written();
    assert.deepEqual(warned, ["The sign-ins couldn't be read (LOCKED)."]);
    const next = signInsIn(at);
    await next.load(() => [ONE]);
    assert.equal(next.get(ONE).token, 'token-one');
});

test('a write that fails leaves no file, and the log says only that', async () => {
    const at = folder();
    const vault = vaultWith();
    const warned = [];
    const signIns = new SignIns({ file: fileIn(at), vault, warn: (what) => warned.push(what) });
    signIns.set(ONE, signInOf());
    await signIns.written();
    vault.encrypt = async () => { throw new Error('token-two at https://two.test'); };
    signIns.set(TWO, signInOf({ token: 'token-two' }));
    await signIns.written();
    assert.deepEqual([fs.readdirSync(at), warned], [[], ["The sign-ins couldn't be saved (Error)."]]);
    assert.ok(signIns.get(TWO), 'signed in still, until the app quits');
});

test('with no keyring nothing is written: they last until the app quits, and the system is asked only once there is one to keep', async () => {
    const at = folder();
    const vault = vaultWith({ keyring: false });
    const signIns = new SignIns({ file: fileIn(at), vault });
    await signIns.load(() => [ONE]);
    assert.equal(vault.asked, 0, 'nothing kept, nothing to ask');
    signIns.set(ONE, signInOf());
    await signIns.written();
    assert.deepEqual([signIns.keeps, signIns.get(ONE).token], [false, 'token-one']);
    assert.deepEqual(fs.readdirSync(at), []);
});

test('a file kept before the keyring went is not read, and goes with the next change', async () => {
    const at = folder();
    const first = signInsIn(at);
    first.set(ONE, signInOf());
    await first.written();
    const next = signInsIn(at, { keyring: false });
    await next.load(() => [ONE]);
    assert.deepEqual([next.get(ONE), next.keeps], [null, false]);
    next.set(ONE, signInOf({ token: 'token-two' }));
    await next.written();
    assert.deepEqual(fs.readdirSync(at), []);
});

test('Linux\'s basic_text is no keyring: it hides nothing', async () => {
    const storage = (backend, available = true) => ({ isAsyncEncryptionAvailable: async () => available, getSelectedStorageBackend: () => backend });
    assert.equal(await vaultOf(storage('basic_text'), 'linux').available(), false);
    assert.equal(await vaultOf(storage('unknown'), 'linux').available(), false);
    assert.equal(await vaultOf(storage('gnome_libsecret'), 'linux').available(), true);
    assert.equal(await vaultOf(storage('kwallet6', false), 'linux').available(), false);
    // Only Linux has backends to ask about.
    assert.equal(await vaultOf({ isAsyncEncryptionAvailable: async () => true }, 'win32').available(), true);
});

test('a server removed since is only told of a sign-in that still stands', async () => {
    const at = folder();
    const first = signInsIn(at, { now: () => 0 });
    first.set(ONE, signInOf({ expiresAt: 1_000 }));
    first.set(TWO, signInOf({ token: 'token-two', expiresAt: 1_001 }));
    await first.written();
    assert.deepEqual(await signInsIn(at, { now: () => 1_000 }).load(() => []), [{ url: TWO, token: 'token-two' }]);
});

test('one replaced while it is being written never reaches the file, which is only ever put there whole', async (t) => {
    const at = folder();
    const vault = vaultWith();
    const { encrypt } = vault;
    const going = [];
    vault.encrypt = async (text) => {
        await new Promise((resolve) => { going.push(resolve); });
        return encrypt(text);
    };
    const written = t.mock.method(fs, 'writeFileSync');
    const signIns = new SignIns({ file: fileIn(at), vault });
    const settled = () => new Promise(setImmediate);
    signIns.set(ONE, signInOf());
    await settled();
    signIns.set(ONE, signInOf({ token: 'token-two' }));
    going[0]();
    await settled();
    assert.equal(going.length, 2);
    assert.deepEqual(fs.readdirSync(at), [], 'the first is dropped');
    going[1]();
    await signIns.written();
    assert.equal((await keptIn(at)).signIns[0].token, 'token-two');
    // Written beside it, then moved into place, and only this user may read it (Windows keeps the profile's own rules).
    assert.deepEqual(written.mock.calls.map(({ arguments: [file, , options] }) => [file, options]), [[`${fileIn(at)}.new`, { mode: 0o600 }]]);
    if (process.platform !== 'win32') assert.equal(fs.statSync(fileIn(at)).mode & 0o777, 0o600);
});

test('one left half-written goes with the last sign-in too', async () => {
    const at = folder();
    const signIns = signInsIn(at);
    signIns.set(ONE, signInOf());
    await signIns.written();
    fs.writeFileSync(`${fileIn(at)}.new`, 'left by a crash');
    signIns.drop(ONE);
    assert.deepEqual(fs.readdirSync(at), []);
});

test('a sign-in made while the file is still being read is kept beside those in it', async () => {
    const at = folder();
    const first = signInsIn(at);
    first.set(ONE, signInOf());
    await first.written();
    const vault = vaultWith();
    let answer;
    vault.available = () => {
        vault.available = async () => true;
        return new Promise((resolve) => { answer = resolve; });
    };
    const next = new SignIns({ file: fileIn(at), vault });
    const reading = next.load(() => [ONE, TWO]);
    next.set(TWO, signInOf({ token: 'token-two' }));
    await new Promise(setImmediate);
    answer(true);
    await reading;
    await next.written();
    assert.deepEqual([next.get(ONE)?.token, next.get(TWO)?.token], ['token-one', 'token-two']);
    assert.equal((await keptIn(at)).signIns.length, 2);
});

test("a system that can't say whether it encrypts counts as one that doesn't", async () => {
    const at = folder();
    const vault = vaultWith();
    vault.available = async () => { throw new Error('No answer.'); };
    const warned = [];
    const signIns = new SignIns({ file: fileIn(at), vault, warn: (what) => warned.push(what) });
    signIns.set(ONE, signInOf());
    await signIns.written();
    assert.deepEqual([signIns.keeps, warned, fs.readdirSync(at)], [false, [], []]);
});
