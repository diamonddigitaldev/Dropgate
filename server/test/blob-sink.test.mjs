// The sink a page keeps a download in when it can't write to disk
// (public/js/blob-sink.js). Its place in a real page is checked by
// tests/integration/web-ui/plain-http-download.spec.mjs.
import assert from 'node:assert/strict';
import { createHash, randomFillSync } from 'node:crypto';
import { test } from 'node:test';

// It only listens for the page going.
globalThis.window = { addEventListener() {} };
const { keepInMemory, PART_BYTES } = await import('../public/js/blob-sink.js');

const bytesOf = (size) => randomFillSync(new Uint8Array(size));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const total = (values) => values.reduce((sum, n) => sum + n, 0);

/**
 * What `run` copied, with slice() and into Blobs, between two of the turns it
 * gave the page; and each Blob's length. A turn is a message to itself, here
 * delivered as a task of its own.
 */
async function copies(run) {
    let turn = 0;
    const RealChannel = globalThis.MessageChannel;
    globalThis.MessageChannel = class {
        port1 = { onmessage: null, close() {} };
        port2 = { postMessage: () => setImmediate(() => { turn += 1; this.port1.onmessage(); }), close() {} };
    };
    const perTurn = new Map();
    const blobs = [];
    const count = (n) => perTurn.set(turn, (perTurn.get(turn) ?? 0) + n);
    const { slice } = Uint8Array.prototype;
    const RealBlob = globalThis.Blob;
    Uint8Array.prototype.slice = function counted(...args) {
        const out = slice.apply(this, args);
        count(out.length);
        return out;
    };
    globalThis.Blob = class extends RealBlob {
        constructor(parts, options) {
            super(parts, options);
            const bytes = total(parts.map((p) => p.byteLength ?? 0));
            if (bytes > 0) blobs.push(bytes);
            count(bytes);
        }
    };
    try {
        await run();
    } finally {
        Uint8Array.prototype.slice = slice;
        globalThis.Blob = RealBlob;
        globalThis.MessageChannel = RealChannel;
    }
    return { most: Math.max(...perTurn.values()), blobs };
}

test('a chunk of several parts is copied a part at a time, with a turn between, and kept byte for byte', async () => {
    const chunks = [bytesOf(5), bytesOf(PART_BYTES * 3 + 7), bytesOf(11)];
    const kept = keepInMemory();
    const { most, blobs } = await copies(async () => {
        for (const chunk of chunks) await kept.sink.write(chunk);
        await kept.sink.close();
    });
    assert.deepEqual(blobs, [PART_BYTES, PART_BYTES, PART_BYTES, 23], 'the parts');
    // A part is copied once as it's written and once into its Blob.
    assert.ok(most <= PART_BYTES * 2 + 5, `${most} bytes copied in one turn`);
    const blob = await kept.finish();
    assert.equal(sha256(new Uint8Array(await blob.arrayBuffer())), sha256(Buffer.concat(chunks)));
});

test("the bytes are the sink's own once a write is done", async () => {
    const chunk = bytesOf(1000);
    const before = sha256(chunk);
    const kept = keepInMemory();
    await kept.sink.write(chunk);
    chunk.fill(0);
    await kept.sink.close();
    assert.equal(sha256(new Uint8Array(await (await kept.finish()).arrayBuffer())), before);
});

test('a write stopped part-way by an abort keeps no more, and so does a write after the end', async () => {
    const kept = keepInMemory();
    const writing = kept.sink.write(bytesOf(PART_BYTES * 3));
    kept.sink.abort();
    await assert.rejects(writing, /already finished/);
    await assert.rejects(kept.sink.write(bytesOf(1)), /already finished/);
});
