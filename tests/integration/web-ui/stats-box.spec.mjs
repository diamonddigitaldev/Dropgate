// The stats box in the bottom of a transfer's card: its speed, its ETA and how
// it's encrypted. Its sums are core's own tests' (transfer-stats.test.ts);
// here is what the pages do with it.
//
// - It comes out a second after a transfer starts moving, on an upload, a
//   download, a ZIP and both sides of a direct transfer. A shorter one never
//   shows it. It stays while the transfer is paused or reconnecting, and goes
//   in the same step that says how the last one ended.
// - The card glides to stay in the middle of the page as the box comes out and
//   goes, everything in it as one. A file downloaded from a list moves nothing,
//   so the next file's button doesn't leave a click.
// - Its lines meet the card's outline, in every status colour.
// - A download or an upload that loses its connection says "Reconnecting…" and
//   how long is left, then goes back to how far it has got.
// - The line under each card's title says how far it has got, rounded down:
//   "64% complete.", or "64% Complete · File 2 of 3".
//
// A download's bytes are let through by the test (holdDownloads()), so it's as
// long as the test needs, whatever the machine.
import { ACCOUNTS_ON, newAccount, openHome, signInFromCorner } from '../helpers/accounts.mjs';
import { expectContrast } from '../helpers/contrast.mjs';
import { expectEvenSpace } from '../helpers/even-space.mjs';
import { madeUpFile } from '../helpers/files.mjs';
import { uploadWithCore } from '../helpers/hosted.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, test } from '../helpers/test.mjs';
import { expectTone, openDirectLink, openLink, sendDirectFromHomePage, slowWrites, statsBoxOut } from '../helpers/webui.mjs';

const MiB = 1024 * 1024;
const SPEED = /^\d+(\.\d)? (B|KB|MB|GB)\/s$/;
// With its day, when the test runs just before midnight.
const ETA = /^([A-Z][a-z]{2} )?\d{2}:\d{2}$/;
const DASH = '–Not known';

// Progress comes a chunk at a time, so the server's are its smallest, 64 KiB.
// Some tests download an upload twice, and a server allows one unless told more.
const SERVER = { UPLOAD_CHUNK_SIZE_BYTES: '65536', UPLOAD_MAX_FILE_DOWNLOADS: '5' };
/** Enough for one whole chunk and what comes before it, and not for two. */
const ONE_CHUNK = 100 * 1024;

test.use({ serverRequestBodies: false, serverEnv: SERVER });

const box = (page) => page.locator('#stats-box');
const out = (page) => expect(box(page)).toBeVisible({ timeout: 15_000 });
const away = (page) => expect(box(page)).toBeHidden();

/** Every tile, as it reads: its label, then its value. */
const tiles = (page) => box(page).locator('.stats > div').evaluateAll((all) => all.map((tile) => [
    tile.querySelector('dt').textContent, tile.querySelector('dd > span:last-child').textContent,
]));

/** The box is out, and says this encryption, with this icon in this colour. */
async function expectEncryption(page, text, icon, tone) {
    await expect(page.locator('#stats-encryption')).toHaveText(text);
    await expect(page.locator('#stats-encryption-icon')).toHaveText(icon);
    await expect(page.locator('#stats-encryption-icon')).toHaveClass(new RegExp(`\\b${tone}\\b`));
}

/**
 * Holds every answer with an upload's bytes on this page, in `window.answers`
 * in the order they came: `let(n, bytes)` lets that many through the nth, or
 * all it has, and `drop(n)` breaks it off, as a connection does. `refuse(true)`
 * has every new request for bytes fail as a server that can't be reached does.
 */
async function holdDownloads(page) {
    await page.addInitScript(() => {
        const realFetch = window.fetch;
        window.answers = [];
        window.refusing = false;
        window.fetch = async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input), location.href);
            const bytes = url.pathname.endsWith('/content');
            if (bytes && window.refusing) throw new TypeError('network error');
            const res = await realFetch(input, init);
            if (!bytes || !res.ok || !res.body) return res;
            const answer = { budget: 0, dropped: false, wake: () => { } };
            window.answers.push(answer);
            const reader = res.body.getReader();
            let kept = null;
            return new Response(new ReadableStream({
                async pull(controller) {
                    while (answer.budget <= 0 && !answer.dropped) await new Promise((resolve) => { answer.wake = resolve; });
                    if (answer.dropped) {
                        void reader.cancel();
                        controller.error(new TypeError('network error'));
                        return;
                    }
                    if (!kept) {
                        const { done, value } = await reader.read();
                        if (done) {
                            controller.close();
                            return;
                        }
                        kept = value;
                    }
                    const part = kept.subarray(0, answer.budget);
                    kept = part.length < kept.length ? kept.subarray(part.length) : null;
                    answer.budget -= part.length;
                    controller.enqueue(part);
                },
            }), { status: res.status, statusText: res.statusText, headers: res.headers });
        };
    });
    return {
        count: () => page.evaluate(() => window.answers.length),
        let: (n, bytes = Infinity) => page.evaluate(([i, more]) => {
            const answer = window.answers[i];
            answer.budget += more ?? Infinity;
            answer.wake();
        }, [n, bytes === Infinity ? null : bytes]),
        drop: (n) => page.evaluate((i) => {
            const answer = window.answers[i];
            answer.dropped = true;
            answer.wake();
        }, n),
        refuse: (on) => page.evaluate((value) => { window.refusing = value; }, on),
    };
}

/** Lets `bytes` through the nth answer every 100 ms until the returned function is called. */
function trickleThrough(held, n, bytes) {
    let on = true;
    const going = (async () => {
        while (on) {
            await held.let(n, bytes).catch(() => { on = false; });
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    })();
    return async () => {
        on = false;
        await going;
    };
}

/** Opens the page of an upload made by core, with its bytes held. */
async function openHeld(page, server, files, { encrypt = true, origin } = {}) {
    secretsOf(page).addFiles(files, { storedByServer: !encrypt });
    const { link } = await uploadWithCore(server, files, { encrypt, maxDownloads: 5 });
    secretsOf(page).addLink(link);
    const held = await holdDownloads(page);
    const at = origin ? link.replace(new URL(link).origin, origin) : link;
    if (origin) await page.goto(at);
    else await openLink(page, at);
    return { ...held, link: at };
}

/** Starts the one file's download, with a little let through at a time. */
async function startHeld(page, held) {
    await page.locator('#download-button').click();
    await expect.poll(held.count, { message: 'the answer with its bytes' }).toBe(1);
    return trickleThrough(held, 0, 64 * 1024);
}

/** Lets the rest of every answer through, now and as each comes. */
const letAll = (page) => page.evaluate(() => {
    const go = () => {
        for (const answer of window.answers) {
            answer.budget = Infinity;
            answer.wake();
        }
    };
    window.refusing = false;
    go();
    setInterval(go, 50);
});

/** Lets an upload's first `through` chunks go a little apart, and holds the rest until `release()`. */
async function holdChunks(page, through) {
    let sent = 0;
    const waiting = [];
    let open = false;
    await page.route('**/api/v4/upload/chunks/*', (route) => {
        sent += 1;
        if (open) return route.continue();
        if (sent <= through) return new Promise((resolve) => { setTimeout(() => resolve(route.continue().catch(() => { })), 100); });
        return new Promise((resolve) => { waiting.push(() => resolve(route.continue().catch(() => { }))); });
    });
    return {
        sent: () => sent,
        release: () => {
            open = true;
            for (const go of waiting.splice(0)) go();
        },
    };
}

async function startUpload(page, file) {
    secretsOf(page).addFiles([file], { storedByServer: false });
    await expect(page.locator('#securityText')).toHaveText(/^End-to-end encrypted\./);
    await page.locator('#fileInput').setInputFiles([file]);
    await page.locator('#startBtn').click();
}

/** Nothing of the box is left in how the page is laid out. */
const expectLetGo = (page) => expect.poll(() => page.locator('main').evaluate((main) => ({
    held: ['--stats-hold', '--stats-keep'].map((name) => main.style.getPropertyValue(name)),
    states: [...main.classList].filter((name) => ['stats-open', 'stats-still', 'stats-up'].includes(name)),
})), { timeout: 2_000 }).toEqual({ held: ['', ''], states: [] });

/** The page's content is in the middle of the room it has, or from the top of it when there isn't enough. */
async function expectCentred(page, what) {
    await expect(async () => {
        const { above, below } = await page.evaluate(() => {
            const main = document.querySelector('main').getBoundingClientRect();
            const content = document.querySelector('main .container-main').getBoundingClientRect();
            const card = document.getElementById('stats-box').parentElement.getBoundingClientRect();
            return { above: content.top - main.top, below: main.bottom - Math.max(content.bottom, card.bottom) };
        });
        expect(Math.abs(above - below), `${what}: ${above}px above, ${below}px below`).toBeLessThan(1);
    }).toPass({ timeout: 2_000 });
}

/**
 * Notes, at every frame from now, how far out the box is, the card's title and
 * where `watched` are, for frames() to give.
 */
async function watchFrames(page, watched = {}) {
    await page.evaluate((selectors) => {
        window.frames_ = [];
        const step = () => {
            const el = document.getElementById('stats-box');
            const card = el.parentElement;
            const tops = {};
            for (const [name, selector] of Object.entries(selectors)) {
                const found = document.querySelector(selector);
                tops[name] = found?.getClientRects().length ? found.getBoundingClientRect().top : null;
            }
            window.frames_.push({
                at: performance.now(),
                height: el.getBoundingClientRect().height,
                open: document.querySelector('main').classList.contains('stats-open'),
                title: card.querySelector('h2, h5').textContent,
                card: card.getBoundingClientRect().height,
                wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                scrolled: window.scrollY,
                tops,
            });
            requestAnimationFrame(step);
        };
        step();
    }, watched);
}
const frames = (page) => page.evaluate(() => window.frames_);

test.describe('a download', () => {
    test('has the box out a second after its bytes start, with its speed, ETA and encryption, and away in the step that says it is complete', async ({ page, server }) => {
        const held = await openHeld(page, server, [madeUpFile('Counted é.bin', 30 * MiB, 901)]);
        await expect(page.locator('#download-button')).toBeVisible();
        await away(page);
        expect(await page.locator('main').innerText(), 'no notes under the card').not.toMatch(/manual download|decrypts/i);

        await watchFrames(page, { title: '#status-title', bar: '#progress-bar' });
        await page.locator('#download-button').click();
        await expect.poll(held.count, { message: 'the answer with its bytes' }).toBe(1);
        // Nothing has come yet, for longer than the box waits.
        await page.waitForTimeout(1_500);
        await away(page);

        const stop = trickleThrough(held, 0, 64 * 1024);
        await out(page);
        await expect.poll(() => tiles(page)).toEqual([
            ['Download Speed', expect.stringMatching(SPEED)], ['ETA', expect.stringMatching(ETA)], ['Encryption', 'End-to-End'],
        ]);
        await expectEncryption(page, 'End-to-End', 'lock', 'good');
        await expect(page.locator('#file-encryption')).toHaveText('End-to-End Encrypted');
        await expectTone(page.locator('#status-card'), page.locator('#icon-container'), 'primary', 'downloading:');
        await expectEvenSpace(page.locator('#status-card'), 'downloading, with the box out');
        await expect(page.locator('#status-title')).toHaveText('Downloading…');
        await expect(page.locator('#status-message')).toHaveText(/^\d+% complete\.$/);
        // Rounded down, on the page and on its tab: 57.6% is 57%.
        await stop();
        const far = () => page.locator('#progress-bar').evaluate((el) => parseFloat(el.style.width));
        await expect.poll(async () => {
            const part = await far() % 1;
            if (part < 0.6) await held.let(0, 64 * 1024);
            return part;
        }, { message: 'how far past a whole percent it is' }).toBeGreaterThanOrEqual(0.6);
        const whole = Math.floor(await far());
        await expect(page.locator('#status-message')).toHaveText(`${whole}% complete.`);
        await expect(page).toHaveTitle(new RegExp(`^${whole}% · `));

        // Every icon in the card is one glyph of the font, not its name in letters.
        const wide = await page.locator('#status-card .material-icons-round:visible').evaluateAll((all) => all
            .filter((icon) => {
                const range = document.createRange();
                range.selectNodeContents(icon);
                return range.getBoundingClientRect().width > parseFloat(getComputedStyle(icon).fontSize) * 1.1;
            }).map((icon) => icon.textContent));
        expect(wide, "icons the page's font hasn't got").toEqual([]);

        await stop();
        const values = await tiles(page);
        await held.let(0);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
        await away(page);
        expect((await tiles(page))[2]).toEqual(values[2]);
        const seen = await frames(page);
        expect(seen.filter((f) => f.open && f.title === 'Download Complete'), 'frames with the box still out once it was complete').toEqual([]);
        // It was out for real, and more than a second in.
        expect(seen.some((f) => f.height > 40)).toBe(true);
        const began = seen.find((f) => f.title.startsWith('Downloading')).at;
        expect(seen.find((f) => f.height > 0).at - began, 'ms from the start to the box').toBeGreaterThan(2_400);
        await expectLetGo(page);
    });

    test('that is over within the second never shows it', async ({ page, server }) => {
        await openHeld(page, server, [madeUpFile('Quick é.bin', 20_000, 902)]);
        await expect(page.locator('#download-button')).toBeVisible();
        await watchFrames(page);
        await letAll(page);
        await page.locator('#download-button').click();
        await expect(page.locator('#status-title')).toHaveText('Download Complete');
        await page.waitForTimeout(1_500);
        expect((await frames(page)).filter((f) => f.height > 0 || f.open)).toEqual([]);
    });

    test('that is not encrypted says None, in red', async ({ page, server }) => {
        const held = await openHeld(page, server, [madeUpFile('Open é.bin', 20 * MiB, 903)], { encrypt: false });
        const stop = await startHeld(page, held);
        await out(page);
        await expectEncryption(page, 'None', 'no_encryption', 'bad');
        await stop();
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Complete');
    });

    test('says Reconnecting… and what is left while its connection is gone, twice, and then what it said before', async ({ page, server }) => {
        const held = await openHeld(page, server, [madeUpFile('Dropped é.bin', 30 * MiB, 904)]);
        const card = page.locator('#status-card');
        const title = page.locator('#status-title');
        const message = page.locator('#status-message');
        let stop = await startHeld(page, held);
        await out(page);

        for (let time = 0; time < 2; time++) {
            await expect(page.locator('#stats-speed')).toHaveText(SPEED, { timeout: 15_000 });
            await stop();
            await held.refuse(true);
            await held.drop(time);

            await expect(title).toHaveText('Reconnecting…');
            await expect(message).toHaveText(/^[345]:\d\d left\.$/);
            await expectTone(card, page.locator('#icon-container'), 'warning', 'reconnecting:');
            await expect(page.locator('#icon-container')).toHaveText('sync_problem');
            await expect.poll(() => tiles(page)).toEqual([['Download Speed', DASH], ['ETA', DASH], ['Encryption', 'End-to-End']]);
            await expect(page.locator('#progress-text')).toHaveText(/ \/ 30 MB$/);
            const left = async () => {
                const [, minutes, seconds] = /^(\d):(\d\d) left\.$/.exec(await message.innerText());
                return Number(minutes) * 60 + Number(seconds);
            };
            const before = await left();
            await expect.poll(left, { message: 'the time left counts down', timeout: 10_000 }).toBeLessThan(before - 1);

            await held.refuse(false);
            await expect.poll(held.count, { message: 'the next answer', timeout: 30_000 }).toBe(time + 2);
            await expect(title).toHaveText('Downloading…');
            await expect(message).toHaveText(/^\d+% complete\.$/);
            await expectTone(card, page.locator('#icon-container'), 'primary', 'back again:');
            await expect(page.locator('#icon-container')).toHaveText('download');
            await out(page);
            stop = trickleThrough(held, time + 1, 64 * 1024);
        }
        await expect(page.locator('#stats-speed')).toHaveText(SPEED, { timeout: 15_000 });
        await stop();
        await letAll(page);
        await expect(title).toHaveText('Download Complete', { timeout: 30_000 });
        await expectTone(card, page.locator('#icon-container'), 'success', 'complete:');
        await away(page);
    });

    test('whose first request never gets an answer says Reconnecting…, with no box, and carries on when it does', async ({ page, server }) => {
        const held = await openHeld(page, server, [madeUpFile('Unanswered é.bin', 2 * MiB, 905)]);
        await held.refuse(true);
        await page.locator('#download-button').click();
        await expect(page.locator('#status-title')).toHaveText('Reconnecting…');
        await expect(page.locator('#status-message')).toHaveText(/^\d:\d\d left\.$/);
        await page.waitForTimeout(1_500);
        await away(page);
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
    });

    test('whose upload goes while it reconnects ends as any failure, and Retry starts afresh', async ({ page, server }) => {
        const file = madeUpFile('Gone é.bin', 20 * MiB, 906);
        const held = await openHeld(page, server, [file]);
        const stop = await startHeld(page, held);
        await expect(page.locator('#stats-speed')).toHaveText(SPEED, { timeout: 15_000 });
        await stop();
        // The server says it's gone when the page asks for the rest.
        await page.route('**/content', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found.","code":"NOT_FOUND"}' }));
        await held.drop(0);
        await expect(page.locator('#status-title')).toHaveText('Download Failed', { timeout: 30_000 });
        await expectTone(page.locator('#status-card'), page.locator('#icon-container'), 'danger', 'failed:');
        const said = await page.locator('#status-message').innerText();
        await away(page);
        // Nothing still counts down over it.
        await page.waitForTimeout(1_500);
        await expect(page.locator('#status-message')).toHaveText(said);

        await page.unrouteAll({ behavior: 'ignoreErrors' });
        const before = await held.count();
        await page.locator('#download-button').click();
        await expect.poll(held.count).toBe(before + 1);
        await away(page);
        await held.let(before, ONE_CHUNK);
        await out(page);
        // One report so far: neither is known, and nothing of the old try is left.
        expect((await tiles(page)).slice(0, 2)).toEqual([['Download Speed', DASH], ['ETA', DASH]]);
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
        await away(page);
    });

    test('with no bytes and no error goes to 0 B/s and a dash', async ({ page, server }) => {
        test.setTimeout(2 * 60_000);
        const held = await openHeld(page, server, [madeUpFile('Silent é.bin', 20 * MiB, 907)]);
        const stop = await startHeld(page, held);
        await expect(page.locator('#stats-eta')).toHaveText(ETA, { timeout: 15_000 });
        await stop();
        // It falls at once, and half a minute of nothing is a stop.
        await expect(page.locator('#stats-speed')).toHaveText('0 B/s', { timeout: 45_000 });
        await expect(page.locator('#stats-eta')).toHaveText(DASH);
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
    });
});

test.describe('several files', () => {
    const files = () => [madeUpFile('First é.bin', 20 * MiB, 911), madeUpFile('Second é.bin', 20 * MiB, 912)];
    const row = (page, i) => page.locator(`#file-progress-text-${i}`);

    test('share one box: one reconnecting leaves the other counting, and it goes with the last', async ({ page, server }) => {
        const held = await openHeld(page, server, files());
        await page.locator('#toggle-file-list').click();
        await page.locator('#file-item-0 button').click();
        await expect.poll(held.count).toBe(1);
        const stopFirst = trickleThrough(held, 0, 64 * 1024);
        await out(page);
        await watchFrames(page);
        await page.locator('#file-item-1 button').click();
        await expect.poll(held.count).toBe(2);
        const stopSecond = trickleThrough(held, 1, 64 * 1024);
        await expect(row(page, 1)).toHaveText(/[1-9].* \/ 20 MB$/);
        await expect(box(page)).toHaveCount(1);
        await expect(page.locator('#stats-speed')).toHaveText(SPEED);
        await expect(page.locator('#stats-eta')).toHaveText(ETA, { timeout: 15_000 });

        await stopFirst();
        await held.refuse(true);
        await held.drop(0);
        await expect(row(page, 0)).toHaveText(/^Reconnecting… [345]:\d\d left\.$/);
        await expect(row(page, 0)).toHaveClass(/\btext-warning-emphasis\b/);
        await expect(page.locator('#file-progress-bar-0')).toHaveClass(/\bbg-warning\b/);
        await expect(row(page, 1)).toHaveText(/ \/ 20 MB$/);
        await expect(page.locator('#file-progress-bar-1')).not.toHaveClass(/\bbg-warning\b/);
        // The card itself says nothing of one file's connection.
        await expect(page.locator('#status-title')).toHaveText('Ready to Download');
        await expect(page.locator('#stats-speed')).toHaveText(SPEED);
        // When both end can't be told until it's back.
        await expect(page.locator('#stats-eta')).toHaveText(DASH);

        await held.refuse(false);
        await expect.poll(held.count, { timeout: 30_000 }).toBe(3);
        await expect(row(page, 0)).toHaveText(/ \/ 20 MB$/);
        await expect(row(page, 0)).not.toHaveClass(/\btext-warning-emphasis\b/);
        await expect(page.locator('#file-progress-bar-0')).not.toHaveClass(/\bbg-warning\b/);

        await held.let(2);
        await expect(row(page, 0)).toHaveText('Download complete.', { timeout: 30_000 });
        await expect(box(page)).toBeVisible();
        await expect(page.locator('#stats-eta')).toHaveText(ETA, { timeout: 15_000 });
        expect((await frames(page)).filter((f) => !f.open), 'frames with the box not out while one was still going').toEqual([]);
        await stopSecond();
        await held.let(1);
        await expect(row(page, 1)).toHaveText('Download complete.', { timeout: 30_000 });
        await away(page);
    });

    test('as a ZIP have the same box, and the same Reconnecting…', async ({ page, server }) => {
        const held = await openHeld(page, server, files());
        await page.locator('#download-all-button').click();
        await expect.poll(held.count).toBeGreaterThan(0);
        const message = page.locator('#status-message');
        await expect(page.locator('#status-title')).toHaveText('Downloading…');
        await expect(message).toHaveText(/^Your browser will ask you where to save "dropgate-bundle-[\d-]+\.zip"\.$/);
        const stop = trickleThrough(held, 0, 64 * 1024);
        // Once it's coming, how far it has got.
        await expect(message).toHaveText(/^\d+% complete\.$/);
        await out(page);
        await stop();
        await held.refuse(true);
        await held.drop(0);
        await expect(page.locator('#status-title')).toHaveText('Reconnecting…');
        await expect(page.locator('#status-message')).toHaveText(/^[345]:\d\d left\.$/);
        await expectTone(page.locator('#status-card'), page.locator('#icon-container'), 'warning', 'reconnecting:');
        await held.refuse(false);
        await expect(page.locator('#status-title')).toHaveText('Downloading…', { timeout: 30_000 });
        await expect(message).toHaveText(/^\d+% complete\.$/);
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
        await away(page);
    });
});

test.describe('an upload', () => {
    test.use({ serverEnv: { ...SERVER, UPLOAD_MAX_PAUSE_MINUTES: '30' } });
    const size = 6_000_000;

    test('has the box while it is paused too; Cancel takes it with the card, and the next upload has its own', async ({ page }) => {
        await page.setViewportSize({ width: 375, height: 667 });
        await page.goto('/');
        await away(page);
        const chunks = await holdChunks(page, 60);
        await startUpload(page, madeUpFile('Sent é.bin', size, 921));
        await watchFrames(page, { icon: '#progressIcon', pause: '#pauseStandardUpload', cancel: '#cancelStandardUpload' });
        await out(page);
        await expect.poll(() => tiles(page)).toEqual([
            ['Upload Speed', expect.stringMatching(SPEED)], ['ETA', expect.stringMatching(ETA)], ['Encryption', 'End-to-End'],
        ]);
        // Everything over the box moved up as one as it came out, and only up, to the middle again.
        const before = await frames(page);
        const last = before.at(-1);
        expect(last.height).toBeGreaterThan(40);
        const shown = before.slice(before.findIndex((f) => f.height > 0) - 5);
        for (const name of Object.keys(last.tops)) {
            const moved = shown.map((f) => shown[0].tops[name] - f.tops[name]);
            for (let i = 1; i < shown.length; i++) expect(moved[i] - moved[i - 1], `px ${name} moved up in frame ${i}`).toBeGreaterThan(-0.6);
            for (const [i, f] of shown.entries()) expect(Math.abs(moved[i] - (shown[0].tops.icon - f.tops.icon)), `px ${name} moved from the icon in frame ${i}`).toBeLessThan(0.6);
            expect(Math.abs(moved.at(-1) - last.height / 2), `px ${name} moved from half the box`).toBeLessThan(1);
        }
        await expectCentred(page, 'uploading, with the box out');
        expect(shown.every((f) => f.wide <= 0 && f.scrolled === 0), 'the page scrolls by itself, or sideways').toBe(true);

        await page.locator('#pauseStandardUpload').click();
        await expect(page.locator('#progressTitle')).toHaveText('Upload Paused');
        await expect.poll(() => tiles(page)).toEqual([['Upload Speed', DASH], ['ETA', DASH], ['Encryption', 'End-to-End']]);
        await expect(box(page)).toBeVisible();

        await page.locator('#cancelStandardUpload').click();
        await expect(page.locator('#startBtn')).toBeVisible();
        await away(page);
        // It lets go of the page a frame after its card has gone.
        await expectLetGo(page);

        await page.unrouteAll({ behavior: 'ignoreErrors' });
        const again = await holdChunks(page, 20);
        await startUpload(page, madeUpFile('Sent again é.bin', size, 922));
        await out(page);
        expect(chunks.sent()).toBeGreaterThan(1);
        again.release();
        await expect(page.locator('#shareLink')).toHaveValue(/^http/, { timeout: 30_000 });
        await expect(page.locator('#shareTitle')).toHaveText('Upload Complete');
        secretsOf(page).addLink(await page.locator('#shareLink').inputValue());
        await away(page);
        await expectEvenSpace(page.locator('#shareCard'), 'upload complete, after the box');
        await page.unrouteAll({ behavior: 'ignoreErrors' });
    });
});

test.describe('an upload with the account button over the page', () => {
    test.use({ serverEnv: { ...SERVER, ...ACCOUNTS_ON } });

    test('that fails on a page scrolled to its end, only just taller than the window, goes without moving the page', async ({ page, server, secrets }) => {
        const { number } = await newAccount(server, secrets);
        /** An upload under way with its box out, in a window this tall, and what makes it fail. */
        const underWay = async (height) => {
            await page.setViewportSize({ width: 700, height });
            await openHome(page);
            await signInFromCorner(page, number);
            const waiting = [];
            let sent = 0;
            await page.route('**/api/v4/upload/chunks/*', (route) => {
                sent += 1;
                if (sent <= 20) return new Promise((resolve) => { setTimeout(() => resolve(route.continue().catch(() => { })), 100); });
                return new Promise((resolve) => { waiting.push(() => resolve(route.fulfill({ status: 400, json: {} }).catch(() => { }))); });
            });
            await startUpload(page, madeUpFile('Failed é.bin', 6_000_000, 923));
            await out(page);
            await expect.poll(() => box(page).evaluate((el) => el.offsetHeight - el.firstElementChild.offsetHeight)).toBe(0);
            await expect.poll(() => waiting.length).toBeGreaterThan(0);
            return async () => {
                for (const fail of waiting.splice(0)) fail();
                await expect(page.locator('#progressTitle')).toHaveText('Upload Failed');
                await away(page);
                await page.unrouteAll({ behavior: 'ignoreErrors' });
            };
        };
        // How tall the page is once the upload has failed, from one in a window far too short for it.
        await (await underWay(200))();
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
        await expectLetGo(page);
        const tall = await page.evaluate(() => document.documentElement.scrollHeight);

        const fail = await underWay(tall - 20);
        await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
        const at = await page.evaluate(() => window.scrollY);
        expect(at, 'px the page is scrolled').toBeGreaterThan(40);
        await watchFrames(page);
        await fail();
        // The room kept under the card is worked out a frame after the box goes.
        await page.evaluate(async () => {
            for (let i = 0; i < 5; i++) await new Promise((resolve) => { requestAnimationFrame(resolve); });
        });
        expect((await frames(page)).filter((f) => Math.abs(f.scrolled - at) > 1).map((f) => f.scrolled), 'frames with the page scrolled elsewhere').toEqual([]);
    });
});

test.describe('an upload that loses its connection', () => {
    test.use({ serverEnv: { ...SERVER, UPLOAD_MAX_PAUSE_MINUTES: '30' } });

    /** While `gone()`, the server gives the page no answer to whether it's there. */
    const unanswered = (page, gone) => page.route('**/api/info', (route) => (gone() ? route.abort('connectionrefused') : route.continue()).catch(() => { }));

    test('says Reconnecting… and what is left through every try, never flickering, and then how far it has got', async ({ page }) => {
        test.setTimeout(2 * 60_000);
        await page.goto('/');
        // Each piece takes 100 ms, until the server can't be reached; one try then gets no answer for a while.
        let gone = false;
        let hanging = null;
        let tries = 0;
        await page.route('**/api/v4/upload/chunks/*', async (route) => {
            if (gone) {
                tries += 1;
                if (tries === 3) await new Promise((resolve) => { hanging = resolve; });
                return gone ? route.abort('connectionrefused').catch(() => { }) : route.continue().catch(() => { });
            }
            await new Promise((resolve) => { setTimeout(resolve, 100); });
            return route.continue().catch(() => { });
        });
        await unanswered(page, () => gone);
        const title = page.locator('#progressTitle');
        const line = page.locator('#progressSub');
        const files = [madeUpFile('Cut off é.bin', 9_000_000, 923), madeUpFile('Cut off too é.bin', 9_000_000, 924)];
        secretsOf(page).addFiles(files, { storedByServer: false });
        await expect(page.locator('#securityText')).toHaveText(/^End-to-end encrypted\./);
        await page.locator('#fileInput').setInputFiles(files);
        // Everything the card says, in order.
        await page.evaluate(() => {
            window.said = [];
            const [heading, under] = ['progressTitle', 'progressSub'].map((id) => document.getElementById(id));
            const note = () => {
                const now = `${heading.textContent} | ${under.textContent}`;
                if (window.said.at(-1) !== now) window.said.push(now);
            };
            new MutationObserver(note).observe(document.getElementById('progressCard'), { subtree: true, childList: true, characterData: true });
        });
        await page.locator('#startBtn').click();
        await expect(title).toHaveText('Uploading…');
        await expect(line).toHaveText(/^\d+% Complete · File 1 of 2$/);
        await expect(page.locator('#stats-eta')).toHaveText(ETA, { timeout: 15_000 });

        gone = true;
        await expect(title).toHaveText('Reconnecting…');
        await expect(line).toHaveText(/^[45]:\d\d left\.$/);
        await expectTone(page.locator('#progressCard'), page.locator('#progressIcon'), 'warning', 'reconnecting:');
        await expect(page.locator('#progressIcon')).toHaveText('sync_problem');
        await expect.poll(() => tiles(page)).toEqual([['Upload Speed', DASH], ['ETA', DASH], ['Encryption', 'End-to-End']]);
        await expect(page.locator('#pauseStandardUpload')).toBeEnabled();
        // The time left goes on counting down while a try waits for its answer.
        await expect.poll(() => hanging !== null, { message: 'a try with no answer yet', timeout: 30_000 }).toBe(true);
        const left = async () => {
            const [, minutes, seconds] = /^(\d):(\d\d) left\.$/.exec(await line.innerText());
            return Number(minutes) * 60 + Number(seconds);
        };
        const before = await left();
        await expect.poll(left, { timeout: 10_000 }).toBeLessThan(before - 1);

        gone = false;
        hanging();
        await expect(title).toHaveText('Uploading…');
        await expect(line).toHaveText(/^\d+% Complete · File [12] of 2$/);
        await expectTone(page.locator('#progressCard'), page.locator('#progressIcon'), 'primary', 'back again:');
        await expect(page.locator('#shareLink')).toHaveValue(/^http/, { timeout: 60_000 });
        secretsOf(page).addLink(await page.locator('#shareLink').inputValue());

        const said = await page.evaluate(() => window.said);
        const titles = said.map((text) => text.split(' | ')[0]).filter((text, i, all) => text !== all[i - 1]);
        expect(titles, 'the headings, in order').toEqual(['Uploading…', 'Reconnecting…', 'Uploading…']);
        expect(said.filter((text) => /failed|Retrying/i.test(text))).toEqual([]);
        await page.unrouteAll({ behavior: 'ignoreErrors' });
    });

    test('says it goes on once the server answers, with its lost piece still being sent, and its speed as soon as that is taken', async ({ page }) => {
        test.setTimeout(2 * 60_000);
        await page.goto('/');
        let gone = false;
        let tries = 0;
        let slow = null;
        let after = null;
        let began = 0;
        await page.route('**/api/v4/upload/chunks/*', async (route) => {
            if (gone) {
                tries += 1;
                return route.abort('connectionrefused').catch(() => { });
            }
            if (tries === 0) await new Promise((resolve) => { setTimeout(resolve, 100); });
            // Back on a slow link: the lost piece takes until it's let go, and so does the one after.
            else if (!slow) {
                began = Date.now();
                await new Promise((resolve) => { slow = resolve; });
            } else if (!after) await new Promise((resolve) => { after = resolve; });
            return route.continue().catch(() => { });
        });
        await unanswered(page, () => gone);
        const title = page.locator('#progressTitle');
        await startUpload(page, madeUpFile('Cut off, slow é.bin', 6 * MiB, 927));
        await expect(page.locator('#stats-encryption')).toBeVisible({ timeout: 15_000 });
        await page.evaluate(() => {
            const heading = document.getElementById('progressTitle');
            window.said = [heading.textContent];
            new MutationObserver(() => {
                if (window.said.at(-1) !== heading.textContent) window.said.push(heading.textContent);
            }).observe(heading, { childList: true, characterData: true, subtree: true });
        });

        gone = true;
        await expect(title).toHaveText('Reconnecting…');
        // Tries that fail again change nothing.
        await expect.poll(() => tries, { timeout: 20_000 }).toBeGreaterThanOrEqual(3);
        await expect(title).toHaveText('Reconnecting…');
        gone = false;
        await expect.poll(() => slow !== null, { message: 'the lost piece being sent again', timeout: 30_000 }).toBe(true);
        await expect(title).toHaveText('Uploading…');
        await expect(page.locator('#progressSub')).toHaveText(/^\d+% complete\.$/);
        await expectTone(page.locator('#progressCard'), page.locator('#progressIcon'), 'primary', 'the server answers:');
        // Nothing has been taken yet, so there's no speed to tell.
        await page.waitForTimeout(3_000);
        expect(await tiles(page)).toEqual([['Upload Speed', DASH], ['ETA', DASH], ['Encryption', 'End-to-End']]);
        expect(await page.evaluate(() => window.said)).toEqual(['Uploading…', 'Reconnecting…', 'Uploading…']);

        slow();
        await expect.poll(() => after !== null, { message: 'the next piece' }).toBe(true);
        const took = (Date.now() - began) / 1000;
        await expect(page.locator('#stats-speed')).toHaveText(SPEED, { timeout: 5_000 });
        await expect(page.locator('#stats-eta')).toHaveText(ETA);
        const [, number, unit] = /^([\d.]+) (KB|MB)\/s$/.exec(await page.locator('#stats-speed').innerText());
        const speed = Number(number) * (unit === 'MB' ? MiB : 1024);
        // One piece, in the time it took: never more, though it may be a little less by now.
        expect(speed).toBeLessThan((65_536 / took) * 1.15);
        expect(speed).toBeGreaterThan((65_536 / took) * 0.5);
        after();
        await page.locator('#cancelStandardUpload').click();
        await expect(page.locator('#startBtn')).toBeVisible();
        await page.unrouteAll({ behavior: 'ignoreErrors' });
    });

    test('as it finishes says Reconnecting… too, but not for one lost and back before that', async ({ page }) => {
        await page.goto('/');
        const upload = '**/api/v4/upload/';
        // Its one piece is lost once and comes back; then the finish takes a while, is lost twice, and is answered.
        let pieces = 0;
        await page.route(`${upload}chunks/*`, (route) => {
            pieces += 1;
            return pieces === 1 ? route.abort('connectionrefused') : route.continue();
        });
        let finishes = 0;
        await page.route(`${upload}complete`, async (route) => {
            finishes += 1;
            if (finishes === 1) await new Promise((resolve) => { setTimeout(resolve, 1_500); });
            return finishes <= 2 ? route.abort('connectionrefused') : route.continue();
        });
        await page.evaluate(() => {
            window.said = [];
            const [heading, under] = ['progressTitle', 'progressSub'].map((id) => document.getElementById(id));
            new MutationObserver(() => {
                const now = `${heading.textContent} | ${under.textContent.replace(/^\d:\d\d /, '')}`;
                if (window.said.at(-1) !== now) window.said.push(now);
            }).observe(document.getElementById('progressCard'), { subtree: true, childList: true, characterData: true });
        });
        await startUpload(page, madeUpFile('Cut off last é.bin', 20_000, 926));
        await expect(page.locator('#shareLink')).toHaveValue(/^http/, { timeout: 60_000 });
        secretsOf(page).addLink(await page.locator('#shareLink').inputValue());
        const said = await page.evaluate(() => window.said);
        expect(said.filter((text) => /failed|Retrying/i.test(text))).toEqual([]);
        const steps = said.filter((text) => /^Reconnecting|Finishing/.test(text));
        expect(steps).toEqual(['Reconnecting… | left.', 'Uploading… | Finishing…', 'Reconnecting… | left.']);
        await page.unrouteAll({ behavior: 'ignoreErrors' });
    });

    test('and is paused meanwhile says Paused, and once resumed how far it has got', async ({ page }) => {
        await page.goto('/');
        let gone = false;
        await page.route('**/api/v4/upload/chunks/*', async (route) => {
            await new Promise((resolve) => { setTimeout(resolve, 100); });
            return gone ? route.abort('connectionrefused').catch(() => { }) : route.continue().catch(() => { });
        });
        await unanswered(page, () => gone);
        await startUpload(page, madeUpFile('Cut off and paused é.bin', 6_000_000, 925));
        await expect(page.locator('#progressSub')).toHaveText(/^[1-9]\d*% complete\.$/);
        gone = true;
        await expect(page.locator('#progressTitle')).toHaveText('Reconnecting…');
        await statsBoxOut(page);
        await page.locator('#pauseStandardUpload').click();
        await expect(page.locator('#progressTitle')).toHaveText('Upload Paused');
        await expect(page.locator('#progressSub')).toHaveText(/^Paused\. Kept until .+\.$/);
        gone = false;
        await page.locator('#resumeStandardUpload').click();
        await expect(page.locator('#progressTitle')).toHaveText('Uploading…');
        await expect(page.locator('#progressSub')).toHaveText(/^\d+% complete\.$/);
        await expect(page.locator('#shareLink')).toHaveValue(/^http/, { timeout: 60_000 });
        secretsOf(page).addLink(await page.locator('#shareLink').inputValue());
        await page.unrouteAll({ behavior: 'ignoreErrors' });
    });
});

test.describe('a direct transfer', () => {
    test.use({ localStun: true });
    test.beforeEach(({ browserName }) => {
        test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    });

    /** A transfer under way, slow enough to look at, and long enough that a slow machine can still pause it part-way. */
    async function underWay(page, otherContext, seed) {
        await slowWrites(otherContext, 300);
        const sent = await sendDirectFromHomePage(page, [madeUpFile('Across é.bin', 40 * MiB, seed)]);
        const receiver = await otherContext.newPage();
        await openDirectLink(receiver, sent.link);
        await expect(receiver.locator('#title')).toHaveText('Transfer Ready', { timeout: 30_000 });
        await away(page);
        await away(receiver);
        const ready = await receiver.locator('#file-details').innerText();
        expect(ready).toMatch(/Encryption\s+End-to-End Encrypted/i);
        expect(await receiver.locator('main').innerText(), 'no note under the card').not.toMatch(/how does this work/i);
        await receiver.locator('#download-button').click();
        return receiver;
    }

    test('has it on both pages, dashes while paused, and it goes as it completes', async ({ page, otherContext }) => {
        const receiver = await underWay(page, otherContext, 931);
        for (const side of [page, receiver]) {
            await out(side);
            await expectCentred(side, 'a direct transfer, with the box out');
            await expect.poll(() => tiles(side), { timeout: 15_000 }).toEqual([
                ['Transfer Speed', expect.stringMatching(SPEED)], ['ETA', expect.stringMatching(ETA)], ['Encryption', 'End-to-End'],
            ]);
            await expectEncryption(side, 'End-to-End', 'lock', 'good');
        }
        await receiver.locator('#pause-button').click();
        for (const side of [page, receiver]) {
            await expect.poll(() => tiles(side), { timeout: 15_000 }).toEqual([['Transfer Speed', DASH], ['ETA', DASH], ['Encryption', 'End-to-End']]);
            await expect(box(side)).toBeVisible();
        }
        await receiver.locator('#resume-button').click();
        await expect(receiver.locator('#title')).toHaveText('Transfer Complete', { timeout: 30_000 });
        await expect(page.locator('#shareTitle')).toHaveText('Transfer Complete', { timeout: 30_000 });
        await away(receiver);
        await away(page);
        await expectEvenSpace(page.locator('#shareCard'), 'the sender, complete, after the box');
    });

    test('that stalls says so after how far it has got, in yellow, on the page whose device is stuck', async ({ page, otherContext }) => {
        test.setTimeout(3 * 60_000);
        // The receiver's saving, and the sender's reading, each stop while the test says so.
        for (const context of [page.context(), otherContext]) {
            await context.addInitScript(() => {
                window.stuck = false;
                const free = async () => { while (window.stuck) await new Promise((resolve) => { setTimeout(resolve, 100); }); };
                const { write } = WritableStreamDefaultWriter.prototype;
                WritableStreamDefaultWriter.prototype.write = async function held(chunk) {
                    await free();
                    return write.call(this, chunk);
                };
                const { close } = WritableStreamDefaultWriter.prototype;
                WritableStreamDefaultWriter.prototype.close = async function held() {
                    while (window.stuckAtTheEnd) await new Promise((resolve) => { setTimeout(resolve, 100); });
                    return close.call(this);
                };
                const { arrayBuffer } = Blob.prototype;
                Blob.prototype.arrayBuffer = async function held() {
                    await free();
                    return arrayBuffer.call(this);
                };
            });
        }
        const receiver = await underWay(page, otherContext, 933);
        await receiver.evaluate(() => { window.stuckAtTheEnd = true; });
        const sides = [
            { side: receiver, title: 'Receiving…', heading: '#title', line: '#message', card: '#status-card', icon: '#icon-container' },
            { side: page, title: 'Sending…', heading: '#progressTitle', line: '#progressSub', card: '#progressCard', icon: '#progressIcon' },
        ];
        for (const { side, title, heading, line, card, icon } of sides) {
            await expect(side.locator(heading)).toHaveText(title);
            await expect(side.locator(line)).toHaveText(/^\d+% Complete · Keep this tab open\.$/);
            await expectTone(side.locator(card), side.locator(icon), 'primary', `${title}:`);
            await side.evaluate(() => { window.stuck = true; });
            await expect(side.locator(line)).toHaveText(/^\d+% Complete · Stalled$/, { timeout: 45_000 });
            await expect(side.locator(heading)).toHaveText(title);
            await expectTone(side.locator(card), side.locator(icon), 'warning', `${title} stalled:`);
            await expect(side.getByText('Stalled')).toHaveCount(1);
            await side.evaluate(() => { window.stuck = false; });
            await expect(side.locator(line)).toHaveText(/^\d+% Complete · Keep this tab open\.$/);
        }
        // Its last step too, once every byte is in.
        await expect(receiver.locator('#message')).toHaveText('100% Complete · Stalled', { timeout: 75_000 });
        await expectTone(receiver.locator('#status-card'), receiver.locator('#icon-container'), 'warning', 'stalled at the end:');
        await receiver.evaluate(() => { window.stuckAtTheEnd = false; });
        await expect(receiver.locator('#title')).toHaveText('Transfer Complete', { timeout: 60_000 });
        await expect(receiver.locator('#message')).toHaveText('Handed to your browser. Check your downloads.');
        await expect(page.locator('#shareTitle')).toHaveText('Transfer Complete', { timeout: 30_000 });
    });

    test('cancelled by its receiver: it goes on both pages', async ({ page, otherContext }) => {
        const receiver = await underWay(page, otherContext, 932);
        await out(page);
        await statsBoxOut(receiver);
        await receiver.locator('#cancel-button').click();
        await expect(receiver.locator('#title')).toHaveText('Transfer Cancelled', { timeout: 30_000 });
        await expect(page.locator('#shareTitle')).toHaveText('Transfer Cancelled', { timeout: 30_000 });
        await away(receiver);
        await away(page);
    });
});

test.describe('over plain HTTP from another machine', () => {
    test('says End-to-End with a warning when encrypted, and never shows when the browser downloads the file itself', async ({ page, server, lanOrigin }) => {
        const held = await openHeld(page, server, [madeUpFile('Watched é.bin', 20 * MiB, 941)], { origin: lanOrigin });
        await page.locator('#download-button').click();
        await page.locator('#confirmPlainHttp').click();
        await expect.poll(held.count).toBe(1);
        const stop = trickleThrough(held, 0, 64 * 1024);
        await out(page);
        await expectEncryption(page, 'End-to-End', 'gpp_maybe', 'warn');
        await stop();
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Handed Over', { timeout: 30_000 });
        await away(page);

        await openHeld(page, server, [madeUpFile('Handed over é.bin', 5 * MiB, 942)], { encrypt: false, origin: lanOrigin });
        await watchFrames(page);
        const downloaded = page.waitForEvent('download');
        await page.locator('#download-button').click();
        await page.locator('#confirmPlainHttp').click();
        await downloaded;
        await expect(page.locator('#status-title')).toHaveText('Download Started');
        await page.waitForTimeout(1_500);
        expect((await frames(page)).filter((f) => f.height > 0 || f.open)).toEqual([]);
    });
});

test.describe('the slide', () => {
    /**
     * Stops each slide as it begins, and steps it through its time, so what it
     * shows at each moment is seen however few frames the machine draws. Then
     * it plays, or the first stays at `holdFirstAt` ms, with every byte let through.
     */
    async function stepThroughSlides(page, holdFirstAt = null) {
        await page.evaluate((holdAt) => {
            window.slides = [];
            const main = document.querySelector('main');
            const content = main.querySelector('.container-main');
            const slideNow = () => main.getAnimations().find((a) => a.transitionProperty === '--stats-open');
            const nextFrame = () => new Promise((resolve) => { requestAnimationFrame(resolve); });
            let wasOpen = false;
            new MutationObserver(async () => {
                const open = main.classList.contains('stats-open');
                if (open === wasOpen) return;
                wasOpen = open;
                const slide = slideNow();
                if (!slide) {
                    window.slides.push(null);
                    return;
                }
                slide.pause();
                // By then the box has been measured, and the card says how it ended.
                await nextFrame();
                await nextFrame();
                const ms = slide.effect.getTiming().duration;
                const box = document.getElementById('stats-box');
                const steps = [0, 0.1, 0.2, 0.4, 0.6, 0.8, 0.95].map((part) => {
                    slide.currentTime = ms * part;
                    return {
                        height: box.getBoundingClientRect().height,
                        card: box.parentElement.getBoundingClientRect().height,
                        bar: document.getElementById('progress-bar').getBoundingClientRect().top,
                        above: content.getBoundingClientRect().top - main.getBoundingClientRect().top,
                        below: main.getBoundingClientRect().bottom - Math.max(content.getBoundingClientRect().bottom, box.parentElement.getBoundingClientRect().bottom),
                    };
                });
                window.slides.push({ ms, full: box.firstElementChild.offsetHeight, steps });
                if (holdAt !== null && window.slides.length === 1) {
                    slide.currentTime = holdAt;
                    for (const answer of window.answers) {
                        answer.budget = Infinity;
                        answer.wake();
                    }
                    return;
                }
                slide.currentTime = 0;
                slide.play();
            }).observe(main, { attributes: true, attributeFilter: ['class'] });
        }, holdFirstAt);
    }
    const slides = (page) => page.evaluate(() => window.slides);

    /** Every step is further than the one before, one way. */
    function expectOneWay(steps, way) {
        for (let i = 1; i < steps.length; i++) {
            expect((steps[i].height - steps[i - 1].height) * way, `step ${i}: ${steps.map((s) => s.height.toFixed(1)).join(', ')}`).toBeGreaterThan(0);
        }
    }

    test('takes 0.3 s each way with motion on, the box and the card as one, and none with it reduced', async ({ page, server }) => {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.setViewportSize({ width: 390, height: 720 });
        const held = await openHeld(page, server, [madeUpFile('Sliding é.bin', 30 * MiB, 951)]);
        await stepThroughSlides(page);
        await page.locator('#download-button').click();
        await expect.poll(held.count, { message: 'the answer with its bytes' }).toBe(1);
        await expect(page.locator('#progress-text')).toBeVisible();
        // A screen with some room left under the card, and less than the box needs, whatever the page's font.
        const content = await page.evaluate(() => {
            const { paddingTop, paddingBottom } = getComputedStyle(document.body);
            return document.querySelector('main .container-main').offsetHeight + document.querySelector('.footer').offsetHeight
                + parseFloat(paddingTop) + parseFloat(paddingBottom);
        });
        await page.setViewportSize({ width: 390, height: Math.ceil(content) + 50 });
        const stop = trickleThrough(held, 0, 64 * 1024);
        await out(page);
        await expect.poll(async () => (await slides(page)).length).toBe(1);
        const [coming] = await slides(page);
        expect(coming.ms).toBe(300);
        expect(coming.steps[0].height, 'from nothing').toBeLessThan(1);
        expect(coming.steps.at(-1).height, 'to nearly all of it').toBeGreaterThan(coming.full * 0.9);
        expectOneWay(coming.steps, 1);
        const [first] = coming.steps;
        expect(first.above, 'the room over the card, and as much under it').toBeGreaterThan(5);
        expect(first.above, 'the room over the card, and as much under it').toBeLessThan(coming.full - 5);
        // The card is the size it was, and the box: nothing between them. It goes up by half the
        // box, until there's no room left over it, and everything over the box goes with it.
        for (const step of coming.steps) {
            expect(Math.abs((step.card - step.height) - (first.card - first.height)), `the card with ${step.height}px of box`).toBeLessThan(1);
            const up = Math.min(first.above, (step.height - first.height) / 2);
            expect(Math.abs((first.above - step.above) - up), `px the card is from where it should be, with ${step.height}px of box`).toBeLessThan(1);
            expect(Math.abs((first.bar - step.bar) - (first.above - step.above)), `px the bar moved from the card, with ${step.height}px of box`).toBeLessThan(0.6);
        }

        await stop();
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
        await expect.poll(async () => (await slides(page)).length).toBe(2);
        await away(page);
        const [, going] = await slides(page);
        expect(going.ms).toBe(300);
        expect(going.steps[0].height, 'from all of it').toBeGreaterThan(going.full - 1);
        expectOneWay(going.steps, -1);
        for (const step of going.steps) expect(Math.abs(step.above - step.below), `px off the middle, with ${step.height}px of box`).toBeLessThan(1);
        await expectCentred(page, 'complete');
        await expectLetGo(page);

        await page.emulateMedia({ reducedMotion: 'reduce' });
        await openLink(page, held.link);
        await stepThroughSlides(page);
        const next = await startHeld(page, held);
        await out(page);
        await next();
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
        await away(page);
        await expectCentred(page, 'complete, with motion reduced');
        expect(await slides(page), 'no slide either way').toEqual([null, null]);
    });

    test('turns back from where it is when the transfer ends as it comes out', async ({ page, server }) => {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        const held = await openHeld(page, server, [madeUpFile('Turned back é.bin', 2 * MiB, 952)]);
        // The rest comes with some of the box out.
        await stepThroughSlides(page, 90);
        await page.locator('#download-button').click();
        await expect.poll(held.count).toBe(1);
        await held.let(0, ONE_CHUNK);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
        await expect.poll(async () => (await slides(page)).length).toBe(2);
        await away(page);
        const [coming, going] = await slides(page);
        const top = going.steps[0].height;
        // 90 ms of 300 is between these two steps.
        expect(top, 'where it had got to').toBeGreaterThan(coming.steps[2].height);
        expect(top, 'where it had got to').toBeLessThan(coming.steps[3].height);
        expectOneWay(going.steps, -1);
    });
});

test.describe('the card', () => {
    const three = () => [971, 972, 973].map((seed) => madeUpFile(`Listed ${seed} é.bin`, 4 * MiB, seed));
    /** Where an element is on the page, and how far down the page is scrolled. */
    const topOf = (page, selector) => page.locator(selector).evaluate((el) => el.getBoundingClientRect().top + window.scrollY);

    test('is in the middle of every size of screen with the box out, as it changes size, and after', async ({ page, server }) => {
        const held = await openHeld(page, server, [madeUpFile('Centred é.bin', 30 * MiB, 970)]);
        const stop = await startHeld(page, held);
        await out(page);
        for (const [width, height] of [[390, 844], [768, 1024], [1440, 780], [2560, 1300], [1280, 700]]) {
            await page.setViewportSize({ width, height });
            await expectCentred(page, `${width} by ${height}, with the box out`);
        }
        // Too short for the card: it starts at the top, and all of it can be scrolled to.
        for (const [width, height] of [[320, 480], [1280, 400]]) {
            await page.setViewportSize({ width, height });
            await expect.poll(() => page.evaluate(() => {
                const main = document.querySelector('main').getBoundingClientRect();
                const content = document.querySelector('main .container-main').getBoundingClientRect();
                const card = document.getElementById('status-card').getBoundingClientRect();
                return [content.top - main.top, main.bottom - card.bottom].map((px) => Math.abs(Math.round(px)));
            }), { message: `${width} by ${height}: px over and under the card` }).toEqual([0, 0]);
        }
        await page.setViewportSize({ width: 390, height: 844 });
        await stop();
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
        await away(page);
        await expectCentred(page, 'complete');
        await expectLetGo(page);
    });

    test('stays still while one file of a list downloads, so no button moves, and glides for the ZIP', async ({ page, server }) => {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.setViewportSize({ width: 1280, height: 1100 });
        const held = await openHeld(page, server, three());
        await page.locator('#toggle-file-list').click();
        await page.locator('#file-item-0 button').click();
        await expect.poll(held.count).toBe(1);
        // Its row has its progress now.
        await held.let(0, ONE_CHUNK);
        await expect(page.locator('#file-progress-text-0')).toHaveText(/ \/ 4\.0 MB$/);
        await watchFrames(page, { title: '#status-title', next: '#file-item-1 button', all: '#download-all-button' });
        const stop = trickleThrough(held, 0, 64 * 1024);
        await out(page);
        await expect.poll(async () => (await frames(page)).at(-1).height).toBeGreaterThan(80);
        await stop();
        await held.let(0);
        await expect(page.locator('#file-progress-text-0')).toHaveText('Download complete.', { timeout: 30_000 });
        await away(page);
        const seen = await frames(page);
        for (const name of ['title', 'next', 'all']) {
            const tops = seen.map((f) => f.tops[name]);
            expect(Math.max(...tops) - Math.min(...tops), `px ${name} moved as the box came and went`).toBeLessThan(0.6);
        }
        await expectCentred(page, 'one file downloaded');
        await expectLetGo(page);

        await page.locator('#download-all-button').click();
        await expect.poll(held.count).toBeGreaterThan(1);
        await expect(page.locator('#progress-container')).toBeVisible();
        const before = await topOf(page, '#status-card');
        const zip = await held.count() - 1;
        await held.let(zip, ONE_CHUNK);
        await out(page);
        await expect.poll(async () => before - await topOf(page, '#status-card'), { message: 'px the card went up' }).toBeGreaterThan(40);
        await expectCentred(page, 'the ZIP, with the box out');
        // The slide's numbers don't reach the list, or each frame would work out every row of it again.
        expect(await page.locator('#file-item-2').evaluate((row) => getComputedStyle(row).getPropertyValue('--stats-open').trim())).toBe('0');
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
        await away(page);
        await expectCentred(page, 'the ZIP, complete');
    });

    test('on a page scrolled to its end, goes without moving the page', async ({ page, server }) => {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        const held = await openHeld(page, server, [madeUpFile('Scrolled é.bin', 30 * MiB, 974)]);
        // Wide enough that what it says as it ends takes no more lines than before.
        await page.setViewportSize({ width: 700, height: 300 });
        const stop = await startHeld(page, held);
        await out(page);
        await expect.poll(() => box(page).evaluate((el) => el.offsetHeight - el.firstElementChild.offsetHeight)).toBe(0);
        await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
        const at = await page.evaluate(() => window.scrollY);
        expect(at, 'px the page is scrolled').toBeGreaterThan(100);
        await watchFrames(page, { bytes: '#progress-text' });
        await stop();
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
        await away(page);
        const seen = await frames(page);
        const tops = seen.map((f) => f.tops.bytes);
        expect(Math.max(...tops) - Math.min(...tops), 'px what is on the screen moved').toBeLessThan(1);
        expect(seen.filter((f) => Math.abs(f.scrolled - at) > 1).map((f) => f.scrolled), 'frames with the page scrolled elsewhere').toEqual([]);
        // The room it left under the card goes once that can't be seen: up a little at a time,
        // the footer never comes up the screen.
        const footer = await page.evaluate(async () => {
            const foot = document.querySelector('.footer');
            const jumps = [];
            for (let last = foot.getBoundingClientRect().top; window.scrollY > 0;) {
                window.scrollTo({ top: Math.max(0, window.scrollY - 10), behavior: 'instant' });
                for (let i = 0; i < 2; i++) await new Promise((resolve) => { requestAnimationFrame(resolve); });
                const top = foot.getBoundingClientRect().top;
                if (top < last && top < window.innerHeight && window.scrollY > 0) jumps.push(last - top);
                last = top;
            }
            return jumps;
        });
        expect(footer, 'px the footer came up the screen').toEqual([]);
        await expectLetGo(page);
    });

    test('stays where it is for a file of a list started with the ZIP under way, and once both are over', async ({ page, server }) => {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.setViewportSize({ width: 1280, height: 1100 });
        const held = await openHeld(page, server, three());
        await page.locator('#toggle-file-list').click();
        await page.locator('#download-all-button').click();
        await expect.poll(held.count).toBeGreaterThan(0);
        await held.let(0, ONE_CHUNK);
        await out(page);
        await expect.poll(() => box(page).evaluate((el) => el.offsetHeight - el.firstElementChild.offsetHeight)).toBe(0);
        await expectCentred(page, 'the ZIP, with the box out');
        const before = await held.count();
        const heightOf = (selector) => page.locator(selector).evaluate((el) => el.getBoundingClientRect().height);
        const [top, row] = [await topOf(page, '#status-card'), await heightOf('#file-item-0')];
        await page.locator('#file-item-0 button').click();
        await expect.poll(held.count).toBe(before + 1);
        await held.let(before, ONE_CHUNK);
        await expect(page.locator('#file-progress-text-0')).toHaveText(/ \/ 4\.0 MB$/);
        // Its row opens for its progress, and the card's in the middle with that.
        const opened = await heightOf('#file-item-0') - row;
        expect(Math.abs(top - await topOf(page, '#status-card') - opened / 2), 'px the card moved but for its row').toBeLessThan(1);
        // The ZIP ends first, and the box waits for the file.
        await page.evaluate((file) => {
            window.zip = setInterval(() => {
                for (const [i, answer] of window.answers.entries()) {
                    if (i === file) continue;
                    answer.budget = Infinity;
                    answer.wake();
                }
            }, 50);
        }, before);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
        await page.evaluate(() => clearInterval(window.zip));
        await expect(box(page)).toBeVisible();
        await watchFrames(page, { card: '#status-card', next: '#file-item-1 button' });
        await held.let(before);
        await expect(page.locator('#file-progress-text-0')).toHaveText('Download complete.', { timeout: 30_000 });
        await away(page);
        // The next one finds the card there, and leaves it there.
        const again = await held.count();
        await page.locator('#file-item-0 button').click();
        await expect.poll(held.count).toBe(again + 1);
        await held.let(again, ONE_CHUNK);
        await out(page);
        await held.let(again);
        await expect(page.locator('#file-progress-text-0')).toHaveText('Download complete.', { timeout: 30_000 });
        await away(page);
        for (const name of ['card', 'next']) {
            const tops = (await frames(page)).map((f) => f.tops[name]);
            expect(Math.max(...tops) - Math.min(...tops), `px ${name} moved`).toBeLessThan(0.6);
        }
        // A phone's address bar says the window's size changed, with the page as tall as it was.
        const pinned = await topOf(page, '#status-card');
        await page.evaluate(() => window.dispatchEvent(new Event('resize')));
        expect(await topOf(page, '#status-card')).toBe(pinned);
        // Its list closed, it's in the middle again.
        await page.locator('#toggle-file-list').click();
        await expectCentred(page, 'with its list closed');
        await expectLetGo(page);
    });

    test('held up by a file started with the ZIP under way, goes to the middle as the list is opened or closed, or the window changes size', async ({ page, server }) => {
        await page.setViewportSize({ width: 1280, height: 1100 });
        const held = await openHeld(page, server, three());
        await page.locator('#toggle-file-list').click();
        await page.locator('#download-all-button').click();
        await expect.poll(held.count).toBeGreaterThan(0);
        await held.let(0, ONE_CHUNK);
        await out(page);
        const file = await held.count();
        await page.locator('#file-item-0 button').click();
        await expect.poll(held.count).toBe(file + 1);
        await held.let(file, ONE_CHUNK);
        await expect(page.locator('main')).toHaveClass(/\bstats-up\b/);
        for (const act of ['close', 'open']) {
            await page.locator('#toggle-file-list').click();
            // Held still from here, the box comes out under a card that's in the middle without it.
            await expect.poll(() => page.evaluate(() => {
                const main = document.querySelector('main').getBoundingClientRect();
                const content = document.querySelector('main .container-main').getBoundingClientRect();
                return Math.abs((content.top - main.top) - (main.bottom - content.bottom)) < 1;
            }), { message: `in the middle after its list's ${act}` }).toBe(true);
        }
        await page.setViewportSize({ width: 1200, height: 1000 });
        await letAll(page);
        await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
        await expect(page.locator('#file-progress-text-0')).toHaveText('Download complete.', { timeout: 30_000 });
        await away(page);
        await expectCentred(page, 'all of it over');
        await expectLetGo(page);
    });

    test('with its list scrolled to the end, goes without moving the buttons there', async ({ page, server }) => {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        const held = await openHeld(page, server, three());
        await page.locator('#toggle-file-list').click();
        await page.setViewportSize({ width: 700, height: 300 });
        await page.locator('#file-item-0 button').click();
        await expect.poll(held.count).toBe(1);
        await held.let(0, ONE_CHUNK);
        await out(page);
        await expect.poll(() => box(page).evaluate((el) => el.offsetHeight - el.firstElementChild.offsetHeight)).toBe(0);
        await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
        await watchFrames(page, { last: '#file-item-2 button' });
        await held.let(0);
        await expect(page.locator('#file-progress-text-0')).toHaveText('Download complete.', { timeout: 30_000 });
        await away(page);
        const tops = (await frames(page)).map((f) => f.tops.last);
        expect(Math.max(...tops) - Math.min(...tops), 'px the last button moved').toBeLessThan(1);
    });

    test('says how far it has got on one line on a small phone, and evenly on two when it must', async ({ page, server }) => {
        const { link } = await uploadWithCore(server, [madeUpFile('Fits é.bin', 1000, 979)]);
        secretsOf(page).addLink(link);
        await page.setViewportSize({ width: 320, height: 568 });
        const LONG = 'Keep this tab open.';
        for (const [url, line, more] of [
            ['/', '#progressSub', ['', 'File 32 of 38', 'Stalled', LONG]], ['/p2p', '#message', ['Stalled', LONG]], [link, '#status-message', ['']],
        ]) {
            await page.goto(url);
            if (url === link) await expect(page.locator('#download-button')).toBeVisible();
            for (const width of [320, 360]) {
                await page.setViewportSize({ width, height: 568 });
                const said = await page.locator(line).evaluate(async (el, all) => {
                    const { percentComplete } = await import('/js/page-common.js');
                    el.closest('.card').hidden = false;
                    return all.map((text) => {
                        el.textContent = percentComplete(100, text);
                        const range = document.createRange();
                        range.selectNodeContents(el);
                        const rows = new Map();
                        for (const { top, left, right } of range.getClientRects()) {
                            const row = rows.get(Math.round(top)) ?? { left, right };
                            rows.set(Math.round(top), { left: Math.min(row.left, left), right: Math.max(row.right, right) });
                        }
                        return { text: el.textContent, widths: [...rows.values()].map((row) => row.right - row.left), wide: el.scrollWidth > el.clientWidth };
                    });
                }, more);
                for (const { text, widths, wide } of said) {
                    expect(wide, `${text} at ${width}px runs over`).toBe(false);
                    if (!text.endsWith(LONG)) expect(widths, `the lines of ${text} at ${width}px`).toHaveLength(1);
                    else {
                        expect(widths.length, `the lines of ${text} at ${width}px`).toBeLessThanOrEqual(2);
                        if (widths.length === 2) expect(Math.min(...widths) / Math.max(...widths), `${text}: how even its two lines are`).toBeGreaterThan(0.5);
                    }
                }
            }
        }
    });
});

test('its lines meet the card, every label is on one line on a small phone, and it reads in both themes', async ({ page, server }) => {
    const held = await openHeld(page, server, [madeUpFile('Measured é.bin', 20 * MiB, 961)]);
    const stop = await startHeld(page, held);
    await out(page);
    await expect(page.locator('#stats-speed')).toHaveText(SPEED, { timeout: 15_000 });
    await expectContrast(page, 'the stats box, out');

    // Each value has its label first, icon names are left out, and nothing announces the numbers as they change.
    expect(await box(page).evaluate((el) => ({
        order: [...el.querySelectorAll('.stats > div')].every((tile) => tile.firstElementChild.tagName === 'DT'),
        icons: [...el.querySelectorAll('.material-icons-round')].every((icon) => icon.getAttribute('aria-hidden') === 'true'),
        live: el.closest('[aria-live], [role="status"], [role="alert"]') !== null,
        focusable: el.querySelectorAll('a, button, input, [tabindex]').length,
    }))).toEqual({ order: true, icons: true, live: false, focusable: 0 });

    for (const width of [320, 360, 375, 390, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        // Every transfer starts with dashes: the dividers stay put as the first speed and ETA come.
        const dividers = await box(page).evaluate((el) => [['–', '–'], ['590 KB/s', '00:20']].map(([speed, eta]) => {
            document.getElementById('stats-speed-label').textContent = 'Download Speed';
            document.getElementById('stats-speed').textContent = speed;
            document.getElementById('stats-eta').textContent = eta;
            return [...el.querySelectorAll('.stats > div')].map((tile) => tile.getBoundingClientRect().left);
        }));
        for (const [i, left] of dividers[0].entries()) expect(Math.abs(left - dividers[1][i]), `px tile ${i} moved at ${width}px`).toBeLessThan(0.6);
        for (const tone of ['primary', 'warning', 'danger', 'success', 'secondary']) {
            const gaps = await page.locator('#status-card').evaluate(async (card, border) => {
                // The longest the tiles can say.
                document.getElementById('stats-speed-label').textContent = 'Download Speed';
                document.getElementById('stats-speed').textContent = '1023 MB/s';
                document.getElementById('stats-eta').textContent = 'Wed 00:20';
                card.className = `card shadow-sm border border-${border}`;
                // The box is as tall as its tiles again by the next frame.
                for (let i = 0; i < 2; i++) await new Promise((resolve) => { requestAnimationFrame(resolve); });
                const outer = card.getBoundingClientRect();
                const line = parseFloat(getComputedStyle(card).borderLeftWidth);
                const stats = card.querySelector('.stats');
                const inner = stats.getBoundingClientRect();
                const top = parseFloat(getComputedStyle(stats).borderTopWidth);
                const cells = [...stats.children];
                const lines = (el) => {
                    const range = document.createRange();
                    range.selectNodeContents(el);
                    return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
                };
                return {
                    off: [
                        inner.left - outer.left - line, outer.right - line - inner.right, outer.bottom - line - inner.bottom,
                        ...cells.flatMap((c) => [c.getBoundingClientRect().top - inner.top - top, inner.bottom - c.getBoundingClientRect().bottom]),
                    ].map((n) => Math.abs(n)).filter((n) => n > 0.6),
                    dividers: cells.map((c) => getComputedStyle(c).borderLeftWidth),
                    wrapped: [...stats.querySelectorAll('dt, dd > span:last-child')].filter((el) => lines(el) !== 1).map((el) => el.textContent),
                    cut: cells.filter((c) => c.scrollWidth > c.clientWidth).map((c) => c.textContent),
                    sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
                };
            }, tone);
            expect(gaps, `${tone} at ${width}px`).toEqual({ off: [], dividers: ['0px', '1px', '1px'], wrapped: [], cut: [], sideways: false });
        }
    }
    await stop();
    await letAll(page);
    await expect(page.locator('#status-title')).toHaveText('Download Complete', { timeout: 30_000 });
});
