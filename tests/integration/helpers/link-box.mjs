// A box that only shows a link (the web pages' three and the desktop app's
// two) shows the link's start, however it's focused: by script, by Tab or by
// a click. Its end can still be scrolled to, and the whole link selected.
import { expect } from './test.mjs';

/**
 * Check a link's box, in a window narrow enough that the link doesn't fit.
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').Locator} box
 * @param {string} link
 */
export async function expectStartInView(page, box, link) {
    await expect(box).toHaveValue(link);
    expect(await box.evaluate((el) => el.scrollWidth - el.clientWidth), "how much of the link doesn't fit").toBeGreaterThan(20);
    const scrolled = () => box.evaluate((el) => el.scrollLeft);
    // Once the engine has done its own scrolling, which can come after the focus.
    const atStart = async (how) => {
        await expect(box).toBeFocused();
        await page.waitForTimeout(200);
        expect(await scrolled(), `how far the link is scrolled, ${how}`).toBe(0);
    };
    const leave = async () => {
        await box.evaluate((el) => el.blur());
        await page.waitForTimeout(100);
        expect(await scrolled(), 'how far the link is scrolled, unfocused').toBe(0);
    };

    await leave();
    await box.evaluate((el) => el.focus());
    await atStart('focused by script');

    // Tab, from what's before it, as a person gets there.
    await leave();
    await box.evaluate((el) => {
        const before = document.createElement('button');
        before.id = 'before-the-link';
        el.before(before);
        before.focus();
    });
    await page.keyboard.press('Tab');
    await atStart('focused by Tab');
    await page.evaluate(() => document.getElementById('before-the-link').remove());

    await leave();
    await box.click({ position: { x: 30, y: 10 } });
    await atStart('focused by a click');

    // All of it can be selected, and its end reached.
    await page.keyboard.press('ControlOrMeta+a');
    expect(await box.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)), 'what Select All selects').toBe(link);
    await box.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    await page.waitForTimeout(100);
    expect(await scrolled(), 'how far the link is scrolled, taken to its end').toBeGreaterThan(20);
    await leave();
}
