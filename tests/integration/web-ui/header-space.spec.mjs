// The top of every page and every view of the home page: each has a line under
// the title, with 24px under that, whether the plain-HTTP banner or a card comes
// next. The corner (Sign In, or who's signed in) is 16px from the page's top and
// right edges in every view, at least 16px above the title, and takes no room
// with accounts off. Nothing scrolls sideways on a phone, with a long name in
// the corner.
import { ACCOUNTS_ON, newAccount, newInvite, openHome, openMenu, signInFromCorner } from '../helpers/accounts.mjs';
import { expect, test } from '../helpers/test.mjs';

test.use({ serverEnv: ACCOUNTS_ON });

const LONG_NAME = 'Alexandra at the Northern Design Studio';
const PHONES = [320, 375, 393];

/**
 * The page's top: whether there's a line under the title, and whether it leaves
 * one word alone on its last row; the space from it to what's shown next and
 * from the banner to its card, the corner's button's distance from the page's
 * top and right edges, and whether the title is at least 16px under it, each
 * null where there's none; and how far the page scrolls sideways.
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
    const lastRowHasOneWord = (el) => {
        const text = el.firstChild;
        const range = document.createRange();
        const tops = [...text.data.matchAll(/\S+/g)].map((word) => {
            range.setStart(text, word.index);
            range.setEnd(text, word.index + word[0].length);
            return Math.round(range.getBoundingClientRect().top);
        });
        return tops.length > 1 && tops.at(-1) - tops.at(-2) > 2;
    };
    const title = document.getElementById('title-container');
    const lead = [...document.querySelectorAll('p.lead')].find(shown);
    const banner = document.getElementById('insecure-banner');
    const corner = [...document.querySelectorAll('#signInBtn, #accountBtn')].find(shown);
    return {
        line: Boolean(lead?.textContent.trim()),
        alone: lead ? lastRowHasOneWord(lead) : null,
        under: space(lead ?? title, next(lead ?? title)),
        underBanner: shown(banner) ? space(banner, next(banner)) : null,
        corner: corner ? [corner.getBoundingClientRect().top + window.scrollY, document.documentElement.clientWidth - corner.getBoundingClientRect().right].map(Math.round) : null,
        clear: corner ? space(corner, title) >= 16 : null,
        sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
});

/** Measure a view at each phone's width, and on a desktop. */
async function expectSpace(page, what, { banner, corner = true }) {
    for (const width of [...PHONES, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await expect.poll(() => topOf(page), { message: `${what} at ${width}px` }).toEqual({
            line: true,
            alone: false,
            under: 24,
            underBanner: banner ? 24 : null,
            corner: corner ? [16, 16] : null,
            clear: corner ? true : null,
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

test("the other pages have a line too, and their banner the same space above it as below", async ({ page, lanOrigin }) => {
    for (const path of ['/0f0f0f0f-0000-4000-8000-000000000000', '/p2p', '/no-such-page', '/b/abc']) {
        await page.goto(`${lanOrigin}${path}`);
        await expect(page.locator('#insecure-banner')).toBeVisible();
        await expectSpace(page, path, { banner: true, corner: false });
    }
});

const WINDOWS = [[1280, 800], [1000, 420], [667, 375], [375, 667], [320, 480]];

test('in any window, the corner covers nothing, and its menu opens inside the page', async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: LONG_NAME, role: 'admin' });
    await openHome(page);
    await signInFromCorner(page, number);
    for (const [width, height] of WINDOWS) {
        const at = `at ${width} x ${height}`;
        await page.setViewportSize({ width, height });
        await openMenu(page);
        const found = await page.evaluate(() => {
            const box = (el) => el.getBoundingClientRect();
            const corner = box(document.getElementById('accountBtn'));
            const menu = box(document.getElementById('accountMenuList'));
            const meets = (b) => corner.left < b.right && b.left < corner.right && corner.top < b.bottom && b.top < corner.bottom;
            const page = document.documentElement;
            return {
                covered: ['#title-container img', '#title-container h1', '#tagline', '#panels .card'].filter((s) => meets(box(document.querySelector(s)))),
                sides: menu.left >= 0 && menu.right <= page.clientWidth,
                // A menu taller than the window is reached by scrolling.
                ends: menu.top + window.scrollY >= 0 && menu.bottom + window.scrollY <= page.scrollHeight,
                under: menu.top >= corner.bottom,
                sideways: page.scrollWidth - page.clientWidth,
            };
        });
        expect(found, at).toEqual({ covered: [], sides: true, ends: true, under: true, sideways: 0 });
        // Drawn over the page, its last item can be reached and pressed.
        await page.keyboard.press('End');
        await page.getByRole('menuitem', { name: 'Sign Out' }).click({ trial: true });
        await page.keyboard.press('Escape');
        await expect(page.getByRole('menu')).toBeHidden();
    }
});

test.describe('with accounts off', () => {
    test.use({ serverEnv: {} });

    test('the corner takes no room', async ({ page }) => {
        await openHome(page);
        await page.setViewportSize({ width: 375, height: 667 });
        await expect(page.locator('#accountBar')).toBeHidden();
        // The page is longer than the window, so its title is at the top: only the page's own 16px is above it, once it has faded in.
        await expect.poll(() => page.locator('#title-container').evaluate((el) => Math.round(el.getBoundingClientRect().top + window.scrollY))).toBe(16);
    });
});
