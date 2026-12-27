// A Copy the browser refuses, from its clipboard and from the text box the
// page falls back to: the toast says it couldn't be copied, once, and the
// button doesn't tick. The download page's Copy Link is in
// plain-http-download.spec.mjs.
import { madeUpFile } from '../helpers/files.mjs';
import { ACCOUNTS_ON, newInvite, openMenu } from '../helpers/accounts.mjs';
import { iconsSeen, NEW_TOAST, watchCopy } from '../helpers/copy-press.mjs';
import { expect, test } from '../helpers/test.mjs';
import { sendDirectFromHomePage, uploadFromHomePage } from '../helpers/webui.mjs';

/** Have the browser refuse every copy. */
const refuseCopies = (page) => page.addInitScript(() => {
    window.tries = [];
    if (navigator.clipboard) navigator.clipboard.writeText = async () => { window.tries.push('clipboard'); throw new DOMException('Refused.', 'NotAllowedError'); };
    document.execCommand = (command) => { window.tries.push(command); return false; };
});

async function expectRefused(page, button, said) {
    const toasts = page.locator(`#toast-host ${NEW_TOAST}`);
    await page.evaluate(() => { window.tries = []; });
    await watchCopy(button);
    await button.click();
    await expect(toasts).toHaveCount(1);
    await expect(toasts.last()).toHaveClass(/\btoast-danger\b/);
    await expect(toasts.last().locator('.toast-body')).toHaveText(said);
    expect(await iconsSeen(button), 'no tick, at any time').toEqual([]);
    await expect(button).toHaveText('content_copy');
    expect(await page.evaluate(() => window.tries), 'what was tried').toEqual(['clipboard', 'copy']);
    await toasts.last().getByRole('button', { name: 'Dismiss' }).click();
    await expect(toasts).toHaveCount(0);
}

test("an upload's link that can't be copied is said not to be", async ({ page }) => {
    await refuseCopies(page);
    await uploadFromHomePage(page, [madeUpFile('Refused é.bin', 2_000, 31)], { encrypted: true });
    await expectRefused(page, page.locator('#copyShare'), "Couldn't copy the link.");
});

test("a direct transfer's link that can't be copied is said not to be", async ({ page, browserName }) => {
    test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    await refuseCopies(page);
    await sendDirectFromHomePage(page, [madeUpFile('Refused direct é.bin', 2_000, 32)]);
    await expectRefused(page, page.locator('#copyP2PLink'), "Couldn't copy the link.");
    await page.locator('#cancelP2P').click();
});

test.describe('on a server with accounts on', () => {
    test.use({ serverEnv: ACCOUNTS_ON });

    test("a new account number, and a new invite's link, that can't be copied are said not to be", async ({ page, server, secrets }) => {
        await refuseCopies(page);
        await page.goto(`/invite#${await newInvite(server, secrets, { name: 'Ada', role: 'admin' })}`);
        await page.locator('#inviteAccept').click();
        await expect(page.locator('#newNumber')).not.toHaveValue('');
        secrets.addNumber((await page.locator('#newNumber').inputValue()).replaceAll(' ', ''));
        await expectRefused(page, page.locator('#newNumberCopy'), "Couldn't copy the number.");
        await page.locator('#numberContinue').click();

        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
        await page.locator('#rotateGo').click();
        await expect(page.locator('#rotateNumber')).not.toHaveValue('');
        secrets.addNumber((await page.locator('#rotateNumber').inputValue()).replaceAll(' ', ''));
        await expectRefused(page, page.locator('#rotateCopy'), "Couldn't copy the number.");
        await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click();

        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Accounts' }).click();
        await page.locator('#inviteNewBtn').click();
        await page.locator('#inviteNewGo').click();
        await expect(page.locator('#inviteReadyLink')).toHaveValue(/#[A-Za-z0-9_-]{43}$/);
        secrets.addInvite(await page.locator('#inviteReadyLink').inputValue());
        await expectRefused(page, page.locator('#inviteReadyCopy'), "Couldn't copy the link.");
    });
});
