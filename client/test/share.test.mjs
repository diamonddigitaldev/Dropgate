// Share with Dropgate's upload, as main makes it with no window: the default
// server's lifetime and download limit for new uploads, held to what it
// allows, as Upload holds them, end-to-end encrypted when the server can be
// (over HTTPS, at loopback, or over plain HTTP once accepted), and the same
// messages as Upload's when it can't go.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { shareUpload } = require('../src/core/share.js');

/** The default server's settings for new uploads, as core/servers.js keeps them. */
const SETTINGS = { lifetime: { value: 30, unit: 'minutes' }, maxDownloads: 3 };
const life = (value, unit) => ({ lifetime: { value, unit } });

/** A server check's answer, from the transfer window, with these upload capabilities. */
const checked = (upload, change = {}) => ({
    ok: true,
    baseUrl: 'https://dropgate.test',
    serverVersion: '4.0.0',
    serverInfo: { name: 'Test', version: '4.0.0', capabilities: { upload: { enabled: true, e2ee: true, maxLifetimeHours: 24, maxFileDownloads: 5, ...upload } } },
    dgup: { compatible: true, message: 'Compatible.' },
    ...change,
});

test('a share goes with the default server\'s lifetime and download limit, encrypted on a server with E2EE over HTTPS', () => {
    assert.deepEqual(shareUpload(SETTINGS, checked()), {
        ok: true,
        options: { lifetime: { value: 30, unit: 'minutes' }, maxDownloads: 3, encrypt: true },
    });
});

test('it isn\'t encrypted on a server without E2EE, or one on plain HTTP an earlier version saved; it is at loopback, and on a plain-HTTP server said to be used anyway', () => {
    assert.equal(shareUpload(SETTINGS, checked({ e2ee: false })).options.encrypt, false);
    assert.equal(shareUpload(SETTINGS, checked({}, { baseUrl: 'http://dropgate.test' })).options.encrypt, false);
    const accepted = { ...SETTINGS, plainHttpAccepted: true };
    assert.equal(shareUpload(accepted, checked({}, { baseUrl: 'http://dropgate.test' })).options.encrypt, true);
    assert.equal(shareUpload(accepted, checked({ e2ee: false }, { baseUrl: 'http://dropgate.test' })).options.encrypt, false);
    for (const baseUrl of ['http://localhost:52443', 'http://127.0.0.1:52443', 'http://[::1]:52443', 'http://LOCALHOST:52443']) {
        assert.equal(shareUpload(SETTINGS, checked({}, { baseUrl })).options.encrypt, true, baseUrl);
    }
    // Only by name: another loopback address, or a name that merely starts with one, is plain HTTP.
    for (const baseUrl of ['http://127.0.0.2:52443', 'http://localhost.example:52443', 'http://127.0.0.1.example:52443']) {
        assert.equal(shareUpload(SETTINGS, checked({}, { baseUrl })).options.encrypt, false, baseUrl);
    }
});

test('the server\'s settings are held to its limits, as Upload holds them', () => {
    const options = (settings, upload) => shareUpload({ ...SETTINGS, ...settings }, checked(upload)).options;
    // Unlimited, where the server has a lifetime limit: the limit, up to 24 hours.
    assert.deepEqual(options(life(0, 'unlimited'), { maxLifetimeHours: 6 }).lifetime, { value: 6, unit: 'hours' });
    assert.deepEqual(options(life(0, 'unlimited'), { maxLifetimeHours: 72 }).lifetime, { value: 24, unit: 'hours' });
    assert.deepEqual(options(life(7, 'unlimited'), { maxLifetimeHours: 0 }).lifetime, { value: 0, unit: 'unlimited' });
    // A lifetime of nothing is half an hour.
    assert.deepEqual(options(life(0, 'hours')).lifetime, { value: 0.5, unit: 'hours' });
    // A download limit above the server's, or Unlimited where it isn't allowed, is the server's; a server of single-use links, 1.
    assert.equal(options({ maxDownloads: 9 }, { maxFileDownloads: 5 }).maxDownloads, 5);
    assert.equal(options({ maxDownloads: 0 }, { maxFileDownloads: 5 }).maxDownloads, 5);
    assert.equal(options({ maxDownloads: 0 }, { maxFileDownloads: 0 }).maxDownloads, 0);
    assert.equal(options({ maxDownloads: 4 }, { maxFileDownloads: 1 }).maxDownloads, 1);
});

test('a share doesn\'t go, with Upload\'s own message, when the server can\'t take it', () => {
    const message = (check, settings = SETTINGS) => shareUpload(settings, check).message;
    assert.equal(message({ ok: false, code: 'NETWORK', message: 'fetch failed' }), "Couldn't connect to the server.");
    assert.equal(message(checked({}, { serverInfo: null })), "That isn't a Dropgate server.");
    assert.equal(message(checked({ enabled: false })), 'File uploads are disabled on this server.');
    assert.equal(message(checked({}, { dgup: { compatible: false, message: 'This server runs an older version of Dropgate.' } })), 'This server runs an older version of Dropgate.');
    assert.equal(message(checked({ maxLifetimeHours: 24 }), { ...SETTINGS, ...life(2, 'days') }), 'The server keeps files up to 24 hours.');
    assert.equal(message(checked({ maxLifetimeHours: 1.5 }), { ...SETTINGS, ...life(2, 'hours') }), 'The server keeps files up to 1.5 hours.');
});
