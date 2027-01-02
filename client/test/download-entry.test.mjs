// What Download's one box makes of what's put in it (download-entry.js), with
// no page: its kind, how a code is shown, when Add can be pressed, and what a
// paste puts in. The app itself is driven in tests/integration.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asCode, canAdd, kindOf, pasted } from '../src/download-entry.js';

const ID = 'f5aa7a2f-ce3a-4deb-b92f-2da74b6b9bae';
const KEY = 'k'.repeat(43);

test('what is in the box is an upload\'s link, a direct one, a code, an older Dropgate\'s, or nothing it knows', () => {
    const kinds = {
        hosted: [`https://drop.example.com/${ID}`, `http://192.168.1.2:52443/${ID.toUpperCase()}#${KEY}`],
        // A direct link's own shape is main's to check.
        direct: [`https://drop.example.com/p2p#${KEY}`, 'https://drop.example.com/p2p'],
        code: ['KWTP-4821', 'kwtp4821'],
        older: ['https://drop.example.com/p2p/ABCD-1234', `https://drop.example.com/b/${ID}#${KEY}`, `https://drop.example.com/${ID}#${KEY}=`, `https://drop.example.com/${ID}#${KEY}%3D`],
    };
    for (const [kind, values] of Object.entries(kinds)) for (const value of values) assert.equal(kindOf(value), kind, value);
    for (const value of ['', 'hello', 'KWTP-482', 'KWTP-48211', 'KWTI-4821', 'https://example.com/', `ftp://drop.example.com/${ID}`, `https://drop.example.com/${ID}#${KEY}%3`, `https://drop.example.com/files#${KEY}=`]) assert.equal(kindOf(value), null, value);
});

test('a code is shown in capitals with its dash from its first digit on, and until then it may be a link', () => {
    for (const [typed, shown] of [['kwtp4', 'KWTP-4'], ['KWTP-48', 'KWTP-48'], ['kwtp 4821', 'KWTP-4821'], [' kwtp-4821 ', 'KWTP-4821']]) assert.equal(asCode(typed), shown, typed);
    for (const typed of ['', 'http', 'kwtp', 'kwtp-', 'kwt4', 'kwti4', 'kwtp48211', 'kwtp4x', 'https://drop.example.com']) assert.equal(asCode(typed), null, typed);
});

test('Add waits for more than the start of a code, and takes anything else, to say what is wrong with it', () => {
    for (const typed of ['', '   ', 'k', 'http', 'KWTP', 'KWTP-', 'KWTP-482']) assert.equal(canAdd(typed), false, JSON.stringify(typed));
    for (const typed of ['KWTP-4821', 'kwtp4821', 'https://drop.example.com', 'hello', 'KWTP-48211', 'KWTI-48']) assert.equal(canAdd(typed), true, typed);
});

test('a paste of a code, a link, or a message with one code in it takes the place of all that was there', () => {
    assert.equal(pasted(' kwtp 4821\n'), 'KWTP-4821');
    assert.equal(pasted(` https://drop.example.com/${ID}#${KEY} `), `https://drop.example.com/${ID}#${KEY}`);
    assert.equal(pasted('The code is kwtp-4821, be quick.'), 'KWTP-4821');
    assert.equal(pasted('The code is kwtp 4821, be quick.'), 'KWTP-4821');
    for (const start of ['kwtp-48', 'KWTP 4']) assert.equal(pasted(start), null, 'the start of one goes in where the caret is');
    assert.equal(pasted('KWTP-4821 (kwtp4821)'), 'KWTP-4821', 'the same one twice');
    // A Dropgate link comes first, whatever else in the message looks like a code.
    const link = `https://drop.example.com/${ID}#${KEY}`;
    assert.equal(pasted(`Files from June 2024: ${link}`), link);
    assert.equal(pasted(`Here (${link}). Bye!`), link, 'less the punctuation after it');
    const direct = `https://drop.example.com/p2p#${KEY}`;
    for (const one of [link, direct, `https://drop.example.com/${ID}`]) {
        for (const [before, after] of [['', '.'], ['', '?'], ['Got ', '??'], ['(did you get ', '?)'], ['Did you get "', '?"'], ['June 2024, got ', '?!'], ['**', '**'], ['“', '”'], ['«', '»'], ['', '。'], ['', '…'], ['(', ')'], ['<', '>'], ['打开', '，谢谢'], ['', ' or KWTP-4821'], ['See https://shop.example/b/123 and ', '']]) {
            assert.equal(pasted(`${before}${one}${after}`), one, `${before}…${after}`);
        }
    }
    // An address that can't be added doesn't take a code's place, and nor does text run on after one hide it.
    for (const text of [
        'Go to https://drop.example.com/p2p and type KWTP-4821', 'See https://shop.example/b/123 then use KWTP-4821',
        'Server https://drop.example.com,code:KWTP-4821 thanks', 'https://drop.example.com;KWTP-4821', '打开https://drop.example.com，输入KWTP-4821 谢谢',
    ]) assert.equal(pasted(text), 'KWTP-4821', text);
    // An older link isn't cut to one of today's, and a link with more to it isn't cut short.
    for (const older of [`https://drop.example.com/${ID}#${KEY}=`, `https://drop.example.com/${ID}#${KEY}%3D`, 'https://münchen.example/p2p/ABCD-1234']) assert.equal(pasted(older), older);
    assert.equal(pasted(`Here: https://drop.example.com/${ID}#${KEY}=.`), `https://drop.example.com/${ID}#${KEY}=`);
    // A date isn't a code beside an older link, and its real code still is one.
    for (const older of [`https://drop.example.com/${ID}#${KEY}=`, `https://drop.example.com/b/${ID}`]) {
        assert.equal(pasted(`From June 2024: ${older}`), older);
        assert.equal(pasted(`${older} or KWTP-4821`), 'KWTP-4821');
    }
    assert.equal(pasted('https://shop.example/b/123?ref=1 then use KWTP-4821'), 'KWTP-4821');
    // The next sentence, with no space after the last.
    const next = `https://share.example.com/${ID}#${KEY}`;
    for (const one of [link, direct]) for (const before of ['', 'Here: ']) assert.equal(pasted(`${before}${one}.Thanks`), one);
    assert.equal(pasted(`${link}.Also ${next}`), null, 'two links');
    // An address that only starts as an upload's link does is left whole, for Add to turn down.
    for (const more of ['?x=1', '.png', `?#${KEY}`]) assert.equal(pasted(`https://drop.example.com/${ID}${more}`), `https://drop.example.com/${ID}${more}`);
    assert.equal(pasted('https://drop.example.com/p2p/ABCD-1234 old'), 'https://drop.example.com/p2p/ABCD-1234', 'an older link, so that is what Add says');
    assert.equal(pasted(`${link} ${link.replace('drop', 'share')}`), null, 'two links');
    assert.equal(pasted('Go to https://drop.example.com and type KWTP-4821'), 'KWTP-4821', "another address isn't a link to add");
    for (const text of ['See https://example.com/abcd-1234 for more', 'See https://example.com/?ref=abcd-1234 for more', 'See https://münchen.example/abcd-1234 for more']) assert.equal(pasted(text), null, 'nor is a piece of one a code');
    // Two codes, a code's shape inside something longer, or a piece of one: as any field takes it.
    for (const text of ['KWTP-4821 or ABCD-1234', 'cf8a1b76-edff-4471-9abc-2da74b6b9bae', 'KWTP-48215', 'kwtp', '48', '']) assert.equal(pasted(text), null, text);
});

test('a paste of any length is read at once', () => {
    const long = 300_000;
    for (const text of [`https://a/${')'.repeat(long)}x`, 'https://'.repeat(40_000), `https://${'x'.repeat(long)}`, `${`https://a/p2p#${KEY}k `.repeat(5_000)}`, 'KWTP '.repeat(60_000), `KWTP${' '.repeat(long)}x`, '?'.repeat(long)]) {
        const before = performance.now();
        pasted(text);
        assert.ok(performance.now() - before < 1_000, `${text.slice(0, 20)}… took ${Math.round(performance.now() - before)} ms`);
    }
});
