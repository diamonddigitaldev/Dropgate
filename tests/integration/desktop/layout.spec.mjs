// The desktop app's page at its smallest: nothing on Upload scrolls sideways
// (Linux's VM pass, 2026-10-04, saw a horizontal scrollbar under the link: the
// lifetime and downloads row's negative margins reached past the column), nor
// on Settings > Servers, where each server's row of them is now. The action
// bars' words never run under their buttons, however narrow the page. And the
// Servers tab names Share with Dropgate only on Windows, which has it.
import { madeUpFile } from '../helpers/files.mjs';
import { addLink, expect, openServers, test, uploadLink } from '../helpers/desktop.mjs';

/** How far an element's content reaches sideways past it, and the height of its horizontal scrollbar. */
const sideways = (window, selector) => window.evaluate((sel) => {
    const element = document.querySelector(sel);
    const cs = getComputedStyle(element);
    const borders = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    // A horizontal scrollbar takes its height from the element: offsetHeight counts it, clientHeight doesn't.
    return { overflowX: cs.overflowX, scrollbar: element.offsetHeight - element.clientHeight - borders };
}, selector);

test('at the window\'s smallest, with a link shown, nothing on Upload scrolls sideways', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    const min = await app.app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        const [width, height] = win.getMinimumSize();
        win.setSize(width, height);
        return { width, height };
    });
    expect(min.width, "the window's minimum width").toBeGreaterThan(0);
    await desktop.setUp(window);
    // The Servers tab, with the server's settings for new uploads shown.
    await openServers(window);
    await expect(window.locator('#server-list .server-body').first()).toBeVisible();
    expect(await window.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'how far Settings > Servers scrolls sideways').toBeLessThanOrEqual(0);
    await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();

    // An upload's card as it is when it's done, with a long link.
    await desktop.upload(window, [madeUpFile('Narrow window.bin', 1_000, 90)], { encrypted: false });
    await uploadLink(window).evaluate((input) => {
        input.value = `https://dropgate.example.test/40418c60-e655-4d32-ba0c-c225a94e8c3b#${'k'.repeat(43)}`;
    });
    await expect.poll(() => sideways(window, '#upload-area'), { message: "Upload's sideways overflow, and its horizontal scrollbar's height" })
        .toEqual({ overflowX: 'hidden', scrollbar: 0 });
    expect(await window.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'how far the page scrolls sideways').toBeLessThanOrEqual(0);
});

/**
 * Where an action bar's words run under its buttons: each pair of the
 * summary or the detail and a button whose boxes cross, by name. None, as it
 * should be, is [].
 */
const underButtons = (window, bar) => window.evaluate((sel) => {
    const root = document.querySelector(sel);
    const shown = (element) => element && !element.hidden && element.getClientRects().length > 0;
    const words = [...root.querySelectorAll('.kit-action-summary, .kit-action-detail')].filter(shown).filter((element) => element.textContent !== '');
    const buttons = [...root.querySelectorAll('.kit-action-buttons button')].filter(shown);
    const crossed = [];
    for (const word of words) {
        const a = word.getBoundingClientRect();
        for (const button of buttons) {
            const b = button.getBoundingClientRect();
            if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) crossed.push(`"${word.textContent}" under ${button.textContent}`);
        }
    }
    return crossed;
}, bar);

test('at the window\'s smallest, with its page zoomed, the action bars\' words on Upload and Download never run under their buttons', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    // Something finished, so Clear Finished shows, and something waiting, on each page.
    const link = await desktop.upload(window, [madeUpFile('Narrow bars.bin', 1_000, 91)], { encrypted: false });
    for (const [i, name] of ['Waiting with a long name one.bin', 'Waiting with a long name two.bin'].entries()) {
        await window.locator('#file-input').setInputFiles([desktop.addFile(madeUpFile(name, 2_000, 92 + i))]);
    }
    await expect(window.locator('#action-bar .kit-action-detail')).toHaveText('2 Ready');
    // The smallest window, at twice the size: what a person with large text sees.
    await app.app.evaluate(({ BrowserWindow }) => {
        // The main window: the transfer window, open since the upload, is never shown.
        const win = BrowserWindow.getAllWindows().find((one) => one.isVisible());
        const [width, height] = win.getMinimumSize();
        win.setSize(width, height);
        win.webContents.setZoomFactor(2);
    });
    await expect.poll(() => window.evaluate(() => window.innerWidth), { message: 'the page, zoomed' }).toBeLessThan(400);
    await expect.poll(() => underButtons(window, '#action-bar'), { message: "Upload's bar" }).toEqual([]);
    // Selected, its run button says how many.
    await window.locator('#upload-grid .kit-card').last().locator('.kit-card-meta').click();
    await expect(window.locator('#action-bar .kit-action-buttons .btn-primary')).toHaveText('Upload 1 Selected');
    await expect.poll(() => underButtons(window, '#action-bar'), { message: "Upload's bar, with one selected" }).toEqual([]);

    await addLink(window, link);
    await expect(window.locator('#download-grid .kit-card .kit-card-status')).toHaveText('Ready');
    await addLink(window, link);
    await expect(window.locator('#download-action-bar .kit-action-detail')).toHaveText('2 Ready');
    await expect.poll(() => underButtons(window, '#download-action-bar'), { message: "Download's bar" }).toEqual([]);
});

test('the Servers tab mentions Share with Dropgate only on Windows', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await openServers(window);
    await expect(window.locator('#servers-help')).toHaveText(process.platform === 'win32'
        ? 'New uploads and Share with Dropgate go to the default server. With fallback on, the others are tried in this order.'
        : 'New uploads go to the default server. With fallback on, the others are tried in this order.');
});
