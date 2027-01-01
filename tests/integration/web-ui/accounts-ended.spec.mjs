// The home page when its sign-in ends under it, and when what it asked comes
// back late, on a server with accounts on. The words are checked exactly.
//
// - An upload whose sign-in ends part-way (its number rotated on another
//   device) asks for another, and carries on with it; cancelled, it fails.
// - Rotated on this page, the upload under way goes on with the new token,
//   and asks nothing, even with Rotate's answer still on its way.
// - Where the server can't say whether the sign-in stands, it isn't dropped.
// - An upload cancelled while Sign In waits for it takes the dialog with it.
// - Rotate Account Number with a sign-in that has ended asks for another.
// - Nothing closes a dialog whose answer is on its way.
// - An answer about a sign-in that has gone since changes nothing of the one
//   there now.
// - With accounts off, there's no Sign In.
import { madeUpFile } from '../helpers/files.mjs';
import { account, ACCOUNTS_ON, enterNumber, newAccount, newInvite, NUMBER_SHOWN, openHome, openMenu, signInDialog, signInFromCorner } from '../helpers/accounts.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, test } from '../helpers/test.mjs';

const ENDED = 'Your sign-in has expired. Sign in again to carry on.';
const CHUNKS = '**/api/v4/upload/chunks/*';

/** How often the page has asked the server who is signed in. */
const asksWho = (server) => server.requests().filter((r) => r.method === 'GET' && r.url === '/api/v4/account').length;

/** Hold the page's requests to `url` until let go. Held `late`, the server has had each and only its answer waits. */
async function hold(page, url, { late = false } = {}) {
    let letGo;
    const free = new Promise((resolve) => { letGo = resolve; });
    let count = 0;
    await page.route(url, async (route) => {
        const response = late ? await route.fetch() : null;
        count++;
        await free;
        if (response) await route.fulfill({ response });
        else await route.continue();
    });
    return { letGo, count: () => count };
}

/** Signed in, with an upload under way whose first chunk is held. */
async function uploading(page, number, name, seed) {
    await openHome(page);
    await signInFromCorner(page, number);
    const chunk = await hold(page, CHUNKS);
    const file = madeUpFile(name, 200_000, seed);
    secretsOf(page).addFiles([file]);
    await page.locator('#fileInput').setInputFiles([file]);
    await page.locator('#startBtn').click();
    await expect.poll(chunk.count, { message: 'the chunk on its way' }).toBe(1);
    return chunk;
}

/** The number, rotated by someone signed in elsewhere: every sign-in with the old one ends. */
async function rotateElsewhere(server, secrets, token) {
    const rotated = await (await account.rotate(server, { Authorization: `Bearer ${token}` })).json();
    secrets.addAccount(rotated);
    return rotated.number;
}

/** Signed in, in the corner. (Signed out, its hidden menu can still hold a name.) */
async function expectSignedIn(page, name) {
    await expect(page.locator('#accountBtn')).toBeVisible();
    await expect(page.locator('#accountName')).toHaveText(name);
}

async function expectUploaded(page) {
    await expect(page.locator('#shareCard')).toBeVisible({ timeout: 30_000 });
    secretsOf(page).addLink(await page.locator('#shareLink').inputValue());
}

/** Open Rotate Account Number from the menu, and press Rotate. */
async function pressRotate(page) {
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
    await page.locator('#rotateGo').click();
}

test.describe('with accounts on', () => {
    test.use({ serverEnv: ACCOUNTS_ON });

    test('an upload whose sign-in ends part-way asks for another, and carries on with it', async ({ page, server, secrets }) => {
        const { number, token } = await newAccount(server, secrets, { name: 'Sam' });
        const chunk = await uploading(page, number, 'Ended part-way é.bin', 41);
        expect(asksWho(server), 'a sign-in that works is only used').toBe(0);
        const next = await rotateElsewhere(server, secrets, token);
        chunk.letGo();
        await expect(signInDialog(page).locator('#signInReason')).toHaveText(ENDED);
        await expect(page.locator('#accountBtn')).toBeHidden();
        expect(asksWho(server)).toBe(1);
        await enterNumber(page, next);
        await expect(signInDialog(page)).toBeHidden();
        await expectUploaded(page);
        await expectSignedIn(page, 'Sam');
    });

    test('an upload whose sign-in ends part-way fails once Sign In is cancelled', async ({ page, server, secrets }) => {
        const { number, token } = await newAccount(server, secrets, { name: 'Sam' });
        const chunk = await uploading(page, number, 'Ended and cancelled é.bin', 42);
        await rotateElsewhere(server, secrets, token);
        chunk.letGo();
        await signInDialog(page).getByRole('button', { name: 'Cancel' }).click();
        await expect(signInDialog(page)).toBeHidden();
        await expect(page.locator('#toast-host .toast-danger')).toHaveCount(1);
        await expect(page.locator('#shareCard')).toBeHidden();
        await expect(page.locator('#signInBtn')).toBeVisible();
        expect(server.storedFiles(), 'files the server holds').toEqual([]);
    });

    test('an upload cancelled while Sign In waits for it takes the dialog with it', async ({ page, server, secrets }) => {
        const { number, token } = await newAccount(server, secrets, { name: 'Sam' });
        const chunk = await uploading(page, number, 'Cancelled while asked é.bin', 43);
        await rotateElsewhere(server, secrets, token);
        chunk.letGo();
        await expect(signInDialog(page).locator('#signInReason')).toHaveText(ENDED);
        // Its Cancel is behind the dialog, so it's pressed by script.
        await page.locator('#cancelStandardUpload').evaluate((button) => button.click());
        await expect(signInDialog(page)).toBeHidden();
        await expect(page.locator('#toast-host')).toContainText('Upload cancelled');
    });

    test("where the server can't say whether a sign-in stands, it isn't dropped", async ({ page, server, secrets }) => {
        const { number, token } = await newAccount(server, secrets, { name: 'Sam' });
        const chunk = await uploading(page, number, 'Nobody to ask é.bin', 44);
        await rotateElsewhere(server, secrets, token);
        await page.route('**/api/v4/account', (route) => route.abort());
        chunk.letGo();
        await expect(page.locator('#toast-host .toast-danger')).toHaveCount(1);
        await expect(signInDialog(page)).toBeHidden();
        await expectSignedIn(page, 'Sam');
    });

    test('an upload under way goes on after Rotate Account Number, and asks nothing', async ({ page, server, secrets }) => {
        const { number } = await newAccount(server, secrets, { name: 'Sam' });
        const chunk = await uploading(page, number, 'Rotated meanwhile é.bin', 45);
        await pressRotate(page);
        await expect(page.locator('#rotateNumber')).toHaveValue(NUMBER_SHOWN);
        await page.locator('#rotateDone').click();
        await expect(page.locator('#rotateModal')).toBeHidden();
        chunk.letGo();
        await expectUploaded(page);
        expect(asksWho(server)).toBe(1);
        await expect(signInDialog(page)).toBeHidden();
        await expectSignedIn(page, 'Sam');
    });

    test("an upload that finds its token replaced waits for Rotate's answer, still on its way", async ({ page, server, secrets }) => {
        const { number } = await newAccount(server, secrets, { name: 'Sam' });
        const chunk = await uploading(page, number, 'Rotating meanwhile é.bin', 46);
        const rotation = await hold(page, '**/api/v4/account/number', { late: true });
        await pressRotate(page);
        await expect.poll(rotation.count, { message: "Rotate's answer" }).toBe(1);
        const asked = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v4/account' && r.status() === 401);
        chunk.letGo();
        await asked;
        await expectSignedIn(page, 'Sam');
        rotation.letGo();
        await expect(page.locator('#rotateNumber')).toHaveValue(NUMBER_SHOWN);
        await page.locator('#rotateDone').click();
        await expectUploaded(page);
        await expect(signInDialog(page)).toBeHidden();
        await expectSignedIn(page, 'Sam');
    });

    test('Rotate Account Number with a sign-in that has ended asks for another', async ({ page, server, secrets }) => {
        const { number, token } = await newAccount(server, secrets, { name: 'Sam' });
        await openHome(page);
        await signInFromCorner(page, number);
        const next = await rotateElsewhere(server, secrets, token);
        await pressRotate(page);
        await expect(signInDialog(page).locator('#signInReason')).toHaveText(ENDED);
        await expect(page.locator('#rotateModal')).toBeHidden();
        await expect(page.locator('#accountBtn')).toBeHidden();
        await enterNumber(page, next);
        await expect(signInDialog(page)).toBeHidden();
        await pressRotate(page);
        await expect(page.locator('#rotateNumber')).toHaveValue(NUMBER_SHOWN);
    });

    test('nothing closes a dialog whose answer is on its way', async ({ page, server, secrets, baseURL }) => {
        const { number } = await newAccount(server, secrets, { name: 'Sam' });
        const invite = await newInvite(server, secrets, { name: 'Jordan' });
        /** Escape, and the dialog closed by script as its close button would, leave it open until it's answered. */
        const staysOpen = async (modal, busy, held) => {
            await expect(page.locator(busy)).toBeDisabled();
            await expect.poll(held.count).toBe(1);
            await page.keyboard.press('Escape');
            await page.locator(modal).evaluate((el) => window.bootstrap.Modal.getInstance(el).hide());
            // Closing would take off its class at once.
            await expect(page.locator(modal)).toHaveClass(/\bshow\b/);
            held.letGo();
        };
        await openHome(page);
        const signingIn = await hold(page, '**/api/v4/account/sign-in');
        await page.locator('#signInBtn').click();
        await enterNumber(page, number);
        await staysOpen('#signInModal', '#signInGo', signingIn);
        await expect(signInDialog(page)).toBeHidden();
        await expectSignedIn(page, 'Sam');

        const rotating = await hold(page, '**/api/v4/account/number');
        await pressRotate(page);
        await staysOpen('#rotateModal', '#rotateGo', rotating);
        await expect(page.locator('#rotateNumber')).toHaveValue(NUMBER_SHOWN);
        await page.locator('#rotateDone').click();
        await expect(page.locator('#rotateModal')).toBeHidden();

        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Sign Out' }).click();
        await page.locator('#signInBtn').click();
        await signInDialog(page).getByRole('button', { name: 'Redeem Invite' }).click();
        await page.locator('#redeemLink').fill(`${baseURL}/invite#${invite}`);
        const redeeming = await hold(page, '**/api/v4/account/redeem');
        await page.locator('#redeemGo').click();
        await staysOpen('#redeemModal', '#redeemGo', redeeming);
        await expect(page.locator('#newNumber')).toHaveValue(NUMBER_SHOWN);
    });

    for (const { button, what } of [{ button: 'Make User', what: 'a role' }, { button: 'Disable', what: 'a disabling' }]) {
        test(`an answer about ${what} that comes after signing out leaves whoever is signed in now alone`, async ({ page, server, secrets }) => {
            const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
            const priya = await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
            await openHome(page);
            await signInFromCorner(page, number);
            await openMenu(page);
            await page.getByRole('menuitem', { name: 'Accounts' }).click();
            const change = await hold(page, '**/api/v4/admin/account', { late: true });
            await page.locator('#accountsList .acc-row').filter({ hasText: 'Will' }).getByRole('button', { name: button, exact: true }).click();
            await expect.poll(change.count, { message: 'the change made' }).toBe(1);
            await openMenu(page);
            await page.getByRole('menuitem', { name: 'Sign Out' }).click();
            await signInFromCorner(page, priya.number);
            // Signing out said so, and that goes by itself.
            await expect(page.locator('#toast-host .toast-note')).toHaveCount(0, { timeout: 15_000 });
            const answered = page.waitForResponse('**/api/v4/admin/account');
            change.letGo();
            await answered;
            await page.evaluate(() => new Promise((resolve) => { setTimeout(resolve, 200); }));
            expect(await page.locator('#toast-host .toast-note').count(), 'said of whoever is signed in now').toBe(0);
            // Still an admin's menu, whose list the server still gives.
            await openMenu(page);
            await page.getByRole('menuitem', { name: 'Accounts' }).click();
            await expect(page.locator('#accountsList .acc-row')).toHaveCount(2);
            await expectSignedIn(page, 'Priya');
        });
    }
});

test('with accounts off, there is no Sign In, and an upload asks for none', async ({ page }) => {
    await openHome(page);
    await expect(page.locator('#accountBar')).toBeHidden();
    const file = madeUpFile('No accounts é.bin', 2_000, 47);
    secretsOf(page).addFiles([file]);
    await page.locator('#fileInput').setInputFiles([file]);
    await page.locator('#startBtn').click();
    await expectUploaded(page);
    await expect(page.locator('#accountBar')).toBeHidden();
});
