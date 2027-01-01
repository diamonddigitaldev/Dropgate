// Upload before there's anywhere to send it, and Upload only while it can go.
// With no server saved, Upload opens with a card saying to add one, whose Add
// Server opens the form there; an upload made meanwhile has no "To", says No
// Servers Configured, and its Upload is greyed out, as Upload All is; the bulk bar has
// no "Upload all to". Once a server is added they all take it. Upload, and
// Upload All, are greyed out too on a server whose check says it never takes
// uploads, unless the upload allows fallback; one on a server not reached or
// not checked yet can still go, as Upload checks it again. The run button
// says what it runs: Upload All with none selected, "Upload 2 Selected" with
// some that can go, and "Upload Selected", greyed out, with none that can;
// Download's the same. The bars' counts are Title Case. Advanced Options'
// rows are evenly spaced, and how an upload will be sent is the web UI's
// security card: green, yellow for a server with no end-to-end encryption
// (or one on plain HTTP that has it), red for plain HTTP with none.
import { madeUpFile } from '../helpers/files.mjs';
import { addLink, addServerDialog, cardButton, downloadCards, expect, openServers, serverRow, test, uploadCards } from '../helpers/desktop.mjs';

test.use({ tlsProxy: true });

/** Upload's card by its name. */
const named = (window, name) => uploadCards(window).filter({ has: window.locator(`.kit-card-name[title="${name}"]`) });
/** The action bar's run button on Upload, and on Download. */
const runButton = (window) => window.locator('#action-bar .kit-action-buttons .btn-primary');
const downloadRunButton = (window) => window.locator('#download-action-bar .kit-action-buttons .btn-primary');
const firstRun = (window) => window.getByRole('region', { name: 'Add a Server to Start' });

/** Pick files with Add Files, as one upload each. */
async function addUploads(desktop, window, names) {
    for (const [i, name] of names.entries()) {
        const before = await uploadCards(window).count();
        await window.locator('#file-input').setInputFiles([desktop.addFile(madeUpFile(name, 2_000, 40 + i))]);
        await expect(uploadCards(window)).toHaveCount(before + 1);
    }
}

test('with no server, Upload says to add one; an upload waits with no To, says No Servers Configured, and neither Upload nor Upload All can start it; Add Server there adds one, and they go', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await expect(firstRun(window)).toBeVisible();
    await expect(firstRun(window)).toContainText('Uploads go to a Dropgate server. Add its address to start.');

    await addUploads(desktop, window, ['First run.bin', 'First run two.bin']);
    const card = named(window, 'First run.bin');
    await expect(card.locator('.kit-card-route')).toBeHidden();
    await expect(card.locator('.kit-card-status')).toHaveText('No Servers Configured');
    await expect(card.locator('.kit-card-status')).toHaveClass(/\bkit-tone-warning\b/);
    await expect(cardButton(card, 'Upload')).toBeVisible();
    await expect(cardButton(card, 'Upload')).toBeDisabled();
    await expect(window.locator('#action-bar .kit-action-summary')).toHaveText('2 Uploads');
    await expect(runButton(window)).toHaveText('Upload All');
    await expect(runButton(window)).toBeDisabled();
    // Selected: no "Upload selected to" with nothing in it, and nothing selected can go.
    await card.locator('.kit-card-meta').click();
    await expect(window.locator('#upload-bulk .kit-bulk-target')).toBeHidden();
    await expect(window.locator('#upload-bulk .kit-bulk-label')).toBeHidden();
    await expect(runButton(window)).toHaveText('Upload Selected');
    await expect(runButton(window)).toBeDisabled();

    // Add Server, on Upload: the same form, opened here.
    await firstRun(window).getByRole('button', { name: 'Add Server', exact: true }).click();
    const dialog = addServerDialog(window);
    await dialog.getByLabel('Server address').fill(desktop.serverUrl);
    await dialog.getByRole('button', { name: 'Check', exact: true }).click();
    await dialog.getByRole('button', { name: 'Add Server', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(firstRun(window)).toBeHidden();
    await expect(card.locator('.kit-card-route')).toBeVisible();
    await expect(card.locator('.kit-card-status')).toHaveText('Ready');
    await expect(cardButton(card, 'Upload')).toBeEnabled();
    await expect(window.locator('#upload-bulk .kit-bulk-target')).toBeVisible();
    await expect(runButton(window)).toHaveText('Upload 1 Selected');
    await expect(runButton(window)).toBeEnabled();
    await expect(window.locator('#action-bar .kit-action-detail')).toHaveText('2 Ready');

    // Both selected, then one started: "Upload 1 Selected" counts only what can go.
    await named(window, 'First run two.bin').locator('.kit-card-meta').click({ modifiers: ['Control'] });
    await expect(runButton(window)).toHaveText('Upload 2 Selected');
    await runButton(window).click();
    await expect(card.locator('.kit-card-status')).toHaveText(/^Uploaded · /, { timeout: 30_000 });
    await expect(named(window, 'First run two.bin').locator('.kit-card-status')).toHaveText(/^Uploaded · /, { timeout: 30_000 });
    await expect(runButton(window)).toHaveText('Upload Selected');
    await expect(runButton(window)).toBeDisabled();
    await window.keyboard.press('Escape');
    await expect(runButton(window)).toHaveText('Upload All');
    await expect(window.locator('#action-bar .kit-action-summary')).toHaveText('2 Uploads');
});

test('on a server whose check says it takes no uploads, direct ones neither, Upload and Upload All are greyed out and its status says why; one allowing fallback can still go', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    // The server says uploads and direct transfers are off, to every window of this run: with direct ones on, an upload would become one.
    await app.app.context().route(`${desktop.serverUrl}/api/info`, async (route) => {
        const response = await route.fetch();
        const info = await response.json();
        info.capabilities.upload.enabled = false;
        info.capabilities.p2p = { enabled: false };
        await route.fulfill({ response, json: info });
    });
    await desktop.setUp(window);
    await expect(window.locator('#server-list .kit-card-status').first()).toHaveText(/Uploads Off/);
    await addUploads(desktop, window, ['Uploads off.bin']);
    const card = named(window, 'Uploads off.bin');
    await expect(card.locator('.kit-card-status')).toHaveText("Can't Upload: File uploads are disabled on this server.");
    await expect(card.locator('.kit-card-status')).toHaveClass(/\bkit-tone-warning\b/);
    await expect(cardButton(card, 'Upload')).toBeDisabled();
    await expect(runButton(window)).toHaveText('Upload All');
    await expect(runButton(window)).toBeDisabled();
    await expect(window.locator('#action-bar .kit-action-detail')).toHaveText('');

    // With fallback on for the server's new uploads, the next one made moves on, so it can go, and Upload All starts only that one.
    await openServers(window);
    await serverRow(window, desktop.serverUrl).getByRole('switch', { name: 'Allow Fallback' }).check();
    await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
    await addUploads(desktop, window, ['Falls back.bin']);
    const falls = named(window, 'Falls back.bin');
    await expect(falls.locator('.kit-card-status')).toHaveText('Ready');
    await expect(cardButton(falls, 'Upload')).toBeEnabled();
    await expect(cardButton(card, 'Upload')).toBeDisabled();
    await expect(runButton(window)).toBeEnabled();
    await expect(window.locator('#action-bar .kit-action-detail')).toHaveText('1 Ready');
});

test('a server not reached yet keeps Upload pressable, as Upload checks it again', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    await openServers(window);
    // Its check now fails: the server is unreachable.
    await app.app.context().route(`${desktop.serverUrl}/api/info`, (route) => route.abort('connectionrefused'));
    await serverRow(window, desktop.serverUrl).getByRole('button', { name: 'Test', exact: true }).click();
    await expect(serverRow(window, desktop.serverUrl).locator('.kit-card-status')).toHaveText('Not Reachable');
    await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
    await addUploads(desktop, window, ['Not reached.bin']);
    const card = named(window, 'Not reached.bin');
    await expect(card.locator('.kit-card-status')).toHaveText('Ready');
    await expect(cardButton(card, 'Upload')).toBeEnabled();
    await expect(runButton(window)).toBeEnabled();
});

test('Download\'s run button says what it runs, and its count is Title Case', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    const link = await desktop.upload(window, [madeUpFile('To fetch.bin', 3_000, 70)], { encrypted: true });
    await addLink(window, link);
    await expect(downloadCards(window)).toHaveCount(1);
    await expect(downloadCards(window).first().locator('.kit-card-status')).toHaveText('Ready');
    await addLink(window, link);
    await expect(downloadCards(window)).toHaveCount(2);
    await expect(window.locator('#download-action-bar .kit-action-summary')).toHaveText('2 Downloads');
    await expect(downloadRunButton(window)).toHaveText('Download All');
    await downloadCards(window).first().locator('.kit-card-meta').click();
    await expect(downloadRunButton(window)).toHaveText('Download 1 Selected');
    await downloadCards(window).last().locator('.kit-card-meta').click({ modifiers: ['Control'] });
    await expect(downloadRunButton(window)).toHaveText('Download 2 Selected');
    await window.keyboard.press('Escape');
    await expect(downloadRunButton(window)).toHaveText('Download All');
});

test('Advanced Options: its rows evenly spaced, what it\'s for after its glyph, and on an HTTPS server with no end-to-end encryption, the yellow security card', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await app.app.context().route(`${desktop.serverUrl}/api/info`, async (route) => {
        const response = await route.fetch();
        const info = await response.json();
        info.capabilities.upload.e2ee = false;
        await route.fulfill({ response, json: info });
    });
    await desktop.setUp(window);
    await addUploads(desktop, window, ['Options card.bin']);
    const card = named(window, 'Options card.bin');
    await card.getByRole('button', { name: 'Advanced Options' }).click();
    const dialog = window.getByRole('dialog', { name: 'Advanced Options' });
    const host = new URL(desktop.serverUrl).host;
    await expect(dialog.locator('.options-for')).toHaveText('upload_fileOptions card.bin');
    const security = dialog.locator('.options-encryption');
    await expect(security).toHaveText(`warningNot encrypted: ${host} doesn't support end-to-end encryption, so the server can read your files.`);
    await expect(security).toHaveClass(/\bsecurity-yellow\b/);
    await expect(security.locator('.material-icons-round')).toHaveClass(/\btext-warning\b/);
    // A label sits close to its control: the same small space under each.
    const gaps = await dialog.locator('label.form-label').evaluateAll((labels) => labels.map((label) => getComputedStyle(label).marginBottom));
    expect(gaps.length, 'labels in Advanced Options').toBeGreaterThan(1);
    expect(new Set(gaps), 'the space under each label').toEqual(new Set(['4.8px']));
});
