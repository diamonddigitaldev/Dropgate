// A running card's speed and ETA, "9.6 MB/s · ETA 14:32", under its bar. The
// sums are core's own tests' (transfer-stats.test.ts); here is when a card has
// the line and when it doesn't: not until the speed is known, nor while it's
// paused, reconnecting, stalled or finishing, when its status says so.
//
// The test lets each transfer's bytes through in the transfer window, so it's
// as fast, and as long, as the test needs.
import fs from 'node:fs';
import path from 'node:path';
import { madeUpFile, summary } from '../helpers/files.mjs';
import { addLink, cardButton, downloadCard, downloadStatus, expect, test, uploadCard, uploadStatus } from '../helpers/desktop.mjs';
import { uploadWithCore } from '../helpers/hosted.mjs';

const KiB = 1024;
// Progress comes a chunk at a time, so they're the server's smallest.
const CHUNK = 64 * KiB;
test.use({ serverEnv: { UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK) } });

// With its day, when the test runs just before midnight.
const LINE = /^(\d+(?:\.\d)?) KB\/s · ETA (?:[A-Z][a-z]{2} )?(\d{2}:\d{2})$/;
/** How often a chunk goes, which no machine can beat: at most 160 KB a second. */
const EVERY_MS = 400;
/** Long enough that no step of a test can outlast it: 80 seconds. */
const SIZE = 200 * CHUNK;

const lineOf = (card) => card.locator('.speed-line');

/** The card has its line, with a speed the pace allows and an ETA no sooner than it allows, for a file of SIZE. */
async function expectLine(card, what) {
    await expect(lineOf(card), what).toHaveText(LINE, { timeout: 30_000 });
    const { text, percent, now } = await card.evaluate((element) => ({
        text: element.querySelector('.speed-line').textContent, percent: Number(element.querySelector('[role="progressbar"]').getAttribute('aria-valuenow')), now: Date.now(),
    }));
    const [, speed, eta] = text.match(LINE);
    expect(Number(speed), text).toBeGreaterThan(0);
    // A little over the pace: two chunks can land closer together than they left.
    expect(Number(speed), text).toBeLessThan(200);
    const at = new Date(now);
    const [hours, minutes] = eta.split(':').map(Number);
    at.setHours(hours, minutes, 0, 0);
    if (at.getTime() < now - 60 * 60_000) at.setDate(at.getDate() + 1);
    // On the minute, rounded up, and steady to within a minute.
    const away = at.getTime() - now;
    const left = ((100 - percent) / 100) * SIZE / (Number(speed) * KiB) * 1000;
    expect(Math.abs(away - left), `${text}, with ${Math.round(left / 1000)} s left`).toBeLessThan(150_000);
}

/** It has no line, from the step its status changed in, and doesn't get one back a second or two on. */
async function expectNoLine(card, what) {
    expect(await lineOf(card).count(), what).toBe(0);
    await card.page().waitForTimeout(2_500);
    await expect(lineOf(card), `${what}, a little later`).toHaveCount(0);
}

/** Lets each upload's chunks go at the pace; or `hold()`s them, or has the server `gone()`, until `go()`. */
async function paceUploads(transfer) {
    let mode = 'go';
    const held = [];
    await transfer.route('**/api/v4/upload/chunks/*', async (route) => {
        await new Promise((resolve) => { setTimeout(resolve, EVERY_MS); });
        if (mode === 'gone') await route.abort('connectionrefused').catch(() => {});
        else if (mode === 'hold') held.push(route);
        // One paused or cancelled meanwhile is gone.
        else await route.continue().catch(() => {});
    });
    await transfer.route('**/api/info', (route) => (mode === 'gone' ? route.abort('connectionrefused') : route.continue()));
    return {
        hold: () => { mode = 'hold'; },
        gone: () => { mode = 'gone'; },
        go: () => {
            mode = 'go';
            for (const route of held.splice(0)) route.continue().catch(() => {});
        },
    };
}

/** The same for each download's bytes; `gone()` breaks off the answer under way, as a lost connection does. */
async function paceDownloads(transfer) {
    await transfer.evaluate(({ piece, every }) => {
        const real = window.fetch;
        window.pace = 'go';
        window.fetch = async (input, init) => {
            if (!new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith('/content')) return real(input, init);
            if (window.pace === 'gone') throw new TypeError('network error');
            const res = await real(input, init);
            if (!res.ok || !res.body) return res;
            const reader = res.body.getReader();
            let kept = new Uint8Array(0);
            return new Response(new ReadableStream({
                async pull(controller) {
                    await new Promise((resolve) => { setTimeout(resolve, window.pace === 'rush' ? 0 : every); });
                    while (window.pace === 'hold') await new Promise((resolve) => { setTimeout(resolve, 50); });
                    if (window.pace === 'gone') {
                        void reader.cancel().catch(() => {});
                        controller.error(new TypeError('network error'));
                        return;
                    }
                    while (kept.length === 0) {
                        const { done, value } = await reader.read();
                        if (done) {
                            controller.close();
                            return;
                        }
                        kept = value;
                    }
                    controller.enqueue(kept.slice(0, piece));
                    kept = kept.slice(piece);
                },
                cancel: (reason) => reader.cancel(reason),
            }, { highWaterMark: 0 }), { status: res.status, headers: res.headers });
        };
    }, { piece: CHUNK, every: EVERY_MS });
    const set = (mode) => () => transfer.evaluate((to) => { window.pace = to; }, mode);
    return { go: set('go'), rush: set('rush'), hold: set('hold'), gone: set('gone') };
}

test('an upload shows its speed and ETA while it moves, and neither before they are known, paused, reconnecting, stalled, nor once done', async ({ desktop }) => {
    test.setTimeout(240_000);
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    const file = madeUpFile('Paced é.bin', SIZE, 401);
    desktop.secrets.addFiles([file]);
    const pace = await paceUploads(await app.transferWindow());
    await window.locator('#file-input').setInputFiles([desktop.addFile(file)]);
    const card = uploadCard(window);
    await expect(uploadStatus(window)).toHaveText('Ready');
    await expect(lineOf(card), 'waiting').toHaveCount(0);

    await cardButton(card, 'Upload').click();
    await expect(uploadStatus(window)).toHaveText(/^Uploading · \d+% Complete$/);
    await expect(lineOf(card), 'its first bytes say nothing of its speed').toHaveCount(0);
    await expectLine(card, 'moving');
    await expect(lineOf(card).locator('xpath=preceding::*[@role="progressbar"][1]'), 'the line is under its bar').toBeVisible();

    await cardButton(card, 'Pause').click();
    await expect(uploadStatus(window)).toHaveText(/^Paused\. Kept until /);
    await expectNoLine(card, 'paused');
    await cardButton(card, 'Resume').click();
    await expectLine(card, 'resumed');

    pace.gone();
    await expect(uploadStatus(window)).toHaveText(/^Reconnecting… \d:\d\d left\.$/);
    await expectNoLine(card, 'reconnecting');
    pace.go();
    await expectLine(card, 'its server back');

    // Nothing new comes: the speed falls with time alone, and then there's none.
    pace.hold();
    const before = await lineOf(card).innerText();
    await expect(lineOf(card), 'falling, with nothing new').not.toHaveText(before);
    await expect(lineOf(card), 'stalled').toHaveCount(0, { timeout: 15_000 });
    await expect(uploadStatus(window)).toHaveText(/^Uploading · \d+% Complete$/);
    pace.go();
    await expectLine(card, 'moving again');

    await cardButton(card, 'Cancel').click();
    await expect(uploadStatus(window)).toHaveText('Cancelled');
    await expect(lineOf(card), 'cancelled').toHaveCount(0);
});

test('a download shows its speed and ETA while it moves, and neither paused, reconnecting, stalled, nor once saved', async ({ desktop, server }) => {
    test.setTimeout(240_000);
    const file = madeUpFile('Paced back é.bin', SIZE, 402);
    desktop.secrets.addFiles([file]);
    const { link } = await uploadWithCore(server, [file]);
    desktop.secrets.addLink(link);
    const app = await desktop.launch();
    const window = await app.window();
    await addLink(window, link);
    await expect(downloadStatus(window)).toHaveText('Ready');
    const pace = await paceDownloads(await app.transferWindow());
    const card = downloadCard(window);

    await cardButton(card, 'Download').click();
    await expectLine(card, 'moving');

    await cardButton(card, 'Pause').click();
    await expect(downloadStatus(window)).toHaveText(/^Paused\. Kept until /);
    await expectNoLine(card, 'paused');
    await cardButton(card, 'Resume').click();
    await expectLine(card, 'resumed');

    await pace.gone();
    await expect(downloadStatus(window)).toHaveText(/^Reconnecting… \d:\d\d left\.$/);
    await expectNoLine(card, 'reconnecting');
    await pace.go();
    await expectLine(card, 'its server back');

    await pace.hold();
    await expect(lineOf(card), 'stalled').toHaveCount(0, { timeout: 15_000 });
    await pace.go();
    await expectLine(card, 'moving again');

    await pace.rush();
    await expect(downloadStatus(window)).toHaveText('Saved to Downloads', { timeout: 60_000 });
    await expect(lineOf(card), 'saved').toHaveCount(0);
    expect(summary(fs.readFileSync(path.join(desktop.downloads, file.name)))).toEqual(summary(file.buffer));
});
