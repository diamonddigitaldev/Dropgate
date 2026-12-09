// The web UI over plain HTTP from another machine: its pages opened at this
// machine's own network address (lanOrigin, helpers/lan.mjs), where the page
// has no secure context, so no Web Crypto. The words are checked exactly.
//
// - Every page shows the banner, above its card; on 127.0.0.1 no page does.
// - The home page's security card is amber, and uploads are end-to-end
//   encrypted, on core's JavaScript crypto; the upload downloads byte for byte
//   on a 127.0.0.1 page, on Web Crypto.
// - The first upload or direct send on a page load asks first ("Connection Not
//   Secure"); Cancel leaves the page as it was and asks again next time; once
//   answered, nothing asks again until a reload.
// - A server with end-to-end encryption off asks this first, then its own
//   "Upload Security Warning".
// - A direct send from a plain-HTTP page arrives on a 127.0.0.1 page.
import { madeUpFile, summary } from '../helpers/files.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, savedName, test } from '../helpers/test.mjs';
import { DIRECT_LINK, describePeers, download, openDirectLink, recordPeerConnections, uploadFromHomePage } from '../helpers/webui.mjs';

const BANNER = "This server isn't using HTTPS. Use it only on a network you trust.";
const WARNING_TITLE = 'Connection Not Secure';
const WARNING_TEXT = 'Someone on this network could change this page to read your files.';

/** The same page at another origin: `link`'s path and fragment, at `origin`. */
const at = (origin, link) => {
    const { pathname, search, hash } = new URL(link);
    return `${origin}${pathname}${search}${hash}`;
};

/** Open the home page at `origin`, once it has the server's settings. */
async function openHome(page, origin) {
    await page.goto(`${origin}/`);
    await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
}

/** The page has no secure context, so no Web Crypto: core can only encrypt on its own. */
async function expectNoWebCrypto(page) {
    expect(await page.evaluate(() => ({ secure: window.isSecureContext, subtle: typeof globalThis.crypto?.subtle })), 'the page')
        .toEqual({ secure: false, subtle: 'undefined' });
}

/** The banner, shown under the page's lead line and above its card, in the exact words. */
async function expectBanner(page, card, what) {
    const banner = page.locator('#insecure-banner');
    await expect(banner, what).toBeVisible();
    await expect(banner, what).toHaveText(BANNER, { useInnerText: true });
    await expect(banner, what).toHaveAttribute('role', 'note');
    // All three measured at once, in the page: the download page for several files rewrites its lead line as it
    // reads the upload's details, so three boxes read one after another can come from two layouts.
    const order = () => page.evaluate((cardSelector) => {
        const [l, b, c] = ['p.lead', '#insecure-banner', cardSelector].map((s) => document.querySelector(s).getBoundingClientRect());
        return { underLead: l.bottom <= b.top, aboveCard: b.bottom <= c.top };
    }, card);
    await expect.poll(order, { message: `${what}: the banner under the lead line and above the card` }).toEqual({ underLead: true, aboveCard: true });
}

/** The warning, open, in the exact words, with `button` as its action. */
async function expectWarning(page, button) {
    const modal = page.locator('#plainHttpModal');
    await expect(modal).toBeVisible();
    await expect(modal.locator('#plainHttpTitle')).toHaveText(WARNING_TITLE, { useInnerText: true });
    await expect(modal.locator('#plainHttpText')).toHaveText(WARNING_TEXT, { useInnerText: true });
    await expect(modal.locator('.modal-footer button')).toHaveText(['Cancel', button], { useInnerText: true });
    await expect(page.getByRole('dialog', { name: WARNING_TITLE })).toBeVisible();
}

/** The upload requests the server has had. */
const uploadRequests = (server) => server.requests().filter((r) => r.url.startsWith('/api/v4/upload'));

test('every page shows the banner over plain HTTP from another machine, under its lead line and above its card, and none does on 127.0.0.1', async ({ page, lanOrigin, baseURL }) => {
    const one = await uploadFromHomePage(page, [madeUpFile('Banner one.bin', 1_000, 1)], { encrypted: true });
    const several = await uploadFromHomePage(page, [madeUpFile('Banner two.bin', 1_000, 2), madeUpFile('Banner three.bin', 1_000, 3)], { encrypted: true });

    const pages = [
        // The panels, not their row: Bootstrap's row starts a gutter above them.
        { path: '/', card: '#panels > *', what: 'the home page' },
        { path: new URL(one).pathname, card: '#status-card', what: 'the download page for one file' },
        { path: new URL(several).pathname, card: '#status-card', what: 'the download page for several files' },
        { path: '/p2p', card: '#status-card', what: 'the direct transfer page' },
        { path: '/no-such-page', card: '#status-card', what: 'the not-found page' },
        { path: '/b/abc', card: '#status-card', what: 'the older-version page' },
    ];
    // A tab for each origin: Playwright's WebKit trips over one tab going from one to the other.
    const lan = await page.context().newPage();
    for (const { path, card, what } of pages) {
        await lan.goto(`${lanOrigin}${path}`);
        await expectNoWebCrypto(lan);
        await expectBanner(lan, card, what);

        await page.goto(`${baseURL}${path}`);
        await expect(page.locator(card).first(), what).toBeVisible();
        await expect(page.locator('#insecure-banner'), `${what} on 127.0.0.1`).toBeHidden();
    }
});

test('an upload from a plain-HTTP page is end-to-end encrypted on JavaScript crypto, and downloads byte for byte on a 127.0.0.1 page', async ({ page, otherContext, lanOrigin, baseURL, server }) => {
    const file = madeUpFile('Over the LAN é.bin', 300_000, 4);
    secretsOf(page).addFiles([file], { storedByServer: false });
    await openHome(page, lanOrigin);
    await expectNoWebCrypto(page);

    // Amber: encrypted, but plain HTTP.
    const { host } = new URL(lanOrigin);
    await expect(page.locator('#securityText')).toHaveText(`End-to-end encrypted, but ${host} is plain HTTP.`, { useInnerText: true });
    await expect(page.locator('#securityStatus')).toHaveClass(/\bsecurity-yellow\b/);
    await expect(page.locator('#securityIcon')).toHaveClass(/\btext-warning\b/);
    // Direct transfer can be chosen.
    await expect(page.locator('#modeP2P')).toBeEnabled();

    await page.locator('#fileInput').setInputFiles([file]);
    await page.locator('#startBtn').click();
    await expectWarning(page, 'Upload Anyway');
    expect(uploadRequests(server), 'nothing sent before the answer').toEqual([]);
    await page.locator('#confirmPlainHttp').click();
    // Encrypted, so the server's own warning never comes.
    await expect(page.locator('#shareCard')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#insecureUploadModal')).toBeHidden();
    const link = await page.locator('#shareLink').inputValue();
    secretsOf(page).addLink(link);
    expect(link.startsWith(`${lanOrigin}/`), link).toBe(true);
    expect(new URL(link).hash, 'the key, after the #').toMatch(/^#.{20,}/);

    const local = await otherContext.newPage();
    await local.goto(at(baseURL, link));
    expect(await local.evaluate(() => typeof crypto.subtle), 'Web Crypto on 127.0.0.1').toBe('object');
    await expect(local.locator('#file-encryption')).toHaveText('End-to-End Encrypted');
    await expect(local.locator('#file-name')).toHaveText(file.name);
    const got = await download(local, local.locator('#download-button'));
    await expect(local.locator('#status-title')).toHaveText(/download complete/i);
    expect(got.name).toBe(savedName(file.name));
    expect(summary(got.bytes)).toEqual(summary(file.buffer));
});

test('Cancel on the warning leaves the page as it was, sends nothing, and the next Start asks again', async ({ page, lanOrigin, server }) => {
    const files = [madeUpFile('Kept one.bin', 2_000, 5), madeUpFile('Kept two.bin', 3_000, 6)];
    secretsOf(page).addFiles(files, { storedByServer: false });
    await openHome(page, lanOrigin);
    await page.locator('#fileInput').setInputFiles(files);
    await page.locator('#lifetimeValue').fill('2');
    const before = {
        tagline: await page.locator('#tagline').innerText(),
        files: await page.locator('#fileListContainer').innerText(),
        lifetime: await page.locator('#lifetimeValue').inputValue(),
    };

    for (const how of ['Cancel', 'Escape']) {
        await page.locator('#startBtn').click();
        await expectWarning(page, 'Upload Anyway');
        if (how === 'Cancel') await page.locator('#plainHttpModal').getByRole('button', { name: 'Cancel' }).click();
        else await page.keyboard.press('Escape');
        await expect(page.locator('#plainHttpModal'), how).toBeHidden();

        await expect(page.locator('#panels'), how).toBeVisible();
        await expect(page.locator('#progressCard'), how).toBeHidden();
        await expect(page.locator('#shareCard'), how).toBeHidden();
        await expect(page.locator('#tagline'), how).toHaveText(before.tagline);
        await expect(page.locator('#fileListContainer'), how).toHaveText(before.files, { useInnerText: true });
        await expect(page.locator('#lifetimeValue'), how).toHaveValue(before.lifetime);
        await expect(page.locator('#startBtn'), how).toBeEnabled();
        await expect(page.locator('#startBtn'), how).toBeFocused();
    }
    expect(uploadRequests(server), 'nothing sent').toEqual([]);

    // Not answered, so asked again; this time it goes ahead.
    await page.locator('#startBtn').click();
    await expectWarning(page, 'Upload Anyway');
    await page.locator('#confirmPlainHttp').click();
    await expect(page.locator('#shareCard')).toBeVisible({ timeout: 30_000 });
    secretsOf(page).addLink(await page.locator('#shareLink').inputValue());
});

test('once answered, the warning isn\'t asked again on that page load, for an upload or a direct send; a reload asks again', async ({ page, lanOrigin, browserName }) => {
    test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    const first = madeUpFile('First.bin', 2_000, 7);
    const second = madeUpFile('Second.bin', 2_000, 8);
    const third = madeUpFile('Third.bin', 2_000, 9);
    secretsOf(page).addFiles([first, second, third], { storedByServer: false });
    await openHome(page, lanOrigin);
    await page.locator('#fileInput').setInputFiles([first]);
    await page.locator('#startBtn').click();
    await expectWarning(page, 'Upload Anyway');
    await page.locator('#confirmPlainHttp').click();
    await expect(page.locator('#shareCard')).toBeVisible({ timeout: 30_000 });
    secretsOf(page).addLink(await page.locator('#shareLink').inputValue());

    // A second upload goes straight ahead: nothing to answer.
    await page.locator('#newUpload').click();
    await page.locator('#fileInput').setInputFiles([second]);
    await page.locator('#startBtn').click();
    await expect(page.locator('#shareCard')).toBeVisible({ timeout: 30_000 });
    secretsOf(page).addLink(await page.locator('#shareLink').inputValue());

    // So does a direct send.
    await page.locator('#newUpload').click();
    await page.locator('#modeP2P').click();
    await page.locator('#fileInput').setInputFiles([third]);
    await page.locator('#startBtn').click();
    await expect(page.locator('#p2pWaitCard')).toBeVisible({ timeout: 15_000 });
    secretsOf(page).addLink(await page.locator('#p2pLink').inputValue());
    const code = await page.locator('#p2pCode').innerText();
    if (code) secretsOf(page).addCode(code);
    await expect(page.locator('#plainHttpModal')).toBeHidden();
    await page.locator('#cancelP2P').click();

    // Nothing is kept: after a reload it asks again.
    await page.reload();
    await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
    await page.locator('#fileInput').setInputFiles([first]);
    await page.locator('#startBtn').click();
    await expectWarning(page, 'Upload Anyway');
    await page.locator('#plainHttpModal').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#plainHttpModal')).toBeHidden();
});

test.describe('a server without end-to-end encryption', () => {
    test.use({ serverEnv: { UPLOAD_ENABLE_E2EE: 'false' } });

    test('asks "Connection Not Secure" first, then its own Upload Security Warning; Cancel on either sends nothing', async ({ page, lanOrigin, server }) => {
        const file = madeUpFile('Readable.bin', 2_000, 10);
        secretsOf(page).addFiles([file], { storedByServer: true });
        await openHome(page, lanOrigin);
        const { host } = new URL(lanOrigin);
        await expect(page.locator('#securityText')).toHaveText(`Not encrypted: ${host} is plain HTTP, so the server can read your files.`, { useInnerText: true });
        await expect(page.locator('#securityStatus')).toHaveClass(/\bsecurity-red\b/);
        await page.locator('#fileInput').setInputFiles([file]);

        // Cancel on the second: nothing sent, and the first was answered, so it isn't asked again.
        await page.locator('#startBtn').click();
        await expectWarning(page, 'Upload Anyway');
        await expect(page.locator('#insecureUploadModal')).toBeHidden();
        await page.locator('#confirmPlainHttp').click();
        await expect(page.locator('#insecureUploadModal')).toBeVisible();
        await page.locator('#insecureUploadModal').getByRole('button', { name: 'Cancel' }).click();
        await expect(page.locator('#insecureUploadModal')).toBeHidden();
        expect(uploadRequests(server), 'nothing sent').toEqual([]);

        await page.locator('#startBtn').click();
        await expect(page.locator('#insecureUploadModal')).toBeVisible();
        await expect(page.locator('#plainHttpModal')).toBeHidden();
        await page.locator('#confirmInsecureUpload').click();
        await expect(page.locator('#shareCard')).toBeVisible({ timeout: 30_000 });
        secretsOf(page).addLink(await page.locator('#shareLink').inputValue());
    });
});

test.describe('direct transfer', () => {
    test.use({ localStun: true });

    test.beforeEach(({ browserName }) => {
        test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    });

    test('a direct send from a plain-HTTP page asks first, then arrives byte for byte on a 127.0.0.1 page', async ({ page, otherContext, lanOrigin, baseURL, browserName }) => {
        const file = madeUpFile('Sent over the LAN é.bin', 400_000, 11);
        secretsOf(page).addFiles([file]);
        // WebKit hides its addresses behind mDNS names, which the other WebKit would look up on the network.
        for (const context of [page.context(), otherContext]) await recordPeerConnections(context, { dropMdnsNames: browserName === 'webkit' });
        await openHome(page, lanOrigin);
        await expectNoWebCrypto(page);
        await page.locator('#modeP2P').click();
        await expect(page.locator('#p2pInfo')).toBeVisible();
        await page.locator('#fileInput').setInputFiles([file]);
        await page.locator('#startBtn').click();
        await expectWarning(page, 'Send Anyway');
        await page.locator('#confirmPlainHttp').click();

        await expect(page.locator('#p2pWaitCard')).toBeVisible({ timeout: 15_000 });
        await expect(page.locator('#p2pLink')).toHaveValue(DIRECT_LINK);
        const link = await page.locator('#p2pLink').inputValue();
        secretsOf(page).addLink(link);
        const code = await page.locator('#p2pCode').innerText();
        if (code) secretsOf(page).addCode(code);

        const receiver = await otherContext.newPage();
        await openDirectLink(receiver, at(baseURL, link));
        // Failing, it says what each peer found and was given.
        await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 }).catch(async (err) => {
            throw new Error(`${err.message}\n${await describePeers({ 'the sending page': page, 'the receive page': receiver })}`);
        });
        const got = await download(receiver, receiver.locator('#download-button'));
        await expect(receiver.locator('#title')).toHaveText(/complete/i, { timeout: 30_000 });
        expect(got.name).toBe(savedName(file.name));
        expect(summary(got.bytes)).toEqual(summary(file.buffer));
        await expect(page.locator('#shareTitle')).toHaveText(/complete/i, { timeout: 30_000 });
    });
});
