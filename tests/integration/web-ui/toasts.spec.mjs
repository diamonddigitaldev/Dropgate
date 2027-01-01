// The home page's toasts are electron-kit's (kit.ui.toast()): centred at the
// top, newest last, each filled with its type's colour and a darker 4px left
// edge, black text on info and warning and white on success and danger. The
// host is a polite live region (role="status"), and a danger toast an alert of
// its own. Each goes after 4.5 s, or at once from its Dismiss button. It slides
// in 8px, and doesn't move under reduced motion. Its icon and close button are
// level with its message, on one line or several, measured and as drawn. Their
// contrast, in both themes, is in contrast.spec.mjs.
import { madeUpFile } from '../helpers/files.mjs';
import { expect, test } from '../helpers/test.mjs';
import { uploadFromHomePage } from '../helpers/webui.mjs';

const EMPTY_FILE = { name: 'Empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) };

/** Each type's fill, left edge and text, as electron-kit's css/kit.css has them. */
const LOOK = {
    info: { fill: 'rgb(13, 202, 240)', edge: 'rgb(10, 162, 192)', text: 'rgb(0, 0, 0)', icon: 'info' },
    warning: { fill: 'rgb(255, 193, 7)', edge: 'rgb(204, 154, 6)', text: 'rgb(0, 0, 0)', icon: 'warning' },
    success: { fill: 'rgb(25, 135, 84)', edge: 'rgb(20, 108, 67)', text: 'rgb(255, 255, 255)', icon: 'check_circle' },
    danger: { fill: 'rgb(220, 53, 69)', edge: 'rgb(176, 42, 55)', text: 'rgb(255, 255, 255)', icon: 'error' },
};

/** Expect a toast to look and read as its type's. */
async function expectToast(toast, type, text) {
    await expect(toast).toHaveClass(new RegExp(`\\btoast-${type}\\b`));
    await expect(toast.locator('.toast-body')).toHaveText(text);
    const style = await toast.evaluate((el) => {
        const s = getComputedStyle(el);
        return { fill: s.backgroundColor, edge: s.borderLeftColor, width: s.borderLeftWidth, text: s.color };
    });
    const { icon, ...colours } = LOOK[type];
    expect(style, `a ${type} toast's colours`).toEqual({ ...colours, width: '4px' });
    await expect(toast.locator('.toast-icon')).toHaveText(icon);
    await expect(toast.locator('.toast-icon')).toHaveAttribute('aria-hidden', 'true');
    await expect(toast.getByRole('button', { name: 'Dismiss' })).toBeVisible();
    if (type === 'danger') await expect(toast).toHaveAttribute('role', 'alert');
    else await expect(toast).not.toHaveAttribute('role');
}

test.describe('on a server with a 1 MB limit and no direct transfer', () => {
    test.use({ serverEnv: { UPLOAD_MAX_FILE_SIZE_MB: '1', ENABLE_P2P: 'false' } });

    test('warning and danger toasts stack, newest last, centred at the top, in a polite live region', async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
        const host = page.locator('#toast-host');
        await expect(host).toHaveAttribute('role', 'status');
        await expect(host).toHaveAttribute('aria-live', 'polite');

        await page.locator('#fileInput').setInputFiles([EMPTY_FILE]);
        await page.locator('#fileInput').setInputFiles([madeUpFile('Too big é.bin', 2_000_000, 91)]);
        const toasts = host.locator('.toast-note');
        await expect(toasts).toHaveCount(2);
        await expectToast(toasts.nth(0), 'warning', 'Skipped 1 empty file.');
        await expectToast(toasts.nth(1), 'danger', "Over this server's upload limit.");

        // Centred across the window, at its top.
        const box = await host.boundingBox();
        const { width } = page.viewportSize();
        expect(Math.abs(box.x + box.width / 2 - width / 2), "the toasts' distance from the middle").toBeLessThan(1);
        expect(box.y).toBeLessThan(40);

        await toasts.nth(0).getByRole('button', { name: 'Dismiss' }).click();
        await expect(toasts).toHaveCount(1);
        await expect(toasts.first()).toHaveClass(/\btoast-danger\b/);
    });

    test('a toast goes after 4.5 seconds', async ({ page }) => {
        await page.clock.install();
        await page.goto('/');
        await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
        // The page's time stands still from here, but for runFor().
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
        await page.locator('#fileInput').setInputFiles([EMPTY_FILE]);
        const toast = page.locator('#toast-host .toast-note');
        await expect(toast).toHaveCount(1);
        await page.waitForTimeout(5_000);
        await expect(toast, 'a toast, 5 s later by the clock on the wall').toHaveCount(1);
        await page.clock.runFor(4_400);
        await expect(toast).toHaveCount(1);
        await page.clock.runFor(1_200);
        await expect(toast).toHaveCount(0);
    });

    test("a toast slides in 8px, and doesn't move under reduced motion", async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
        /** The newest toast's entrance: how long it takes, and where it starts. */
        const entrance = async () => {
            await page.locator('#fileInput').setInputFiles([EMPTY_FILE]);
            return page.locator('#toast-host .toast-note').last().evaluate((el) => {
                const s = getComputedStyle(el);
                const keyframes = el.getAnimations()[0]?.effect.getKeyframes() ?? [];
                return { duration: parseFloat(s.animationDuration), from: keyframes[0]?.transform, opacity: keyframes[0]?.opacity };
            });
        };

        // The suite asks for reduced motion (playwright.config.mjs).
        expect((await entrance()).duration, 'seconds, under reduced motion').toBeLessThan(0.001);
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        const { duration, from, opacity } = await entrance();
        expect(duration, 'seconds').toBe(0.2);
        expect(from).toBe('translateY(-8px)');
        expect(Number(opacity)).toBe(0);
    });
});

test.describe('on a server with a 1 MB limit', () => {
    test.use({ serverEnv: { UPLOAD_MAX_FILE_SIZE_MB: '1' } });

    test('info and success toasts', async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
        await page.locator('#fileInput').setInputFiles([madeUpFile('Too big é.bin', 2_000_000, 92)]);
        await expectToast(page.locator('#toast-host .toast-note').last(), 'info', 'Over the upload limit. Switched to direct transfer.');

        await uploadFromHomePage(page, [madeUpFile('Copied é.bin', 3_000, 93)], { encrypted: true });
        await page.locator('#copyShare').click();
        await expectToast(page.locator('#toast-host .toast-note').last(), 'success', 'Link copied.');
    });
});

/** Puts up a toast of each of `texts` for each type in turn, and gives each one's sizes, in CSS pixels. */
const sizesOf = (page, texts) => page.evaluate(async (all) => {
    const { showToast } = await import('/js/toasts.js');
    await document.fonts.load('18px "Material Icons Round"');
    document.getElementById('toast-host').replaceChildren();
    const types = ['info', 'success', 'warning', 'danger'];
    all.forEach((text, i) => showToast(text, types[i % types.length]));
    return [...document.querySelectorAll('.toast-note')].map((note) => {
        const box = (selector) => (selector ? note.querySelector(selector) : note).getBoundingClientRect();
        const round = (n) => Math.round(n * 10) / 10;
        const [whole, icon, body, close] = [box(), box('.toast-icon'), box('.toast-body'), box('.toast-close')];
        const middle = (b) => round(b.top + b.height / 2 - whole.top - whole.height / 2);
        // Each line's words.
        const text = note.querySelector('.toast-body').firstChild;
        const range = document.createRange();
        const lines = [];
        let top = null;
        for (const word of text.data.matchAll(/\S+/g)) {
            range.setStart(text, word.index);
            range.setEnd(text, word.index + word[0].length);
            const at = range.getBoundingClientRect().top;
            if (top === null || Math.abs(at - top) > 2) lines.push(0);
            top = at;
            lines[lines.length - 1]++;
        }
        return {
            height: round(whole.height), left: round(whole.left), lines,
            icon: { height: round(icon.height), middle: middle(icon) },
            close: { height: round(close.height), middle: middle(close) },
            bodyHeight: round(body.height),
            gaps: [round(icon.left - whole.left), round(body.left - icon.right), round(close.left - body.right), round(whole.right - close.right)],
        };
    });
}, texts);

/**
 * How far from a toast's middle its icon, its capitals and its X are drawn, in
 * CSS pixels, from a picture of it.
 */
async function drawnMiddles(page, context) {
    const note = page.locator('.toast-note').first();
    await note.evaluate((el) => {
        el.style.animation = 'none';
        el.style.boxShadow = 'none';
        el.querySelector('.toast-close').style.opacity = '1';
    });
    const parts = await note.evaluate((el) => {
        const whole = el.getBoundingClientRect();
        return ['.toast-icon', '.toast-body', '.toast-close'].map((s) => {
            const b = el.querySelector(s).getBoundingClientRect();
            return [(b.left - whole.left) / whole.width, Math.min(b.width, 50) / whole.width];
        });
    });
    const height = (await note.boundingBox()).height;
    const picture = (await note.screenshot()).toString('base64');
    // Read on a page of its own, which has no Content-Security-Policy.
    const reader = await context.newPage();
    try {
        return await reader.evaluate(async ([png, all, tall]) => {
            const image = new Image();
            image.src = `data:image/png;base64,${png}`;
            await image.decode();
            const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
            const ctx = canvas.getContext('2d');
            ctx.drawImage(image, 0, 0);
            const scale = image.height / tall;
            return all.map(([from, wide]) => {
                const w = Math.round(wide * image.width);
                // Past the rounded corners, which show what's behind.
                const skip = Math.round(4 * scale);
                const { data } = ctx.getImageData(Math.round(from * image.width), skip, w, image.height - 2 * skip);
                const fill = ctx.getImageData(image.width - Math.round(8 * scale), Math.round(image.height / 2), 1, 1).data;
                // How strongly each row is drawn on, so an edge part-way through a pixel counts in part.
                const rows = Array.from({ length: image.height - 2 * skip }, (_, y) => {
                    let most = 0;
                    for (let x = 0; x < w; x++) {
                        const i = (y * w + x) * 4;
                        most = Math.max(most, Math.abs(data[i] - fill[0]) + Math.abs(data[i + 1] - fill[1]) + Math.abs(data[i + 2] - fill[2]));
                    }
                    return most;
                });
                const full = Math.max(...rows);
                const drawn = rows.map((r) => r / full);
                const first = drawn.findIndex((r) => r > 0.1);
                const last = drawn.findLastIndex((r) => r > 0.1);
                const top = skip + first + 1 - drawn[first];
                const bottom = skip + last + drawn[last];
                return Math.round(((top + bottom) / 2 - image.height / 2) / scale * 100) / 100;
            });
        }, [picture, parts, height]);
    } finally {
        await reader.close();
    }
}

const ONE_LINE = 'Upload deleted.';
const LONG = "Couldn't delete Quarterly report and every appendix from the northern office.pdf: The server couldn't be reached, so the upload is still there. Try again in a minute or two, or ask whoever runs the server to have a look at it.";

for (const colorScheme of ['light', 'dark']) {
    test.describe(`in the ${colorScheme} theme`, () => {
        test.use({ colorScheme });

        test("a toast's icon and close button are centred on its message, however many lines it's on", async ({ page }) => {
            await page.goto('/');
            for (const width of [320, 393, 1280]) {
                await page.setViewportSize({ width, height: 900 });
                // The long message, cut a word shorter each time, so some would leave a word alone on the last line.
                const words = LONG.split(' ');
                const texts = [ONE_LINE, ...Array.from({ length: 12 }, (_, i) => words.slice(0, words.length - i).join(' '))];
                const toasts = await sizesOf(page, texts);
                expect(toasts).toHaveLength(texts.length);
                expect(toasts[0].lines, 'a short message').toHaveLength(1);
                expect(toasts[1].lines.length, 'a long one').toBeGreaterThan(1);
                for (const [i, { lines, ...toast }] of toasts.entries()) {
                    const at = `${lines.length} lines at ${width}px: "${texts[i]}"`;
                    expect.soft(toast, at).toEqual({
                        height: 20 + 24 * lines.length,
                        left: width === 1280 ? 280 : 16,
                        icon: { height: 24, middle: 0.4 },
                        close: { height: 24, middle: 0.4 },
                        bodyHeight: 24 * lines.length,
                        gaps: [20, 10, 10, 16],
                    });
                    if (lines.length > 1) expect.soft(lines.at(-1), `the words on the last of ${at}`).toBeGreaterThan(1);
                }
            }
        });
    });
}

for (const deviceScaleFactor of [1, 1.25, 1.5, 2, 3]) {
    test.describe(`on a screen at ${deviceScaleFactor * 100}%`, () => {
        test.use({ deviceScaleFactor });

        test("a toast's icon, capitals and X are drawn level", async ({ page, context }) => {
            await page.goto('/');
            await sizesOf(page, ['HHHH']);
            const [icon, text, close] = await drawnMiddles(page, context);
            const spread = Math.max(icon, text, close) - Math.min(icon, text, close);
            expect(spread, `between the middles of the icon (${icon}), the capitals (${text}) and the X (${close})`).toBeLessThanOrEqual(0.5);
        });
    });
}
