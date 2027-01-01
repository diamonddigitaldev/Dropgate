// Signing in from the desktop app, to a server with accounts on. Each saved
// server's row has its Account box: Sign In, then who is signed in, Rotate
// Account Number and Sign Out. The sign-in is kept in one file beside
// config.json, encrypted whole by the system (where Linux has no keyring,
// nothing is written, and the app says so), and the account number nowhere.
// An upload whose server wants a sign-in brings the window forward to ask for
// one, Share with Dropgate's too.
//
// The plain-HTTP server is the test's server at this machine's LAN address.
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { startServer } from '../../../server/test/helpers/harness.mjs';
import {
    ACCOUNTS_ON, account, enterNumber, newAccount, NO_SUCH_NUMBER, NUMBER_SHOWN, openHome, openMenu, signInDialog as webSignInDialog, signInFromCorner, signInRequests, withAccounts,
} from '../helpers/accounts.mjs';
import { madeUpFile } from '../helpers/files.mjs';
import { accountBox, endSignIns, enter, hold, KEPT, launchWith, NO_KEYRING, requestsTo, signIn, signInDialog } from '../helpers/desktop-accounts.mjs';
import { heldIn } from '../helpers/profile.mjs';
import {
    addServer, cardButton, expect, openServers, plainHttpQuestion, savedServers, serverRow, serverStatus, shareWhileOpen, test, uploadButton, uploadCard, uploadCards,
    uploadLink, uploadsStarted, uploadStatus,
} from '../helpers/desktop.mjs';

test.use({ serverEnv: { ...ACCOUNTS_ON, SERVER_NAME: 'share Space' } });

const NOT_KEPT = "This computer has no keyring, so you're signed out when Dropgate closes.";

/** The test's server as the app's messages name it: by its address, never the name it gives itself. */
const hostOf = (desktop) => new URL(desktop.serverUrl).host;

const grouped = (number) => number.replace(/(\d{4})(?=\d)/g, '$1 ');
const signInsFile = (desktop) => path.join(desktop.profile, 'sign-ins');

/** An upload waiting, of one made-up file. */
async function newUpload(desktop, window, name, seed) {
    const file = madeUpFile(name, 200_000, seed);
    desktop.secrets.addFiles([file]);
    const before = await uploadCards(window).count();
    await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
    await window.locator('#file-input').setInputFiles([desktop.addFile(file)]);
    await expect(uploadCards(window)).toHaveCount(before + 1);
    return uploadCard(window);
}

/** A slow way to a server: what the app sends gets there late, and not at all if the app has gone by then. */
async function slowWayTo(server, ms) {
    const { hostname, port } = new URL(server.baseUrl);
    const sockets = new Set();
    const way = net.createServer((socket) => {
        const on = net.connect(Number(port), hostname);
        for (const end of [socket, on]) {
            sockets.add(end);
            end.on('error', () => {});
            end.on('close', () => {
                socket.destroy();
                on.destroy();
            });
        }
        socket.on('data', (bytes) => setTimeout(() => {
            if (!on.destroyed) on.write(bytes);
        }, ms));
        on.pipe(socket);
    });
    way.listen(0, '127.0.0.1');
    await once(way, 'listening');
    return {
        url: `http://127.0.0.1:${way.address().port}`,
        close() {
            for (const end of sockets) end.destroy();
            way.close();
        },
    };
}

test('the Account box signs in, saying what went wrong where the help was; the sign-in outlasts the app, encrypted, and the number is kept nowhere', async ({ desktop, server, secrets }) => {
    const will = await newAccount(server, secrets, { name: 'Will Example' });
    const { app, window, box } = await launchWith(desktop);
    await expect(box).toContainText('Sign in to upload to this server.');
    await expect(box.getByRole('button')).toHaveText(['Sign In', 'Redeem Invite']);
    expect(fs.existsSync(signInsFile(desktop)), 'a file with nobody signed in').toBe(false);

    await box.getByRole('button', { name: 'Sign In', exact: true }).click();
    const dialog = signInDialog(window);
    const field = dialog.getByLabel('Account number');
    await expect(dialog).toContainText(`Sign in to ${hostOf(desktop)}.`);
    await expect(field).toBeFocused();
    await expect(field).toHaveAttribute('type', 'password');
    await dialog.getByRole('button', { name: 'Show Number' }).click();
    await expect(field).toHaveAttribute('type', 'text');
    await dialog.getByRole('button', { name: 'Hide Number' }).click();
    const help = dialog.locator('.form-text.reserved');

    // Nothing to sign in with yet.
    const go = dialog.getByRole('button', { name: 'Sign In', exact: true });
    for (const nothing of ['', '  ']) {
        await field.fill(nothing);
        await expect(go, JSON.stringify(nothing)).toBeDisabled();
        await field.press('Enter');
        await expect(field).not.toHaveAttribute('aria-invalid');
    }

    await enter(window, '1234');
    await expect(dialog.getByRole('alert')).toHaveText('An account number is 16 digits.');
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(signInRequests(server), 'nothing sent that no account could have').toHaveLength(0);
    await enter(window, NO_SUCH_NUMBER);
    await expect(help).toHaveText('No account has that number.');
    await expect(field).toBeFocused();
    await field.press('End');
    await field.pressSequentially('4');
    await expect(help, 'typing clears it').toHaveText('An account number is 16 digits.');
    await expect(field).not.toHaveAttribute('aria-invalid');

    await enter(window, grouped(will.number));
    await expect(dialog).toBeHidden();
    await expect(box).toContainText('Signed in as Will Example.');
    await expect(box.getByRole('button')).toHaveText(['Rotate Account Number', 'Sign Out']);
    await expect(box.getByRole('button', { name: 'Rotate Account Number' })).toBeFocused();
    await expect(box.getByText(NOT_KEPT)).toBeVisible({ visible: !KEPT });

    // A new name shows at the next check.
    await withAccounts(server, (accounts) => {
        const { id } = accounts.listAccounts().find(({ name }) => name === 'Will Example');
        accounts.changeAccount(id, { name: 'William Example' });
    });
    await serverRow(window, desktop.serverUrl).getByRole('button', { name: 'Test', exact: true }).click();
    await expect(box).toContainText('Signed in as William Example.');

    // An upload goes with no question.
    const card = await newUpload(desktop, window, 'Signed in é.bin', 501);
    await cardButton(card, 'Upload').click();
    await window.getByRole('alertdialog', { name: 'Upload Security Warning' }).getByRole('button', { name: 'Upload Anyway' }).click({ timeout: 2_000 }).catch(() => {});
    await expect(uploadStatus(window)).toHaveText(/^Uploaded · /, { timeout: 30_000 });
    const link = await uploadLink(window).inputValue();
    secrets.addLink(link);
    await app.quit();

    expect(fs.existsSync(signInsFile(desktop)), 'the sign-ins file').toBe(KEPT);
    const held = { texts: [will.number, grouped(will.number), 'William Example', 'Will Example', ...secrets.tokens], bytes: [] };
    expect(heldIn(desktop.profile, held), 'a number, a name or a token in the profile').toEqual([]);
    const { pathname, hash } = new URL(link);
    const uploaded = ['Signed in é.bin', desktop.folder, link, pathname.slice(1), ...(hash ? [hash.slice(1)] : [])];
    expect(heldIn(desktop.profile, { texts: uploaded, bytes: [] }), 'what the profile holds of the upload').toEqual([]);
    if (KEPT) expect(fs.readFileSync(signInsFile(desktop)).includes(new URL(desktop.serverUrl).host), 'which servers, in plain').toBe(false);

    const again = await desktop.launch(...NO_KEYRING);
    const next = await again.window();
    await openServers(next);
    await expect(accountBox(next, desktop.serverUrl)).toContainText(KEPT ? 'Signed in as William Example.' : 'Sign in to upload to this server.');
});

test('Sign Out ends the sign-in at the server and deletes it, and so does removing the server, which its question says', async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin' });
    const { window, box } = await launchWith(desktop);
    await signIn(window, box, number);
    await expect(box).toContainText('Signed in as an admin.');
    await box.getByRole('button', { name: 'Sign Out' }).click();
    await expect(window.locator('#toast-host')).toContainText(`Signed out of ${hostOf(desktop)}.`);
    await expect(box.getByRole('button', { name: 'Sign In', exact: true })).toBeFocused();
    await expect.poll(() => requestsTo(server, 'POST', '/api/v4/account/sign-out').length).toBe(1);
    expect(fs.existsSync(signInsFile(desktop))).toBe(false);

    await signIn(window, box, number);
    await serverRow(window, desktop.serverUrl).getByRole('button', { name: 'Remove', exact: true }).click();
    const question = window.getByRole('alertdialog', { name: 'Remove This Server?' });
    await expect(question).toContainText(`${hostOf(desktop)} and its settings are removed. You're signed out of it.`);
    await question.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect.poll(() => requestsTo(server, 'POST', '/api/v4/account/sign-out').length).toBe(2);
    expect(savedServers(desktop)).toEqual([]);
    expect(fs.existsSync(signInsFile(desktop))).toBe(false);
});

test('Rotate Account Number asks, then shows the new number once, to copy; this app stays signed in, and the old number is no use', async ({ desktop, server, secrets }) => {
    const will = await newAccount(server, secrets, { name: 'Will' });
    const { app, window, box } = await launchWith(desktop);
    await signIn(window, box, will.number);
    await box.getByRole('button', { name: 'Rotate Account Number' }).click();
    const question = window.getByRole('dialog', { name: 'Rotate Account Number?' });
    await expect(question).toContainText('Your old number stops working. Your other devices are signed out.');
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(question).toBeHidden();
    expect(requestsTo(server, 'POST', '/api/v4/account/number')).toHaveLength(0);

    await box.getByRole('button', { name: 'Rotate Account Number' }).click();
    // The window's clock stands still, so what's timed here is.
    await window.clock.install();
    await window.clock.pauseAt(Date.now() + 1_000);
    await question.getByRole('button', { name: 'Rotate', exact: true }).click();
    const shown = window.getByRole('dialog', { name: 'Your Account Number' });
    const number = shown.getByRole('textbox', { name: 'Account number' });
    await expect(number).toHaveValue(NUMBER_SHOWN);
    // A second press meant for Rotate, or a key, doesn't lose it.
    await expect(shown.getByRole('button', { name: 'Done' })).toBeDisabled();
    await window.keyboard.press('Escape');
    await expect(shown).toBeVisible();
    await window.clock.runFor(500);
    await expect(shown.getByRole('button', { name: 'Done' })).toBeEnabled();
    const next = await number.inputValue();
    secrets.addNumber(next.replaceAll(' ', ''));
    await shown.getByRole('button', { name: 'Copy Number' }).click();
    await expect.poll(() => app.eventsOf('clipboard').map(({ text }) => text)).toEqual([next]);
    await expect(shown.getByRole('button', { name: 'Copy Number' })).toHaveText('check');
    await window.clock.resume();
    await shown.getByRole('button', { name: 'Done' }).click();
    await expect(shown).toBeHidden();
    await expect(window.locator('body')).not.toContainText(next);

    await serverRow(window, desktop.serverUrl).getByRole('button', { name: 'Test', exact: true }).click();
    await expect(serverStatus(serverRow(window, desktop.serverUrl))).toHaveText(/^Online/);
    await expect(box).toContainText('Signed in as Will.');
    expect((await account.signIn(server, will.number)).status).toBe(401);
    expect((await account.signIn(server, next.replaceAll(' ', ''))).status).toBe(201);
});

test.describe('from two places at once', () => {
    // Both are at one address, and between them they may ask more in a minute than the server's limit.
    test.use({ serverEnv: { ...ACCOUNTS_ON, SERVER_NAME: 'share Space', RATE_LIMIT_MAX_REQUESTS: '0' } });

    test('the web UI and the app signed in to one account: whichever rotates its number stays signed in, and the other is asked to sign in again', async ({ desktop, page, server, secrets }) => {
        const will = await newAccount(server, secrets, { name: 'Will' });
        const { window, box } = await launchWith(desktop);
        await signIn(window, box, will.number);
        await openHome(page);
        await signInFromCorner(page, will.number);

        // The web UI rotates. The app's next upload asks, and goes ahead with the new number.
        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
        await page.getByRole('dialog', { name: 'Rotate Account Number?' }).getByRole('button', { name: 'Rotate', exact: true }).click();
        await expect(page.locator('#rotateNumber')).toHaveValue(NUMBER_SHOWN);
        const second = (await page.locator('#rotateNumber').inputValue()).replaceAll(' ', '');
        secrets.addNumber(second);
        await page.locator('#rotateDone').click();
        await expect(page.locator('#rotateModal')).toBeHidden();
        await newUpload(desktop, window, 'After the web UI rotated é.bin', 511);
        await uploadButton(window).click();
        await expect(signInDialog(window)).toBeVisible();
        await expect(uploadStatus(window)).toHaveText('Waiting for Sign-In…');
        const old = await enter(window, will.number);
        await expect(old).toContainText('No account has that number.');
        await expect(await enter(window, second)).toBeHidden();
        await expect(uploadStatus(window)).toHaveText(/^Uploaded · /, { timeout: 30_000 });

        // The app rotates. The web UI's next upload asks, and goes ahead with the new number.
        await openServers(window);
        await box.getByRole('button', { name: 'Rotate Account Number' }).click();
        await window.getByRole('dialog', { name: 'Rotate Account Number?' }).getByRole('button', { name: 'Rotate', exact: true }).click();
        const shown = window.getByRole('dialog', { name: 'Your Account Number' });
        const third = (await shown.getByRole('textbox', { name: 'Account number' }).inputValue()).replaceAll(' ', '');
        secrets.addNumber(third);
        await shown.getByRole('button', { name: 'Done' }).click();
        await expect(shown).toBeHidden();
        const file = madeUpFile('After the app rotated é.bin', 200_000, 512);
        secrets.addFiles([file]);
        await page.locator('#fileInput').setInputFiles([{ name: file.name, mimeType: 'application/octet-stream', buffer: file.buffer }]);
        await page.locator('#startBtn').click();
        await expect(webSignInDialog(page).locator('#signInReason')).toHaveText('Your sign-in has expired. Sign in again to carry on.');
        await enterNumber(page, second);
        await expect(webSignInDialog(page)).toContainText('No account has that number.');
        await enterNumber(page, third);
        await expect(webSignInDialog(page)).toBeHidden();
        await expect(page.locator('#shareCard')).toBeVisible({ timeout: 30_000 });
        secrets.addLink(await page.locator('#shareLink').inputValue());

        // The app's own sign-in outlived its rotation.
        await newUpload(desktop, window, 'Still signed in é.bin', 513);
        await uploadButton(window).click();
        await expect(uploadStatus(window)).toHaveText(/^Uploaded · /, { timeout: 30_000 });
    });
});

test('a new number on its way is always shown: Escape, closing the window and quitting wait for it', async ({ desktop, server, secrets }) => {
    const will = await newAccount(server, secrets, { name: 'Will' });
    const { app, window, box } = await launchWith(desktop);
    await signIn(window, box, will.number);
    const answer = await hold(app, '**/api/v4/account/number');
    await box.getByRole('button', { name: 'Rotate Account Number' }).click();
    const question = window.getByRole('dialog', { name: 'Rotate Account Number?' });
    await question.getByRole('button', { name: 'Rotate', exact: true }).click();
    await expect(question.getByRole('button', { name: 'Rotating…' })).toBeVisible();
    await expect.poll(answer.held).toBe(1);
    // The old number is no use now. Chromium closes a dialog at a second Escape by itself.
    for (let press = 0; press < 4; press++) await window.keyboard.press('Escape');
    await expect(question).toBeVisible();
    await app.app.evaluate(({ app: electron, BrowserWindow }) => {
        BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().endsWith('/index.html')).close();
        electron.quit();
    });
    await expect(question).toBeVisible();
    expect(app.running).toBe(true);
    answer.letGo();
    const shown = window.getByRole('dialog', { name: 'Your Account Number' });
    const number = shown.getByRole('textbox', { name: 'Account number' });
    await expect(number).toHaveValue(NUMBER_SHOWN);
    const next = (await number.inputValue()).replaceAll(' ', '');
    secrets.addNumber(next);
    expect((await account.signIn(server, next)).status).toBe(201);
    await shown.getByRole('button', { name: 'Done' }).click();
    await app.quit();
    expect(app.running).toBe(false);
});

test('a new number that comes while the window is out of sight is still there to see', async ({ desktop, server, secrets }) => {
    const will = await newAccount(server, secrets, { name: 'Will' });
    const { app, window, box } = await launchWith(desktop);
    await signIn(window, box, will.number);
    const answer = await hold(app, '**/api/v4/account/number');
    await box.getByRole('button', { name: 'Rotate Account Number' }).click();
    await window.getByRole('dialog', { name: 'Rotate Account Number?' }).getByRole('button', { name: 'Rotate', exact: true }).click();
    await expect.poll(answer.held).toBe(1);
    const browserWindow = await app.app.browserWindow(window);
    await browserWindow.evaluate((win) => win.hide());
    answer.letGo();
    // Out of sight, the page shows nothing new: quitting brings the window back, and the number with it.
    // The wait is longer than a dialog would take to close, and the next to count as seen.
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    await app.app.evaluate(({ app: electron }) => electron.quit());
    await expect.poll(() => browserWindow.evaluate((win) => win.isVisible())).toBe(true);
    const shown = window.getByRole('dialog', { name: 'Your Account Number' });
    const number = shown.getByRole('textbox', { name: 'Account number' });
    await expect(number).toHaveValue(NUMBER_SHOWN);
    secrets.addNumber((await number.inputValue()).replaceAll(' ', ''));
    await shown.getByRole('button', { name: 'Done' }).click();
    await app.quit();
});

test('a new number that waits its turn behind another dialog is still held open as it shows', async ({ desktop, server, secrets }) => {
    const next = await startServer({ env: { ...ACCOUNTS_ON, SERVER_NAME: 'Home Server' }, requests: true });
    try {
        desktop.alsoAllowed.push(new URL(next.baseUrl).origin);
        const { number: mine } = await newAccount(server, secrets, { name: 'Will' });
        const { app, window, box } = await launchWith(desktop);
        await signIn(window, box, mine);
        await addServer(window, next.baseUrl);
        const answer = await hold(app, '**/api/v4/account/number');
        await box.getByRole('button', { name: 'Rotate Account Number' }).click();
        await window.getByRole('dialog', { name: 'Rotate Account Number?' }).getByRole('button', { name: 'Rotate', exact: true }).click();
        await expect.poll(answer.held).toBe(1);
        // An upload to the other server asks for a sign-in meanwhile: next in line, before the number.
        const [, { id }] = savedServers(desktop);
        await app.app.evaluate(({ BrowserWindow }, server) => {
            BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().endsWith('/index.html')).webContents.send('account:ask', { id: server, reason: 'upload', fallback: false });
        }, id);
        answer.letGo();
        const other = signInDialog(window);
        await expect(other).toContainText(`Sign in to ${new URL(next.baseUrl).host} to start your upload.`);
        // For longer than the number is held once shown. Neither closing the window nor quitting loses it.
        await window.waitForTimeout(1_200);
        await app.app.evaluate(({ app: electron, BrowserWindow }) => {
            BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().endsWith('/index.html')).close();
            electron.quit();
        });
        await expect(other).toBeVisible();
        await other.getByRole('button', { name: 'Cancel' }).click();
        const shown = window.getByRole('dialog', { name: 'Your Account Number' });
        await expect(shown).toBeVisible();
        expect(await shown.getByRole('button', { name: 'Done' }).isDisabled(), 'held as it shows').toBe(true);
        secrets.addNumber((await shown.getByRole('textbox', { name: 'Account number' }).inputValue()).replaceAll(' ', ''));
        await expect(shown.getByRole('button', { name: 'Done' })).toBeEnabled();
    } finally {
        await next.stop();
    }
});

test('a sign-out just asked for as the app quits reaches the server, slow as it is, with the transfer window still to start', async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const way = await slowWayTo(server, 300);
    try {
        desktop.alsoAllowed.push(way.url);
        const { app, window, box } = await launchWith(desktop, way.url);
        await signIn(window, box, number);
        // With the transfer window gone, as it is once idle, it starts again for this; quit before its page has loaded.
        await app.app.evaluate(({ app: electron, BrowserWindow }) => {
            BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().endsWith('/transfer.html')).destroy();
            electron.once('browser-window-created', () => setImmediate(() => electron.quit()));
        });
        const [{ id }] = savedServers(desktop);
        // The app may be gone before the page hears back.
        await window.evaluate((saved) => window.electronAPI.signOut(saved), id).catch(() => {});
        await app.exited();
        expect(requestsTo(server, 'POST', '/api/v4/account/sign-out')).toHaveLength(1);
    } finally {
        way.close();
    }
});

// With the last window closed, the transfer window forgets what it held, and the app waits for a sign-out still going.
test("opened again while it was closing, the app doesn't offer to delete an upload it no longer can", async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const { app, window, box } = await launchWith(desktop);
    await signIn(window, box, number);
    await newUpload(desktop, window, 'Closed and opened é.bin', 515);
    await uploadButton(window).click();
    await expect(uploadStatus(window)).toHaveText(/^Uploaded · /, { timeout: 30_000 });
    await expect(uploadCard(window).getByRole('button', { name: 'Delete' })).toBeVisible();
    secrets.addLink(await uploadCard(window).locator('input[readonly]').inputValue());

    const answer = await hold(app, '**/api/v4/account/sign-out');
    const [{ id }] = savedServers(desktop);
    await window.evaluate((saved) => { window.electronAPI.signOut(saved); }, id);
    await expect.poll(answer.held, { message: 'the sign-out, held' }).toBe(1);
    const closed = window.waitForEvent('close');
    await app.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().endsWith('/index.html')).close());
    await closed;
    // The page goes a moment before the app has dealt with its window closing, which is what forgets them.
    await app.app.evaluate(() => new Promise((resolve) => { setTimeout(resolve, 500); }));
    await app.app.evaluate(({ app: electron }) => { electron.emit('second-instance', {}, [process.execPath], '', {}); });
    const again = await app.window();
    answer.letGo();

    await expect(uploadStatus(again)).toHaveText(/^Uploaded · /);
    await expect(uploadCard(again).getByRole('button', { name: 'Remove' })).toBeVisible();
    await expect(uploadCard(again).getByRole('button', { name: 'Delete' })).toBeHidden();
});

test('a server gone from the settings is signed out of at the next start, even one that ends at once', async ({ desktop, server, secrets }) => {
    test.skip(!KEPT, 'nothing is kept with no keyring');
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const way = await slowWayTo(server, 1_000);
    try {
        desktop.alsoAllowed.push(way.url);
        const { app, window, box } = await launchWith(desktop, way.url);
        await signIn(window, box, number);
        await app.quit();
        const config = path.join(desktop.profile, 'config.json');
        const saved = JSON.parse(fs.readFileSync(config, 'utf8'));
        fs.writeFileSync(config, JSON.stringify({ ...saved, settings: { ...saved.settings, servers: [], defaultServer: null } }));
        // A share with no server to go to: no window opens, and the app quits.
        const file = madeUpFile('Nowhere to go é.bin', 1_000, 509);
        secrets.addFiles([file]);
        const next = await desktop.launch(desktop.addFile(file), '--upload');
        await next.exited();
        expect(requestsTo(server, 'POST', '/api/v4/account/sign-out')).toHaveLength(1);
        expect(fs.existsSync(signInsFile(desktop))).toBe(false);
    } finally {
        way.close();
    }
});

test('a sign-in under way as the app quits is kept', async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const { app, window, box } = await launchWith(desktop);
    const answer = await hold(app, '**/api/v4/account/sign-in');
    await box.getByRole('button', { name: 'Sign In', exact: true }).click();
    await enter(window, number);
    await expect.poll(answer.held).toBe(1);
    await app.app.evaluate(({ app: electron }) => electron.quit());
    answer.letGo();
    await app.exited();
    expect(fs.existsSync(signInsFile(desktop))).toBe(KEPT);

    const again = await desktop.launch(...NO_KEYRING);
    const next = await again.window();
    await openServers(next);
    await expect(accountBox(next, desktop.serverUrl)).toContainText(KEPT ? 'Signed in as Will.' : 'Sign in to upload to this server.');
});

test('over plain HTTP each sign-in asks first, and Cancel sends nothing', async ({ desktop, server, secrets, lanUrl }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const { window, box } = await launchWith(desktop, lanUrl);
    for (const round of [1, 2]) {
        await box.getByRole('button', { name: 'Sign In', exact: true }).click();
        const question = plainHttpQuestion(window);
        await expect(question).toContainText('Someone on this network could read your account number.');
        await question.getByRole('button', { name: 'Cancel' }).click();
        await expect(question).toBeHidden();
        await expect(signInDialog(window)).toBeHidden();
        expect(signInRequests(server)).toHaveLength(round - 1);

        await box.getByRole('button', { name: 'Sign In', exact: true }).click();
        await plainHttpQuestion(window).getByRole('button', { name: 'Sign In Anyway' }).click();
        await expect(await enter(window, number)).toBeHidden();
        await expect(box).toContainText('Signed in as Will.');
        await box.getByRole('button', { name: 'Sign Out' }).click();
    }
});

test('an upload with no sign-in asks for one, and waits; cancelled, it fails with Retry, which asks again; once a sign-in has ended, the next upload says so', async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const { window } = await launchWith(desktop);
    const card = await newUpload(desktop, window, 'Waits for it é.bin', 502);
    await uploadButton(window).click();
    const dialog = signInDialog(window);
    await expect(dialog).toContainText(`Sign in to ${hostOf(desktop)} to start your upload.`);
    await expect(dialog.getByText('If you cancel, the next server is tried.')).toBeHidden();
    await expect(uploadStatus(window)).toHaveText('Waiting for Sign-In…');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(uploadStatus(window)).toHaveText(`Failed: ${hostOf(desktop)} needs a sign-in.`);
    expect(uploadsStarted(server)).toHaveLength(0);

    await cardButton(card, 'Retry').click();
    await uploadButton(window).click();
    await expect(await enter(window, number)).toBeHidden();
    await expect(uploadStatus(window)).toHaveText(/^Uploaded · /, { timeout: 30_000 });

    secrets.addNumber(await endSignIns(server, number));
    await newUpload(desktop, window, 'After it ended é.bin', 503);
    await uploadButton(window).click();
    await expect(dialog).toContainText(/Sign in to 127\.0\.0\.1:\d+ to start your upload\.|Your sign-in to 127\.0\.0\.1:\d+ has expired\. Sign in again to carry on\./);
    // Cancelled from its own card's side, the question goes with it.
    const [{ id }] = (await window.evaluate(() => window.electronAPI.listTransfers())).filter(({ state }) => state === 'running');
    await window.evaluate((upload) => window.electronAPI.cancelTransfer(upload), id);
    await expect(dialog).toBeHidden();
    await expect(uploadStatus(window)).toHaveText('Cancelled');
});

test('an upload whose sign-in ends twice part-way fails, saying its server needs a sign-in', async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const { app, window, box } = await launchWith(desktop);
    await signIn(window, box, number);
    // Each chunk is held until its sign-in has ended.
    const waiting = [];
    await app.app.context().route('**/api/v4/upload/chunks/*', (route) => new Promise((done) => {
        waiting.push(() => { done(route.continue()); });
    }));
    await newUpload(desktop, window, 'Ended twice é.bin', 518);
    await uploadButton(window).click();
    await expect.poll(() => waiting.length, { message: 'the chunk on its way' }).toBe(1);
    const second = await endSignIns(server, number);
    secrets.addNumber(second);
    waiting[0]();
    await expect(await enter(window, second)).toBeHidden();
    await expect.poll(() => waiting.length, { message: 'the chunk on its way again' }).toBe(2);
    secrets.addNumber(await endSignIns(server, second));
    waiting[1]();
    await expect(uploadStatus(window)).toHaveText(`Failed: ${hostOf(desktop)} needs a sign-in.`);
});

test('accounts turned on since the server was checked: the upload fails, and Retry asks', async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const app = await desktop.launch(...NO_KEYRING);
    const window = await app.window();
    // Until the upload has failed, it's as it was before.
    let before = true;
    await app.app.context().route('**/api/info', async (route) => {
        const answer = await route.fetch();
        const info = await answer.json();
        if (before) info.capabilities.upload.credentialRequired = false;
        await route.fulfill({ response: answer, json: info });
    });
    await addServer(window, desktop.serverUrl);
    const card = await newUpload(desktop, window, 'Turned on since é.bin', 507);
    await uploadButton(window).click();
    await expect(uploadStatus(window)).toHaveText(`Failed: ${hostOf(desktop)} needs a sign-in.`);
    before = false;
    await cardButton(card, 'Retry').click();
    await uploadButton(window).click();
    await expect(await enter(window, number)).toBeHidden();
    await expect(uploadStatus(window)).toHaveText(/^Uploaded · /, { timeout: 30_000 });
});

test('Share with Dropgate with no sign-in opens the window to ask; signed in, it uploads, and cancelled, it says why', async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const { app: first } = await launchWith(desktop);
    await first.quit();
    const files = [madeUpFile('Shared signed out é.bin', 200_000, 504), madeUpFile('Shared again é.bin', 200_000, 505)];
    secrets.addFiles(files);

    const app = await desktop.launch(desktop.addFile(files[0]), '--upload', ...NO_KEYRING);
    const window = await app.window();
    await expect(signInDialog(window)).toContainText(`Sign in to ${hostOf(desktop)} to start your upload.`);
    await enter(window, number);
    await expect.poll(() => app.eventsOf('clipboard').length, { timeout: 30_000 }).toBe(1);
    secrets.addLink(app.eventsOf('clipboard')[0].text);
    await app.exited();
    if (KEPT) await expect.poll(() => fs.existsSync(signInsFile(desktop))).toBe(true);
    fs.rmSync(signInsFile(desktop), { force: true });

    const open = await desktop.launch(...NO_KEYRING);
    const main = await open.window();
    await shareWhileOpen(desktop, main, desktop.addFile(files[1]));
    await signInDialog(main).getByRole('button', { name: 'Cancel' }).click();
    await expect(uploadStatus(main)).toHaveText(`Failed: ${hostOf(desktop)} needs a sign-in.`);
    await expect(cardButton(uploadCard(main), 'Retry')).toBeVisible();
});

test('a window opened for a share stays once a number is rotated in it', async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const { app: first } = await launchWith(desktop);
    await first.quit();
    const file = madeUpFile('Shared while rotating é.bin', 200_000, 508);
    secrets.addFiles([file]);
    const app = await desktop.launch(desktop.addFile(file), '--upload', ...NO_KEYRING);
    const window = await app.window();
    const finishing = await hold(app, '**/api/v4/upload/complete');
    await expect(signInDialog(window)).toBeVisible();
    await enter(window, number);
    await expect.poll(finishing.held).toBe(1);
    await openServers(window);
    await accountBox(window, desktop.serverUrl).getByRole('button', { name: 'Rotate Account Number' }).click();
    await window.getByRole('dialog', { name: 'Rotate Account Number?' }).getByRole('button', { name: 'Rotate', exact: true }).click();
    const shown = window.getByRole('dialog', { name: 'Your Account Number' });
    const next = shown.getByRole('textbox', { name: 'Account number' });
    await expect(next).toHaveValue(NUMBER_SHOWN);
    secrets.addNumber((await next.inputValue()).replaceAll(' ', ''));
    // Past the moment in which no window showing a new number closes.
    await window.waitForTimeout(1_200);
    finishing.letGo();
    await expect.poll(() => app.eventsOf('clipboard').length, { timeout: 30_000 }).toBe(1);
    secrets.addLink(app.eventsOf('clipboard')[0].text);
    // As long as it takes the window to close and the app to quit after a share.
    await window.waitForTimeout(1_500);
    expect(app.running).toBe(true);
    await expect(shown).toBeVisible();
});

test('with Allow Fallback on, Sign In says what Cancel does, and the upload moves to the next server', async ({ desktop, server, secrets }) => {
    const next = await startServer({ env: { ENABLE_UPLOAD: 'true', SERVER_NAME: 'Home Server' }, requests: true });
    try {
        desktop.alsoAllowed.push(new URL(next.baseUrl).origin);
        const { window, box } = await launchWith(desktop);
        await addServer(window, next.baseUrl);
        await expect(accountBox(window, next.baseUrl)).toContainText("This server doesn't use accounts.");
        await expect(accountBox(window, next.baseUrl).getByRole('button')).toHaveCount(0);
        // Its own Sign In says nothing of it.
        await openServers(window);
        await serverRow(window, desktop.serverUrl).getByRole('switch', { name: 'Allow Fallback' }).click();
        await box.getByRole('button', { name: 'Sign In', exact: true }).click();
        await expect(signInDialog(window)).toBeVisible();
        await expect(signInDialog(window).getByText('If you cancel, the next server is tried.')).toBeHidden();
        await signInDialog(window).getByRole('button', { name: 'Cancel' }).click();

        await newUpload(desktop, window, 'Moves on é.bin', 506);
        await uploadButton(window).click();
        await expect(signInDialog(window).getByText('If you cancel, the next server is tried.')).toBeVisible();
        await signInDialog(window).getByRole('button', { name: 'Cancel' }).click();
        await expect(uploadStatus(window)).toHaveText(/^Uploaded to Home Server · /, { timeout: 30_000 });
        expect([uploadsStarted(server).length, uploadsStarted(next).length]).toEqual([0, 1]);
    } finally {
        await next.stop();
    }
});

test('closing the window on Sign In stops the upload that asked, and the app quits', async ({ desktop }) => {
    const { app, window } = await launchWith(desktop);
    await newUpload(desktop, window, 'Closed on é.bin', 514);
    await uploadButton(window).click();
    await expect(signInDialog(window)).toBeVisible();
    await app.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().endsWith('/index.html')).close());
    // Nothing is left to do, so nothing stays behind, in the tray or anywhere else.
    await app.exited(15_000);
});

test("Sign In never says the next server is tried where it isn't: no server below, Allow Fallback off, or an upload already begun, which stays where it is", async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const next = await startServer({ env: { ENABLE_UPLOAD: 'true', SERVER_NAME: 'Home Server' }, requests: true });
    try {
        desktop.alsoAllowed.push(new URL(next.baseUrl).origin);
        const { app, window, box } = await launchWith(desktop);
        const allowFallback = serverRow(window, desktop.serverUrl).getByRole('switch', { name: 'Allow Fallback' });
        const says = signInDialog(window).getByText('If you cancel, the next server is tried.');
        /** Start an upload signed out, and cancel its Sign In, which says nothing of another server: it fails there. */
        const refused = async (name, seed, why) => {
            await newUpload(desktop, window, name, seed);
            await uploadButton(window).click();
            await expect(signInDialog(window)).toBeVisible();
            await expect(says).toBeHidden();
            await signInDialog(window).getByRole('button', { name: 'Cancel' }).click();
            await expect(uploadStatus(window)).toHaveText(why);
        };
        await allowFallback.click();
        await refused('No server below é.bin', 515, `Failed: ${hostOf(desktop)} needs a sign-in. No server is saved below it to try.`);

        await addServer(window, next.baseUrl);
        await openServers(window);
        await allowFallback.click();
        await refused('Not allowed é.bin', 516, `Failed: ${hostOf(desktop)} needs a sign-in.`);

        // Its sign-in ends part-way.
        await openServers(window);
        await allowFallback.click();
        await signIn(window, box, number);
        let letGo;
        const free = new Promise((resolve) => { letGo = resolve; });
        let chunks = 0;
        await app.app.context().route('**/api/v4/upload/chunks/*', async (route) => {
            chunks++;
            await free;
            await route.continue();
        });
        await newUpload(desktop, window, 'Begun é.bin', 517);
        await uploadButton(window).click();
        await expect.poll(() => chunks, { message: 'the chunk on its way' }).toBe(1);
        secrets.addNumber(await endSignIns(server, number));
        letGo();
        await expect(signInDialog(window)).toContainText(`Your sign-in to ${hostOf(desktop)} has expired. Sign in again to carry on.`);
        await expect(says).toBeHidden();
        await signInDialog(window).getByRole('button', { name: 'Cancel' }).click();
        await expect(uploadStatus(window)).toHaveText(/^Failed: /);
        expect(uploadsStarted(next)).toHaveLength(0);
    } finally {
        await next.stop();
    }
});

test('Rotate Account Number with a sign-in that has ended asks for another', async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const { window, box } = await launchWith(desktop);
    await signIn(window, box, number);
    const next = await endSignIns(server, number);
    secrets.addNumber(next);
    const rotate = async () => {
        await box.getByRole('button', { name: 'Rotate Account Number' }).click();
        await window.getByRole('dialog', { name: 'Rotate Account Number?' }).getByRole('button', { name: 'Rotate', exact: true }).click();
    };
    await rotate();
    await expect(signInDialog(window)).toContainText(`Sign in to ${hostOf(desktop)}.`);
    await expect(await enter(window, next)).toBeHidden();
    await expect(box).toContainText('Signed in as Will.');
    await rotate();
    const shown = window.getByRole('dialog', { name: 'Your Account Number' });
    const shownNumber = shown.getByRole('textbox', { name: 'Account number' });
    await expect(shownNumber).toHaveValue(NUMBER_SHOWN);
    secrets.addNumber((await shownNumber.inputValue()).replaceAll(' ', ''));
    // The app doesn't quit on a new number that has only just been shown.
    await shown.getByRole('button', { name: 'Done' }).click();
    await expect(shown).toBeHidden();
});

test("quitting waits for a slow keyring to keep a sign-in, and asks for no new number meanwhile, as nobody would see it", async ({ desktop, server, secrets }) => {
    test.skip(!KEPT, 'nothing is kept with no keyring');
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const { app, window, box } = await launchWith(desktop);
    await app.app.evaluate(({ safeStorage }) => {
        const encrypt = safeStorage.encryptStringAsync.bind(safeStorage);
        const free = new Promise((resolve) => { globalThis.letKeyringGo = resolve; });
        safeStorage.encryptStringAsync = async (text) => {
            await free;
            return encrypt(text);
        };
    });
    await signIn(window, box, number);
    await box.getByRole('button', { name: 'Rotate Account Number' }).click();
    const question = window.getByRole('dialog', { name: 'Rotate Account Number?' });
    await expect(question).toBeVisible();
    await app.app.evaluate(({ app: electron }) => electron.quit());
    await question.getByRole('button', { name: 'Rotate', exact: true }).click();
    await expect(window.locator('#toast-host .toast-danger'), 'the refusal').toBeVisible();
    expect(app.running, 'the app, with the keyring still to answer').toBe(true);
    await app.app.evaluate(() => globalThis.letKeyringGo());
    await app.exited();
    expect(requestsTo(server, 'POST', '/api/v4/account/number'), 'new numbers asked for').toHaveLength(0);
    expect(fs.existsSync(signInsFile(desktop)), 'the sign-ins file').toBe(true);
    const next = await (await desktop.launch()).window();
    await openServers(next);
    await expect(accountBox(next, desktop.serverUrl)).toContainText('Signed in as Will.');
});
