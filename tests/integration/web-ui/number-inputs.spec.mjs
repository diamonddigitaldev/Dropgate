// The home page's Lifetime and Max downloads boxes, typed in as a person does:
// the number in the box deleted, then a new one typed. An emptied box stays
// empty while it's typed in, so its number can be replaced (a phone's keyboard
// can't type over a selection), and is put right once it's left, or when the
// upload starts: Lifetime to 0.5, Max downloads to 1.
import { madeUpFile } from '../helpers/files.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, test } from '../helpers/test.mjs';

const HOUR = 60 * 60 * 1000;

// Unlimited downloads, so 0 can be typed.
test.use({ serverEnv: { UPLOAD_MAX_FILE_DOWNLOADS: '0', ENABLE_P2P: 'false' } });

/** Open the home page with a file chosen. */
async function chooseAFile(page, seed) {
    const file = madeUpFile(`Typed in é ${seed}.bin`, 2_000, seed);
    secretsOf(page).addFiles([file]);
    await page.goto('/');
    await expect(page.locator('#securityText')).toHaveText(/^End-to-end encrypted\./);
    await page.locator('#fileInput').setInputFiles([file]);
    await expect(page.locator('#startBtn')).toBeEnabled();
}

/** Delete what's in a box, a key at a time, as a phone's keyboard does. */
async function empty(box, touch) {
    if (touch) await box.tap();
    else await box.click();
    await box.press('End');
    const length = (await box.inputValue()).length;
    for (let i = 0; i < length; i++) await box.press('Backspace');
}

/** Start the upload, and return what the page asked the server for once it's done. */
async function upload(page) {
    const started = page.waitForRequest((req) => req.method() === 'POST' && new URL(req.url()).pathname === '/api/v4/uploads');
    await page.locator('#startBtn').click();
    const asked = (await started).postDataJSON();
    await expect(page.locator('#shareTitle')).toHaveText(/upload complete/i, { timeout: 30_000 });
    await expect(page.locator('#shareLink')).toHaveValue(/^http/);
    secretsOf(page).addLink(await page.locator('#shareLink').inputValue());
    return asked;
}

for (const touch of [false, true]) {
    test.describe(touch ? 'on a touch screen' : 'with a mouse and keyboard', () => {
        if (touch) test.use({ hasTouch: true });

        test('Max downloads can be emptied and 0 typed, and the upload asks for unlimited downloads', async ({ page }) => {
            await chooseAFile(page, 301);
            const box = page.locator('#maxDownloadsValue');
            await expect(box).toHaveValue('1');

            await empty(box, touch);
            await expect(box).toHaveValue('');
            await box.press('0');
            await expect(box).toHaveValue('0');
            await expect(page.locator('#maxDownloadsHelp')).toHaveText('0 means unlimited downloads.');

            expect((await upload(page)).maxDownloads).toBe(0);
        });

        test('Lifetime can be emptied and 2 typed, and the upload asks for 2 hours', async ({ page }) => {
            await chooseAFile(page, 302);
            const box = page.locator('#lifetimeValue');
            await expect(box).toHaveValue('24');

            await empty(box, touch);
            await expect(box).toHaveValue('');
            await box.press('2');
            await expect(box).toHaveValue('2');

            expect((await upload(page)).lifetimeMs).toBe(2 * HOUR);
        });

        test('an emptied box is put right once it is left', async ({ page }) => {
            await chooseAFile(page, 303);
            const lifetime = page.locator('#lifetimeValue');
            const maxDownloads = page.locator('#maxDownloadsValue');

            await empty(lifetime, touch);
            await empty(maxDownloads, touch);
            await expect(lifetime).toHaveValue('0.5');
            await expect(maxDownloads).toHaveValue('');
            await maxDownloads.blur();
            await expect(maxDownloads).toHaveValue('1');
        });

        test('boxes left empty are put right when the upload starts', async ({ page }) => {
            await chooseAFile(page, 304);
            await empty(page.locator('#lifetimeValue'), touch);
            await empty(page.locator('#maxDownloadsValue'), touch);
            await expect(page.locator('#maxDownloadsValue')).toHaveValue('');
            await expect(page.locator('#startBtn')).toBeEnabled();

            const asked = await upload(page);
            expect(asked.lifetimeMs).toBe(0.5 * HOUR);
            expect(asked.maxDownloads).toBe(1);
        });
    });
}
