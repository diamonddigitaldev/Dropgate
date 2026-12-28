// Every status box in the web UI has as much space below its last line as
// above its first, in each status it can show, in the light theme and the dark.
// A box whose buttons or details are hidden mustn't keep their room.
import crypto from 'node:crypto';
import { expectEvenSpace } from '../helpers/even-space.mjs';
import { madeUpFile } from '../helpers/files.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, test } from '../helpers/test.mjs';
import { download, openDirectLink, openLink, sendDirectFromHomePage, statsBoxOut, uploadFromHomePage } from '../helpers/webui.mjs';

for (const colorScheme of ['light', 'dark']) {
    test.describe(`in the ${colorScheme} theme`, () => {
        test.use({ colorScheme, serverEnv: { UPLOAD_MAX_PAUSE_MINUTES: '30' } });

        test('the download page: ready, downloaded, and a key that opens nothing', async ({ page }) => {
            const file = madeUpFile('Evenly spaced é.bin', 2_000, 401);
            const link = await uploadFromHomePage(page, [file], { encrypted: true });
            await expectEvenSpace(page.locator('#shareCard'), 'the home page, upload complete');

            await openLink(page, link);
            await expect(page.locator('#download-button')).toBeVisible();
            await expectEvenSpace(page.locator('#status-card'), 'ready to download');
            await download(page, page.locator('#download-button'));
            await expect(page.locator('#status-title')).toHaveText(/download complete/i);
            await expectEvenSpace(page.locator('#status-card'), 'download complete');

            // The same upload with another key: nothing it can open.
            const wrong = `${link.split('#')[0]}#${crypto.randomBytes(32).toString('base64url')}`;
            secretsOf(page).addLink(wrong);
            await openLink(page, wrong);
            await expect(page.locator('#status-title')).not.toHaveText(/preparing/i);
            await expect(page.locator('#download-button')).toBeHidden();
            await expectEvenSpace(page.locator('#status-card'), `a key that opens nothing ("${await page.locator('#status-title').innerText()}")`);
        });

        test("a bundle's page: ready, and downloaded as a ZIP", async ({ page }) => {
            const link = await uploadFromHomePage(page, [madeUpFile('First evenly.bin', 2_000, 404), madeUpFile('Second evenly.bin', 3_000, 405)], { encrypted: true });
            await openLink(page, link);
            await expect(page.locator('#download-all-button')).toBeVisible();
            await expectEvenSpace(page.locator('#status-card'), 'a bundle, ready to download');
            await download(page, page.locator('#download-all-button'));
            await expect(page.locator('#status-title')).toHaveText(/download complete/i);
            await expectEvenSpace(page.locator('#status-card'), 'a bundle, downloaded');
        });

        test('not found, and a link from an older version', async ({ page }) => {
            await openLink(page, `/${crypto.randomUUID()}`);
            await expect(page.locator('#status-title')).toHaveText(/not found/i);
            await expectEvenSpace(page.locator('#status-card'), 'not found');

            await openLink(page, `/b/${crypto.randomUUID()}`);
            await expect(page.locator('#status-title')).toHaveText('Download Link Outdated');
            await expectEvenSpace(page.locator('#status-card'), 'a link from an older version');
        });

        test('the home page: an upload under way, and paused', async ({ page }) => {
            const file = madeUpFile('Held evenly é.bin', 12_000_000, 402);
            secretsOf(page).addFiles([file]);
            let sent = 0;
            await page.route('**/api/v4/upload/chunks/*', (route) => (++sent > 1 ? undefined : route.continue()));
            await page.goto('/');
            await page.locator('#fileInput').setInputFiles([file]);
            await page.locator('#startBtn').click();
            await expect.poll(() => sent, { message: 'the second chunk should be on its way' }).toBe(2);
            await expectEvenSpace(page.locator('#progressCard'), 'uploading');

            await statsBoxOut(page);
            await page.locator('#pauseStandardUpload').click();
            await expect(page.locator('#progressTitle')).toHaveText(/upload paused/i);
            await expectEvenSpace(page.locator('#progressCard'), 'upload paused');

            await page.locator('#cancelStandardUpload').click();
            await expect(page.locator('#toast-host')).toContainText(/upload cancelled/i);
            await page.unrouteAll({ behavior: 'ignoreErrors' });
        });

        test.describe('a direct transfer', () => {
            test.use({ localStun: true });
            test.beforeEach(({ browserName }) => {
                test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
            });

            test('waiting, offered, declined on both pages', async ({ page, otherContext }) => {
                const sent = await sendDirectFromHomePage(page, [madeUpFile('Declined evenly.bin', 1_000, 403)]);
                await expectEvenSpace(page.locator('#p2pWaitCard'), 'the sender, waiting');

                const receiver = await otherContext.newPage();
                await openDirectLink(receiver, sent.link, { connect: false });
                await expect(receiver.locator('#connect-button')).toBeVisible();
                await expectEvenSpace(receiver.locator('#status-card'), 'the receiver, before Connect');

                await receiver.locator('#connect-button').click();
                await expect(receiver.locator('#decline-button')).toBeVisible({ timeout: 30_000 });
                await expectEvenSpace(receiver.locator('#status-card'), 'the receiver, offered the files');

                await receiver.locator('#decline-button').click();
                await expect(receiver.locator('#title')).toHaveText('Transfer Declined', { timeout: 30_000 });
                await expectEvenSpace(receiver.locator('#status-card'), 'the receiver, declined');
                await expect(page.locator('#shareTitle')).toHaveText('Transfer Declined', { timeout: 30_000 });
                await expectEvenSpace(page.locator('#shareCard'), 'the sender, declined');
            });

            test('complete on both pages', async ({ page, otherContext }) => {
                const sent = await sendDirectFromHomePage(page, [madeUpFile('Delivered evenly.bin', 1_000, 406)]);
                const receiver = await otherContext.newPage();
                await openDirectLink(receiver, sent.link);
                await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
                await download(receiver, receiver.locator('#download-button'));
                await expect(receiver.locator('#title')).toHaveText('Transfer Complete', { timeout: 30_000 });
                await expectEvenSpace(receiver.locator('#status-card'), 'the receiver, complete');
                await expect(page.locator('#shareTitle')).toHaveText('Transfer Complete', { timeout: 30_000 });
                await expectEvenSpace(page.locator('#shareCard'), 'the sender, complete');
            });

            test('failed, with Retry', async ({ page, otherContext }) => {
                const sent = await sendDirectFromHomePage(page, [madeUpFile('Gone evenly.bin', 1_000, 407)]);
                await page.locator('#cancelP2P').click();
                const receiver = await otherContext.newPage();
                await openDirectLink(receiver, sent.link);
                await expect(receiver.locator('#title')).toHaveText('Transfer Failed', { timeout: 30_000 });
                await expect(receiver.locator('#retry-button')).toBeVisible();
                await expectEvenSpace(receiver.locator('#status-card'), 'the receiver, failed');
            });
        });
    });
}
