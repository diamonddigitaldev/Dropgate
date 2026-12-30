// What the stats box's Encryption tile says (public/js/stats-box.js). Its
// speed and ETA are core's (packages/dropgate-core/tests/transfer-stats.test.ts),
// and the box itself the integration tests' (web-ui/stats-box.spec.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';

// The page's address, which the scripts it loads read as they start.
globalThis.location = { protocol: 'https:' };
const { encryptionOf } = await import('../public/js/stats-box.js');

test('the Encryption tile says how it really is, each with an icon of its own', () => {
    assert.deepEqual(encryptionOf({ encrypted: true, plainHttp: false }), { text: 'End-to-End', icon: 'lock', tone: 'good' });
    assert.deepEqual(encryptionOf({ encrypted: true, plainHttp: true }), { text: 'End-to-End', icon: 'gpp_maybe', tone: 'warn' });
    for (const plainHttp of [false, true]) {
        assert.deepEqual(encryptionOf({ encrypted: false, plainHttp }), { text: 'None', icon: 'no_encryption', tone: 'bad' });
    }
});
