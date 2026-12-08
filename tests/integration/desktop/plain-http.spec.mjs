// A server on plain HTTP to another machine, in the desktop app. Add Server
// asks first ("Connection Not Secure"): Save Anyway saves it, with that answer
// kept in config.json, and Cancel saves nothing. Uploads to it are then
// end-to-end encrypted where the server has it, and say what's left: the
// server is plain HTTP. One an earlier version saved, with no answer kept, is
// asked at its next upload. A server at loopback is as one with HTTPS: saved
// and encrypted to with no question.
//
// The plain-HTTP server is the test's server at this machine's LAN address.
import fs from 'node:fs';
import path from 'node:path';
import { holdsPlaintext, madeUpFile } from '../helpers/files.mjs';
import {
    ENCRYPTED, PLAIN_HTTP, addServerDialog, cardButton, expect, openServers, plainHttpQuestion, savedByEarlierVersion, savedServers, securityWarning,
    serverRow, serverStatus, test, uploadCard, uploadCards, uploadStatus, uploadsStarted,
} from '../helpers/desktop.mjs';

const SIZE = 200_000;
const QUESTION = "This server isn't using HTTPS. Use it only on a network you trust.";

/** Add Server's dialog with an address checked and found, and Add Server pressed. */
async function addAndAsk(window, url) {
    await openServers(window);
    await window.locator('#add-server-btn').click();
    const dialog = addServerDialog(window);
    await dialog.getByLabel('Server address').fill(url);
    await dialog.getByRole('button', { name: 'Check', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Add Server', exact: true }), 'the server, found').toBeVisible();
    await dialog.getByRole('button', { name: 'Add Server', exact: true }).click();
    return dialog;
}

/** The saved servers' addresses, and their plain-HTTP answer where one is kept. */
const answers = (desktop) => savedServers(desktop).map(({ url, plainHttpAccepted }) => ({ url, plainHttpAccepted }));

/** A new upload of one made-up file, picked from the test's folder and waiting. */
async function newUpload(desktop, window, name, seed) {
    const file = madeUpFile(name, SIZE, seed);
    desktop.secrets.addFiles([file]);
    const before = await uploadCards(window).count();
    await window.locator('#file-input').setInputFiles([desktop.addFile(file)]);
    await expect(uploadCards(window)).toHaveCount(before + 1);
    return { file, card: uploadCard(window) };
}

/** What the server holds of an upload: its one stored file holds neither the file's bytes nor its name. */
function expectCiphertext(server, file) {
    const stored = server.storedFiles();
    expect(stored, 'files the server holds').toHaveLength(1);
    const onDisk = fs.readFileSync(path.join(server.uploadsDir, stored[0]));
    expect(holdsPlaintext(onDisk, file.buffer), 'the stored file holds plaintext').toBe(false);
    expect(onDisk.includes(Buffer.from(file.name)), 'the stored file holds the file name').toBe(false);
}

test('Add Server asks "Connection Not Secure" after Check: Cancel saves nothing, Save Anyway saves the server with the answer kept, its status "Plain HTTP" in the warning tone', async ({ desktop, lanUrl }) => {
    const app = await desktop.launch();
    const window = await app.window();

    const dialog = await addAndAsk(window, lanUrl);
    const question = plainHttpQuestion(window);
    await expect(question).toBeVisible();
    await expect(dialog, 'the form, closed for the question').toBeHidden();
    await expect(question.locator('.kit-dialog-text')).toHaveText(QUESTION);
    await expect(question.locator('.kit-dialog-footer').getByRole('button')).toHaveText(['Cancel', 'Save Anyway']);
    await question.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(question).toBeHidden();
    await expect(serverRow(window, lanUrl), 'a row for the server').toHaveCount(0);
    expect(answers(desktop), 'the servers saved').toEqual([]);

    await addAndAsk(window, lanUrl);
    await question.getByRole('button', { name: 'Save Anyway', exact: true }).click();
    await expect(question).toBeHidden();
    const row = serverRow(window, lanUrl);
    await expect(serverStatus(row)).toHaveText(PLAIN_HTTP);
    await expect(serverStatus(row)).toHaveClass(/\bkit-tone-warning\b/);
    expect(answers(desktop), 'the servers saved').toEqual([{ url: lanUrl, plainHttpAccepted: true }]);
});

test('an upload to a plain-HTTP server, once saved, is end-to-end encrypted with no question: its card and Advanced Options say the server is plain HTTP, in amber, and the server holds only ciphertext', async ({ desktop, server, lanUrl }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window, { url: lanUrl });
    const host = new URL(lanUrl).host;

    const { file, card } = await newUpload(desktop, window, 'Over the LAN é.bin', 801);
    const amber = `End-to-end encrypted, but ${host} is plain HTTP.`;
    await expect(card.locator('.kit-card-settings')).toHaveText(amber);
    await expect(card.locator('.kit-card-settings')).toHaveClass(/\bkit-card-settings-warning\b/);
    await card.getByRole('button', { name: 'Advanced Options' }).click();
    const options = window.getByRole('dialog', { name: 'Advanced Options' });
    const security = options.locator('.options-encryption');
    await expect(security).toHaveText(`warning${amber}`);
    await expect(security).toHaveClass(/\bsecurity-yellow\b/);
    await expect(security.locator('.material-icons-round')).toHaveClass(/\btext-warning\b/);
    await options.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(options).toHaveCount(0);

    await cardButton(card, 'Upload').click();
    await expect(uploadStatus(window)).toHaveText(/^Uploaded · End-to-End Encrypted/, { timeout: 30_000 });
    await expect(plainHttpQuestion(window), 'asked at Add Server, not again').toHaveCount(0);
    await expect(securityWarning(window)).toHaveCount(0);
    expect(uploadsStarted(server).map(({ encrypted }) => encrypted), 'the upload the server was asked to start, end-to-end encrypted').toEqual([true]);
    expectCiphertext(server, file);
});

test.describe('on a server without end-to-end encryption', () => {
    test.use({ serverEnv: { UPLOAD_ENABLE_E2EE: 'false' } });

    test('its status adds "Not Encrypted" on plain HTTP, still in the warning tone; at loopback, only "Not Encrypted"', async ({ desktop, lanUrl }) => {
        const app = await desktop.launch();
        const window = await app.window();
        await desktop.setUp(window);
        await desktop.setUp(window, { url: lanUrl });
        await openServers(window);
        const plain = serverRow(window, lanUrl);
        await expect(serverStatus(plain)).toHaveText(/^Online · Dropgate \S+ · Plain HTTP · Not Encrypted$/);
        await expect(serverStatus(plain)).toHaveClass(/\bkit-tone-warning\b/);
        await expect(serverStatus(serverRow(window, desktop.serverUrl))).toHaveText(/^Online · Dropgate \S+ · Not Encrypted$/);
    });
});

test('a plain-HTTP server an earlier version saved is asked about at its next upload: Cancel leaves the upload waiting, Upload Anyway keeps the answer and uploads end-to-end encrypted, and the next upload is not asked', async ({ desktop, server, lanUrl }) => {
    let app = await desktop.launch();
    await desktop.setUp(await app.window(), { url: lanUrl });
    await app.quit();
    savedByEarlierVersion(desktop);
    expect(answers(desktop), 'the server, as an earlier version saved it').toEqual([{ url: lanUrl, plainHttpAccepted: undefined }]);

    app = await desktop.launch();
    const window = await app.window();
    await expect(serverStatus(serverRow(window, lanUrl))).toHaveText(PLAIN_HTTP);
    const { file, card } = await newUpload(desktop, window, 'Saved before é.bin', 802);
    await expect(card.locator('.kit-card-settings')).toHaveText(`End-to-end encrypted, but ${new URL(lanUrl).host} is plain HTTP.`);

    await cardButton(card, 'Upload').click();
    const question = plainHttpQuestion(window);
    await expect(question).toBeVisible();
    await expect(question.locator('.kit-dialog-text')).toHaveText(QUESTION);
    await expect(question.locator('.kit-dialog-footer').getByRole('button')).toHaveText(['Cancel', 'Upload Anyway']);
    await question.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(question).toBeHidden();
    await expect(cardButton(card, 'Upload'), 'the upload, still waiting').toBeEnabled();
    expect(uploadsStarted(server), 'uploads started').toEqual([]);
    expect(answers(desktop), 'no answer kept').toEqual([{ url: lanUrl, plainHttpAccepted: undefined }]);

    await cardButton(card, 'Upload').click();
    await question.getByRole('button', { name: 'Upload Anyway', exact: true }).click();
    await expect(uploadStatus(window)).toHaveText(/^Uploaded · End-to-End Encrypted/, { timeout: 30_000 });
    await expect(securityWarning(window)).toHaveCount(0);
    expect(answers(desktop), 'the answer, kept').toEqual([{ url: lanUrl, plainHttpAccepted: true }]);
    expect(uploadsStarted(server).map(({ encrypted }) => encrypted), 'the upload the server was asked to start, end-to-end encrypted').toEqual([true]);
    expectCiphertext(server, file);

    const next = await newUpload(desktop, window, 'Asked once é.bin', 803);
    await cardButton(next.card, 'Upload').click();
    await expect(uploadStatus(window)).toHaveText(/^Uploaded · End-to-End Encrypted/, { timeout: 30_000 });
    await expect(question, 'asked once').toHaveCount(0);
});

test('a server at http://127.0.0.1 is as one with HTTPS: saved with no question, "End-to-End Encrypted", and uploaded to encrypted', async ({ desktop, server }) => {
    expect(desktop.serverUrl, "the test's server, at loopback").toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const app = await desktop.launch();
    const window = await app.window();

    const dialog = await addAndAsk(window, desktop.serverUrl);
    await expect(dialog).toBeHidden();
    await expect(plainHttpQuestion(window)).toHaveCount(0);
    const row = serverRow(window, desktop.serverUrl);
    await expect(serverStatus(row)).toHaveText(ENCRYPTED);
    await expect(serverStatus(row)).toHaveClass(/\bkit-tone-success\b/);
    expect(savedServers(desktop).map((saved) => 'plainHttpAccepted' in saved), 'an answer kept').toEqual([false]);

    await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
    const { file, card } = await newUpload(desktop, window, 'At loopback é.bin', 804);
    await expect(card.locator('.kit-card-settings')).not.toHaveText(/plain HTTP/);
    await cardButton(card, 'Upload').click();
    await expect(uploadStatus(window)).toHaveText(/^Uploaded · End-to-End Encrypted/, { timeout: 30_000 });
    await expect(plainHttpQuestion(window)).toHaveCount(0);
    await expect(securityWarning(window)).toHaveCount(0);
    expect(uploadsStarted(server).map(({ encrypted }) => encrypted), 'the upload the server was asked to start, end-to-end encrypted').toEqual([true]);
    expectCiphertext(server, file);
});
