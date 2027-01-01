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
    for (const value of ['', 'hello', 'KWTP-482', 'KWTP-48211', 'KWTI-4821', 'https://example.com/', `ftp://drop.example.com/${ID}`, `https://drop.example.com/${ID}#${KEY}%3`]) assert.equal(kindOf(value), null, value);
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
    assert.equal(pasted('KWTP-4821 (kwtp4821)'), 'KWTP-4821', 'the same one twice');
    // A Dropgate link comes first, whatever else in the message looks like a code.
    const link = `https://drop.example.com/${ID}#${KEY}`;
    assert.equal(pasted(`Files from June 2024: ${link}`), link);
    assert.equal(pasted(`Here (${link}). Bye!`), link, 'less the punctuation after it');
    assert.equal(pasted(`https://drop.example.com/p2p#${KEY} or KWTP-4821`), `https://drop.example.com/p2p#${KEY}`);
    assert.equal(pasted('https://drop.example.com/p2p/ABCD-1234 old'), 'https://drop.example.com/p2p/ABCD-1234', 'an older link, so that is what Add says');
    assert.equal(pasted(`${link} ${link.replace('drop', 'share')}`), null, 'two links');
    assert.equal(pasted('Go to https://drop.example.com and type KWTP-4821'), 'KWTP-4821', "another address isn't a link to add");
    assert.equal(pasted('See https://example.com/abcd-1234 for more'), null, "nor is a piece of one a code");
    // Two codes, a code's shape inside something longer, or a piece of one: as any field takes it.
    for (const text of ['KWTP-4821 or ABCD-1234', 'cf8a1b76-edff-4471-9abc-2da74b6b9bae', 'KWTP-48215', 'kwtp', '48', '']) assert.equal(pasted(text), null, text);
});
