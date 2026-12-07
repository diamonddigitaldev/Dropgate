// An upload to the test's server made here, in Node, with the client's own
// copy of core (the build the desktop app and its transfer window run), so a
// desktop test has a link to download: any number of bytes, under names no
// file on disk could have (CON.txt, a:b, a trailing dot), end-to-end
// encrypted or not.
import { DropgateClient } from '../../../client/src/dropgate-core.js';

/** A file core can upload: its name, its size, and its bytes by range. One that has them already is used as it is. */
const sourceOf = (file) => (typeof file.read === 'function' ? file : {
    name: file.name,
    size: file.buffer.length,
    read: async (start, end) => new Uint8Array(file.buffer.subarray(start, end)),
});

/**
 * Upload files to the server as one upload, and give its link and ID.
 * @param {{ baseUrl: string }} server - The test's server (plain HTTP, on this machine).
 * @param {({ name: string, buffer: Buffer } | { name: string, size: number, read: (start: number, end: number) => Promise<Uint8Array> })[]} files
 * @param {object} [opts]
 * @param {boolean} [opts.encrypt] - End-to-end encrypted (default), or not.
 * @param {number} [opts.maxDownloads]
 * @returns {Promise<{ link: string, id: string }>}
 */
export async function uploadWithCore(server, files, { encrypt = true, maxDownloads = 1 } = {}) {
    const client = new DropgateClient({ server: server.baseUrl, allowInsecure: true, fetchFn: fetch });
    const sources = files.map(sourceOf);
    const upload = client.hosted.upload({ files: sources.length === 1 ? sources[0] : sources, lifetimeMs: 3_600_000, maxDownloads, encrypt });
    const outcome = await upload.result;
    if (outcome.status !== 'completed') throw new Error(`The test's upload didn't complete: ${outcome.status} ${outcome.error?.code ?? ''} ${outcome.error?.message ?? ''}`);
    return { link: outcome.value.downloadUrl, id: outcome.value.id };
}

/**
 * The requests that took a lease on the upload `id`, as `METHOD /path`: a
 * request for its bytes sent with none takes one, as the POST does.
 */
export function leaseTakers(server, id) {
    return server.requests()
        .filter((r) => (r.method === 'POST' && r.url === `/api/v4/objects/${id}/leases`)
            || (r.method === 'GET' && r.url === `/api/v4/objects/${id}/content` && !r.headers['dropgate-lease']))
        .map((r) => `${r.method} ${r.url}`);
}

/**
 * Slows a page's downloads to a trickle, so a download is under way, holding
 * its lease, for as long as a test needs. Gives a function that lifts it.
 */
export async function trickle(page, bytesPerSecond = 2048) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    const limit = (down) => cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: down, uploadThroughput: -1 });
    await limit(bytesPerSecond);
    return async () => {
        await limit(-1).catch(() => { });
        await cdp.detach().catch(() => { });
    };
}

/**
 * From now on, the transfer window's downloads stall part-way: each
 * response's body passes on its first `bytes` and then nothing more, as a
 * connection gone quiet would, until the download is cancelled or the app
 * ends. (The page's fetch is wrapped; core calls it as it goes.) Chromium's
 * own throttling can't do this: it holds a whole body back.
 */
export function stallAfter(downloader, bytes) {
    return downloader.evaluate((limit) => {
        const real = window.fetch;
        window.fetch = async (input, init) => {
            const response = await real(input, init);
            if (!String(input).endsWith('/content') || !response.body) return response;
            const reader = response.body.getReader();
            let passed = 0;
            const body = new ReadableStream({
                async pull(controller) {
                    // The rest never comes.
                    if (passed >= limit) return new Promise(() => {});
                    const { done, value } = await reader.read();
                    if (done) {
                        controller.close();
                        return undefined;
                    }
                    const piece = value.subarray(0, limit - passed);
                    passed += piece.byteLength;
                    controller.enqueue(piece);
                    return undefined;
                },
                cancel: (reason) => reader.cancel(reason),
            });
            return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
        };
    }, bytes);
}
