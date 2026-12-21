// Two looks the home page shares with the desktop app:
//
// - Copy on a link's box is an icon button that turns into a tick for 1.5 s,
//   with the "Link copied." toast: the upload's link and the direct transfer's.
// - A borderless dialog's title sits 16px from what's under it.
import { madeUpFile } from '../helpers/files.mjs';
import { ACCOUNTS_ON, openHome } from '../helpers/accounts.mjs';
import { expect, test } from '../helpers/test.mjs';
import { DIRECT_LINK, sendDirectFromHomePage, uploadFromHomePage } from '../helpers/webui.mjs';

/** Record what the page copies, in place of the clipboard. */
async function recordCopies(page) {
    await page.addInitScript(() => {
        window.copied = [];
        if (navigator.clipboard) navigator.clipboard.writeText = async (text) => { window.copied.push(text); };
    });
}

/**
 * Press a Copy button: its icon is a tick, still is 1 s on, and is the copy
 * icon again by 3 s; its name stays the same; the toast says so.
 */
async function expectTick(page, button, link) {
    await expect(button).toHaveText('content_copy');
    await button.click();
    await expect(button).toHaveText('check');
    await expect(button).toHaveAccessibleName('Copy Link');
    await expect(page.locator('#toast-host .toast-body').last()).toHaveText('Link copied.');
    await page.waitForTimeout(1_000);
    await expect(button, 'the tick, 1 s on').toHaveText('check', { timeout: 100 });
    await expect(button).toHaveText('content_copy', { timeout: 2_000 });
    expect(await page.evaluate(() => window.copied)).toEqual([link]);
}

test("Copy on the upload's link turns into a tick for 1.5 s", async ({ page }) => {
    await recordCopies(page);
    const link = await uploadFromHomePage(page, [madeUpFile('Ticked é.bin', 2_000, 21)], { encrypted: true });
    await expectTick(page, page.locator('#copyShare'), link);
});

test("Copy on the direct transfer's link turns into a tick for 1.5 s", async ({ page, browserName }) => {
    test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    await recordCopies(page);
    const { link } = await sendDirectFromHomePage(page, [madeUpFile('Ticked direct é.bin', 2_000, 22)]);
    expect(link).toMatch(DIRECT_LINK);
    await expectTick(page, page.locator('#copyP2PLink'), link);
    await page.locator('#cancelP2P').click();
});

test.describe('on a server with accounts on', () => {
    test.use({ serverEnv: ACCOUNTS_ON });

    test("every borderless dialog's title is 16px from what's under it", async ({ page }) => {
        await openHome(page);
        const modals = await page.locator('.modal:has(.modal-header.border-0)').evaluateAll((els) => els.map((el) => el.id));
        expect(modals, 'borderless dialogs on the home page').toEqual(expect.arrayContaining(['insecureUploadModal', 'plainHttpModal', 'signInModal', 'redeemModal', 'rotateModal', 'deleteUploadModal']));
        for (const id of modals) {
            // Shown as the page shows it, measured, and closed again.
            const gap = await page.evaluate(async (modalId) => {
                const el = document.getElementById(modalId);
                const modal = window.bootstrap.Modal.getOrCreateInstance(el);
                const shown = new Promise((resolve) => el.addEventListener('shown.bs.modal', resolve, { once: true }));
                modal.show();
                await shown;
                const title = el.querySelector('.modal-title').getBoundingClientRect();
                const body = Array.from(el.querySelectorAll('.modal-body')).find((b) => !b.hidden);
                const under = body.getBoundingClientRect().top + parseFloat(getComputedStyle(body).paddingTop);
                const hidden = new Promise((resolve) => el.addEventListener('hidden.bs.modal', resolve, { once: true }));
                modal.hide();
                await hidden;
                return under - title.bottom;
            }, id);
            expect(Math.abs(gap - 16), `${id}: ${gap}px from its title to what's under it`).toBeLessThanOrEqual(1);
        }
    });
});
