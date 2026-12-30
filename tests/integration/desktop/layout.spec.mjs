// The desktop app's page at its smallest: nothing on Upload scrolls sideways
// (Linux's VM pass, 2026-10-04, saw a horizontal scrollbar under the link: the
// lifetime and downloads row's negative margins reached past the column), nor
// on Settings > Servers, where each server's row of them is now. The action
// bars' words never run under their buttons, however narrow the page. And the
// Servers tab names Share with Dropgate only on Windows, which has it. No help
// line in Settings leaves its last word alone on a line, or much of its width empty.
// And no scrollbar crowds what it scrolls.
import { madeUpFile } from '../helpers/files.mjs';
import { addLink, expect, openServers, test, uploadCard, uploadLink } from '../helpers/desktop.mjs';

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
    await expect(window.locator('#server-list .kit-settings-card-body').first()).toBeVisible();
    expect(await window.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'how far Settings > Servers scrolls sideways').toBeLessThanOrEqual(0);
    await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();

    // An upload's card as it is when it's done, with a long link.
    await desktop.upload(window, [madeUpFile('Narrow window.bin', 1_000, 90)], { encrypted: true });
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
    const link = await desktop.upload(window, [madeUpFile('Narrow bars.bin', 1_000, 91)], { encrypted: true });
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

/** The help lines shown that run to more than one line; those of them whose last word is alone on its own; and those of them, in a field of 300 px or more, that break with over 28% of it empty. */
const helpLines = (window) => window.evaluate(() => {
    const wrapped = [];
    const alone = [];
    const early = [];
    for (const line of document.querySelectorAll('.form-text')) {
        if (line.getClientRects().length === 0) continue;
        const words = [];
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            for (const word of node.data.matchAll(/\S+/g)) {
                const range = document.createRange();
                range.setStart(node, word.index);
                range.setEnd(node, word.index + word[0].length);
                words.push(range.getBoundingClientRect());
            }
        }
        if (words.length < 2 || words.at(-1).bottom - words[0].bottom < 5) continue;
        wrapped.push(line.textContent);
        if (words.at(-1).bottom - words.at(-2).bottom > 5) alone.push(line.textContent);
        const box = line.getBoundingClientRect();
        if (box.width >= 300 && words.some((word, i) => i > 0 && word.bottom - words[i - 1].bottom > 5 && box.right - words[i - 1].right > box.width * 0.28)) early.push(line.textContent);
    }
    return { wrapped, alone, early };
});

test('no help line in Settings leaves its last word alone on a line, or much of its width empty, at the window\'s smallest, its usual size and wider', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    await openServers(window);
    await window.getByRole('tab', { name: 'Privacy' }).click();
    await window.getByRole('switch', { name: 'Keep log on disk for troubleshooting' }).click();
    const wrapped = new Set();
    for (const width of [720, 780, 840, 900, 1_000, 1_200]) {
        const page = await window.evaluate(() => globalThis.innerWidth);
        await app.app.evaluate(({ BrowserWindow }, wide) => {
            const win = BrowserWindow.getAllWindows().find((one) => one.isVisible());
            win.setSize(wide, win.getSize()[1]);
        }, width);
        await expect.poll(() => window.evaluate(() => globalThis.innerWidth), { message: `the page, its window ${width} wide` }).not.toBe(page);
        for (const tab of ['Servers', 'Transfers', 'Privacy', 'Network', 'Update']) {
            await window.getByRole('tab', { name: tab }).click();
            const lines = await helpLines(window);
            expect(lines.alone, `last words alone in ${tab}, its window ${width} wide`).toEqual([]);
            expect(lines.early, `lines that break early in ${tab}, its window ${width} wide`).toEqual([]);
            for (const line of lines.wrapped) wrapped.add(line);
        }
    }
    expect([...wrapped].some((line) => line.startsWith('Saves a log')), "Privacy's help line, on more than one line at some width").toBe(true);
});

/** What scrolls now, by its id or class: how wide the space its scrollbar has is, and how close its content comes to the thumb, at the scrollbar's far side. */
const scrollers = (window) => window.evaluate(() => {
    const THUMB = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--scrollbar-width'));
    return [...document.querySelectorAll('*')].filter((element) => ['auto', 'scroll'].includes(getComputedStyle(element).overflowY)
        && element.scrollHeight > element.clientHeight && element.checkVisibility({ visibilityProperty: true }) && !element.matches('textarea')).map((element) => {
        const cs = getComputedStyle(element);
        const right = element.getBoundingClientRect().right - parseFloat(cs.borderRightWidth);
        const content = Math.max(...[...element.querySelectorAll('*')].filter((inner) => inner.checkVisibility()).map((inner) => inner.getBoundingClientRect().right));
        return { name: element.id || element.className, gap: Math.round(right - THUMB - content) };
    });
});

test('no scrollbar crowds what it scrolls: the uploads, Settings and an upload\'s files', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    await app.app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((one) => one.isVisible());
        win.setSize(...win.getMinimumSize());
    });
    const seen = [];
    const look = async (where) => {
        await expect.poll(async () => (await scrollers(window)).length, { message: `what scrolls in ${where}` }).toBeGreaterThan(0);
        const found = await scrollers(window);
        expect(found.filter(({ gap }) => gap < 8), `scrollbars less than 8 px from what they scroll, in ${where}`).toEqual([]);
        seen.push(...found.map(({ name }) => name));
    };
    for (const tab of ['Servers', 'Network']) {
        await openServers(window);
        await window.getByRole('tab', { name: tab }).click();
        await look(tab);
    }
    await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
    const files = Array.from({ length: 12 }, (_, i) => desktop.addFile(madeUpFile(`Scrolled ${i}.bin`, 1_000, 300 + i)));
    for (let i = 0; i < 4; i++) await window.locator('#file-input').setInputFiles(files);
    await expect(window.locator('#upload-grid .kit-card')).toHaveCount(4);
    await look('Upload');
    await uploadCard(window).getByRole('button', { name: 'Advanced Options' }).click();
    await expect(window.locator('.options-files')).toBeVisible();
    await look('Advanced Options');
    expect(seen).toEqual(expect.arrayContaining(['upload-area', 'options-files']));
});

test('the Servers tab mentions Share with Dropgate only on Windows', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await openServers(window);
    await expect(window.locator('#servers-help')).toHaveText(process.platform === 'win32'
        ? 'New uploads and Share with Dropgate go to the default server. With fallback on, the others are tried in this order.'
        : 'New uploads go to the default server. With fallback on, the others are tried in this order.');
});
