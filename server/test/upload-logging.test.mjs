// A temp-file failure during upload is logged without the upload's id or path.
// The temp file is named after the upload session id, which docs/PRIVACY.md says is never logged.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startServer } from './helpers/harness.mjs';

const ENV = { ENABLE_UPLOAD: 'true', RATE_LIMIT_MAX_REQUESTS: '0', LOG_LEVEL: 'DEBUG' };

const initUpload = async (base, bytes) => (await (await fetch(`${base}/upload/init`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: 'big.bin', lifetime: 3600000, isEncrypted: false, totalSize: bytes.length, totalChunks: 1, maxDownloads: 0 }),
})).json()).uploadId;

const sendChunk = async (base, uploadId, bytes) => {
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    await fetch(`${base}/upload/chunk`, {
        method: 'POST',
        headers: { 'x-upload-id': uploadId, 'x-chunk-index': '0', 'x-chunk-hash': hash, 'content-type': 'application/octet-stream' },
        body: bytes,
    });
};

const settle = () => new Promise((r) => setTimeout(r, 300));

describe('upload temp-file failures are logged without the id or path', () => {
    let server;
    // DEBUG so the cancellation line (a debug log) is captured as well as the size-check error.
    before(async () => { server = await startServer({ env: ENV }); });
    after(() => server?.stop());

    test('the size check logs only the error code when the temp file is gone', async () => {
        const base = server.baseUrl;
        const bytes = crypto.randomBytes(200_000);
        const uploadId = await initUpload(base, bytes);
        await sendChunk(base, uploadId, bytes);
        // Remove the assembled temp file so the size-check statSync throws ENOENT.
        const temp = path.join(server.dir, 'uploads', 'tmp', uploadId);
        assert.ok(fs.existsSync(temp), 'the temp file is where the test expects it');
        fs.rmSync(temp, { force: true });
        const res = await fetch(`${base}/upload/complete`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uploadId }),
        });
        assert.equal(res.status, 500, 'a stat failure answers 500');
        await settle();
        const logged = server.output.stdout + server.output.stderr;
        assert.match(logged, /Could not stat temp file for size check \(ENOENT\)/, 'logged with only the error code');
        assert.ok(!logged.includes(uploadId), 'the log does not carry the upload id');
        assert.ok(!logged.includes(temp), 'the log does not carry the temp path');
    });

    test('a failed cancel cleanup logs only the error code', async () => {
        const base = server.baseUrl;
        const bytes = crypto.randomBytes(100_000);
        const uploadId = await initUpload(base, bytes);
        // Make the temp path a non-empty directory so rmSync({ force: true }) fails (not ENOENT).
        const temp = path.join(server.dir, 'uploads', 'tmp', uploadId);
        fs.rmSync(temp, { force: true });
        fs.mkdirSync(temp);
        fs.writeFileSync(path.join(temp, 'blocker'), 'x');
        const res = await fetch(`${base}/upload/cancel`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uploadId }),
        });
        assert.equal(res.status, 200, 'cancel still succeeds; the cleanup failure is only logged');
        await settle();
        const logged = server.output.stdout + server.output.stderr;
        assert.match(logged, /Failed to delete temp file during cancellation \(/, 'logged with only the error code');
        assert.ok(!logged.includes(uploadId), 'the log does not carry the upload id');
        assert.ok(!logged.includes(temp), 'the log does not carry the temp path');
    });
});
