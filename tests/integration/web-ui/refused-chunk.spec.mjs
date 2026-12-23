// A chunk the server refuses before reading it, while the browser is still
// sending: the page gets the server's answer, never a dropped connection, so it
// knows the upload has gone, or that it should wait and send the chunk again.
import http from 'node:http';
import { madeUpFile } from '../helpers/files.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, test } from '../helpers/test.mjs';

// The server's own chunk size: more than a connection holds, so the browser is
// still sending when the answer comes.
const CHUNK = 5 * 1024 * 1024;
const TRIES = 10;
// As the docs give it.
const AT_ONCE = 4;

test.use({ serverEnv: { RATE_LIMIT_MAX_REQUESTS: '0' }, serverRequestBodies: false });

/** Sends a whole chunk from the page this many times, one after another: each answer's status and code, or how it failed. */
const sendFromPage = (page, uploadId, index, headers = {}) => page.evaluate(async ({ url, sent, size, tries }) => {
    const answers = [];
    for (let i = 0; i < tries; i++) {
        try {
            const res = await fetch(url, { method: 'PUT', headers: sent, body: new Uint8Array(size) });
            answers.push(`${res.status} ${(await res.json()).code}`);
        } catch (err) {
            answers.push(String(err));
        }
    }
    return answers;
}, { url: `/api/v4/upload/chunks/${index}`, sent: { 'Dropgate-Upload': uploadId, ...headers }, size: CHUNK, tries: TRIES });

test('a page sending a chunk gets the answer that refuses it: 404 for an upload that has gone, 429 for too many at once', async ({ page, server }) => {
    await page.goto('/');
    expect(await sendFromPage(page, 'gone', 0)).toEqual(Array(TRIES).fill('404 NOT_FOUND'));

    const start = await fetch(`${server.baseUrl}/api/v4/uploads`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            encrypted: false, size: (AT_ONCE + 1) * CHUNK, files: [{ name: 'busy.bin', size: (AT_ONCE + 1) * CHUNK }], lifetimeMs: 60_000, manageTokenHash: 'A'.repeat(43),
        }),
    });
    const { uploadId } = await start.json();
    const digest = `sha-256=:${Buffer.alloc(32).toString('base64')}:`;
    // As many chunks as may be on their way at once, each stopped after its first byte.
    const held = Array.from({ length: AT_ONCE }, (_, i) => {
        const req = http.request(`${server.baseUrl}/api/v4/upload/chunks/${i}`, {
            method: 'PUT', agent: false, headers: { 'Dropgate-Upload': uploadId, 'Content-Length': CHUNK, 'Content-Digest': digest },
        });
        req.on('error', () => { });
        req.write('x');
        return req;
    });
    try {
        await expect.poll(() => server.requests().filter((r) => r.headers['dropgate-upload'] === uploadId).length).toBe(AT_ONCE);
        expect(await sendFromPage(page, uploadId, AT_ONCE, { 'Content-Digest': digest })).toEqual(Array(TRIES).fill('429 RATE_LIMITED'));
    } finally {
        for (const req of held) req.destroy();
    }
});

test('an upload the server no longer has says so at its next chunk, and isn\'t tried again', async ({ page, server }) => {
    const file = madeUpFile('Gone part-way.bin', 12_000_000, 7);
    secretsOf(page).addFiles([file], { storedByServer: false });

    // The server lets the upload go just before the browser sends its second chunk.
    let chunks = 0;
    await page.route('**/api/v4/upload/chunks/*', async (route) => {
        chunks += 1;
        if (chunks === 2) {
            const ended = await fetch(`${server.baseUrl}/api/v4/upload`, { method: 'DELETE', headers: { 'Dropgate-Upload': await route.request().headerValue('dropgate-upload') } });
            expect(ended.status).toBe(204);
        }
        return route.continue();
    });

    await page.goto('/');
    await expect(page.locator('#securityText')).toHaveText(/^End-to-end encrypted\./);
    await page.locator('#fileInput').setInputFiles([file]);
    await page.locator('#startBtn').click();

    await expect(page.getByText('The server dropped this upload.').first()).toBeVisible();
    expect(chunks, 'the refused chunk was sent once').toBe(2);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
});
