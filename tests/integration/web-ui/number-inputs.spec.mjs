// The home page's Lifetime and Max downloads boxes, typed in as a person does:
// the number in the box deleted, then a new one typed. As in the desktop app,
// what's typed is never changed: an emptied box stays empty while it's typed
// in, so its number can be replaced (a phone's keyboard can't type over a
// selection), and when it's left. A value the server doesn't take (empty, 0
// or less, not a number, not whole, over the server's limit) is said in red
// under the box, in the desktop app's words, and Upload is off until it's put
// right. Unlimited empties the Lifetime box, as the desktop app's does.
import { madeUpFile } from '../helpers/files.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, test } from '../helpers/test.mjs';

const HOUR = 60 * 60 * 1000;
const ENTER_LIFETIME = 'Enter a lifetime of more than 0.';

// Unlimited downloads, so 0 can be typed; files kept up to 24 hours, the default.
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

/**
 * Delete what's in a box, a key at a time, as a phone's keyboard does. A
 * number box that holds something that isn't a number (an "e") gives its
 * value as empty, so a few more keys than its value's length.
 */
async function empty(box, touch) {
    if (touch) await box.tap();
    else await box.click();
    await box.press('End');
    const length = (await box.inputValue()).length;
    for (let i = 0; i < Math.max(length, 4); i++) await box.press('Backspace');
}

/** Empty a box, then type `typed` into it a key at a time. */
async function typeInto(box, typed, touch) {
    await empty(box, touch);
    if (typed) await box.pressSequentially(typed);
}

/**
 * Whether a help line is red, in the colour Bootstrap gives a field in error
 * (--bs-form-invalid-color), and its box is marked invalid.
 */
const inError = (help) => help.evaluate((line) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--bs-form-invalid-color)';
    line.parentElement.append(probe);
    const invalidColour = getComputedStyle(probe).color;
    probe.remove();
    const box = line.parentElement.querySelector('input');
    return { red: getComputedStyle(line).color === invalidColour, invalid: box.getAttribute('aria-invalid') === 'true' };
});

/** The help line under a box says `text` in red, its box is marked invalid, and Upload is off. */
async function red(page, help, text) {
    await expect(help).toHaveText(text);
    await expect.poll(() => inError(help), { message: `"${text}" in red` }).toEqual({ red: true, invalid: true });
    await expect(page.locator('#startBtn')).toBeDisabled();
}

/** The help line says `text`, not in red, and Upload is on. */
async function fine(page, help, text) {
    await expect(help).toHaveText(text);
    await expect.poll(() => inError(help), { message: `"${text}" not in red` }).toEqual({ red: false, invalid: false });
    await expect(page.locator('#startBtn')).toBeEnabled();
}

/** Leave the box: what's in it stays as it was typed, and still red. */
async function leftAsTyped(page, box, help, text) {
    const typed = await box.inputValue();
    await box.blur();
    await page.locator('#startBtn').click({ force: true });
    await expect(box).toHaveValue(typed);
    await red(page, help, text);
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

        test(`Lifetime empty, 0, below 0 or not a number is red, "${ENTER_LIFETIME}", Upload off, and stays as typed once left; put right, the upload asks for it`, async ({ page }) => {
            await chooseAFile(page, 303);
            const box = page.locator('#lifetimeValue');
            const help = page.locator('#lifetimeHelp');
            await fine(page, help, 'Up to 24 hours.');

            for (const typed of ['', '0', '-1', 'e']) {
                await typeInto(box, typed, touch);
                await red(page, help, ENTER_LIFETIME);
                await leftAsTyped(page, box, help, ENTER_LIFETIME);
            }

            await typeInto(box, '1.5', touch);
            await fine(page, help, 'Up to 24 hours.');
            expect((await upload(page)).lifetimeMs).toBe(1.5 * HOUR);
        });

        test('Max downloads empty, below 0, not a number or not whole is red, "Enter a whole number: 0 or more.", Upload off, and stays as typed once left; put right, the upload asks for it', async ({ page }) => {
            await chooseAFile(page, 304);
            const box = page.locator('#maxDownloadsValue');
            const help = page.locator('#maxDownloadsHelp');
            await fine(page, help, '0 means unlimited downloads.');

            for (const typed of ['', '-1', 'e', '1.5']) {
                await typeInto(box, typed, touch);
                await red(page, help, 'Enter a whole number: 0 or more.');
                await leftAsTyped(page, box, help, 'Enter a whole number: 0 or more.');
            }

            await typeInto(box, '3', touch);
            await fine(page, help, '0 means unlimited downloads.');
            expect((await upload(page)).maxDownloads).toBe(3);
        });
    });
}

test.describe('a server allowing up to 5 downloads, and files kept up to 24 hours', () => {
    test.use({ serverEnv: { UPLOAD_MAX_FILE_DOWNLOADS: '5', ENABLE_P2P: 'false' } });

    test('a value over its limits, or none, is red in its words, Upload off, and stays as typed once left', async ({ page }) => {
        await chooseAFile(page, 305);
        const downloads = page.locator('#maxDownloadsValue');
        const downloadsHelp = page.locator('#maxDownloadsHelp');
        await fine(page, downloadsHelp, 'Up to 5 downloads.');
        for (const [typed, why] of [
            ['', 'Enter a whole number from 1 to 5.'],
            ['0', "This server doesn't allow unlimited downloads. It allows up to 5 downloads."],
            ['6', 'Too many: This server allows up to 5 downloads.'],
        ]) {
            await typeInto(downloads, typed, false);
            await red(page, downloadsHelp, why);
            await leftAsTyped(page, downloads, downloadsHelp, why);
        }
        await typeInto(downloads, '5', false);
        await fine(page, downloadsHelp, 'Up to 5 downloads.');

        const lifetime = page.locator('#lifetimeValue');
        const lifetimeHelp = page.locator('#lifetimeHelp');
        await typeInto(lifetime, '25', false);
        await red(page, lifetimeHelp, 'Too long: This server keeps files up to 24 hours.');
        await leftAsTyped(page, lifetime, lifetimeHelp, 'Too long: This server keeps files up to 24 hours.');
        // Either red keeps Upload off: one put right isn't enough.
        await typeInto(downloads, '', false);
        await typeInto(lifetime, '24', false);
        await red(page, downloadsHelp, 'Enter a whole number from 1 to 5.');
        await typeInto(downloads, '2', false);
        await fine(page, lifetimeHelp, 'Up to 24 hours.');

        const asked = await upload(page);
        expect([asked.lifetimeMs, asked.maxDownloads]).toEqual([24 * HOUR, 2]);
    });
});

test.describe('a server with no time limit', () => {
    test.use({ serverEnv: { UPLOAD_MAX_FILE_DOWNLOADS: '0', UPLOAD_MAX_FILE_LIFETIME_HOURS: '0', ENABLE_P2P: 'false' } });

    test('Unlimited empties the Lifetime box and turns it off; back to Hours, the box is empty and red until a lifetime is typed', async ({ page }) => {
        await chooseAFile(page, 306);
        const unit = page.locator('#lifetimeUnit');
        const box = page.locator('#lifetimeValue');
        const help = page.locator('#lifetimeHelp');

        await unit.selectOption('unlimited');
        await expect(box).toHaveValue('');
        await expect(box).toBeDisabled();
        await fine(page, help, 'No time limit on this server.');

        await unit.selectOption('hours');
        await expect(box).toHaveValue('');
        await expect(box).toBeEnabled();
        await red(page, help, ENTER_LIFETIME);

        await unit.selectOption('unlimited');
        await fine(page, help, 'No time limit on this server.');
        expect((await upload(page)).lifetimeMs).toBe(0);
    });
});
