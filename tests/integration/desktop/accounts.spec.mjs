// Signing in from the desktop app, to a server with accounts on. Each saved
// server's row has its Account box: Sign In, then who is signed in, Rotate
// Account Number and Sign Out. The sign-in is kept in one file beside
// config.json, encrypted whole by the system (where Linux has no keyring,
// nothing is written, and the app says so), and the account number nowhere.
// An upload whose server wants a sign-in brings the window forward to ask for
// one, Share with Dropgate's too.
//
// The plain-HTTP server is the test's server at this machine's LAN address.
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../../../server/test/helpers/harness.mjs';
import { ACCOUNTS_ON, account, newAccount, NO_SUCH_NUMBER, NUMBER_SHOWN, signInRequests, withAccounts } from '../helpers/accounts.mjs';
import { madeUpFile } from '../helpers/files.mjs';
import { heldIn } from '../helpers/profile.mjs';
import {
    addServer, cardButton, expect, openServers, plainHttpQuestion, savedServers, serverRow, serverStatus, shareWhileOpen, test, uploadButton, uploadCard, uploadCards,
    uploadsStarted, uploadStatus,
} from '../helpers/desktop.mjs';

test.use({ serverEnv: { ...ACCOUNTS_ON, SERVER_NAME: 'share Space' } });

/** Whether the system has a keyring to encrypt with: CI's Ubuntu has none, and no Linux run is given one (NO_KEYRING). */
const KEPT = process.platform !== 'linux';
/** Launched so on Linux, Chromium uses no keyring, whatever the desktop has. */
const NO_KEYRING = KEPT ? [] : ['--password-store=basic'];
const NOT_KEPT = "This computer has no keyring, so you're signed out when Dropgate closes.";

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const grouped = (number) => number.replace(/(\d{4})(?=\d)/g, '$1 ');
const signInsFile = (desktop) => path.join(desktop.profile, 'sign-ins');
const signInDialog = (window) => window.getByRole('dialog', { name: 'Sign In' });
const accountBox = (window, url) => serverRow(window, url).locator('.server-slot');
const requestsTo = (server, method, url) => server.requests().filter((r) => r.method === method && r.url === url);

/** The app with the test's server added, showing Settings > Servers. */
async function launchWith(desktop, url = desktop.serverUrl) {
    const app = await desktop.launch(...NO_KEYRING);
    const window = await app.window();
    await addServer(window, url);
    return { app, window, box: accountBox(window, url) };
}

/** Type a number into Sign In, open, and press it. */
async function enter(window, number) {
    const dialog = signInDialog(window);
    await dialog.getByLabel('Account number').fill(number);
    await dialog.getByRole('button', { name: 'Sign In', exact: true }).click();
    return dialog;
}

/** Sign in from the Account box. */
async function signIn(window, box, number) {
    await box.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(await enter(window, number)).toBeHidden();
}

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

/** End every sign-in to an account, as a server's restart does, from outside the app: its number is rotated by someone else signed in. */
async function endSignIns(server, number) {
    const { token } = await (await account.signIn(server, number)).json();
    const { number: next } = await (await account.rotate(server, bearer(token))).json();
    return next;
}

test('the Account box signs in, saying what went wrong where the help was; the sign-in outlasts the app, encrypted, and the number is kept nowhere', async ({ desktop, server, secrets }) => {
    const will = await newAccount(server, secrets, { name: 'Will Example' });
    const { app, window, box } = await launchWith(desktop);
    await expect(box).toContainText('Sign in to upload to this server.');
    await expect(box.getByRole('button')).toHaveText(['Sign In']);
    expect(fs.existsSync(signInsFile(desktop)), 'a file with nobody signed in').toBe(false);

    await box.getByRole('button', { name: 'Sign In', exact: true }).click();
    const dialog = signInDialog(window);
    const field = dialog.getByLabel('Account number');
    await expect(dialog).toContainText('Sign in to share Space.');
    await expect(field).toBeFocused();
    await expect(field).toHaveAttribute('type', 'password');
    await dialog.getByRole('button', { name: 'Show Number' }).click();
    await expect(field).toHaveAttribute('type', 'text');
    await dialog.getByRole('button', { name: 'Hide Number' }).click();
    const help = dialog.locator('.form-text.reserved');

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
    await app.quit();

    expect(fs.existsSync(signInsFile(desktop)), 'the sign-ins file').toBe(KEPT);
    const held = { texts: [will.number, grouped(will.number), 'William Example', 'Will Example', ...secrets.tokens], bytes: [] };
    expect(heldIn(desktop.profile, held), 'a number, a name or a token in the profile').toEqual([]);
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
    await expect(window.locator('#toast-host')).toContainText('Signed out of share Space.');
    await expect(box.getByRole('button', { name: 'Sign In', exact: true })).toBeFocused();
    await expect.poll(() => requestsTo(server, 'POST', '/api/v4/account/sign-out').length).toBe(1);
    expect(fs.existsSync(signInsFile(desktop))).toBe(false);

    await signIn(window, box, number);
    await serverRow(window, desktop.serverUrl).getByRole('button', { name: 'Remove', exact: true }).click();
    const question = window.getByRole('alertdialog', { name: 'Remove This Server?' });
    await expect(question).toContainText("share Space and its settings are removed. You're signed out of it.");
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
    await expect(dialog).toContainText('Sign in to share Space to start your upload.');
    await expect(dialog.getByText('If you cancel, the next server is tried.')).toBeHidden();
    await expect(uploadStatus(window)).toHaveText('Waiting for your sign-in…');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(uploadStatus(window)).toHaveText('Failed: share Space needs a sign-in.');
    expect(uploadsStarted(server)).toHaveLength(0);

    await cardButton(card, 'Retry').click();
    await uploadButton(window).click();
    await expect(await enter(window, number)).toBeHidden();
    await expect(uploadStatus(window)).toHaveText(/^Uploaded · /, { timeout: 30_000 });

    secrets.addNumber(await endSignIns(server, number));
    await newUpload(desktop, window, 'After it ended é.bin', 503);
    await uploadButton(window).click();
    await expect(dialog).toContainText(/Sign in to share Space to start your upload\.|Your sign-in to share Space has ended\. Sign in again to carry on\./);
    // Cancelled from its own card's side, the question goes with it.
    const [{ id }] = (await window.evaluate(() => window.electronAPI.listTransfers())).filter(({ state }) => state === 'running');
    await window.evaluate((upload) => window.electronAPI.cancelTransfer(upload), id);
    await expect(dialog).toBeHidden();
    await expect(uploadStatus(window)).toHaveText('Cancelled');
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
    await expect(uploadStatus(window)).toHaveText('Failed: share Space needs a sign-in.');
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
    await expect(signInDialog(window)).toContainText('Sign in to share Space to start your upload.');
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
    await expect(uploadStatus(main)).toHaveText('Failed: share Space needs a sign-in.');
    await expect(cardButton(uploadCard(main), 'Retry')).toBeVisible();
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
