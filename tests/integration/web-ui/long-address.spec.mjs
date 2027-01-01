// A server whose address is as long as one can be, in the lines that name it:
// the home page's encryption line, encrypted and not, and the Upload Security
// Warning. At a phone's width every line shows the whole address,
// wrapped, and nothing runs past its box or the page's edge.
//
// The test's server is at 127.0.0.1 or this machine's LAN address, so the page
// is given the long address in its place.
import { expect, test } from '../helpers/test.mjs';
import { madeUpFile } from '../helpers/files.mjs';
import { secretsOf } from '../helpers/privacy.mjs';

/** 253 characters, as long as a host may be, each part as long as one may be, with nowhere to break but its dots; and a port. */
const LONG = `${[63, 63, 63, 61].map((n, i) => 'abcd'[i].repeat(n)).join('.')}:52443`;

test.use({ viewport: { width: 360, height: 740 } });

/** The home page at `origin`, with the long address as its own, once it has the server's settings. */
async function openAtLong(page, origin) {
    await page.route('**/js/webui-main.js', async (route) => {
        const response = await route.fetch();
        const source = await response.text();
        if (!source.includes('${location.host}')) throw new Error("webui-main.js doesn't name its address as this test expects.");
        await route.fulfill({ response, body: source.replaceAll('${location.host}', LONG) });
    });
    await page.goto(`${origin}/`);
    await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
}

/** The element's text is inside its box, and the page no wider than the window. */
async function expectFits(element, box, what) {
    const over = await element.evaluate((el, boxSelector) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const text = range.getBoundingClientRect();
        const around = el.closest(boxSelector).getBoundingClientRect();
        return {
            left: text.left < around.left, right: text.right > around.right,
            box: around.right > document.documentElement.clientWidth, page: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        };
    }, box);
    expect(over, `${what}: what runs over`).toEqual({ left: false, right: false, box: false, page: false });
}

const line = (page) => page.locator('#securityText');

test('a long address wraps in the encryption line, encrypted', async ({ page, baseURL, lanOrigin }) => {
    await openAtLong(page, baseURL);
    await expect(line(page)).toHaveText(`End-to-end encrypted. ${LONG} can't read your files or their names.`);
    await expectFits(line(page), '.security-status-card', 'with HTTPS');

    await openAtLong(page, lanOrigin);
    await expect(line(page)).toHaveText(`End-to-end encrypted, but ${LONG} is plain HTTP.`);
    await expectFits(line(page), '.security-status-card', 'on plain HTTP');
});

test.describe('without end-to-end encryption', () => {
    test.use({ serverEnv: { UPLOAD_ENABLE_E2EE: 'false' } });

    test('a long address wraps in the encryption line and the Upload Security Warning', async ({ page, baseURL }) => {
        await openAtLong(page, baseURL);
        await expect(line(page)).toHaveText(`Not encrypted: ${LONG} is plain HTTP, so the server can read your files.`);
        await expectFits(line(page), '.security-status-card', 'the line');

        const file = madeUpFile('Never sent é.bin', 2_000, 31);
        secretsOf(page).addFiles([file]);
        await page.locator('#fileInput').setInputFiles([file]);
        await page.locator('#startBtn').click();
        const text = page.locator('#insecureUploadText');
        await expect(text).toBeVisible();
        await expect(text).toHaveText(`${LONG} doesn't support end-to-end encryption.`);
        await expectFits(text, '.modal-content', 'the Upload Security Warning');
    });
});
