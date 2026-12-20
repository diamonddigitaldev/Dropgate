// How the server counts by address without keeping one (address-counts.js):
// the keyed hash, the counts, and the tries forgotten after a time. What each
// limit does with them is in that limit's own tests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { createCountKeys, createCounts, createTries } = require('../address-counts.js');
const source = fs.readFileSync(require.resolve('../address-counts.js'), 'utf8').replace(/\r\n/g, '\n');

describe('an address\'s count key', () => {
    test('is 16 bytes, the same for an address each time, and different under each limit\'s own secret', () => {
        const [one, other] = [createCountKeys(), createCountKeys()];
        assert.equal(Buffer.from(one('203.0.113.5'), 'latin1').length, 16);
        assert.equal(one('203.0.113.5'), one('203.0.113.5'));
        assert.notEqual(one('203.0.113.5'), one('203.0.113.6'));
        assert.notEqual(one('203.0.113.5'), other('203.0.113.5'));
    });

    test('is by an IPv6 address\'s /56, and an IPv4-mapped address is its IPv4 address', () => {
        const keyOf = createCountKeys();
        assert.equal(keyOf('2001:db8:1:200::1'), keyOf('2001:db8:1:2ff:ffff::9'));
        assert.notEqual(keyOf('2001:db8:1:200::1'), keyOf('2001:db8:1:300::1'));
        assert.equal(keyOf('::ffff:203.0.113.5'), keyOf('203.0.113.5'));
        assert.equal(keyOf(undefined), keyOf(''), 'and no address at all is one key, not an error');
    });

    test('is made by HMAC-SHA-256 with 32 random bytes, which go nowhere else', () => {
        assert.match(source, /const secret = randomBytes\(32\);\n/);
        assert.match(source, /return \(address\) => createHmac\('sha256', secret\)\.update\(ipKeyGenerator\(String\(address \?\? ''\)\)\)\.digest\(\)\.toString\('latin1', 0, COUNT_KEY_BYTES\);/);
        const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        assert.equal(code.match(/\bsecret\b/g).length, 2, 'the secret is made and used, never written or handed out');
        assert.equal(code.match(/\baddress\b/g).length, 2, 'the address is only hashed');
        assert.deepEqual([...code.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]), ['crypto', 'express-rate-limit'], 'no file system');
    });
});

test('counts go up and down, and an entry goes at 0', () => {
    const counts = createCounts();
    counts.add('a', 1);
    counts.add('a', 1);
    counts.add('b', 1);
    assert.deepEqual([counts.of('a'), counts.of('b'), counts.of('c'), counts.size()], [2, 1, 0, 2]);
    counts.add('a', -1);
    counts.add('b', -1);
    assert.deepEqual(counts.entries(), [['a', 1]]);
});

describe('tries', () => {
    test('each is forgotten after its time, the oldest first, and an entry goes with its last', async () => {
        const tries = createTries(300);
        assert.equal(tries.msLeft('a'), 0);
        tries.add('a');
        await sleep(150);
        tries.add('a');
        tries.add('b');
        assert.deepEqual([tries.of('a'), tries.of('b'), tries.total()], [2, 1, 3]);
        const left = tries.msLeft('a');
        assert.ok(left > 0 && left <= 160, `the oldest has ${left} ms left`);
        await sleep(200);
        assert.deepEqual([tries.of('a'), tries.total()], [1, 2]);
        await sleep(200);
        assert.deepEqual([tries.entries(), tries.size(), tries.total()], [[], 0, 0]);
    });

    test('one let go of early is taken off once, however often it\'s let go of', async () => {
        const tries = createTries(100);
        const one = tries.add('a');
        tries.add('a');
        tries.forget(one);
        tries.forget(one);
        assert.deepEqual([tries.of('a'), tries.total()], [1, 1]);
        await sleep(150);
        assert.deepEqual([tries.of('a'), tries.total()], [0, 0]);
        // One whose time has run out already, as a later one is still counted.
        tries.add('a');
        tries.forget(one);
        assert.deepEqual([tries.of('a'), tries.total()], [1, 1]);
    });

    test('a try holds its count key, when it ends and its timer, and nothing else', () => {
        const tries = createTries(1000);
        const one = tries.add('a');
        assert.deepEqual(Object.keys(one), ['key', 'endsAt', 'timer']);
        tries.forget(one);
    });
});
