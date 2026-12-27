// Steps through the web UI's pages, the way a person would.
//
// Checks on page text match loosely (case-insensitive, on the key words), so a
// copy edit doesn't break a test about behaviour.
import fs from 'node:fs';
import path from 'node:path';
import { secretsOf } from './privacy.mjs';
import { expect, skipNavigationCheckForThisTest } from './test.mjs';

/**
 * Upload files from the home page and return the share link.
 * @param {import('@playwright/test').Page} page
 * @param {{ name: string, mimeType: string, buffer: Buffer }[]} files
 * @param {object} opts
 * @param {boolean} opts.encrypted - Whether the page should say the upload will be end-to-end encrypted.
 *   When it won't be, the page asks first, and this answers "Upload Anyway".
 * @param {{ value: number, unit: 'minutes' | 'hours' | 'days' }} [opts.lifetime] - Set File Lifetime
 *   first. The page's default is used when this is left out.
 * @param {number} [opts.maxDownloads] - Set Max Downloads first. The page's default is used when this
 *   is left out.
 */
export async function uploadFromHomePage(page, files, { encrypted, lifetime, maxDownloads }) {
    // Without encryption, the server stores the names; with it, it must never see them.
    secretsOf(page).addFiles(files, { storedByServer: !encrypted });
    await page.goto('/');
    await expect(page.locator('#securityText')).toHaveText(encrypted ? /^End-to-end encrypted\./ : /^Not encrypted: /);

    await page.locator('#fileInput').setInputFiles(files);
    if (lifetime) {
        await page.locator('#lifetimeUnit').selectOption(lifetime.unit);
        await page.locator('#lifetimeValue').fill(String(lifetime.value));
    }
    if (maxDownloads !== undefined) {
        await page.locator('#maxDownloadsValue').fill(String(maxDownloads));
    }
    await page.locator('#startBtn').click();
    if (!encrypted) {
        await expect(page.locator('#insecureUploadModal')).toBeVisible();
        await page.locator('#confirmInsecureUpload').click();
    }

    await expect(page.locator('#shareCard')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#shareTitle')).toHaveText(/upload complete/i);
    await expect(page.locator('#shareLink')).toHaveValue(/^http/);
    const link = await page.locator('#shareLink').inputValue();
    secretsOf(page).addLink(link);
    return link;
}

/**
 * Click something that starts a download, wait for the download to finish, and
 * return its suggested name and its bytes.
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').Locator} trigger
 */
export async function download(page, trigger) {
    const started = page.waitForEvent('download');
    await trigger.click();
    const dl = await started;
    expect(await dl.failure(), 'download failure').toBeNull();
    return { name: dl.suggestedFilename(), bytes: fs.readFileSync(await dl.path()) };
}

/**
 * Make every write into a stream on this context's pages wait `ms` first, as
 * a slow disk would: StreamSaver's writer is the receive page's sink, so a
 * direct transfer runs at what it takes (each write of a single file is one
 * block of 1 MiB), long enough to do something part way.
 * @param {import('@playwright/test').BrowserContext} context
 * @param {number} ms
 */
export async function slowWrites(context, ms) {
    await context.addInitScript((delay) => {
        const write = WritableStreamDefaultWriter.prototype.write;
        WritableStreamDefaultWriter.prototype.write = async function slowed(chunk) {
            await new Promise((resolve) => setTimeout(resolve, delay));
            return write.call(this, chunk);
        };
    }, ms);
}

/**
 * Waits for the stats box to come out of the card of what's transferring, a
 * second after it starts moving. The card goes up as it does (at once, as the
 * tests ask for reduced motion), so a click on one of its buttons aimed just
 * before then lands under it.
 * @param {import('@playwright/test').Page} page
 */
export async function statsBoxOut(page) {
    // Looked for at each frame: what follows needs the transfer still going.
    await page.waitForFunction(() => document.querySelector('main').classList.contains('stats-open'), null, { timeout: 15_000 });
}

/**
 * Open a share link as a fresh page load, and return the response. An encrypted
 * upload's link carries its key after a #, and going to it again while it's
 * already open would only move to that fragment, without loading the page. So
 * the page goes somewhere else first: a small file of the same server, not
 * about:blank. The server's pages say Cross-Origin-Opener-Policy: same-origin
 * and about:blank doesn't, so WebKit hands a load from about:blank to a page of
 * the server over to a new process. Now and then, after a download, a load it
 * handed over never commits, though the server sent the whole page: goto()
 * waits out the test on a blank page (about 3 times in 1,000 in Linux's WebKit
 * under load). Between two answers of the same origin nothing is handed over.
 * @param {import('@playwright/test').Page} page
 * @param {string} link
 */
export async function openLink(page, link) {
    await page.goto(/^https?:/i.test(link) ? new URL(SAME_ORIGIN_STOP, link).href : SAME_ORIGIN_STOP);
    return page.goto(link);
}

/** Leave the server's page it's on, as openLink() does, for a page of the server to be opened next. */
export async function leavePage(page) {
    await page.goto(new URL(SAME_ORIGIN_STOP, page.url()).href);
}

// Where openLink() goes first: a file every server serves, with the pages' headers and nothing to run.
const SAME_ORIGIN_STOP = '/manifest.json';

/**
 * Open a share link and expect the server's "not found" page, as someone would
 * see it once the upload has gone. The server may take a moment to finish
 * removing it, so the page's status is asked for over HTTP for a few seconds
 * first. Only then is the page loaded, so a slow page load can't use up that time.
 * @param {import('@playwright/test').Page} page
 * @param {string} link
 */
export async function expectGone(page, link) {
    const { pathname } = new URL(link);
    const where = `the page at ${pathname}`;
    // Without the #, so the key stays in the browser.
    await expect.poll(async () => (await page.request.get(pathname)).status(), { message: where, timeout: 5_000 }).toBe(404);
    const response = await openLink(page, link);
    expect(response?.status(), where).toBe(404);
    await expect(page.locator('#status-title')).toHaveText(/not found/i);
}

/**
 * Open a direct transfer's link as its receiver. In Firefox on CI's runner,
 * now and then Playwright never hears of a receiver's navigation, not even
 * its commit, while the page itself loads, connects and offers the files
 * (its trace shows every request answered), so goto() waits out the test.
 * So goto() is given 15 s to report the page has started (its commit, not its
 * load event); if it doesn't, the page is asked where it is, and the test
 * carries on only if it's at the link, the log saying Playwright lost the
 * navigation. Then the page's own readyState is asked for up to 5 s; if it's
 * never complete, the log says so with how far its load got (its navigation
 * timing), and the test carries on.
 *
 * Playwright's frame can still think the navigation is under way, since it
 * never heard it finish, and then every later step on any page waits for it
 * first ("waiting for … navigation to finish...") until the test runs out,
 * however ready the page is. So the page is last checked through a step that
 * waits like that, for 2 s: if it's still waiting, and the page is at its link,
 * that wait is turned off for the rest of the test, the log saying so. Each
 * step still waits for what it checks.
 *
 * With loseNavigation (or DROPGATE_TEST_LOSE_NAVIGATION=1, for every receiver),
 * in Firefox, Playwright loses the navigation on purpose, as on CI's runner:
 * see loseNavigations().
 *
 * A receiver who types the code opens the home page this way too (`what` says
 * which page it is, for the log), then waits for what it opens with receiverReaches().
 * @param {import('@playwright/test').Page} page
 * @param {string} link
 * @param {{ loseNavigation?: boolean, what?: string }} [opts]
 */
export async function openReceivePage(page, link, { loseNavigation = process.env.DROPGATE_TEST_LOSE_NAVIGATION === '1', what = 'the receive page' } = {}) {
    if (loseNavigation) loseNavigations(page);
    const reported = await page.goto(link, { waitUntil: 'commit', timeout: 15_000 }).then(() => true, (err) => {
        if (page.isClosed()) throw err;
        return false;
    });
    if (!reported) {
        const at = await askWhere(page);
        if (!isAt(at, link)) throw new Error(`${capitalised(what)} never opened in 15 s: the page says it's at ${at ?? '(no answer in 10 s)'}.`);
        console.log(`Playwright never reported ${what}'s navigation in 15 s, but the page is at its link.`);
    }
    await carryOn(page, link, what);
}

/**
 * Wait for a receiver's page to go to `link` by itself (the home page to a
 * code's receive page, once the code is typed), and carry the test on as
 * openReceivePage() does if Playwright loses that navigation: where the page
 * is, is asked of the page itself, never of Playwright's frame, which may
 * still be at the page before, or at about:blank.
 * @param {import('@playwright/test').Page} page
 * @param {string} link
 */
export async function receiverReaches(page, link) {
    const what = 'the receive page';
    const there = await page.waitForFunction((to) => location.href === to, link, { polling: 100, timeout: 15_000 })
        .then(() => true, () => false);
    if (!there) throw new Error(`${capitalised(what)} never opened in 15 s: the page says it's at ${(await askWhere(page)) ?? '(no answer in 10 s)'}.`);
    await carryOn(page, link, what);
}

/**
 * Once a receiver's page is at its link: give its load up to 5 s, and if
 * Playwright's frame is still waiting for the navigation, turn that wait off
 * for the rest of the test (see openReceivePage()).
 */
async function carryOn(page, link, what) {
    const complete = await page.waitForFunction(() => document.readyState === 'complete', null, { polling: 100, timeout: 5_000 })
        .then(() => true, () => false);
    if (!complete) {
        const seen = await page.evaluate(() => {
            const nav = performance.getEntriesByType('navigation')[0];
            const ms = (t) => Math.round(t);
            return {
                readyState: document.readyState,
                domContentLoaded: nav && ms(nav.domContentLoadedEventEnd),
                domComplete: nav && ms(nav.domComplete),
                loadEventStart: nav && ms(nav.loadEventStart),
                resourcesDone: performance.getEntriesByType('resource').length,
            };
        }).catch((err) => ({ error: String(err) }));
        console.log(`${capitalised(what)}'s load hadn't completed 5 s after it started: ${JSON.stringify(seen)}`);
    }
    const settled = await page.locator(':root').waitFor({ state: 'attached', timeout: 2_000 }).then(() => true, () => false);
    if (settled) return;
    const at = await askWhere(page);
    if (!isAt(at, link)) throw new Error(`Playwright is still waiting for ${what}'s navigation, and the page says it's at ${at ?? '(no answer in 10 s)'}.`);
    skipNavigationCheckForThisTest();
    console.log(`Playwright is still waiting for ${what}'s navigation to finish, but the page is at its link: its wait before each step is off for the rest of this test.`);
}

/**
 * Whether a page that says it's at `at` is at `link`. The receive page takes
 * a code (anything but a link's 43-character secret) out of its address as
 * it opens, so /p2p#ABCD-1234 is soon /p2p, and that's the same page.
 */
function isAt(at, link) {
    if (at === link || !at) return at === link;
    const opened = new URL(link);
    const said = new URL(at);
    const clears = opened.pathname === '/p2p' && opened.hash !== '' && !/^#[A-Za-z0-9_-]{43}$/.test(opened.hash);
    return clears && said.origin === opened.origin && said.pathname === '/p2p' && said.search === '' && said.hash === '';
}

/** The page's own location, asked of the page, or null if it doesn't answer in 10 s. */
function askWhere(page) {
    return Promise.race([page.evaluate(() => location.href), new Promise((resolve) => setTimeout(resolve, 10_000, null))]);
}

const capitalised = (text) => text[0].toUpperCase() + text.slice(1);

/**
 * From now on, Playwright never hears that this page's navigations committed or
 * loaded, as now and then on CI's runner, while Firefox and the page go on as
 * ever. Playwright hears that a navigation starts, and its requests, so its
 * frame waits for the navigation for good. Firefox only, for openReceivePage()'s
 * loseNavigation: it reaches into Playwright's own objects in this process (as
 * of Playwright 1.65), and says so if they've changed.
 * @param {import('@playwright/test').Page} page
 */
function loseNavigations(page) {
    const lost = ['Page.navigationCommitted', 'Page.eventFired'];
    const listeners = page._connection.toImpl?.(page)?.delegate?._eventListeners?.filter((l) => lost.includes(l.eventName));
    if (listeners?.length !== lost.length) throw new Error("Can't reach Playwright's own Firefox page to lose its navigation: has Playwright changed?");
    for (const { emitter, eventName, handler } of listeners) emitter.removeListener(eventName, handler);
}

/**
 * Drop files and folders from disk onto a part of the page, as a person drags
 * them from a folder. In Chromium it's the browser's own drag, through the
 * DevTools protocol, so each item has the entry a real drop gives it, a
 * folder's included. Playwright can't drag from disk in Firefox or WebKit, so
 * there the files are picked with a file input of the test's own, which goes
 * once they're dropped, and dropped by script: each still has the browser's
 * own file entry, but a folder can't be dropped that way.
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').Locator} target
 * @param {string[]} paths
 */
export async function dropFromDisk(page, target, paths) {
    const browserName = page.context().browser().browserType().name();
    if (browserName === 'chromium') {
        await target.scrollIntoViewIfNeeded();
        const box = await target.boundingBox();
        const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const data = { items: [], files: paths, dragOperationsMask: 1 };
        const cdp = await page.context().newCDPSession(page);
        try {
            for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, ...at, data });
        } finally {
            await cdp.detach();
        }
        return;
    }
    const folder = paths.find((p) => fs.statSync(p).isDirectory());
    if (folder) throw new Error(`A test can't drop a folder in ${browserName}: ${folder}`);
    const input = await page.evaluateHandle(() => {
        const picker = document.createElement('input');
        picker.type = 'file';
        picker.multiple = true;
        picker.hidden = true;
        document.body.append(picker);
        return picker;
    });
    await input.asElement().setInputFiles(paths);
    const dataTransfer = await page.evaluateHandle((picker) => {
        const dt = new DataTransfer();
        for (const file of picker.files) dt.items.add(file);
        picker.remove();
        return dt;
    }, input);
    for (const type of ['dragenter', 'dragover', 'drop']) await target.dispatchEvent(type, { dataTransfer });
}

/** A direct transfer's link: the server's /p2p, then # and a 32-byte secret in URL-safe base64. */
export const DIRECT_LINK = /^https?:\/\/[^/]+\/p2p#[A-Za-z0-9_-]{43}$/;

/**
 * Start a direct transfer from the home page, and return the code and link it
 * gives. The page has to stay open until the receiver has everything.
 * @param {import('@playwright/test').Page} page
 * @param {({ name: string, mimeType: string, buffer: Buffer } | string)[]} files - Each made up, or a file on disk by its path (over 50 MB, Playwright takes only a path).
 * @param {{ code?: boolean }} [opts] - With `code: false`, expect no code: none free, or codes off.
 */
export async function sendDirectFromHomePage(page, files, { code = true } = {}) {
    // The names only ever go to the other browser.
    secretsOf(page).addFiles(files.map((f) => (typeof f === 'string' ? { name: path.basename(f) } : f)));
    await page.goto('/');
    // The security note changes once the page has the server's settings.
    await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
    await page.locator('#modeP2P').click();
    await expect(page.locator('#p2pInfo')).toBeVisible();

    await page.locator('#fileInput').setInputFiles(files);
    await page.locator('#startBtn').click();

    await expect(page.locator('#p2pWaitCard')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#p2pLink')).toHaveValue(DIRECT_LINK);
    const link = await page.locator('#p2pLink').inputValue();
    secretsOf(page).addLink(link);
    if (!code) {
        await expect(page.locator('#p2pCode')).toBeHidden();
        return { code: null, link };
    }
    await expect(page.locator('#p2pCode')).toHaveText(/^[A-HJ-NP-Z]{4}-\d{4}$/);
    const shown = await page.locator('#p2pCode').innerText();
    secretsOf(page).addCode(shown);
    return { code: shown, link };
}

/**
 * The code the sending page shows now, once it has changed from `before`
 * (a wrong code spends it), noted as a secret.
 * @param {import('@playwright/test').Page} page
 * @param {string} before
 */
export async function nextCode(page, before) {
    await expect(page.locator('#p2pCode')).not.toHaveText(before, { timeout: 15_000 });
    await expect(page.locator('#p2pCode')).toHaveText(/^[A-HJ-NP-Z]{4}-\d{4}$/);
    const code = await page.locator('#p2pCode').innerText();
    secretsOf(page).addCode(code);
    return code;
}

/**
 * As the receiver, open a direct transfer's link: its page says "Ready to
 * Connect" and connects only once Connect is clicked, which this does unless
 * `connect: false`.
 * @param {import('@playwright/test').Page} page
 * @param {string} link
 * @param {{ connect?: boolean, loseNavigation?: boolean }} [opts]
 */
export async function openDirectLink(page, link, { connect = true, loseNavigation } = {}) {
    await openReceivePage(page, link, { loseNavigation });
    await expect(page.locator('#title')).toHaveText(/ready to connect/i);
    if (!connect) return;
    await page.locator('#connect-button').click();
}

/**
 * Type into the sharing code's boxes key by key, as a person does: its eighth
 * character sends it, with no Go to press. A key doesn't wait for a
 * navigation it starts, so one Playwright never hears commit can't hold it.
 * @param {import('@playwright/test').Page} page
 * @param {string} text - As it's shown (ABCD-1234): the dash is passed over.
 */
export async function typeIntoCodeBoxes(page, text) {
    await page.locator('#codeInput').pressSequentially(text);
}

/**
 * Paste `text` into a field: the paste event a browser fires, carrying it.
 * (Firefox gives an event made by script its own, empty, clipboardData, so
 * the text is put on the event itself.)
 * @param {import('@playwright/test').Locator} field
 * @param {string} text
 */
export async function pasteInto(field, text) {
    await field.focus();
    await field.evaluate((el, pasted) => {
        const data = new DataTransfer();
        data.setData('text/plain', pasted);
        const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: data });
        el.dispatchEvent(event);
    }, text);
}

/**
 * As the receiver, open the home page and type the code, and wait until the
 * page is at the receive page, whether or not Playwright hears either
 * navigation (openReceivePage(), receiverReaches()). The code goes after the #
 * (/p2p#ABCD-1234), and the receive page takes it out of the address at once,
 * so it's waited for at /p2p.
 * @param {import('@playwright/test').Page} page
 * @param {string} baseUrl
 * @param {string} code
 * @param {{ loseNavigation?: boolean }} [opts]
 */
export async function typeTheCode(page, baseUrl, code, { loseNavigation } = {}) {
    await openReceivePage(page, new URL('/', baseUrl).href, { loseNavigation, what: 'the home page' });
    await typeIntoCodeBoxes(page, code);
    await receiverReaches(page, new URL('/p2p', baseUrl).href);
}

/**
 * Errors and warnings logged, and errors thrown and not caught, for describePeers():
 * by page, or by context for its service workers.
 */
const consoleLogs = new WeakMap();
const keepLog = (key, line) => {
    if (!consoleLogs.has(key)) consoleLogs.set(key, []);
    consoleLogs.get(key).push(line);
};

/**
 * Keep a record of every RTCPeerConnection in a context: the ICE servers it had,
 * as the browser reports them, the candidates it found and was given, any ICE
 * errors, how its states and data channels changed, its ICE restarts, and which
 * kinds of message each data channel sent and received, with how many bytes it
 * sent (the kind and the size only, never what's in them).
 * Also keep the console errors and warnings of its pages and service workers,
 * and any error they threw and didn't catch. Read the record with
 * peerConnections(), or ask describePeers().
 *
 * With `dropMdnsNames`, candidates the other peer gives under an mDNS name
 * (<uuid>.local) are noted as dropped and never reach the browser, whether they
 * come one at a time or in a session description. It's for WebKit, which hides
 * its own addresses behind those names and can't be told not to: given one, it
 * looks the name up with the system's resolver, and on Linux that adds the
 * network's search domain and asks the network's DNS server. It can't use them
 * anyway, so its peers connect by the tests' own STUN server, as without this.
 * @param {import('@playwright/test').BrowserContext} context
 * @param {{ dropMdnsNames?: boolean }} [options]
 */
export async function recordPeerConnections(context, { dropMdnsNames = false } = {}) {
    context.on('console', (msg) => {
        if (msg.type() !== 'error' && msg.type() !== 'warning') return;
        keepLog(msg.page() ?? context, `${msg.type()}: ${msg.text()}`);
    });
    context.on('weberror', (webError) => {
        keepLog(webError.page() ?? context, `uncaught: ${webError.error().message}`);
    });
    await context.addInitScript((dropMdns) => {
        const Native = window.RTCPeerConnection;
        if (!Native) return;
        const all = [];
        Object.defineProperty(window, '__peerConnections', { value: all });
        // The peer connections themselves, for a test that closes one (livePeerConnections()).
        const live = [];
        Object.defineProperty(window, '__livePeerConnections', { value: live });
        // "candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> ..."
        const parse = (sdp) => {
            const [, , protocol, , address, port, , type] = sdp.split(' ');
            return { type, protocol: protocol?.toLowerCase(), address, port: Number(port) };
        };
        const isMdnsName = (candidate) => /\.local\.?$/i.test(candidate.address ?? '');
        // What kind a data channel message is: binary, as every record of the
        // secure channel is (sealed, so nothing more can be told of it), or not.
        const kindOf = (data) => (data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? 'binary' : typeof data);
        const watch = (channel, note, record) => {
            for (const event of ['open', 'close', 'error']) {
                channel.addEventListener(event, () => note(`data channel ${channel.label} ${event}`));
            }
            const messages = { label: channel.label, sent: [], received: [], bytesSent: 0 };
            record.channels.push(messages);
            channel.addEventListener('message', (e) => messages.received.push(kindOf(e.data)));
            const send = channel.send.bind(channel);
            channel.send = (data) => {
                messages.sent.push(kindOf(data));
                messages.bytesSent += data?.byteLength ?? data?.size ?? String(data).length;
                return send(data);
            };
        };
        window.RTCPeerConnection = class extends Native {
            #record = {
                started: false,
                iceServers: [],
                candidates: [],
                remoteCandidates: [],
                errors: [],
                events: [],
                channels: [],
                restarts: 0,
            };
            #note;

            constructor(...args) {
                super(...args);
                const record = this.#record;
                all.push(record);
                live.push(this);
                const born = performance.now();
                const note = (what) => record.events.push(`${Math.round(performance.now() - born)} ms ${what}`);
                this.#note = note;
                const states = {
                    signalingstatechange: ['signaling', 'signalingState'],
                    icegatheringstatechange: ['ICE gathering', 'iceGatheringState'],
                    iceconnectionstatechange: ['ICE', 'iceConnectionState'],
                    connectionstatechange: ['connection', 'connectionState'],
                };
                for (const [event, [name, state]] of Object.entries(states)) {
                    this.addEventListener(event, () => note(`${name} ${this[state]}`));
                }
                this.addEventListener('icecandidate', (e) => {
                    if (e.candidate?.candidate) record.candidates.push(parse(e.candidate.candidate));
                });
                this.addEventListener('icecandidateerror', (e) => {
                    record.errors.push(`${e.errorCode} ${e.errorText} (${e.url})`);
                });
                this.addEventListener('datachannel', (e) => watch(e.channel, note, record));
            }

            // An ICE restart, as recovery's first tier makes them.
            restartIce() {
                this.#record.restarts += 1;
                this.#note('ICE restart');
                return super.restartIce();
            }

            createDataChannel(...args) {
                const channel = super.createDataChannel(...args);
                watch(channel, this.#note, this.#record);
                return channel;
            }

            // A peer connection only contacts ICE servers once it gathers candidates,
            // which starts here. One that never gets this far contacts nothing.
            setLocalDescription(...args) {
                if (!this.#record.started) {
                    this.#record.started = true;
                    this.#record.iceServers = this.getConfiguration().iceServers ?? [];
                }
                return super.setLocalDescription(...args);
            }

            // The other peer's candidates, one at a time. With dropMdns, one under an
            // mDNS name is noted and goes no further, as if it had been added.
            addIceCandidate(candidate, ...rest) {
                if (candidate?.candidate) {
                    const given = parse(candidate.candidate);
                    if (dropMdns && isMdnsName(given)) {
                        this.#record.remoteCandidates.push({ ...given, dropped: true });
                        if (typeof rest[0] === 'function') rest[0]();
                        return Promise.resolve();
                    }
                    this.#record.remoteCandidates.push(given);
                }
                return super.addIceCandidate(candidate, ...rest);
            }

            // The other peer's candidates can also come in its session description.
            setRemoteDescription(description, ...rest) {
                const lines = description?.sdp?.split(/\r?\n/);
                if (!lines) return super.setRemoteDescription(description, ...rest);
                const kept = [];
                for (const line of lines) {
                    if (line.startsWith('a=candidate:')) {
                        const given = parse(line.slice(2));
                        if (dropMdns && isMdnsName(given)) {
                            this.#record.remoteCandidates.push({ ...given, dropped: true });
                            continue;
                        }
                        this.#record.remoteCandidates.push(given);
                    }
                    kept.push(line);
                }
                if (kept.length === lines.length) return super.setRemoteDescription(description, ...rest);
                return super.setRemoteDescription({ type: description.type, sdp: kept.join('\r\n') }, ...rest);
            }
        };
    }, dropMdnsNames);
}

/**
 * @typedef {{ type: string, protocol: string, address: string, port: number, dropped?: boolean }} Candidate
 * @typedef {{ label: string, sent: string[], received: string[], bytesSent: number }} ChannelMessages
 * @typedef {{
 *   started: boolean, iceServers: RTCIceServer[], candidates: Candidate[],
 *   remoteCandidates: Candidate[], errors: string[], events: string[], channels: ChannelMessages[], restarts: number,
 * }} PeerConnectionRecord
 */

/**
 * The peer connections recorded on a page by recordPeerConnections() that
 * started gathering candidates, or null if the page has no RTCPeerConnection.
 * @returns {Promise<PeerConnectionRecord[] | null>}
 */
export const peerConnections = async (page) => (await allPeerConnections(page))?.filter((pc) => pc.started) ?? null;

/** @returns {Promise<PeerConnectionRecord[] | null>} */
const allPeerConnections = (page) => page.evaluate(() => /** @type {any} */ (window).__peerConnections ?? null);

/**
 * What two pages' peers did, as far as each page can tell, for a failed direct
 * transfer test's message: what the page says, what each peer connection found
 * and was given, how its states changed, what its data channels carried, and the
 * console errors of the page and its service workers.
 * @param {Record<string, import('@playwright/test').Page>} pages - Each page, by what to call it.
 */
export async function describePeers(pages) {
    const lines = [];
    const where = (c) => (c.address?.endsWith('.local') ? 'an mDNS name' : c.address);
    const list = (candidates) => {
        const counts = new Map();
        for (const c of candidates) {
            const key = `${c.type} ${c.protocol} ${where(c)}${c.dropped ? ' (dropped)' : ''}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return [...counts].map(([key, n]) => (n > 1 ? `${key} (×${n})` : key)).join(', ') || 'none';
    };
    // Runs of the same kind of message, in order, with the file data counted
    // apart: "hello, meta, chunk ×46, end (and 229 binary)".
    const runs = (kinds) => {
        const out = [];
        for (const kind of kinds.filter((k) => k !== 'binary')) {
            const last = out.at(-1);
            if (last?.kind === kind) last.n++;
            else out.push({ kind, n: 1 });
        }
        const text = out.map(({ kind, n }) => (n > 1 ? `${kind} ×${n}` : kind)).join(', ') || 'nothing';
        const binary = kinds.length - kinds.filter((k) => k !== 'binary').length;
        return binary ? `${text} (and ${binary} binary)` : text;
    };
    for (const [name, page] of Object.entries(pages)) {
        try {
            lines.push(`${name}, at ${new URL(page.url()).pathname}:`);
            // Each card's heading and the line under it, including cards a later step hid.
            const cards = await page.evaluate(() => [...document.querySelectorAll('.card h5')].map((h) => ({
                text: [h, h.nextElementSibling].map((el) => el?.textContent.trim()).filter(Boolean).join(' / '),
                shown: h.checkVisibility(),
            })));
            const quote = (list) => list.map((c) => `"${c.text}"`).join(', ') || 'nothing';
            lines.push(`  the page says: ${quote(cards.filter((c) => c.shown))}`);
            lines.push(`  and in hidden cards: ${quote(cards.filter((c) => !c.shown))}`);
            const pcs = await allPeerConnections(page);
            if (!pcs) lines.push('  it has no RTCPeerConnection');
            for (const [i, pc] of (pcs ?? []).entries()) {
                if (!pc.started) {
                    lines.push(`  peer connection ${i + 1}: never started gathering candidates`);
                    continue;
                }
                const servers = pc.iceServers.flatMap((s) => [s.urls].flat()).join(', ') || 'none';
                lines.push(`  peer connection ${i + 1}, with ICE servers: ${servers}`);
                lines.push(`    its candidates: ${list(pc.candidates)}`);
                lines.push(`    the other peer's candidates: ${list(pc.remoteCandidates)}`);
                if (pc.errors.length) lines.push(`    ICE errors: ${pc.errors.join('; ')}`);
                lines.push(`    what happened: ${pc.events.join(', ') || 'nothing'}`);
                for (const ch of pc.channels) {
                    lines.push(`    data channel ${ch.label} sent: ${runs(ch.sent)}; received: ${runs(ch.received)}`);
                }
            }
            const logged = consoleLogs.get(page) ?? [];
            if (logged.length) lines.push(`  console: ${logged.slice(-10).join(' | ')}`);
            const workers = consoleLogs.get(page.context()) ?? [];
            if (workers.length) lines.push(`  its service workers' console: ${workers.slice(-10).join(' | ')}`);
        } catch (err) {
            lines.push(`  (couldn't look: ${err.message.split('\n')[0]})`);
        }
    }
    return lines.join('\n');
}

/**
 * Each status card's colour, by its title: blue for work going on, yellow for
 * a warning (paused, reconnecting, stalled), red for an error, green for
 * success, grey for an end by someone's choice (cancelled, declined, a
 * deleted upload). Every page's cards follow it.
 */
export const TONE_OF_TITLE = Object.freeze({
    'Uploading…': 'primary',
    'Upload Paused': 'warning',
    'Upload Failed': 'danger',
    'Upload Complete': 'success',
    'Upload Deleted': 'secondary',
    'Starting Transfer…': 'primary',
    'Connecting…': 'primary',
    'Sending…': 'primary',
    'Receiving…': 'primary',
    'Transfer Paused': 'warning',
    'Reconnecting…': 'warning',
    'Transfer Failed': 'danger',
    'Transfer Complete': 'success',
    'Transfer Cancelled': 'secondary',
    'Transfer Declined': 'secondary',
    'Transfer Handed Over': 'success',
    'Transfer Too Large': 'danger',
    'Transfer Link Invalid': 'danger',
    'Downloading…': 'primary',
    'Download Failed': 'danger',
    'Download Complete': 'success',
    'Download Started': 'success',
    'Download Handed Over': 'success',
    'Download Too Large': 'danger',
    'Download Link Invalid': 'danger',
    'Download Key Missing': 'danger',
    'Download Key Wrong': 'danger',
    'Download Not Encrypted': 'danger',
});

const TONES = ['primary', 'warning', 'danger', 'success', 'secondary'];

/**
 * A status card is in one colour: its border, and its icon's. The page's
 * cards: the receive and download pages' #status-card with #icon-container;
 * the home page's #progressCard with #progressIcon, and #shareCard with
 * #shareIcon.
 * @param {import('@playwright/test').Locator} card
 * @param {import('@playwright/test').Locator} icon
 * @param {'primary' | 'warning' | 'danger' | 'success' | 'secondary'} tone
 * @param {string} [why]
 */
export async function expectTone(card, icon, tone, why = '') {
    const borders = () => card.evaluate((el) => [...el.classList].filter((c) => /^border-(primary|warning|danger|success|secondary)$/.test(c)));
    await expect.poll(borders, { message: `${why} the card's border` }).toEqual([`border-${tone}`]);
    // The icon's tone is on it or its container; text-body-secondary is grey too.
    const tones = () => icon.evaluate((el) => {
        const all = [el, ...el.querySelectorAll('*')].flatMap((node) => [...node.classList]);
        return [...new Set(all.map((c) => (c === 'text-body-secondary' ? 'text-secondary' : c)).filter((c) => /^text-(primary|warning|danger|success|secondary)$/.test(c)))];
    });
    await expect.poll(tones, { message: `${why} the icon's colour` }).toEqual([`text-${tone}`]);
    expect(TONES).toContain(tone);
}

/** The colour a status card's title should have it in; it throws for a title no colour is pinned for. */
export function toneOf(title) {
    const tone = TONE_OF_TITLE[title];
    if (!tone) throw new Error(`No colour is pinned for a card titled "${title}": add it to TONE_OF_TITLE.`);
    return tone;
}

/**
 * Every object URL the context's pages make and let go, as `{ made, revoked }`
 * lists of blob: addresses, kept here in the test so a page that's gone has
 * still told it. What the pages copy, in `copied`. And every status title the
 * pages show, in `titles`, in order.
 * @param {import('@playwright/test').BrowserContext} context
 */
export async function watchPages(context) {
    const seen = { made: [], revoked: [], copied: [], titles: [] };
    await context.exposeBinding('__seen', (_, kind, value) => seen[kind].push(value));
    await context.addInitScript(() => {
        const create = URL.createObjectURL.bind(URL);
        const revoke = URL.revokeObjectURL.bind(URL);
        URL.createObjectURL = (object) => {
            const url = create(object);
            window.__seen('made', url);
            return url;
        };
        URL.revokeObjectURL = (url) => {
            window.__seen('revoked', url);
            revoke(url);
        };
        const exec = document.execCommand.bind(document);
        document.execCommand = (command, ...rest) => {
            if (command === 'copy') window.__seen('copied', document.activeElement?.value ?? String(getSelection()));
            return exec(command, ...rest);
        };
        // The receive page's #title, and the download page's #status-title, each time it changes.
        document.addEventListener('DOMContentLoaded', () => {
            const title = document.getElementById('title') ?? document.getElementById('status-title');
            if (!title) return;
            // The page's own script has run by now: what it shows first, then each change.
            let last = title.textContent;
            window.__seen('titles', last);
            new MutationObserver(() => {
                if (title.textContent === last) return;
                last = title.textContent;
                window.__seen('titles', last);
            }).observe(title, { childList: true, characterData: true, subtree: true });
        });
    });
    return seen;
}

/**
 * The page's client made with a lower receive limit, `limit` bytes, as an
 * integrator may: core's insecureReceiveLimit, added where page-common.js
 * makes the client.
 */
export async function lowerReceiveLimit(context, limit) {
    await context.route('**/js/page-common.js', async (route) => {
        const res = await route.fetch();
        const source = await res.text();
        const made = "allowInsecure: location.protocol === 'http:'";
        if (!source.includes(made)) throw new Error("page-common.js doesn't make its client as this test expects.");
        await route.fulfill({ response: res, body: source.replace(made, `${made}, insecureReceiveLimit: ${limit}`) });
    });
}

/** On a phone, `message`'s "1 GB." is on one line: at 393 px, where it would break there, and at 320 px. */
export async function expectSizeOnOneLine(message) {
    const page = message.page();
    const { width, height } = page.viewportSize();
    for (const narrow of [393, 320]) {
        await page.setViewportSize({ width: narrow, height });
        const tops = await message.evaluate((el) => {
            const text = el.firstChild;
            const at = text.data.search(/1\sGB\./);
            return [at, at + 2, at + 4].map((i) => {
                const range = document.createRange();
                range.setStart(text, i);
                range.setEnd(text, i + 1);
                return Math.round(range.getBoundingClientRect().top);
            });
        });
        expect(tops, `the lines "1", "G" and "." are on, at ${narrow} px`).toEqual([tops[0], tops[0], tops[0]]);
    }
    await page.setViewportSize({ width, height });
}
