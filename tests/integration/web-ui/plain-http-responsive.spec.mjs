// The web UI's pages stay responsive over plain HTTP from another machine
// (lanOrigin, helpers/lan.mjs). With no secure context core encrypts on its
// own JavaScript crypto, which is synchronous: each chunk sealed, opened or
// hashed on the page's thread holds it until it's done, seconds a chunk on a
// phone. The pages name core's crypto worker, which does that work instead.
//
// A 50 ms interval on the page measures how long its thread is held at a time,
// from the moment the transfer is agreed to until it's done. The server's
// chunks are its largest, 64 MiB, so each chunk holds a page on this machine
// for about as long as a 5 MiB one holds a phone's.
//
// - An encrypted download of one file, of a file of several and of several
//   as one ZIP, and an encrypted upload, never hold the page more than 250 ms
//   at a time, and the page makes its worker from /js/dropgate-core-worker.js.
// - Without the worker, each holds it for longer, in every browser: the same
//   flow, on a page whose client doesn't name it, and whose core and sink
//   copy each chunk whole, not in pieces with turns between.
// - A download comes in windows of whole chunks, one at a time under one
//   lease: the first from byte 0, the rest with the lease and If-Range.
// - Every file comes back byte for byte.
//
// A direct transfer's records are 64 KiB whatever the server's chunks, and
// come in bursts: core opens or seals each on the page, and hashes each 1 MiB
// block there, giving the page a turn every 50 ms or so. Chromium's CPU is
// slowed for these, as a slower device's would be: 4 times receiving, and 10
// times sending, whose bursts are shorter (the pump stops at 1 MiB buffered).
//
// - The receive page at the LAN address, receiving from a home page on
//   127.0.0.1, and the home page there, sending to a receive page on
//   127.0.0.1, are never held more than 250 ms at a time (not WebKit on
//   Windows, which has no WebRTC).
// - Without the turns, each holds it for longer in Chromium: the same flow,
//   on a page whose core never takes one, slowed twice as much again, as a
//   burst's length is the network's to choose, and a short one at the first
//   speed can end just under 250 ms. Firefox and WebKit can't be slowed,
//   and at full speed neither is held long either way: there the same flow
//   runs without the turns, byte for byte, its hold noted on the test.
import fs from 'node:fs';
import { DropgateClient } from '../../../client/src/dropgate-core.js';
import { madeUpFile, readZip, summary } from '../helpers/files.mjs';
import { uploadWithCore } from '../helpers/hosted.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, test } from '../helpers/test.mjs';
import { describePeers, download, openDirectLink, recordPeerConnections, sendDirectFromHomePage } from '../helpers/webui.mjs';

const MIB = 1024 * 1024;
const CHUNK = 64 * MIB;
/** The most the page's thread may be held at a time. */
const LIMIT_MS = 250;
const WORKER = '/js/dropgate-core-worker.js';
const HANDED_OVER = 'Download Handed Over';

// Large uploads: the server writes down every request but not its body. Each may be downloaded any number of times.
test.use({ serverRequestBodies: false, serverEnv: { UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK), UPLOAD_MAX_FILE_SIZE_MB: '0', UPLOAD_MAX_FILE_DOWNLOADS: '0' } });

/** The same page at another origin: `link`'s path and fragment, at `origin`. */
const at = (origin, link) => {
    const { pathname, search, hash } = new URL(link);
    return `${origin}${pathname}${search}${hash}`;
};

/**
 * A new page whose thread is watched from its first script: start() begins,
 * and stop() gives the longest it was held, as the longest gap between two
 * ticks of a 50 ms interval, less the 50 ms. With `worker` false, its client
 * is made without the crypto worker, and copies each chunk whole; with `turns` false, its core never gives
 * the page a turn in a direct transfer. `workers` lists the workers it makes.
 */
async function watchedPage(context, { worker = true, turns = true } = {}) {
    const page = await context.newPage();
    await page.addInitScript(() => {
        let last = 0;
        let longest = 0;
        let timer = 0;
        window.__thread = {
            start() {
                last = performance.now();
                longest = 0;
                timer = setInterval(() => {
                    const now = performance.now();
                    longest = Math.max(longest, now - last);
                    last = now;
                }, 50);
            },
            stop() {
                clearInterval(timer);
                return Math.round(Math.max(longest, performance.now() - last) - 50);
            },
        };
    });
    if (!worker) {
        await page.route('**/js/page-common.js', async (route) => {
            const res = await route.fetch();
            const source = await res.text();
            const named = 'cryptoWorker: CRYPTO_WORKER, ';
            if (!source.includes(named)) throw new Error("page-common.js doesn't name the crypto worker as this test expects.");
            await route.fulfill({ response: res, body: source.replace(named, '') });
        });
        for (const [script, piece, whole] of [
            ['dropgate-core.js', 'var COPY_PIECE_BYTES = 16 * 1024 * 1024;', 'var COPY_PIECE_BYTES = Infinity;'],
            ['blob-sink.js', 'if (at > 0) await turn();', ''],
        ]) {
            await page.route(`**/js/${script}`, async (route) => {
                const res = await route.fetch();
                const source = await res.text();
                if (!source.includes(piece)) throw new Error(`${script} doesn't copy in pieces as this test expects.`);
                await route.fulfill({ response: res, body: source.replace(piece, whole) });
            });
        }
    }
    if (!turns) {
        await page.route('**/js/dropgate-core.js', async (route) => {
            const res = await route.fetch();
            const source = await res.text();
            const budget = 'var TURN_BUDGET_MS = 50;';
            if (!source.includes(budget)) throw new Error("dropgate-core.js doesn't set the turns' budget as this test expects.");
            await route.fulfill({ response: res, body: source.replace(budget, 'var TURN_BUDGET_MS = Infinity;') });
        });
    }
    const workers = [];
    // Firefox gives a worker's address as the page gave it; the others in full.
    page.on('worker', (w) => workers.push(new URL(w.url(), page.url()).pathname));
    return { page, workers };
}

/** How long, at most, the page's thread was held at a time while `run` ran; and what `run` gave. */
async function heldWhile(page, run) {
    await page.evaluate(() => window.__thread.start());
    const result = await run();
    return { heldMs: await page.evaluate(() => window.__thread.stop()), result };
}

/** The page's thread was never held more than the limit, and it made its worker, once. */
function expectResponsive({ heldMs }, workers, what) {
    expect(heldMs, `${what}: the longest the page was held, in ms`).toBeLessThanOrEqual(LIMIT_MS);
    expect(workers, `${what}: the worker it made`).toEqual([WORKER]);
}

/** Without the worker, the page's thread was held longer than the limit, and no worker was made. */
function expectHeld({ heldMs }, workers, what) {
    expect(heldMs, `${what} without the worker, each chunk copied whole: the longest the page was held, in ms`).toBeGreaterThan(LIMIT_MS);
    expect(workers, `${what} without the worker`).toEqual([]);
}

/** "Connection Not Secure" is open; Download Anyway or Upload Anyway goes ahead. */
const confirm = async (page) => {
    await expect(page.locator('#plainHttpModal')).toBeVisible();
    return page.locator('#confirmPlainHttp');
};

/** Upload `files` with core, with their names and link kept as this test's secrets; gives the link and id. */
async function upload(page, server, files) {
    secretsOf(page).addFiles(files, { storedByServer: false });
    const { link, id } = await uploadWithCore(server, files, { maxDownloads: 0 });
    secretsOf(page).addLink(link);
    return { link, id };
}

/** The requests for the upload `id`'s bytes since request `from`, each with its range, lease and If-Range. */
const contentRequests = (server, id, from) => server.requests().slice(from)
    .filter((r) => r.method === 'GET' && r.url === `/api/v4/objects/${id}/content`)
    .map((r) => ({ range: r.headers.range, lease: r.headers['dropgate-lease'], ifRange: r.headers['if-range'] }));

/** The requests are windows of one whole chunk each (a window holds at most 16 MiB, and a chunk is more), the first from `start`, the rest under one lease. */
function expectWindows(asked, id, ranges, what) {
    expect(asked.map((a) => a.range), `${what}: the windows asked for`).toEqual(ranges);
    expect(asked[0], `${what}: the first takes the lease`).toEqual({ range: ranges[0], lease: undefined, ifRange: undefined });
    expect(new Set(asked.slice(1).map((a) => a.lease)).size, `${what}: one lease`).toBe(1);
    for (const a of asked.slice(1)) {
        expect(a.lease, `${what}: ${a.range}`).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(a.ifRange, `${what}: ${a.range}`).toBe(`"${id}"`);
    }
}

/** The stored range of chunk `i` of an encrypted upload, after its 60-byte header, each chunk with its 16-byte tag; the last runs to the end. */
const chunkRange = (i, last = false) => {
    const start = 60 + i * (CHUNK + 16);
    return last ? `bytes=${start}-` : `bytes=${start}-${start + CHUNK + 16 - 1}`;
};

test('an encrypted download of one file never holds the page, comes in windows under one lease, and holds it without the worker', async ({ page: uploader, context, lanOrigin, server }) => {
    test.setTimeout(5 * 60_000);
    // Two whole chunks and a few bytes: three windows.
    const file = madeUpFile('Responsive é.bin', 2 * CHUNK + 7, 1);
    const { link, id } = await upload(uploader, server, [file]);

    for (const worker of [true, false]) {
        const { page, workers } = await watchedPage(context, { worker });
        await page.goto(at(lanOrigin, link));
        await page.locator('#download-button').click();
        const go = await confirm(page);
        const from = server.requests().length;
        const m = await heldWhile(page, async () => {
            const got = await download(page, go);
            await expect(page.locator('#status-title')).toHaveText(HANDED_OVER, { timeout: 60_000 });
            return got;
        });
        expect(summary(m.result.bytes), 'byte for byte').toEqual(summary(file.buffer));
        if (worker) {
            expectResponsive(m, workers, 'one file');
            const asked = contentRequests(server, id, from);
            // The first window from byte 0, the header with it.
            expectWindows(asked, id, [`bytes=0-${60 + CHUNK + 16 - 1}`, chunkRange(1), chunkRange(2, true)], 'one file');
            expect(server.requests().slice(from).some((r) => r.method === 'GET' && r.url === WORKER), 'the worker asked for').toBe(true);
        } else {
            expectHeld(m, workers, 'one file');
        }
        await page.close();
    }
});

test('an encrypted download of a file of several, and of all of them as one ZIP, never holds the page, and holds it without the worker', async ({ page: uploader, context, lanOrigin, server }) => {
    test.setTimeout(5 * 60_000);
    const files = [madeUpFile('Small first.txt', 3_000, 2), madeUpFile('Large second é.bin', CHUNK + 5 * MIB, 3), madeUpFile('Large third.bin', CHUNK - 3, 4)];
    const { link } = await upload(uploader, server, files);

    for (const worker of [true, false]) {
        const { page, workers } = await watchedPage(context, { worker });
        await page.goto(at(lanOrigin, link));
        await page.locator('#toggle-file-list').click();
        await page.getByTitle(`Download ${files[1].name}`, { exact: true }).click();
        const go = await confirm(page);
        const one = await heldWhile(page, async () => {
            const got = await download(page, go);
            await expect(page.locator('#file-progress-text-1')).toHaveText("Download handed over. Check your browser's downloads.", { timeout: 60_000 });
            return got;
        });
        expect(summary(one.result.bytes), 'the file, byte for byte').toEqual(summary(files[1].buffer));

        const zip = await heldWhile(page, async () => {
            const got = await download(page, page.locator('#download-all-button'));
            await expect(page.locator('#status-title')).toHaveText(HANDED_OVER, { timeout: 60_000 });
            return got;
        });
        const inside = readZip(zip.result.bytes);
        expect(inside.map((f) => f.name)).toEqual(files.map((f) => f.name));
        for (const [i, f] of inside.entries()) expect(summary(f.bytes), f.name).toEqual(summary(files[i].buffer));

        if (worker) {
            expectResponsive(one, workers, 'a file of several');
            expectResponsive(zip, workers, 'the ZIP');
        } else {
            expectHeld(one, workers, 'a file of several');
            expectHeld(zip, workers, 'the ZIP');
        }
        await page.close();
    }
});

test('an encrypted upload never holds the page, downloads byte for byte, and holds it without the worker', async ({ context, lanOrigin, server }, testInfo) => {
    test.setTimeout(5 * 60_000);
    const file = madeUpFile('Uploaded responsively é.bin', 2 * CHUNK + 11, 5);
    // From disk: a file this large is too much to hand the browser from memory.
    const onDisk = testInfo.outputPath(file.name);
    fs.writeFileSync(onDisk, file.buffer);

    for (const worker of [true, false]) {
        const { page, workers } = await watchedPage(context, { worker });
        secretsOf(page).addFiles([file], { storedByServer: false });
        await page.goto(`${lanOrigin}/`);
        await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
        await page.locator('#fileInput').setInputFiles(onDisk);
        await page.locator('#startBtn').click();
        const go = await confirm(page);
        const m = await heldWhile(page, async () => {
            await go.click();
            await expect(page.locator('#shareCard')).toBeVisible({ timeout: 60_000 });
        });
        const link = await page.locator('#shareLink').inputValue();
        secretsOf(page).addLink(link);

        if (worker) {
            expectResponsive(m, workers, 'an upload');
            // Sealed and hashed in the worker, it opens as any upload does: here with core's Web Crypto.
            const { pathname, hash } = new URL(link);
            const kept = [];
            const sink = { write: (chunk) => { kept.push(Buffer.from(chunk)); }, close: () => {} };
            const client = new DropgateClient({ server: server.baseUrl, allowInsecure: true, fetchFn: fetch });
            const outcome = await client.hosted.download({ id: pathname.slice(1), secret: hash.slice(1), sink }).result;
            expect(outcome.status === 'failed' ? outcome.error.message : outcome.status).toBe('completed');
            expect(summary(Buffer.concat(kept)), 'byte for byte').toEqual(summary(file.buffer));
        } else {
            expectHeld(m, workers, 'an upload');
        }
        await page.close();
    }
});

test.describe('a direct transfer', () => {
    // Each page is at the one LAN address or on 127.0.0.1, loading and opening its rendezvous sockets: the rate limiter isn't what's tested.
    test.use({ localStun: true, serverEnv: { RATE_LIMIT_MAX_REQUESTS: '0' } });

    /** How much slower Chromium's CPU is made for each. */
    const SLOWER = { receive: 4, send: 10 };
    /** How much slower again without the turns, so that every burst is well over the limit. */
    const WITHOUT_TURNS = 2;
    /** The file each test sends: 48 MiB, a few hundred bursts of records. */
    const SIZE = 48 * MIB + 3;

    test.beforeEach(async ({ browserName, context, otherContext }) => {
        test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
        // WebKit hides its addresses behind mDNS names, which the other WebKit would look up on the network.
        for (const c of [context, otherContext]) await recordPeerConnections(c, { dropMdnsNames: browserName === 'webkit' });
    });

    /** In Chromium, the page's CPU slowed `rate` times. */
    async function slowed(page, browserName, rate) {
        if (browserName !== 'chromium') return;
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    }

    /** The offer is shown on `receiver`; failing, it says what each peer found and was given. */
    async function offered(receiver, sender) {
        await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 }).catch(async (err) => {
            throw new Error(`${err.message}\n${await describePeers({ 'the sending page': sender, 'the receive page': receiver })}`);
        });
    }

    /** `file` written to this test's own folder, for a sending page to choose by its path: Playwright takes a file over 50 MB only that way. */
    function onDisk(testInfo, file) {
        const path = testInfo.outputPath(file.name);
        fs.writeFileSync(path, file.buffer);
        // Gone once the test is, so the test's results don't carry it.
        cleanUps.push(() => fs.rmSync(path, { force: true }));
        return path;
    }

    /** What each test leaves on disk, removed after it. */
    const cleanUps = [];
    test.afterEach(() => {
        // A browser on Windows may hold the file a moment longer: then the next run's clean-up of test-results takes it.
        for (const cleanUp of cleanUps.splice(0)) {
            try { cleanUp(); } catch { /* still open */ }
        }
    });

    /** With the turns, the page was never held more than the limit; without them, in Chromium, longer. */
    function expectTurns({ heldMs }, turns, what) {
        test.info().annotations.push({ type: 'held', description: `${what}${turns ? '' : ' without the turns'}: ${heldMs} ms` });
        if (turns) expect(heldMs, `${what}: the longest the page was held, in ms`).toBeLessThanOrEqual(LIMIT_MS);
        else if (test.info().project.name === 'chromium') expect(heldMs, `${what} without the turns: the longest the page was held, in ms`).toBeGreaterThan(LIMIT_MS);
    }

    test("a direct receive never holds the receive page; without the turns, Chromium's is held", async ({ context, otherContext, lanOrigin, browserName }, testInfo) => {
        test.setTimeout(5 * 60_000);
        const file = madeUpFile('Received responsively é.bin', SIZE, 21);
        const path = onDisk(testInfo, file);

        for (const turns of [true, false]) {
            const sender = await otherContext.newPage();
            const { link } = await sendDirectFromHomePage(sender, [path]);
            const { page } = await watchedPage(context, { turns });
            await openDirectLink(page, at(lanOrigin, link));
            await (await confirm(page)).click();
            await offered(page, sender);
            await slowed(page, browserName, SLOWER.receive * (turns ? 1 : WITHOUT_TURNS));
            const m = await heldWhile(page, async () => {
                const got = await download(page, page.locator('#download-button'));
                await expect(page.locator('#title')).toHaveText('Transfer Handed Over', { timeout: 120_000 });
                return got;
            });
            expect(summary(m.result.bytes), 'byte for byte').toEqual(summary(file.buffer));
            expectTurns(m, turns, 'a direct receive');
            await expect(sender.locator('#shareTitle')).toHaveText(/complete/i, { timeout: 30_000 });
            await page.close();
            await sender.close();
        }
    });

    test("a direct send never holds the home page; without the turns, Chromium's is held", async ({ context, otherContext, lanOrigin, baseURL, browserName }, testInfo) => {
        test.setTimeout(5 * 60_000);
        const file = madeUpFile('Sent responsively é.bin', SIZE, 22);
        const path = onDisk(testInfo, file);

        for (const turns of [true, false]) {
            const { page } = await watchedPage(context, { turns });
            secretsOf(page).addFiles([file]);
            await page.goto(`${lanOrigin}/`);
            await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
            await page.locator('#modeP2P').click();
            await expect(page.locator('#p2pInfo')).toBeVisible();
            await page.locator('#fileInput').setInputFiles(path);
            await page.locator('#startBtn').click();
            await (await confirm(page)).click();
            await expect(page.locator('#p2pWaitCard')).toBeVisible({ timeout: 15_000 });
            const link = await page.locator('#p2pLink').inputValue();
            secretsOf(page).addLink(link);
            const code = await page.locator('#p2pCode').innerText();
            if (code) secretsOf(page).addCode(code);

            const receiver = await otherContext.newPage();
            await openDirectLink(receiver, at(baseURL, link));
            await offered(receiver, page);
            await slowed(page, browserName, SLOWER.send * (turns ? 1 : WITHOUT_TURNS));
            const m = await heldWhile(page, async () => {
                // On 127.0.0.1 the receive page streams to the browser's download as it comes: its path is there once it's all in.
                const got = await download(receiver, receiver.locator('#download-button'));
                await expect(page.locator('#shareTitle')).toHaveText(/complete/i, { timeout: 120_000 });
                return got;
            });
            expect(summary(m.result.bytes), 'byte for byte').toEqual(summary(file.buffer));
            expectTurns(m, turns, 'a direct send');
            await receiver.close();
            await page.close();
        }
    });
});
