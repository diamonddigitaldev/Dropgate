// Every text pairing on every web UI page meets WCAG 2.2 AA, in the light theme
// and the dark one, in each state a person sees: the home page as it opens, with
// files and a field in error, mid-upload, paused, the result screen and its
// modals, a direct transfer's card, the toasts; over plain HTTP from another
// machine, its banner, amber security card and warning (axe clean in full,
// too), the download page's Download Too Large and Download Handed Over, and
// the receive page's Transfer Too Large and Transfer Handed Over;
// the download page for one file
// and several; the direct receive page; the not-found and older-version pages.
// axe-core's color-contrast checks each (helpers/contrast.mjs), as electron-kit
// checks the desktop app's. Where the keyboard's focus goes, the ring it shows is
// solid, at least 2px, and 3:1 against the page in both themes.
import AxeBuilder from '@axe-core/playwright';
import { THEMES, expectContrast, expectFocusRings, settled, useTheme } from '../helpers/contrast.mjs';
import { madeUpFile } from '../helpers/files.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, test } from '../helpers/test.mjs';
import { uploadWithCore } from '../helpers/hosted.mjs';
import { download, lowerReceiveLimit, openDirectLink, openLink, recordPeerConnections, sendDirectFromHomePage, statsBoxOut, uploadFromHomePage } from '../helpers/webui.mjs';
import { account, ACCOUNTS_ON, enterNumber, newAccount, newInvite, NO_SUCH_NUMBER, openMenu, signInDialog, signInFromCorner, withAccounts } from '../helpers/accounts.mjs';

/** Open the home page, once it has the server's settings. */
async function openHome(page) {
    await page.goto('/');
    await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
}

// WebKit twice said nothing was animating while the page's fade-in still had it at 97%, and axe read the
// buttons below AA. A fade the browser reports nothing of, stepped from script, stands in for it here: the
// check waits until what the page shows stops changing (helpers/contrast.mjs).
test('the check waits for what the page shows to stop changing, even while the browser reports no animation', async ({ page }) => {
    await openHome(page);
    // From a page at rest: its own fade-in over.
    await settled(page);
    await page.evaluate(() => {
        const main = document.querySelector('main');
        const from = performance.now();
        const step = (now) => {
            const t = Math.min(1, (now - from) / 800);
            main.style.opacity = t < 1 ? String(0.9 + 0.1 * t) : '';
            if (t < 1) requestAnimationFrame(step);
        };
        main.style.opacity = '0.9';
        requestAnimationFrame(step);
    });
    expect(await page.evaluate(() => document.getAnimations().length), 'animations the browser reports').toBe(0);
    await expectContrast(page, 'the home page, as it fades in');
});

test.describe('the home page, on a server without end-to-end encryption', () => {
    test.use({ serverEnv: { UPLOAD_ENABLE_E2EE: 'false', UPLOAD_MAX_FILE_DOWNLOADS: '5', UPLOAD_MAX_PAUSE_MINUTES: '30' } });

    test('as it opens, with files chosen and its fields in error, in each mode, and with the Upload Security Warning', async ({ page }) => {
        await openHome(page);
        await expectContrast(page, 'the home page');

        const files = [madeUpFile('Contrast one é.bin', 1_000, 61), madeUpFile('Contrast two é.bin', 2_000, 62)];
        secretsOf(page).addFiles(files, { storedByServer: true });
        await page.locator('#fileInput').setInputFiles(files);
        await page.locator('#lifetimeValue').fill('48');
        await page.locator('#maxDownloadsValue').fill('9');
        await expect(page.locator('#lifetimeHelp')).toHaveText(/too long/i);
        await expect(page.locator('#maxDownloadsHelp')).toHaveText(/too many/i);
        await expectContrast(page, 'the home page, with files chosen and its fields in error');
        await expectFocusRings(page, 'the home page, with files chosen');

        await page.locator('#modeP2P').click();
        await expect(page.locator('#p2pInfo')).toBeVisible();
        await expectContrast(page, 'the home page, in Direct Transfer mode');

        await page.locator('#modeStandard').click();
        await page.locator('#lifetimeValue').fill('2');
        await page.locator('#maxDownloadsValue').fill('2');
        await page.locator('#startBtn').click();
        await expect(page.locator('#insecureUploadModal')).toBeVisible();
        await expectContrast(page, 'the Upload Security Warning');
    });

    test('while an upload runs, and paused', async ({ page }) => {
        // Three 5 MiB chunks: the second is held, so the upload is part-way.
        // The first chunk can take more than 5 s with other tests running alongside.
        const file = madeUpFile('Contrast paused é.bin', 12_000_000, 63);
        let sent = 0;
        await page.route('**/api/v4/upload/chunks/*', (route) => (++sent > 1 ? undefined : route.continue()));
        secretsOf(page).addFiles([file], { storedByServer: true });
        await openHome(page);
        await page.locator('#fileInput').setInputFiles([file]);
        await page.locator('#startBtn').click();
        await page.locator('#confirmInsecureUpload').click();
        await expect.poll(() => sent, { message: 'the second chunk should be on its way', timeout: 30_000 }).toBe(2);
        await expect(page.locator('#pauseStandardUpload')).toBeEnabled();
        await expectContrast(page, 'the upload, under way');

        await statsBoxOut(page);
        await page.locator('#pauseStandardUpload').click();
        await expect(page.locator('#progressTitle')).toHaveText(/upload paused/i);
        await expect(page.locator('#resumeStandardUpload')).toBeEnabled();
        await expectContrast(page, 'the paused card');
        await page.locator('#cancelStandardUpload').click();
        await expect(page.locator('#startBtn')).toBeVisible();
    });

    test('the result screen, its QR code, Delete This Upload?, and the deleted card', async ({ page }) => {
        await uploadFromHomePage(page, [madeUpFile('Contrast result é.bin', 3_000, 64)], { encrypted: false });
        await expectContrast(page, 'the result screen');
        await expectFocusRings(page, 'the result screen');

        await page.locator('#qrShare').click();
        await expect(page.locator('#qrModal')).toBeVisible();
        await expectContrast(page, 'the QR code');
        await page.locator('#qrModal').getByRole('button', { name: 'Close' }).click();
        await expect(page.locator('#qrModal')).toBeHidden();

        await page.locator('#deleteUpload').click();
        await expect(page.locator('#deleteUploadModal')).toBeVisible();
        await expectContrast(page, 'Delete This Upload?');
        await expectFocusRings(page, 'Delete This Upload?');
        await page.locator('#confirmDeleteUpload').click();
        await expect(page.locator('#shareTitle')).toHaveText(/upload deleted/i);
        await expectContrast(page, 'the deleted card');
    });
});

test.describe('the toasts', () => {
    // Each kind, brought about as a person would, shown again in each theme: a toast goes after 4.5 s.
    test('warning and success', async ({ page }) => {
        await uploadFromHomePage(page, [madeUpFile('Contrast toast é.bin', 3_000, 65)], { encrypted: true });
        await expectContrast(page, 'a success toast', async () => {
            await page.locator('#copyShare').click();
            await expect(page.locator('#toast-host .toast-success').last()).toHaveText(/link copied/i);
        });

        await page.locator('#newUpload').click();
        await expectContrast(page, 'a warning toast', async () => {
            await page.locator('#fileInput').setInputFiles([{ name: 'Empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) }]);
            await expect(page.locator('#toast-host .toast-warning').last()).toHaveText(/skipped 1 empty/i);
        });
    });

    test.describe('on a server with a 1 MB limit', () => {
        test.use({ serverEnv: { UPLOAD_MAX_FILE_SIZE_MB: '1' } });

        test('info, when files go by direct transfer instead', async ({ page }) => {
            await openHome(page);
            await expectContrast(page, 'an info toast', async () => {
                await page.locator('#modeStandard').click();
                await page.locator('#fileInput').setInputFiles([madeUpFile('Too big é.bin', 2_000_000, 66)]);
                await expect(page.locator('#toast-host .toast-info .toast-body').last()).toHaveText('Over the upload limit. Switched to direct transfer.');
                await page.locator('#btnClearAll').click();
            });
        });
    });

    test.describe('on a server with a 1 MB limit and no direct transfer', () => {
        test.use({ serverEnv: { UPLOAD_MAX_FILE_SIZE_MB: '1', ENABLE_P2P: 'false' } });

        test('danger, when files are too large to send', async ({ page }) => {
            await openHome(page);
            await expectContrast(page, 'a danger toast', async () => {
                await page.locator('#fileInput').setInputFiles([madeUpFile('Too big é.bin', 2_000_000, 67)]);
                await expect(page.locator('#toast-host .toast-danger .toast-body').last()).toHaveText("Over this server's upload limit.");
                await page.locator('#btnClearAll').click();
            });
        });
    });
});

test.describe('direct transfer', () => {
    test.use({ localStun: true });
    test.beforeEach(({ browserName }) => {
        test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    });

    test("the sender's card, and the receive page as it offers several files", async ({ page, otherContext }) => {
        const { link } = await sendDirectFromHomePage(page, [madeUpFile('Direct one é.bin', 3_000, 68), madeUpFile('Direct two é.bin', 3_000, 69)]);
        await expectContrast(page, "the sender's card");

        const receiver = await otherContext.newPage();
        await openDirectLink(receiver, link, { connect: false });
        await expectContrast(receiver, 'the receive page, ready to connect');
        await receiver.locator('#connect-button').click();
        await expect(receiver.locator('#download-button')).toBeVisible({ timeout: 30_000 });
        await receiver.locator('#p2p-toggle-file-list').click();
        await expect(receiver.locator('#p2p-file-list')).toBeVisible();
        await expectContrast(receiver, 'the receive page');
    });
});

test('the home page with end-to-end encryption, and the download page for one file and several, before and after', async ({ page }) => {
    await openHome(page);
    await expect(page.locator('#securityText')).toHaveText(/end-to-end encrypted/i);
    await expectContrast(page, 'the home page, with end-to-end encryption');

    const one = await uploadFromHomePage(page, [madeUpFile('Contrast single é.bin', 300_000, 70)], { encrypted: true });
    await openLink(page, one);
    await expect(page.locator('#download-button')).toBeVisible();
    await expectContrast(page, 'the download page, for one file');
    await download(page, page.locator('#download-button'));
    await expect(page.locator('#status-title')).toHaveText(/download complete/i);
    await expectContrast(page, 'the download page, for one file, downloaded');

    const several = await uploadFromHomePage(page, [madeUpFile('Contrast first é.bin', 300_000, 71), madeUpFile('Contrast second é.bin', 3_000, 72)], { encrypted: true });
    await openLink(page, several);
    await expect(page.locator('#download-all-button')).toBeVisible();
    await page.locator('#toggle-file-list').click();
    await expect(page.locator('#file-list')).toBeVisible();
    await expectContrast(page, 'the download page, for several files');
    await expectFocusRings(page, 'the download page, for several files');
    await download(page, page.locator('#file-item-1 button'));
    await expect(page.locator('#file-progress-text-1')).toHaveText(/download complete/i);
    await expectContrast(page, 'the download page, for several files, with one downloaded');

    // The same upload's link with another secret.
    const { origin, pathname } = new URL(one);
    await openLink(page, `${origin}${pathname}#${'A'.repeat(43)}`);
    await expect(page.locator('#status-title')).toHaveText(/^Download (Key Wrong|Not Found)$/);
    await expectContrast(page, 'the download page, for a wrong link');
});

test("the not-found page, a Dropgate 3 link, the older-version page, and the receive page asking for a code and for a code that isn't there", async ({ page }) => {
    const id = '00000000-0000-4000-8000-000000000000';
    await page.goto(`/${id}`);
    await expect(page.locator('#status-title')).toHaveText('Download Not Found');
    await expectContrast(page, 'the not-found page');

    await openLink(page, `/${id}#${'A'.repeat(43)}=`);
    await expect(page.locator('#status-title')).toHaveText('Download Link Outdated');
    await expectContrast(page, 'the not-found page, for a Dropgate 3 link');

    await page.goto(`/b/${id}`);
    await expect(page.locator('#status-title')).toHaveText('Download Link Outdated');
    await expectContrast(page, 'the older-version page');

    await page.goto('/p2p/ABCD-1234');
    await expect(page.locator('#status-title')).toHaveText('Download Link Outdated');
    await expectContrast(page, "the older-version page, for a Dropgate 3 direct transfer's link");

    // A browser with no RTCPeerConnection (Playwright's WebKit on Windows) is told it can't, instead of being asked for a code.
    await page.goto('/p2p');
    const canConnect = await page.evaluate(() => typeof window.RTCPeerConnection === 'function');
    await expect(canConnect ? page.locator('#code-card') : page.locator('#title')).toBeVisible();
    if (!canConnect) await expect(page.locator('#title')).toHaveText("Browser Can't Connect");
    await expectContrast(page, canConnect ? 'the receive page, asking for a code' : "the receive page, in a browser that can't connect");

    if (canConnect) {
        await openLink(page, '/p2p#ABCD-1234');
        await expect(page.locator('#title')).not.toHaveText(/connecting/i, { timeout: 30_000 });
        await expectContrast(page, "the receive page, for a code that isn't there");
    }
});

/**
 * axe's every rule on `selector`, in both themes. Headless Firefox on Linux crashes the page in most runs of
 * aria-dialog-name or hidden-content on an open modal in the dark theme, so Firefox leaves those two out: they
 * read only the markup, which is the same in every engine, and Chromium and WebKit run them.
 */
async function expectAxeClean(page, selector, what) {
    const firefox = page.context().browser().browserType().name() === 'firefox';
    const found = [];
    for (const theme of THEMES) {
        await useTheme(page, theme);
        const axe = new AxeBuilder({ page }).include(selector);
        if (firefox) axe.disableRules(['aria-dialog-name', 'hidden-content']);
        const { violations } = await axe.analyze();
        for (const v of violations) found.push(`${theme}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
    }
    await useTheme(page, 'light');
    expect(found, `axe on ${what}`).toEqual([]);
}

test.describe('over plain HTTP from another machine', () => {
    test("the banner and the amber security card on the home page, Connection Not Secure, and the not-found page's banner", async ({ page, lanOrigin }) => {
        await page.goto(`${lanOrigin}/`);
        await expect(page.locator('#securityText')).toHaveText(/plain HTTP/);
        await expect(page.locator('#insecure-banner')).toBeVisible();
        await expectContrast(page, 'the home page over plain HTTP');
        await expectAxeClean(page, '#insecure-banner', 'the banner');

        const file = madeUpFile('Contrast LAN é.bin', 1_000, 80);
        secretsOf(page).addFiles([file], { storedByServer: false });
        await page.locator('#fileInput').setInputFiles([file]);
        await page.locator('#startBtn').click();
        await expect(page.locator('#plainHttpModal')).toBeVisible();
        await expectContrast(page, 'Connection Not Secure');
        await expectAxeClean(page, '#plainHttpModal', 'Connection Not Secure');

        // Not closed first: headless Firefox crashes on a click in a modal axe has just been over.
        // Cancel is checked in plain-http-lan.spec.mjs.
        await page.goto(`${lanOrigin}/no-such-page`);
        await expect(page.locator('#insecure-banner')).toBeVisible();
        await expectContrast(page, 'the not-found page over plain HTTP');
    });

    test('the download page: Download Too Large, Connection Not Secure, and Download Handed Over', async ({ page, otherContext, lanOrigin, server }) => {
        const file = madeUpFile('Contrast kept é.bin', 300_000, 81);
        secretsOf(page).addFiles([file]);
        const { link } = await uploadWithCore(server, [file]);
        secretsOf(page).addLink(link);
        const { pathname, hash } = new URL(link);
        const lan = `${lanOrigin}${pathname}${hash}`;

        // A byte under the file, so it's too large.
        await lowerReceiveLimit(page.context(), file.buffer.length - 1);
        await page.goto(lan);
        await expect(page.locator('#status-title')).toHaveText('Download Too Large');
        await expectContrast(page, 'Download Too Large');
        await expectAxeClean(page, '#status-card', 'Download Too Large');

        const other = await otherContext.newPage();
        await other.goto(lan);
        await other.locator('#download-button').click();
        await expect(other.locator('#plainHttpModal')).toBeVisible();
        await expectContrast(other, 'Connection Not Secure, on the download page');
        await expectAxeClean(other, '#plainHttpModal', 'Connection Not Secure, on the download page');

        // Not closed first: headless Firefox crashes on a click in a modal axe has just been over.
        await other.reload();
        await other.locator('#download-button').click();
        await download(other, other.locator('#confirmPlainHttp'));
        await expect(other.locator('#status-title')).toHaveText('Download Handed Over');
        await expectContrast(other, 'Download Handed Over');
    });

    test.describe('direct transfer', () => {
        test.use({ localStun: true });
        test.beforeEach(({ browserName }) => {
            test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
        });

        test('the receive page: Connection Not Secure, Transfer Too Large, and Transfer Handed Over', async ({ page, context, otherContext, lanOrigin, browserName }) => {
            for (const c of [context, otherContext]) await recordPeerConnections(c, { dropMdnsNames: browserName === 'webkit' });
            const file = madeUpFile('Contrast direct é.bin', 3_000, 82);
            const sender = await otherContext.newPage();
            const { link } = await sendDirectFromHomePage(sender, [file]);
            const { pathname, hash } = new URL(link);
            const lan = `${lanOrigin}${pathname}${hash}`;

            await openDirectLink(page, lan, { connect: false });
            await expectContrast(page, 'the receive page over plain HTTP, ready to connect');
            await page.locator('#connect-button').click();
            await expect(page.locator('#plainHttpModal')).toBeVisible();
            await expectContrast(page, 'Connection Not Secure, on the receive page');
            await expectAxeClean(page, '#plainHttpModal', 'Connection Not Secure, on the receive page');

            // Not closed first: headless Firefox crashes on a click in a modal axe has just been over.
            await page.reload();
            await page.locator('#connect-button').click();
            await page.locator('#confirmPlainHttp').click();
            await expect(page.locator('#download-button')).toBeVisible({ timeout: 30_000 });
            await download(page, page.locator('#download-button'));
            await expect(page.locator('#title')).toHaveText('Transfer Handed Over');
            await expectContrast(page, 'Transfer Handed Over');

            // A byte under the next file, so it's too large.
            await lowerReceiveLimit(context, file.buffer.length - 1);
            const next = await sendDirectFromHomePage(sender, [file]);
            const refused = await context.newPage();
            await openDirectLink(refused, `${lanOrigin}${new URL(next.link).pathname}${new URL(next.link).hash}`);
            await refused.locator('#confirmPlainHttp').click();
            await expect(refused.locator('#title')).toHaveText('Transfer Too Large', { timeout: 30_000 });
            await expectContrast(refused, 'Transfer Too Large');
            await expectAxeClean(refused, '#status-card', 'Transfer Too Large');
        });
    });
});

// Headless Firefox crashes on a click in a modal axe has just been over, so each
// modal's axe check is the last step before the page is opened again.
test.describe('accounts', () => {
    test.use({ serverEnv: ACCOUNTS_ON });

    test('the corner, and Sign In and Redeem Invite with their errors', async ({ page }) => {
        await openHome(page);
        await expectContrast(page, 'the home page, signed out');
        await expectAxeClean(page, '#accountBar', 'the corner, signed out');

        await page.locator('#signInBtn').click();
        await enterNumber(page, NO_SUCH_NUMBER);
        await expect(page.locator('#signInHelp')).toHaveText('No account has that number.');
        await expectContrast(page, 'Sign In, with an error');
        await expectFocusRings(page, 'Sign In');
        await expectAxeClean(page, '#signInModal', 'Sign In, with an error');

        await openHome(page);
        await page.locator('#signInBtn').click();
        await signInDialog(page).getByRole('button', { name: 'Redeem Invite' }).click();
        const redeem = page.getByRole('dialog', { name: 'Redeem Invite' });
        await redeem.getByLabel('Invite link').fill('https://elsewhere.example/invite#nothing');
        await redeem.getByRole('button', { name: 'Redeem' }).click();
        await expect(page.locator('#redeemHelp')).toHaveText("That isn't an invite link for this server.");
        await expectContrast(page, 'Redeem Invite, with an error');
        await expectAxeClean(page, '#redeemModal', 'Redeem Invite, with an error');
    });

    test('signed in: the corner and its menu, and Rotate Account Number', async ({ page, server, secrets }) => {
        const { number } = await newAccount(server, secrets, { name: 'Alexandra at the Northern Design Studio' });
        await openHome(page);
        await signInFromCorner(page, number);
        await openMenu(page);
        await expectContrast(page, 'the account menu');
        await expectAxeClean(page, '#accountBar', 'the corner and its menu');
        await page.keyboard.press('Escape');

        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
        await expect(page.locator('#rotateModal')).toBeVisible();
        await expectContrast(page, 'Rotate Account Number?');
        await page.locator('#rotateGo').click();
        await expect(page.locator('#rotateNumber')).not.toHaveValue('');
        await expectContrast(page, 'the new number');
        await expectAxeClean(page, '#rotateModal', 'the new number');
    });

    test("the invite view: You're Invited, the number, and Invite Invalid", async ({ page, server, secrets }) => {
        const secret = await newInvite(server, secrets);
        await page.goto(`/invite#${secret}`);
        await expect(page.locator('#inviteCard')).toBeVisible();
        await expectContrast(page, "You're Invited");
        await expectFocusRings(page, "You're Invited");
        await expectAxeClean(page, '#inviteCard', "You're Invited");

        await page.locator('#inviteAccept').click();
        await expect(page.locator('#numberCard')).toBeVisible();
        await expectContrast(page, 'the new account\'s number');
        await expectAxeClean(page, '#numberCard', "the new account's number");

        const used = await newInvite(server, secrets);
        secrets.addAccount(await (await account.redeem(server, used)).json());
        await page.goto(`/invite#${used}`);
        await page.locator('#inviteAccept').click();
        await expect(page.locator('#inviteInvalidCard')).toBeVisible();
        await expectContrast(page, 'Invite Invalid');
        await expectAxeClean(page, '#inviteInvalidCard', 'Invite Invalid');
    });

    test('the Accounts view and its dialogs', async ({ page, server, secrets }) => {
        const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
        await newAccount(server, secrets, { name: 'Office scanner' });
        await newAccount(server, secrets);
        await newInvite(server, secrets, { name: 'Jordan' });
        await withAccounts(server, (accounts) => accounts.changeAccount(accounts.listAccounts().find((a) => a.name === 'Office scanner').id, { disabled: true }));
        const row = (name) => page.locator('#accountsList .acc-row').filter({ hasText: name });
        const open = async () => {
            await openHome(page);
            await signInFromCorner(page, number);
            await openMenu(page);
            await page.getByRole('menuitem', { name: 'Accounts' }).click();
            await expect(page.locator('#accountsLists')).toBeVisible();
        };
        await open();
        await expectContrast(page, 'the Accounts view');
        await expectFocusRings(page, 'the Accounts view');
        await expectAxeClean(page, '#accountsCard', 'the Accounts view');

        await row('Office scanner').getByRole('button', { name: 'Rename' }).click();
        await expect(page.locator('#renameName')).toBeFocused();
        await expectContrast(page, 'Rename Account');
        await expectAxeClean(page, '#renameModal', 'Rename Account');

        await open();
        await row('Office scanner').getByRole('button', { name: 'Remove' }).click();
        await expect(page.locator('#removeModal')).toBeVisible();
        await expectContrast(page, 'Remove This Account?');
        await expectAxeClean(page, '#removeModal', 'Remove This Account?');

        await open();
        await page.locator('#inviteNewBtn').click();
        await expect(page.locator('#inviteNewName')).toBeFocused();
        await expectContrast(page, 'New Invite');
        await expectFocusRings(page, 'New Invite');
        await expectAxeClean(page, '#inviteNewModal', 'New Invite');

        await open();
        await page.locator('#inviteNewBtn').click();
        await expect(page.locator('#inviteNewName')).toBeFocused();
        await page.locator('#inviteNewGo').click();
        await expect(page.locator('#inviteReady')).toBeVisible();
        await expectContrast(page, 'Invite Ready');
        await expectAxeClean(page, '#inviteNewModal', 'Invite Ready');
    });
});
