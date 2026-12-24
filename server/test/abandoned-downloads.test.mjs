// A download that's left part-way through frees the file it was sending, a
// finished download still counts, a file at its limit is still deleted, and a
// read that fails ends the answer instead of leaving it open.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startServer, waitFor } from './helpers/harness.mjs';

const ENV = { ENABLE_UPLOAD: 'true', RATE_LIMIT_MAX_REQUESTS: '0', UPLOAD_MAX_FILE_DOWNLOADS: '0' };

/** Uploads one file in a single chunk and returns its id. */
const uploadFile = async (server, bytes, { maxDownloads = 0 } = {}) => {
    const base = server.baseUrl;
    const init = await (await fetch(`${base}/upload/init`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filename: 'big.bin', lifetime: 3600000, isEncrypted: false, totalSize: bytes.length, totalChunks: 1, maxDownloads }),
    })).json();
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    await fetch(`${base}/upload/chunk`, {
        method: 'POST',
        headers: { 'x-upload-id': init.uploadId, 'x-chunk-index': '0', 'x-chunk-hash': hash, 'content-type': 'application/octet-stream' },
        body: bytes,
    });
    return (await (await fetch(`${base}/upload/complete`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uploadId: init.uploadId }),
    })).json()).id;
};

/** Opens a raw download, reads a little so it's under way, then leaves without finishing. */
const abandon = (server, id) => new Promise((resolve) => {
    const socket = net.connect(server.port, '127.0.0.1', () => {
        socket.write(`GET /api/file/${id} HTTP/1.1\r\nHost: x\r\n\r\n`);
    });
    socket.once('data', () => { socket.destroy(); resolve(); });
    socket.on('error', () => resolve());
});

const metaStatus = async (server, id) => (await fetch(`${server.baseUrl}/api/file/${id}/meta`)).status;

describe('a download that is left or fails', () => {
    let server;
    before(async () => { server = await startServer({ files: true, env: ENV }); });
    after(() => server?.stop());

    test('frees its file when the client leaves part-way through', async () => {
        const id = await uploadFile(server, crypto.randomBytes(3_000_000));
        const open = async () => (await server.openFiles()).filter((f) => f.endsWith(id)).length;
        for (let i = 0; i < 10; i++) await abandon(server, id);
        await waitFor(async () => (await open()) === 0, { what: 'the abandoned downloads to free their file' });
        assert.equal(await open(), 0, 'no file is left open after the downloads were abandoned');
    });

    test('a finished download counts, so a file at its limit is deleted', async () => {
        const id = await uploadFile(server, crypto.randomBytes(200_000), { maxDownloads: 1 });
        const body = Buffer.from(await (await fetch(`${server.baseUrl}/api/file/${id}`)).arrayBuffer());
        assert.equal(body.length, 200_000, 'the whole file came back');
        await waitFor(async () => (await metaStatus(server, id)) === 404, { what: 'the file at its limit to be deleted after a full download' });
    });

    test('is not counted against the limit when the client leaves part-way through', async () => {
        const id = await uploadFile(server, crypto.randomBytes(3_000_000), { maxDownloads: 1 });
        await abandon(server, id);
        await abandon(server, id);
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(await metaStatus(server, id), 200, 'a file at a limit of one survives abandoned downloads');
    });

    test('ends with an error instead of hanging when the file cannot be read', async () => {
        const id = await uploadFile(server, crypto.randomBytes(200_000));
        // Swap the stored file for a directory: it stats, but it cannot be read.
        const stored = path.join(server.dir, 'uploads', id);
        assert.ok(fs.existsSync(stored), 'the stored file is where the test expects it');
        fs.rmSync(stored, { force: true });
        fs.mkdirSync(stored);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        let res = null;
        let finished = false;
        try {
            res = await fetch(`${server.baseUrl}/api/file/${id}`, { signal: controller.signal });
            await res.text();
            finished = true;
        } catch { /* hung, aborted, or the connection was dropped */ }
        clearTimeout(timer);
        assert.ok(res, 'the request settled rather than hanging');
        assert.equal(res.status, 500, 'a read error answers 500');
        assert.ok(finished, 'the error response completed, so the client is not left waiting');
    });

    test("logs a failed read without the file's id or path", async () => {
        const id = await uploadFile(server, crypto.randomBytes(200_000));
        // The stored file is gone. The failure must be logged with only the error code,
        // never the path Node puts in its message (the path contains the file id).
        const stored = path.join(server.dir, 'uploads', id);
        fs.rmSync(stored, { force: true });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        let settled = false;
        try {
            await (await fetch(`${server.baseUrl}/api/file/${id}`, { signal: controller.signal })).text();
            settled = true;
        } catch { /* settled, aborted, or the connection was dropped */ }
        clearTimeout(timer);
        assert.ok(settled, 'the request settled rather than hanging');
        await new Promise((r) => setTimeout(r, 300));
        const logged = server.output.stdout + server.output.stderr;
        assert.match(logged, /Couldn't read a file being sent \(ENOENT\)/, 'the failure is logged with only the error code');
        assert.ok(!logged.includes(id), 'the log does not carry the file id');
        assert.ok(!logged.includes(stored), 'the log does not carry the stored path');
    });
});
