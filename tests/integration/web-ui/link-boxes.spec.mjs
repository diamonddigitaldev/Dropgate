// The boxes that only show a link show its start, focused or not: a finished
// upload's, a direct transfer's and a new invite's.
import { ACCOUNTS_ON, newAccount, openHome, openMenu, signInFromCorner } from '../helpers/accounts.mjs';
import { madeUpFile } from '../helpers/files.mjs';
import { expectStartInView } from '../helpers/link-box.mjs';
import { expect, test } from '../helpers/test.mjs';
import { sendDirectFromHomePage, uploadFromHomePage } from '../helpers/webui.mjs';

// As narrow as a small phone: no link fits its box.
test.use({ viewport: { width: 320, height: 720 } });

test("an upload's link shows its start, focused by script, by Tab or by a click", async ({ page }) => {
    const link = await uploadFromHomePage(page, [madeUpFile('Start in view é.bin', 2_000, 31)], { encrypted: true });
    await expectStartInView(page, page.locator('#shareLink'), link);
});

test("a direct transfer's link shows its start, focused by script, by Tab or by a click", async ({ page, browserName }) => {
    test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    const { link } = await sendDirectFromHomePage(page, [madeUpFile('Start in view, direct é.bin', 2_000, 32)]);
    await expectStartInView(page, page.locator('#p2pLink'), link);
    await page.locator('#cancelP2P').click();
});

test.describe('on a server with accounts on', () => {
    test.use({ serverEnv: ACCOUNTS_ON });

    test("a new invite's link shows its start, focused by script, by Tab or by a click", async ({ page, server, secrets, baseURL }) => {
        const { number } = await newAccount(server, secrets, { role: 'admin' });
        await openHome(page);
        await signInFromCorner(page, number);
        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Accounts' }).click();
        await page.locator('#inviteNewBtn').click();
        await page.locator('#inviteNewGo').click();
        const box = page.locator('#inviteReadyLink');
        await expect(box).toHaveValue(new RegExp(`^${baseURL}/invite#`));
        await expectStartInView(page, box, await box.inputValue());
        await page.locator('#inviteReadyDone').click();
    });
});
