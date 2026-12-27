// The space around the title on the home page's views and every other page
// with the plain-HTTP banner: 24px under it, or under its lead line, whether
// the banner or a card comes next; and 16px between the corner (Sign In, or
// who's signed in) and the title on a phone, where one is right above the
// other. Nothing scrolls sideways on a phone, with a long name in the corner.
import { ACCOUNTS_ON, newInvite, openHome, openMenu } from '../helpers/accounts.mjs';
import { expect, test } from '../helpers/test.mjs';

test.use({ serverEnv: ACCOUNTS_ON });

const LONG_NAME = 'Alexandra at the Northern Design Studio';
const PHONES = [320, 375, 393];

/**
 * The page's top: the space from the title (or its lead line) to what's shown
 * next, from the banner to its card, and from the corner's button to the title,
 * each null where there's none; and how far the page scrolls sideways.
 */
const topOf = (page) => page.evaluate(() => {
    const shown = (el) => el.getClientRects().length > 0;
    const next = (el) => {
        let to = el.nextElementSibling;
        while (to && !shown(to)) to = to.nextElementSibling;
        // The home page's panels, not their row, which starts a gutter above them.
        return to?.id === 'panels' ? to.firstElementChild.firstElementChild : to;
    };
    const space = (above, below) => Math.round((below.getBoundingClientRect().top - above.getBoundingClientRect().bottom) * 10) / 10;
    const title = document.getElementById('title-container');
    const lead = [...document.querySelectorAll('p.lead')].find(shown);
    const banner = document.getElementById('insecure-banner');
    const corner = [...document.querySelectorAll('#signInBtn, #accountBtn')].find(shown);
    return {
        under: space(lead ?? title, next(lead ?? title)),
        underBanner: shown(banner) ? space(banner, next(banner)) : null,
        corner: corner ? space(corner, title) : null,
        sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
});

/** Measure a view at each phone's width, and on a desktop. */
async function expectSpace(page, what, { banner, corner = true }) {
    for (const width of [...PHONES, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await expect.poll(() => topOf(page), { message: `${what} at ${width}px` }).toEqual({
            under: 24,
            underBanner: banner ? 24 : null,
            corner: corner ? (width === 1280 ? 4 : 16) : null,
            sideways: 0,
        });
    }
}

for (const banner of [false, true]) {
    test(`the home page, an invite, a new number and Accounts have the same space around the title, ${banner ? 'with the plain-HTTP banner' : 'with no banner'}`, async ({ page, baseURL, lanOrigin, server, secrets }) => {
        const origin = banner ? lanOrigin : baseURL;
        const invite = await newInvite(server, secrets, { name: LONG_NAME, role: 'admin' });
        await openHome(page, origin);
        await expectSpace(page, 'the home page, signed out', { banner });

        await page.goto(`${origin}/invite#${invite}`);
        await expect(page.locator('#inviteCard')).toBeVisible();
        await expectSpace(page, 'an invite', { banner });

        await page.locator('#inviteAccept').click();
        if (banner) await page.locator('#confirmPlainHttp').click();
        await expect(page.locator('#numberCard')).toBeVisible();
        await expect(page.locator('#plainHttpModal')).toBeHidden();
        await expect(page.locator('#accountName')).toHaveText(LONG_NAME);
        await expectSpace(page, 'a new account number', { banner });

        await page.locator('#numberContinue').click();
        await expect(page.locator('#panels')).toBeVisible();
        await expectSpace(page, 'the home page, signed in', { banner });

        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Accounts' }).click();
        await expect(page.locator('#accountsLists')).toBeVisible();
        await expectSpace(page, 'Accounts', { banner });
    });
}

test("the other pages' banner has the same space above it as below", async ({ page, lanOrigin }) => {
    for (const path of ['/0f0f0f0f-0000-4000-8000-000000000000', '/p2p', '/no-such-page', '/b/abc']) {
        await page.goto(`${lanOrigin}${path}`);
        await expect(page.locator('#insecure-banner')).toBeVisible();
        await expectSpace(page, path, { banner: true, corner: false });
    }
});
