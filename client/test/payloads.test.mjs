// The checks of what reaches main (src/core/payloads.js), asked directly where
// channels.test.mjs, going through main, can't tell one of a check's parts
// from another: what each refuses by itself, whatever main would say of it
// next, and the edges of what each takes.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const payloads = require('../src/core/payloads.js');

const ID = '0b7e3c51-9d2a-4f6e-8a1c-000000000001';
const SECRET = 'A'.repeat(43);
const LINK = `https://dropgate.test/p2p#${SECRET}`;
/** Main's own lookups, saying yes to anything: what's refused is refused by the check itself. */
const yes = () => true;
const refuses = (check, values, what) => { for (const value of values) assert.throws(() => check(value), what, JSON.stringify(value)?.slice(0, 120)); };

test('an ID main is asked about is one it could have made, whatever its lookup says', () => {
    const ids = ['', 'x', 7, null, undefined, [ID], `${ID} `, LINK];
    refuses((id) => payloads.optionsOf({ id, options: { mode: 'direct' } }, yes, () => 1, yes), ids, /waiting to start/);
    refuses((server) => payloads.optionsOf({ id: ID, options: { server } }, yes, () => 1, yes), ids, /Expected a saved server\./);
    refuses((server) => payloads.codeToConnect({ server, code: 'ABCD-1234' }, yes), ids, /and a code\./);
    refuses((id) => payloads.offerOf({ id }, yes), ids, /Expected files offered/);
    refuses((id) => payloads.credentialRequest({ id, operation: 'direct.send', reason: 'required', begun: false }), ids, /what a sign-in is for/);
});

test('an upload\'s options are copied with only what was given', () => {
    const copied = (options) => payloads.optionsOf({ id: ID, options }, yes, () => 3, yes).options;
    for (const options of [
        { mode: 'direct' }, { mode: 'standard' }, { allowFallback: false }, { maxDownloads: 0 }, { pauseLimitMs: 0 }, { pauseLimitMs: 60_000 }, { reconnectMs: 10_000 },
        { files: [0, 2] }, { lifetime: { value: 1, unit: 'days' } },
    ]) assert.deepStrictEqual(copied(options), options);
    refuses(copied, [{ allowFallback: 1 }, { allowFallback: null }, { allowFallback: 'yes' }], /whether to allow fallback/);
});

test('a code is text, and no list that reads as one', () => {
    refuses(payloads.shownCodeOf, [['ABCD-1234'], null, 1234], /Expected a code\./);
    refuses((code) => payloads.codeToConnect({ server: ID, code }, yes), [['ABCD-1234'], ['ABCD1234']], /and a code\./);
    refuses(payloads.shareOf, [{ link: LINK, code: ['ABCD-1234'], codeState: 'ready', lastTry: null }], /gives out/);
});

test('a link names no one, asks nothing, and isn\'t endless, sent or received', () => {
    const hosted = `https://dropgate.test/${ID}`;
    const long = `https://${'a.'.repeat(4_200)}test/p2p#${SECRET}`;
    const bad = [
        `https://user@dropgate.test/p2p#${SECRET}`, `https://:pass@dropgate.test/p2p#${SECRET}`, `https://dropgate.test/p2p?x=1#${SECRET}`, `https://dropgate.test/p2p#${SECRET}x`,
        `https://dropgate.test/other#${SECRET}`, `ftp://dropgate.test/p2p#${SECRET}`, 'https://', 'https://[/p2p', ` ${LINK}`, long, [LINK], null,
    ];
    refuses((link) => payloads.downloadLink({ link }), [...bad, `https://user@dropgate.test/${ID}`, `https://:pass@dropgate.test/${ID}`, `${hosted}?x=1`], /Expected a link to an upload\./);
    refuses((link) => payloads.shareOf({ link, code: null, codeState: 'off', lastTry: null }), [...bad, hosted], /gives out/);
    assert.deepStrictEqual(payloads.shareOf({ link: LINK, code: null, codeState: 'off', lastTry: null }), { link: LINK, code: null, codeState: 'off', lastTry: null });
});

test('a snapshot\'s numbers are in range, its words short, and its time a time; each kind has only its own fields', () => {
    const direct = (change) => payloads.snapshotOf({ status: 'transferring', ...change }, { direct: true });
    const hosted = (change) => payloads.snapshotOf({ status: 'uploading', ...change });
    for (const check of [direct, hosted]) {
        refuses(check, [
            { percent: -0.1 }, { percent: 100.1 }, { percent: '50' }, { percent: null }, { percent: NaN }, { deadline: -1 }, { deadline: '1' }, { deadline: 1.5 }, { deadline: true },
            { text: 1 }, { text: 'x'.repeat(1_001) }, { status: 'elsewhere' }, { status: undefined }, { rate: 1 }, { eta: '14:32' }, { rate: -1, eta: '14:32' }, { rate: 1, eta: 'x'.repeat(33) },
        ], /Expected a snapshot/);
        for (const given of [{ percent: 0 }, { percent: 100 }, { deadline: null }, { deadline: 0 }, { rate: 0, eta: '14:32' }]) {
            assert.deepStrictEqual(check(given), { status: check({}).status, ...given });
        }
    }
    refuses(hosted, [{ phase: 1 }, { phase: 'x'.repeat(65) }, { pausedBy: 'self' }, { stalled: false }, { status: 'transferring' }], /Expected a snapshot/);
    assert.deepStrictEqual(hosted({ phase: 'chunk', reconnecting: true }), { status: 'uploading', phase: 'chunk', reconnecting: true });
});

test('a direct transfer ends only in its own ways, and a hosted one in none of them', () => {
    const direct = (result) => payloads.outcomeOf(result, { direct: true });
    const peer = { status: 'cancelled', by: 'peer', declined: false };
    for (const result of [
        { status: 'success', assurance: 'saved' }, { status: 'success', assurance: 'handed-off' }, peer, { ...peer, declined: true }, { status: 'cancelled' },
        { status: 'error', message: 'No.' }, { status: 'error', message: 'No.', code: 'PEER_CLOSED' },
    ]) assert.deepStrictEqual(direct(result), result);
    refuses(direct, [
        { status: 'success' }, { status: 'success', assurance: 'sure' }, { status: 'success', assurance: 'saved', link: LINK }, { status: 'success', link: LINK },
        { ...peer, by: 'self' }, { ...peer, declined: 1 }, { status: 'cancelled', by: 'peer' }, { ...peer, message: 'No.' }, { status: 'cancelled', declined: true },
        { status: 'error' }, { status: 'error', message: 7 }, { status: 'error', message: 'x'.repeat(1_001) }, { status: 'error', message: 'No.', by: 'peer' }, null, undefined,
    ], /how an upload running finished/);
    refuses(payloads.outcomeOf, [peer, { status: 'success', assurance: 'saved' }, { status: 'error', by: 'peer' }], /how an upload running finished/);
});

test('a failure\'s code is core\'s, and whether it had begun a yes or no; each is there only when given', () => {
    const error = { status: 'error', message: 'No.' };
    for (const given of [{}, { code: 'PEER_CLOSED' }, { begun: false }, { code: 'PEER_CLOSED', begun: true }]) assert.deepStrictEqual(payloads.outcomeOf({ ...error, ...given }), { ...error, ...given });
    refuses((given) => payloads.outcomeOf({ ...error, ...given }), [{ code: 'peer closed' }, { code: null }, { code: 7 }, { begun: 'yes' }, { begun: null }, { begun: 1 }], /how an upload running finished/);
});

test('the files offered are a list of 1 to 10,000, each with a name and a size, and nothing else about them passes', () => {
    const file = { name: 'a.bin', size: 1 };
    const offer = (files) => payloads.answerOf('offer', { files });
    assert.equal(offer(Array(10_000).fill(file)).files.length, 10_000);
    refuses(offer, [
        [], Array(10_001).fill(file), { length: 1, every: 1 }, 'a.bin', null, [{ name: '', size: 1 }], [{ name: 'x'.repeat(256), size: 1 }], [{ name: 'a', size: -1 }], [{ name: 'a', size: 1.5 }], [{ ...file, path: '/a' }], [null],
    ], /Expected the answer to a call\./);
});

test('an answer is what its call gives: a reason is text, and only a list of files is copied as one', () => {
    for (const kind of ['pause', 'resume']) {
        assert.deepStrictEqual(payloads.answerOf(kind, {}), {});
        assert.deepStrictEqual(payloads.answerOf(kind, { message: 'No.' }), { message: 'No.' });
        refuses((value) => payloads.answerOf(kind, value), [{ message: 7 }, { message: null }, { message: 'x'.repeat(1_001) }, { why: 'No.' }, null, undefined, [], { files: [{ name: 'a', size: 1 }], encrypted: true }], /Expected the answer to a call\./);
    }
    const list = { files: [{ name: 'a', size: 1 }], encrypted: true };
    assert.deepStrictEqual(payloads.answerOf('metadata', list), list);
    assert.notEqual(payloads.answerOf('metadata', list).files, list.files);
    assert.deepStrictEqual(payloads.answerOf('metadata', { message: 'No.' }), { message: 'No.' });
    refuses((value) => payloads.answerOf('metadata', value), [{}, { message: undefined }, { message: 7 }], /Expected the answer to a call\./);
    // An account call's failure says how long to wait only when it was told.
    const failed = { message: 'No.', code: 'RATE_LIMITED' };
    assert.deepStrictEqual(payloads.answerOf('sign-in', failed), failed);
    assert.deepStrictEqual(payloads.answerOf('sign-in', { ...failed, retryAfterMs: 1_000 }), { ...failed, retryAfterMs: 1_000 });
});

test('each part of a sign-in asked for, and of a failure, is checked by itself', () => {
    const asked = { id: ID, operation: 'direct.send', reason: 'expired', begun: true };
    assert.deepStrictEqual(payloads.credentialRequest(asked), asked);
    refuses((change) => payloads.credentialRequest({ ...asked, ...change }), [{ operation: 'direct.receive' }, { reason: 'because' }, { begun: 1 }, { server: LINK }], /what a sign-in is for/);
    refuses(payloads.outcomeOf, [{ status: 'sad', message: 'No.' }, { status: 'success', message: 'No.' }], /how an upload running finished/);
    refuses((value) => payloads.answerOf('metadata', value), [{ message: 'No.', link: LINK }, { message: 'x'.repeat(1_001) }], /Expected the answer to a call\./);
});
